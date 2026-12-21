// Integration: Run All as one transaction. Everything is kept or nothing is;
// inside the user's open transaction only the script is undone; with blocks
// only the failed block is, and the rest waits for the user's decision.

import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'vitest'
import { Client } from 'pg'
import { pgAvailable, connectSession, makeConnection, PG } from './helpers'
import type { DriverSession } from '@main/database/DatabaseDriver'
import { ConnectionService } from '@main/services/ConnectionService'
import { QueryService } from '@main/services/QueryService'
import type { HistoryService } from '@main/services/HistoryService'
import type { JsonStore } from '@main/persistence/Store'
import type { CredentialStoreLike } from '@main/persistence/CredentialStore'
import type { AppData } from '@main/services/AppData'
import type { QueryErrorInfo } from '@shared/models/result'

const hasPg = await pgAvailable()
let session: DriverSession
let other: Client
const S = 'scripttxn_t'

beforeAll(async () => {
  if (!hasPg) return
  session = await connectSession()
  other = new Client(PG)
  await other.connect()
  await other.query(`CREATE SCHEMA IF NOT EXISTS ${S}`)
})
beforeEach(async () => {
  if (!hasPg) return
  await other.query(
    `CREATE TABLE IF NOT EXISTS ${S}.t (id int PRIMARY KEY);
     CREATE TABLE IF NOT EXISTS ${S}.child (pid int REFERENCES ${S}.t (id) DEFERRABLE INITIALLY DEFERRED);
     TRUNCATE ${S}.t, ${S}.child`
  )
})
afterAll(async () => {
  if (!hasPg) return
  await other.query(`TRUNCATE ${S}.t, ${S}.child`)
  await other.end()
  await session.dispose()
})

const ids = async (): Promise<number[]> => (await other.query(`SELECT id FROM ${S}.t ORDER BY id`)).rows.map((r) => r.id)
const ins = (n: number): string => `INSERT INTO ${S}.t VALUES (${n})`
const run = (statements: string[], blocks?: number[]): ReturnType<DriverSession['executeScriptTransaction']> =>
  session.executeScriptTransaction(statements, { pageSize: 50, blocks })
async function failure(p: Promise<unknown>): Promise<QueryErrorInfo> {
  try {
    await p
  } catch (err) {
    return ((err as { info?: QueryErrorInfo }).info ?? err) as QueryErrorInfo
  }
  throw new Error('expected a failure')
}

