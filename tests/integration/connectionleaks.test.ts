// Server-side connection accounting: whatever the app does, it must give its
// connections back. Leaks end in "sorry, too many clients already".

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Client } from 'pg'
import { ConnectionService } from '@main/services/ConnectionService'
import { driverRegistry } from '@main/database/driverRegistry'
import { QueryService } from '@main/services/QueryService'
import type { HistoryService } from '@main/services/HistoryService'
import type { JsonStore } from '@main/persistence/Store'
import type { CredentialStoreLike } from '@main/persistence/CredentialStore'
import type { AppData } from '@main/services/AppData'
import { connectSession, makeConnection, PG, pgAvailable, seedDatabase } from './helpers'

const available = await pgAvailable()
const APP = `odg-leak-${process.pid}`
const POOL = 4
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe.skipIf(!available)('connections are given back to the server', () => {
  let admin: Client
  let app: string
  let run = 0

  const config = () => ({
    host: PG.host,
    port: PG.port,
    database: PG.database,
    username: PG.user,
    ssl: { mode: 'disable' as const },
    connectTimeoutMs: 3000,
    poolSize: POOL,
    applicationName: app
  })
  const open = () => connectSession({ config: config() })
  /** the app's own services on one saved connection */
  const openApp = () => {
    const conn = { ...makeConnection({ config: config() }), secretId: 'pw' }
    const store = {
      data: { connections: [conn], groups: [], recents: [], history: {} },
      save: async () => undefined
    } as unknown as JsonStore<AppData>
    const credentials = { get: async () => PG.password } as unknown as CredentialStoreLike
    const connections = new ConnectionService(store, credentials)
    const queries = new QueryService(connections, { add: async () => undefined } as unknown as HistoryService)
    return { id: conn.id, connections, queries }
  }
  const backends = async (): Promise<number> =>
    (await admin.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1', [app])).rows[0].n
  const settles = async (n: number): Promise<void> => {
    await expect.poll(backends, { timeout: 3000, interval: 50 }).toBe(n)
  }
  const running = async (marker: string): Promise<void> => {
    await expect
      .poll(
        async () =>
          (
            await admin.query(
              `SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE application_name = $1 AND state = 'active' AND query LIKE $2`,
              [app, `%${marker}%`]
            )
          ).rows[0].n,
        { timeout: 3000, interval: 20 }
      )
      .toBeGreaterThan(0)
  }

  beforeAll(async () => {
    await seedDatabase()
    admin = new Client(PG)
    await admin.connect()
  })
  beforeEach(() => {
    app = `${APP}-${++run}`
  })
  afterAll(async () => {
    await admin?.end()
  })

  it('returns the connection when a transaction begins while a query runs', async () => {
    const s = await open()
    try {
      for (let i = 0; i < POOL + 1; i++) {
        const q = s.execute('DO $$ BEGIN PERFORM pg_sleep(0.2); END $$')
        await running('pg_sleep(0.2)')
        await s.begin()
        await q
        await s.rollback()
      }
      expect((await s.execute('SELECT 1 AS one')).page?.rows).toHaveLength(1)
    } finally {
      await Promise.race([s.dispose(), sleep(2000)])
    }
    await settles(0)
  })

  it('keeps the transaction usable after it ends under a running query', async () => {
    const s = await open()
    try {
      await s.begin()
      const q = s.execute('DO $$ BEGIN PERFORM pg_sleep(0.2); END $$')
      await running('pg_sleep(0.2)')
      const end = s.rollback()
      await expect(q).resolves.toMatchObject({ message: 'DO complete' })
      await end
    } finally {
      await Promise.race([s.dispose(), sleep(2000)])
    }
    await settles(0)
  })

  it('a failing SELECT inside a transaction does not give its connection away', async () => {
    const s = await open()
    try {
      await s.begin()
      await expect(s.execute('SELECT * FROM does_not_exist')).rejects.toMatchObject({ sqlState: '42P01' })
      expect((await s.txnStatus()).state).toBe('open')
      // like psql: the transaction is aborted until it is rolled back
      await expect(s.execute('SELECT 1')).rejects.toMatchObject({ sqlState: '25P02' })
      await s.rollback()
      expect((await s.execute('SELECT 1 AS one')).page?.rows).toHaveLength(1)
    } finally {
      await Promise.race([s.dispose(), sleep(2000)])
    }
    await settles(0)
  })

  it('gives the connection back after a script run as one transaction fails, is stopped or commits', async () => {
    const s = await open()
    try {
      for (let i = 0; i < POOL + 1; i++) {
        await expect(s.executeScriptTransaction(['SELECT 1', 'SELECT 1/0'], {})).rejects.toBeTruthy()
        const stopped = s.executeScriptTransaction(['DO $$ BEGIN PERFORM pg_sleep(5); END $$'], { sessionKey: `stop-${i}` }).catch((e) => e)
        await running('pg_sleep(5)')
        await s.cancel(`stop-${i}`)
        await stopped
        await s.executeScriptTransaction(['SELECT 1', 'SELECT 2'], {})
      }
      expect((await s.txnStatus()).state).toBe('none')
      expect((await s.execute('SELECT 1 AS one')).page?.rows).toHaveLength(1)
    } finally {
      await Promise.race([s.dispose(), sleep(2000)])
    }
    await settles(0)
  })

  it('the last page of a table tab loads with a single pooled connection', async () => {
    const s = await connectSession({ config: { ...config(), poolSize: 1 } })
    try {
      const res = await Promise.race([
        s.browse({ schema: 'pg_catalog', table: 'pg_class' }, 10, 3, undefined, { toEnd: true }),
        sleep(4000).then(() => 'stuck' as const)
      ])
      expect(res).not.toBe('stuck')
      expect(typeof res === 'object' && res.paging?.how).toBe('end')
    } finally {
      await Promise.race([s.dispose(), sleep(2000)])
    }
    await settles(0)
  })

  it('disconnecting stops running queries instead of leaving them connected', async () => {
    const s = await open()
    const q = s.execute('DO $$ BEGIN PERFORM pg_sleep(20); END $$').catch((e) => e)
    const sel = s.execute('SELECT pg_sleep(20)').catch((e) => e)
    await running('PERFORM pg_sleep(20)')
    await running('FETCH FORWARD')
    const t = Date.now()
    await Promise.race([s.dispose(), sleep(4000)])
    expect(Date.now() - t).toBeLessThan(3000)
    await settles(0)
    await Promise.all([q, sel])
  })

  it('cancelling does not keep an extra connection open', async () => {
    const s = await open()
    try {
      const q = s.execute('SELECT pg_sleep(20)', { sessionKey: 'c1' }).catch((e) => e)
      await running('FETCH FORWARD')
      expect((await s.cancel('c1')).canceled).toBe(true)
      expect(await q).toMatchObject({ sqlState: '57014' })
      // a side connection would show up as a session that last ran the cancel
      await expect
        .poll(
          async () =>
            (
              await admin.query(
                `SELECT count(*)::int AS n FROM pg_stat_activity
                  WHERE pid <> pg_backend_pid() AND query LIKE 'SELECT pg_cancel_backend%'`
              )
            ).rows[0].n,
          { timeout: 2000 }
        )
        .toBe(0)
    } finally {
      await Promise.race([s.dispose(), sleep(2000)])
    }
    await settles(0)
  })

  it('a script with several large SELECTs keeps no connection', async () => {
    const { id, connections, queries } = openApp()
    const statements = Array.from({ length: POOL + 2 }, (_, i) => `SELECT ${i} AS run, a.id FROM users a, users b, generate_series(1, 20) g`)
    for (let i = 0; i < 2; i++) {
      await queries.executeScript({ connectionId: id, sql: '', statements, pageSize: 100, sessionKey: `script-${i}` })
    }
    // neither an open cursor nor the count of a result nobody looks at
    await expect
      .poll(
        async () =>
          (
            await admin.query(
              `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND state <> 'idle'`,
              [app]
            )
          ).rows[0].n,
        { timeout: 1000, interval: 50 }
      )
      .toBe(0)
    await Promise.race([connections.disconnect(id), sleep(2000)])
    await settles(0)
  })

  it('reconnecting during long queries never adds a second pool', async () => {
    const { id, connections, queries } = openApp()
    const pending: Promise<unknown>[] = []
    for (let i = 0; i < 4; i++) {
      await connections.connect(id)
      for (let n = 0; n < POOL; n++) {
        pending.push(queries.execute({ connectionId: id, sql: 'DO $$ BEGIN PERFORM pg_sleep(20); END $$' }).catch(() => undefined))
      }
      await running('pg_sleep(20)')
      void connections.disconnect(id)
      await connections.connect(id)
      expect(await backends()).toBeLessThanOrEqual(POOL)
    }
    await connections.closeAll()
    await settles(0)
    await Promise.all(pending)
  })

  it('a disconnect during connect leaves nothing open', async () => {
    const { id, connections } = openApp()
    const connecting = connections.connect(id)
    await connections.disconnect(id)
    await connecting
    expect(connections.isOpen(id)).toBe(false)
    await settles(0)
  })

  it('two BEGINs at once take one connection', async () => {
    const s = await open()
    try {
      const results = await Promise.allSettled([s.begin(), s.begin()])
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
      await s.rollback()
      const left = await admin.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND state LIKE 'idle in transaction%'`,
        [app]
      )
      expect(left.rows[0].n).toBe(0)
    } finally {
      await Promise.race([s.dispose(), sleep(2000)])
    }
    await settles(0)
  })

  it('logging in without the needed password leaves no connection behind', async () => {
    const connection = makeConnection({ config: config() })
    const factory = driverRegistry.forEngine('postgresql')
    // before the login the server knows no application name: count open logins
    const logins = async (): Promise<number> =>
      (
        await admin.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE client_port IS NOT NULL AND state IS NULL`
        )
      ).rows[0].n
    const env = process.env.PGPASSWORD
    delete process.env.PGPASSWORD
    try {
      for (let i = 0; i < 25; i++) {
        await expect(factory.connect({ connection, secretProvider: async () => null })).rejects.toThrow(
          /needs a password, but none is saved/
        )
      }
      // other test files may be logging in right now, so allow a few
      await expect.poll(logins, { timeout: 2000, interval: 50 }).toBeLessThan(5)
    } finally {
      if (env !== undefined) process.env.PGPASSWORD = env
    }
    await settles(0)
  })
})
