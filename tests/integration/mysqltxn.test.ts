// Integration: a MySQL script as one transaction. MySQL can end a transaction
// by itself (a procedure that commits, a deadlock) and can't undo MyISAM
// changes: what the app says has to match what is in the tables.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type mysql from 'mysql2/promise'
import type { DriverSession } from '@main/database/DatabaseDriver'
import type { RowChanges, SafeEditPlan } from '@shared/models/explorer'
import type { ExecuteResult, QueryErrorInfo } from '@shared/models/result'
import { adminConnection, connectMysql, mysqlAvailable } from './mysqlHelpers'

const hasMysql = await mysqlAvailable()
let session: DriverSession
let admin: mysql.Connection
let rival: mysql.Connection

const PROCS: Record<string, string> = {
  fine: 'INSERT INTO ot_t VALUES (50, 0); SELECT 7 AS seven',
  commits: 'COMMIT',
  restarts: 'COMMIT; START TRANSACTION; INSERT INTO ot_t VALUES (51, 0)',
  rollsback: 'ROLLBACK',
  breaks: 'COMMIT; SELECT nope FROM ot_t',
  bump: 'UPDATE ot_t SET v = 5 WHERE id = 901',
  swallows: 'DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN END; UPDATE ot_t SET v = 5 WHERE id = 901; INSERT INTO ot_t VALUES (52, 0)'
}
const drops = Object.keys(PROCS).map((n) => `DROP PROCEDURE IF EXISTS ot_${n};`).join('')

beforeAll(async () => {
  if (!hasMysql) return
  admin = await adminConnection()
  rival = await adminConnection()
  session = await connectMysql()
  await admin.query(`${drops} DROP TABLE IF EXISTS ot_t, ot_m, ot_ddl;
    CREATE TABLE ot_t (id INT PRIMARY KEY, v INT); CREATE TABLE ot_m (id INT) ENGINE=MyISAM; CREATE TABLE ot_ddl (id INT)`)
  for (const [n, body] of Object.entries(PROCS)) await admin.query(`CREATE PROCEDURE ot_${n}() BEGIN ${body}; END`)
})
beforeEach(async () => {
  if (!hasMysql) return
  if ((await session.txnStatus()).state === 'open') await session.rollback()
  await rival.query('ROLLBACK')
  await admin.query('DELETE FROM ot_t; DELETE FROM ot_m; DELETE FROM ot_ddl')
})
afterAll(async () => {
  if (!hasMysql) return
  await session.dispose()
  await admin.query(`${drops} DROP TABLE IF EXISTS ot_t, ot_m, ot_ddl`)
  await admin.end()
  await rival.end()
})

const ids = async (table = 'ot_t'): Promise<number[]> =>
  ((await admin.query(`SELECT id FROM ${table} WHERE id < 900 ORDER BY id`))[0] as { id: number }[]).map((r) => r.id)
const ins = (n: number): string => `INSERT INTO ot_t VALUES (${n}, 0)`
const run = (statements: string[], blocks?: number[], sessionKey?: string, s = session): Promise<ExecuteResult> =>
  s.executeScriptTransaction(statements, { pageSize: 50, blocks, sessionKey })
const state = async (): Promise<string> => (await session.txnStatus()).state
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function failure(p: Promise<unknown>): Promise<QueryErrorInfo> {
  try {
    await p
  } catch (err) {
    return ((err as { info?: QueryErrorInfo }).info ?? err) as QueryErrorInfo
  }
  throw new Error('expected a failure')
}

/**
 * Runs a script that locks row 902 and then meets row 901, held by a rival
 * that has more to lose, so this side is the one MySQL rolls back.
 */
async function deadlocked(statements: string[], blocks?: number[], myisam = false): Promise<QueryErrorInfo> {
  await rival.query('INSERT INTO ot_t VALUES (901, 0), (902, 0)')
  await rival.query('START TRANSACTION')
  if (myisam) await rival.query('INSERT INTO ot_m VALUES (999)')
  await rival.query(`INSERT INTO ot_t VALUES ${Array.from({ length: 60 }, (_, i) => `(${1000 + i}, 0)`).join(',')}`)
  await rival.query('UPDATE ot_t SET v = 1 WHERE id = 901')
  const script = failure(run(statements, blocks))
  // once the script waits for 901 it holds 902: close the circle
  for (let i = 0; i < 250; i++) {
    const [r] = (await admin.query(
      "SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO LIKE 'UPDATE ot_t SET v = 5 WHERE id = 901%'"
    )) as unknown as [{ n: string }[]]
    if (Number(r[0].n) > 0) break
    await wait(20)
  }
  await wait(50)
  await rival.query('UPDATE ot_t SET v = 1 WHERE id = 902')
  const e = await script
  await rival.query('ROLLBACK')
  return e
}
const LOCK = 'UPDATE ot_t SET v = 5 WHERE id = 902'
const MEET = 'UPDATE ot_t SET v = 5 WHERE id = 901'