describe.skipIf(!hasPg)('Run All as one transaction', () => {
  it('commits everything together, and a SELECT sees the script\'s own rows', async () => {
    const res = await run([ins(1), ins(2), `SELECT count(*)::int AS n FROM ${S}.t`])
    expect(res.page?.rows[0]).toMatchObject({ n: 2 })
    expect(res.resultStatementIndex).toBe(2)
    expect(res.transaction).toEqual({ scope: 'own', state: 'committed' })
    expect(await ids()).toEqual([1, 2])
  })

  it('keeps nothing when a statement fails, and names it', async () => {
    const e = await failure(run([ins(1), ins(2), ins(1), ins(3)]))
    expect(e).toMatchObject({ statementIndex: 2, sqlState: '23505', transaction: { scope: 'own', state: 'rolled-back' } })
    expect(e.message).toMatch(/^Statement 3 failed: duplicate key/)
    expect(await ids()).toEqual([])
    expect((await session.txnStatus()).state).toBe('none')
  })

  it('is invisible to other tabs until it commits', async () => {
    const script = run([ins(5), 'SELECT pg_sleep(0.6)'])
    await new Promise((r) => setTimeout(r, 250))
    // another query on the same connection does not join the script's transaction
    const seen = await session.execute(`SELECT count(*)::int AS n FROM ${S}.t`)
    expect(seen.page?.rows[0]).toMatchObject({ n: 0 })
    await script
    expect(await ids()).toEqual([5])
  })

  it('refuses a statement that cannot run in a transaction before running anything', async () => {
    const e = await failure(run([ins(1), `CREATE INDEX CONCURRENTLY ON ${S}.t (id)`]))
    expect(e).toMatchObject({ statementIndex: 1, code: 'ODG_NOT_IN_TRANSACTION' })
    expect(e.message).toMatch(/CREATE INDEX CONCURRENTLY cannot run inside a transaction/)
    expect(await ids()).toEqual([])
  })

  it('Stop undoes the whole script', async () => {
    const p = failure(session.executeScriptTransaction([ins(1), 'SELECT pg_sleep(5)'], { sessionKey: 'stop-me', blocks: [0, 1] }))
    await new Promise((r) => setTimeout(r, 300))
    await session.cancel('stop-me')
    expect(await p).toMatchObject({ sqlState: '57014', transaction: { state: 'rolled-back' } })
    expect(await ids()).toEqual([])
    expect((await session.txnStatus()).state).toBe('none')
  })

  it('says when COMMIT itself fails, and keeps nothing', async () => {
    const e = await failure(run([ins(1), `INSERT INTO ${S}.child VALUES (99)`]))
    expect(e).toMatchObject({ sqlState: '23503', transaction: { scope: 'own', state: 'rolled-back' } })
    expect(e.message).toMatch(/^Commit failed: /)
    expect(await ids()).toEqual([])
    expect((await session.txnStatus()).state).toBe('none')
    expect((await session.execute('SELECT 1 AS one')).page?.rows).toHaveLength(1)
  })

  it('points at the error in a SELECT, not in the cursor around it', async () => {
    const e = await failure(run([ins(1), 'SELECT nope FROM ' + S + '.t']))
    expect(e).toMatchObject({ statementIndex: 1, sqlState: '42703', position: 8 })
  })

  describe('inside an open transaction', () => {
    it('undoes only the script, and the transaction goes on', async () => {
      await session.begin()
      try {
        await session.execute(ins(1))
        const e = await failure(run([ins(2), ins(2)]))
        expect(e.transaction).toEqual({ scope: 'savepoint', state: 'rolled-back' })
        const ok = await run([ins(3)])
        expect(ok.transaction).toEqual({ scope: 'savepoint', state: 'committed' })
        await session.commit()
      } finally {
        if ((await session.txnStatus()).state === 'open') await session.rollback()
      }
      expect(await ids()).toEqual([1, 3])
    })

    it('says when that transaction has already failed', async () => {
      await session.begin()
      try {
        await session.execute('SELECT 1/0').catch(() => undefined)
        const e = await failure(run([ins(1), ins(2)]))
        expect(e.message).toBe('Your open transaction has already failed: roll it back first.')
      } finally {
        await session.rollback()
      }
    })
  })

  describe('blocks', () => {
    it('undoes the failed block, and leaves the ones before it for the user to commit', async () => {
      const e = await failure(run([ins(1), ins(2), ins(3), ins(3), ins(4)], [0, 2, 4]))
      expect(e).toMatchObject({ statementIndex: 3, transaction: { scope: 'own', state: 'partial', blocks: 3, blocksDone: 1 } })
      expect((await session.txnStatus()).state).toBe('open')
      expect(await ids()).toEqual([])
      await session.commit()
      expect(await ids()).toEqual([1, 2])
    })

    it('or to roll back', async () => {
      await failure(run([ins(1), ins(1)], [0, 1]))
      expect((await session.txnStatus()).state).toBe('open')
      await session.rollback()
      expect(await ids()).toEqual([])
    })

    it('rolls back everything when the first block fails', async () => {
      const e = await failure(run([ins(1), ins(1), ins(2)], [0, 2]))
      expect(e.transaction).toMatchObject({ state: 'rolled-back' })
      expect((await session.txnStatus()).state).toBe('none')
    })

    it('inside an open transaction, keeps the blocks before the failure in it', async () => {
      await session.begin()
      try {
        const e = await failure(run([ins(1), ins(2), ins(2)], [0, 1]))
        expect(e.transaction).toEqual({ scope: 'savepoint', state: 'partial', blocks: 2, blocksDone: 1 })
        await session.commit()
      } finally {
        if ((await session.txnStatus()).state === 'open') await session.rollback()
      }
      expect(await ids()).toEqual([1])
    })
  })

  it('runs a script with its own BEGIN and COMMIT as written', async () => {
    const conn = { ...makeConnection(), secretId: 'pw' }
    const store = {
      data: { connections: [conn], groups: [], recents: [], history: {} },
      save: async () => undefined
    } as unknown as JsonStore<AppData>
    const connections = new ConnectionService(store, { get: async () => PG.password } as unknown as CredentialStoreLike)
    const queries = new QueryService(connections, { add: async () => undefined } as unknown as HistoryService)
    try {
      const res = await queries.executeScript({
        connectionId: conn.id,
        sql: '',
        statements: [ins(1), 'BEGIN', ins(2), 'COMMIT AND CHAIN', ins(3), 'ROLLBACK'],
        transaction: true
      })
      expect(res.transaction).toBeUndefined()
      expect(await ids()).toEqual([1, 2])
      // and the toggle wraps an ordinary one
      const wrapped = await queries.executeScript({ connectionId: conn.id, sql: '', statements: [ins(7), ins(8)], transaction: true })
      expect(wrapped.transaction).toEqual({ scope: 'own', state: 'committed' })
    } finally {
      await connections.closeAll?.()
    }
  })
})