describe.skipIf(!hasMysql)('MySQL: Run All as one transaction', () => {
  it("commits everything together, and a SELECT sees the script's own rows", async () => {
    const history: string[] = []
    const res = await session.executeScriptTransaction([ins(1), ins(2), 'SELECT COUNT(*) AS n FROM ot_t', ins(3)], {
      record: async (sql, r, e) => void history.push(`${e ? 'failed' : (r?.kind ?? '')} ${sql.slice(0, 6)}`)
    })
    expect(res.page?.rows[0]).toMatchObject({ n: '2' })
    expect(res).toMatchObject({ resultStatementIndex: 2, transaction: { scope: 'own', state: 'committed' } })
    expect(await ids()).toEqual([1, 2, 3])
    expect(history).toHaveLength(4)
  })

  it.each([0, 1, 2])('keeps nothing when statement %i fails, and names it', async (at) => {
    const script = [ins(1), ins(2), ins(3)]
    script[at] = 'INSERT INTO ot_t VALUES (1, 0), (1, 0)'
    const e = await failure(run(script))
    expect(e).toMatchObject({ statementIndex: at, code: '1062', transaction: { scope: 'own', state: 'rolled-back' } })
    expect(e.message).toMatch(new RegExp(`^Statement ${at + 1} failed: ERROR 1062`))
    expect(await ids()).toEqual([])
    expect(await state()).toBe('none')
  })

  it('refuses a statement that commits by itself before anything runs', async () => {
    const e = await failure(run([ins(1), 'ALTER TABLE ot_t ADD w INT']))
    expect(e).toMatchObject({ statementIndex: 1, code: 'ODG_NOT_IN_TRANSACTION' })
    expect(e.message).toMatch(/^Statement 2: MySQL commits at once for ALTER TABLE.*Nothing was run\.$/)
    expect(await ids()).toEqual([])
  })

  it('is invisible to other tabs until it commits', async () => {
    const script = run([ins(5), 'DO SLEEP(0.6)'])
    await wait(250)
    expect((await session.execute('SELECT COUNT(*) AS n FROM ot_t')).page?.rows[0]).toMatchObject({ n: '0' })
    await script
    expect(await ids()).toEqual([5])
  })

  it('reads a long result to its end, shows the first page, and goes on', async () => {
    const many = 'WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 900) SELECT a.i FROM n a, n b LIMIT 60000'
    const res = await run([many, ins(1)])
    expect(res.page).toMatchObject({ fetched: 50, totalRows: 60000, hasMore: false })
    expect(await ids()).toEqual([1])
  })

  it('points at the error in the statement', async () => {
    const e = await failure(run([ins(1), 'SELECT 1 FROM ot_t WHERE BY']))
    expect(e).toMatchObject({ statementIndex: 1, code: '1064', position: 26 })
  })

  it("goes back to the script's own savepoint, also after a procedure", async () => {
    const res = await run([ins(1), 'SAVEPOINT here', ins(2), 'CALL ot_fine()', 'ROLLBACK TO here', ins(3)])
    expect(res.page?.rows[0]).toMatchObject({ seven: '7' })
    expect(await ids()).toEqual([1, 3])
  })

  it('keeps user variables for the script, not for the next one', async () => {
    const res = await run(['SET @n = 41', 'SELECT @n + 1 AS n'])
    expect(res.page?.rows[0]).toMatchObject({ n: '42' })
    for (let i = 0; i < 5; i++) expect((await session.execute('SELECT @n AS n')).page?.rows[0]).toMatchObject({ n: null })
  })

  it('leaves other tabs in the database the script went to, even when it fails', async () => {
    await failure(run(['USE information_schema', 'SELECT nope']))
    const db = async (): Promise<unknown> => (await session.execute('SELECT DATABASE() AS d')).page?.rows[0]
    const after = await db()
    await session.execute('USE odg_test')
    expect(after).toMatchObject({ d: 'information_schema' })
    expect(await db()).toMatchObject({ d: 'odg_test' })
  })

  it('runs nothing that changes data on a read-only connection', async () => {
    const ro = await connectMysql({ accessMode: 'read-only' })
    try {
      expect(await failure(run(['SELECT 1', ins(1)], undefined, undefined, ro))).toMatchObject({ statementIndex: 1, sqlState: '25006' })
      expect((await failure(run(['SET SESSION TRANSACTION READ WRITE', 'SELECT 1'], undefined, undefined, ro))).message).toMatch(/stays that way/)
      expect((await run(['SELECT 1 AS a', 'SELECT 2 AS a'], undefined, undefined, ro)).page?.rows[0]).toMatchObject({ a: '2' })
    } finally {
      await ro.dispose()
    }
  })

  describe('a transaction that ends from inside', () => {
    const cases: [string, string[], number[]][] = [
      ['a procedure that commits', ['CALL ot_commits()'], [1]],
      ['one that commits and starts another', ['CALL ot_restarts()'], [1]],
      ['one that rolls back', ['CALL ot_rollsback()'], []],
      ['one that commits and then fails', ['CALL ot_breaks()'], [1]],
      ['a prepared TRUNCATE', ["PREPARE p FROM 'TRUNCATE ot_ddl'", 'EXECUTE p'], [1]]
    ]
    it.each(cases)('%s: stops and says changes may be saved', async (_, middle, left) => {
      const e = await failure(run([ins(1), ...middle, ins(2)]))
      expect(e).toMatchObject({ statementIndex: middle.length, transaction: { scope: 'own', state: 'ended' } })
      expect(await ids()).toEqual(left)
      // nothing of it lives on in the pool
      for (let i = 0; i < 5; i++) await session.execute(ins(100 + i))
      expect(await ids()).toEqual([...left, 100, 101, 102, 103, 104])
    })

    it.each(cases)("%s, inside your transaction: that one is over too", async (_, middle, left) => {
      await session.begin()
      await session.execute(ins(0))
      const e = await failure(run([ins(1), ...middle, ins(2)]))
      expect(e.transaction).toEqual({ scope: 'savepoint', state: 'ended' })
      expect(await state()).toBe('none')
      expect(await ids()).toEqual(left.length ? [0, ...left] : [])
    })

    it('also when it is the last statement, or in a block', async () => {
      expect((await failure(run([ins(1), 'CALL ot_commits()']))).transaction?.state).toBe('ended')
      const e = await failure(run([ins(2), ins(3), 'CALL ot_commits()'], [0, 1]))
      expect(e.transaction).toMatchObject({ state: 'ended' })
      expect(await state()).toBe('none')
      expect(await ids()).toEqual([1, 2, 3])
    })

    it('but a procedure that only changes data is part of the script', async () => {
      const e = await failure(run([ins(1), 'CALL ot_fine()', ins(1)]))
      expect(e.transaction).toEqual({ scope: 'own', state: 'rolled-back' })
      expect(await ids()).toEqual([])
      await run([ins(1), 'CALL ot_fine()'])
      expect(await ids()).toEqual([1, 50])
    })
  })

  describe('deadlocks', () => {
    it('undo the whole script', async () => {
      const e = await deadlocked([ins(1), LOCK, MEET])
      expect(e).toMatchObject({ code: '1213', statementIndex: 2, transaction: { scope: 'own', state: 'rolled-back' } })
      expect(await ids()).toEqual([])
    })

    it('undo the finished blocks too', async () => {
      const e = await deadlocked([ins(1), LOCK, MEET], [0, 2])
      expect(e).toMatchObject({ code: '1213', transaction: { state: 'rolled-back' } })
      expect(await state()).toBe('none')
      expect(await ids()).toEqual([])
    })

    it('undo your whole open transaction, and it says so', async () => {
      await session.begin()
      await session.execute(ins(0))
      const e = await deadlocked([ins(1), LOCK, MEET])
      expect(e).toMatchObject({ code: '1213', transaction: { scope: 'savepoint', state: 'all-undone' } })
      expect(await state()).toBe('none')
      expect(await ids()).toEqual([])
    })

    it('inside a procedure count as an unknown end', async () => {
      expect(await deadlocked([ins(1), LOCK, 'CALL ot_bump()'])).toMatchObject({ code: '1213', transaction: { state: 'ended' } })
      await admin.query('DELETE FROM ot_t')
      // hidden by a handler, and the rest of the procedure is saved on its own
      const e = await deadlocked([ins(1), LOCK, 'CALL ot_swallows()'])
      expect(e).toMatchObject({ code: 'ODG_TRANSACTION_ENDED', transaction: { state: 'ended' } })
      expect(await ids()).toEqual([52])
    })

    it('name the MyISAM changes that stay', async () => {
      const e = await deadlocked(['INSERT INTO ot_m VALUES (1)', LOCK, MEET], undefined, true)
      expect(e.code).toBe('1213')
      expect(e.transaction?.notUndone).toMatch(/MyISAM/)
      expect(await ids('ot_m')).toEqual([1])
    })
  })

  it('names changes MySQL could not undo', async () => {
    const e = await failure(run([ins(1), 'INSERT INTO ot_m VALUES (1)', ins(1)]))
    expect(e.transaction).toMatchObject({ state: 'rolled-back', notUndone: expect.stringMatching(/^changes to tables without transactions/) })
    expect(await ids()).toEqual([])
    expect(await ids('ot_m')).toEqual([1])
    // a temporary table only outlives the script on your own connection
    expect((await failure(run(['CREATE TEMPORARY TABLE ot_tmp (a INT)', 'SELECT nope']))).transaction?.notUndone).toBeUndefined()
    await session.begin()
    expect((await failure(run(['CREATE TEMPORARY TABLE ot_tmp (a INT)', 'SELECT nope']))).transaction?.notUndone).toMatch(/temporary/)
  })

  describe('Stop', () => {
    it.each([
      ['a sleeping SELECT', 'SELECT SLEEP(5)'],
      ['a sleeping statement', 'DO SLEEP(5)'],
      ['a long result', 'WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 1000) SELECT a.i FROM n a, n b, n c'],
      ['a slow UPDATE', 'UPDATE ot_t SET v = SLEEP(5)']
    ])('in %s undoes the whole script, blocks too', async (_, slow) => {
      const p = failure(run([ins(1), slow, ins(2)], [0, 1], 'stop-me'))
      await wait(300)
      expect((await session.cancel('stop-me')).canceled).toBe(true)
      expect(await p).toMatchObject({ code: '1317', transaction: { state: 'rolled-back' } })
      expect(await ids()).toEqual([])
      expect(await state()).toBe('none')
    })

    it('leaves your open transaction as it was', async () => {
      await session.begin()
      await session.execute(ins(1))
      const p = failure(run([ins(2), 'DO SLEEP(5)'], undefined, 'stop-in-txn'))
      await wait(300)
      await session.cancel('stop-in-txn')
      expect((await p).transaction).toEqual({ scope: 'savepoint', state: 'rolled-back' })
      await session.commit()
      expect(await ids()).toEqual([1])
    })

    it('at any moment is all or nothing, and what it reports is true', async () => {
      const script = Array.from({ length: 25 }, (_, i) => ins(i + 1))
      const seen = { all: 0, none: 0 }
      for (let round = 0; round < 40; round++) {
        const p = run(script, undefined, 'race').then(() => true, () => false)
        await wait(round * 0.6)
        await session.cancel('race')
        const committed = await p
        expect(await ids()).toEqual(committed ? script.map((_, i) => i + 1) : [])
        seen[committed ? 'all' : 'none']++
        await admin.query('DELETE FROM ot_t')
      }
      expect(seen.none).toBeGreaterThan(0)
    })
  })

  describe('inside an open transaction', () => {
    it('undoes only the script, and the transaction goes on', async () => {
      await session.begin()
      await session.execute(ins(1))
      expect((await failure(run([ins(2), ins(2)]))).transaction).toEqual({ scope: 'savepoint', state: 'rolled-back' })
      expect((await run([ins(3)])).transaction).toEqual({ scope: 'savepoint', state: 'committed' })
      expect(await ids()).toEqual([])
      await session.commit()
      expect(await ids()).toEqual([1, 3])
    })

    it("never goes back to a savepoint from before the script", async () => {
      await session.begin()
      await session.execute('SAVEPOINT mine')
      await session.execute(ins(1))
      expect((await failure(run([ins(2), 'ROLLBACK TO mine']))).message).toMatch(/savepoint mine isn't set earlier in this script\..*Nothing was run/)
      await session.commit()
      expect(await ids()).toEqual([1])
    })

    it('other tabs and Commit wait for the script to end', async () => {
      await session.begin()
      const script = failure(run([ins(1), 'DO SLEEP(0.4)', ins(1)]))
      await wait(100)
      const other = session.execute(ins(7))
      const second = run([ins(8)])
      const commit = wait(50).then(() => session.commit())
      expect((await script).transaction?.state).toBe('rolled-back')
      await Promise.all([other, second, commit])
      expect(await ids()).toEqual([7, 8])
    })

    it('statements that waited before a Rollback are undone with it, and all get an answer', async () => {
      for (let i = 0; i < 10; i++) {
        await session.begin()
        const script = run([ins(1), 'DO SLEEP(0.05)'])
        await wait(10)
        const others = [2, 3, 4].map((n) => session.execute(ins(n)))
        const second = run([ins(5), ins(6)])
        await wait(5)
        const rollback = session.rollback()
        expect((await Promise.all([script, ...others, second, rollback])).length).toBe(6)
        expect(await ids()).toEqual([])
      }
    })
  })

  describe('others at work in the same open transaction', () => {
    const plan = {
      editable: true, schema: 'odg_test', table: 'ot_t', pkColumns: ['id'],
      columns: ['id', 'v'].map((c) => ({ key: c, column: c, fromTable: true, insertable: true, editable: true }))
    } as unknown as SafeEditPlan
    const added = (n: number): RowChanges => ({ updates: [], deletes: [], inserts: [{ rowKey: -1, values: { id: n, v: 1 } }] }) as unknown as RowChanges

    it('are not run when the transaction they waited for is gone', async () => {
      for (let i = 0; i < 6; i++) {
        await session.begin()
        const script = failure(run(['DO SLEEP(0.05)', 'CALL ot_commits()']))
        await wait(15)
        const waiting = [session.execute(ins(70)), session.execute('SELECT 1 AS one'), run([ins(71)]), session.saveEdits(plan, added(72))].map(failure)
        await wait(5)
        const commit = failure(session.commit())
        expect((await script).transaction?.state).toBe('ended')
        for (const e of await Promise.all(waiting)) expect(e.message).toMatch(/ended while this waited for it, so it was not run/)
        expect((await commit).message).toMatch(/already ended/)
      }
      expect(await ids()).toEqual([])
      const all = await Promise.all(Array.from({ length: 6 }, () => session.execute('SELECT 1 AS one')))
      expect(all).toHaveLength(6)
    })

    it('a table tab and a save that waited finish before Commit or Rollback', async () => {
      for (const end of ['commit', 'rollback'] as const) {
        await session.begin()
        const script = run([ins(1), 'DO SLEEP(0.1)'])
        await wait(30)
        const tab = session.browse({ schema: 'odg_test', table: 'ot_t' }, 50)
        const save = session.saveEdits(plan, added(2))
        await wait(5)
        const ended = session[end]()
        await script
        expect((await tab).page?.rows.length).toBeGreaterThan(0)
        expect(await save).toMatchObject({ inserted: 1 })
        await ended
        expect(await ids()).toEqual(end === 'commit' ? [1, 2] : [])
        await admin.query('DELETE FROM ot_t')
      }
    })

    it('a statement started after Rollback is not undone by it', async () => {
      await session.begin()
      const script = run([ins(1), 'DO SLEEP(0.1)'])
      await wait(30)
      const rollback = session.rollback()
      const later = session.execute(ins(2))
      await Promise.all([script, rollback, later])
      expect(await ids()).toEqual([2])
    })

    it('an import and a script take turns, and the transaction stays open', async () => {
      const file = path.join(mkdtempSync(path.join(tmpdir(), 'odg-txn-')), 'rows.csv')
      const text = 'id\n' + Array.from({ length: 800 }, (_, i) => i + 1).join('\n')
      writeFileSync(file, text)
      await session.begin()
      const imported = session.importFile(
        'ot-import',
        {
          filePath: file, totalBytes: text.length, format: 'csv', csv: { delimiter: ',', header: true, emptyIsNull: true },
          schema: 'odg_test', table: 'ot_ddl', sourceColumns: ['id'], mapping: ['id']
        },
        'append',
        () => undefined
      )
      const script = run([ins(1), ins(2)])
      expect((await imported).rows).toBe(800)
      expect((await script).transaction).toEqual({ scope: 'savepoint', state: 'committed' })
      expect(await state()).toBe('open')
      await session.commit()
      expect([(await ids('ot_ddl')).length, await ids()]).toEqual([800, [1, 2]])
    })

    it('Stop takes a script out while it waits for its turn', async () => {
      await session.begin()
      const slow = session.execute('DO SLEEP(0.6)')
      await wait(50)
      const script = failure(run([ins(1)], undefined, 'queued'))
      await wait(50)
      expect((await session.cancel('queued')).canceled).toBe(true)
      expect(await script).toMatchObject({ code: '1317' })
      await slow
      await session.execute(ins(2))
      await session.commit()
      expect(await ids()).toEqual([2])
    })
  })

  it('leaves GET DIAGNOSTICS what the statement before it did', async () => {
    const res = await run(['INSERT INTO ot_t VALUES (1, 0), (2, 0)', 'GET DIAGNOSTICS @rows = ROW_COUNT', 'SELECT @rows AS n'])
    expect(res.page?.rows[0]).toMatchObject({ n: '2' })
  })

  describe('blocks', () => {
    it('undoes the failed block, and leaves the ones before it for you', async () => {
      const e = await failure(run([ins(1), ins(2), ins(3), ins(3), ins(4)], [0, 2, 4]))
      expect(e).toMatchObject({ statementIndex: 3, transaction: { scope: 'own', state: 'partial', blocks: 3, blocksDone: 1 } })
      expect(await state()).toBe('open')
      expect(await ids()).toEqual([])
      await session.commit()
      expect(await ids()).toEqual([1, 2])
      await failure(run([ins(10), ins(10)], [0, 1]))
      await session.rollback()
      expect(await ids()).toEqual([1, 2])
    })

    it('rolls back everything when the first block fails', async () => {
      expect((await failure(run([ins(1), ins(1), ins(2)], [0, 2]))).transaction).toMatchObject({ state: 'rolled-back' })
      expect(await state()).toBe('none')
    })

    it('inside an open transaction, keeps the blocks before the failure in it', async () => {
      await session.begin()
      const e = await failure(run([ins(1), 'CALL ot_fine()', ins(2), ins(2)], [0, 1]))
      expect(e.transaction).toEqual({ scope: 'savepoint', state: 'partial', blocks: 2, blocksDone: 1 })
      await session.commit()
      expect(await ids()).toEqual([1])
    })
  })

  it('a connection lost halfway keeps nothing', async () => {
    const killed = async (): Promise<QueryErrorInfo> => {
      const p = failure(run([ins(1), 'DO SLEEP(5) /* ot_kill */', ins(2)]))
      await wait(300)
      const [r] = (await admin.query("SELECT ID AS id FROM information_schema.PROCESSLIST WHERE INFO LIKE 'DO SLEEP(5)%'")) as unknown as [{ id: number }[]]
      await admin.query(`KILL ${r[0].id}`)
      return p
    }
    expect((await killed()).transaction).toEqual({ scope: 'own', state: 'rolled-back' })
    await session.begin()
    await session.execute(ins(0))
    expect((await killed()).transaction).toEqual({ scope: 'savepoint', state: 'all-undone' })
    expect(await state()).toBe('none')
    await wait(100)
    expect(await ids()).toEqual([])
  })

  it('leaves the pool usable after many failed, stopped and ended runs', async () => {
    for (let i = 0; i < 12; i++) {
      await failure(run([ins(1), 'SELECT nope']))
      await failure(run([ins(200 + i), 'CALL ot_restarts()']))
      const p = failure(run(['DO SLEEP(5)'], undefined, `leak-${i}`))
      await wait(30)
      await session.cancel(`leak-${i}`)
      await p
    }
    const all = await Promise.all(Array.from({ length: 8 }, () => session.execute('SELECT 1 AS one')))
    expect(all.every((r) => r.page?.rows.length === 1)).toBe(true)
  })
})
