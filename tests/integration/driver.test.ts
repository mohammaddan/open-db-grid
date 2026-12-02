// Integration: real PostgreSQL through the driver registry.
// Connectivity, cursor paging, DML counts, structured errors, cancellation.
// Requires a reachable PostgreSQL — `npm run db:up` or DB_CLIENT_TEST_PG_URL.

import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { pgAvailable, seedDatabase, connectSession } from './helpers'
import type { DriverSession } from '@main/database/DatabaseDriver'

const hasPg = await pgAvailable()
let session: DriverSession

beforeAll(async () => {
  if (!hasPg) return
  await seedDatabase()
  session = await connectSession()
})

afterAll(async () => {
  await session?.dispose()
})

describe.skipIf(!hasPg)('PostgreSQL connectivity', () => {
  it('probes the server and reports its version', async () => {
    const probe = await session.probe()
    expect(probe.ok).toBe(true)
    expect(probe.serverVersion).toContain('PostgreSQL')
  })

  it('reports failed authentication without echoing the password', async () => {
    const { driverRegistry } = await import('@main/database/driverRegistry')
    const { makeConnection } = await import('./helpers')
    const base = makeConnection()
    const result = await driverRegistry.forEngine('postgresql').test({
      connection: { ...base, config: { ...base.config, username: 'dbforge' } },
      secretProvider: async () => 'definitely-wrong-password'
    })
    expect(result.ok).toBe(false)
    expect(result.error?.message).toMatch(/password authentication failed/i)
  })
})

describe.skipIf(!hasPg)('Query execution + cursor paging', () => {
  it('pages through 1200 rows with hasMore until exhaustion', async () => {
    const result = await session.execute('select id, name, email from users order by id', {
      pageSize: 100,
      sessionKey: 'page-test'
    })
    expect(result.kind).toBe('SELECT')
    expect(result.sessionId).toBe('page-test')
    expect(result.page?.rows).toHaveLength(100)
    expect(result.page?.hasMore).toBe(true)
    expect((result.columns ?? []).map((c) => c.name)).toEqual(['id', 'name', 'email'])

    let total = result.page!.rows.length
    let page = result.page!
    let guard = 0
    while (page.hasMore && guard++ < 30) {
      page = await session.fetchPage(result.sessionId!, 100)
      total += page.rows.length
    }
    expect(total).toBe(1200)
    expect(page.hasMore).toBe(false)
    await session.closeSession(result.sessionId!)
  }, 20_000)

  it('jumps directly to a specific page number with cursor', async () => {
    const result = await session.execute('select id, name from users order by id', {
      pageSize: 50,
      sessionKey: 'page-jump-test'
    })
    expect(result.page?.rows[0].id).toBe(1)

    // Jump to page 4 (offset 150)
    const page4 = await session.fetchPage('page-jump-test', 50, 4)
    expect(page4.rows).toHaveLength(50)
    expect(page4.rows[0].id).toBe(151)
    expect(page4.rows[49].id).toBe(200)
    expect(page4.hasMore).toBe(true)

    // Jump back to page 2 (offset 50)
    const page2 = await session.fetchPage('page-jump-test', 50, 2)
    expect(page2.rows).toHaveLength(50)
    expect(page2.rows[0].id).toBe(51)
    expect(page2.rows[49].id).toBe(100)

    await session.closeSession('page-jump-test')
  })

  it('browses a table with specific pageNumber and totalRows count', async () => {
    const page3 = await session.browse({ schema: 'public', table: 'users' }, 25, 3)
    expect(page3.page?.rows).toHaveLength(25)
    expect(page3.totalRows).toBe(1200)
    expect(page3.page?.hasMore).toBe(true)
    // Page 3 with pageSize 25 starts at offset 50 (id 51)
    expect(page3.page?.rows[0].id).toBe(51)
    expect(page3.page?.rows[24].id).toBe(75)
  })

  it('browses a table with AND/OR filters applied server-side', async () => {
    const filtered = await session.browse({ schema: 'public', table: 'users' }, 25, 1, [
      { id: 'a', connector: 'AND', column: 'id', operator: '<=', value: '100', enabled: true },
      { id: 'b', connector: 'AND', column: 'name', operator: 'ends_with', value: '7', enabled: true },
      { id: 'c', connector: 'OR', column: 'id', operator: '=', value: '1000', enabled: true },
      { id: 'd', connector: 'AND', column: 'email', operator: 'is_null', value: '', enabled: false }
    ])
    // ids 7,17,...,97 (10 rows) OR id 1000
    expect(filtered.totalRows).toBe(11)
    expect(filtered.page?.hasMore).toBe(false)
    expect(filtered.page?.rows.map((r) => r.id)).toContain(1000)
  })

  it('returns outgoing foreign keys with a table browse', async () => {
    const res = await session.browse({ schema: 'public', table: 'order_items' }, 10, 1)
    expect(res.foreignKeys).toEqual([
      expect.objectContaining({
        columns: ['user_id'],
        refSchema: 'public',
        refTable: 'users',
        refColumns: ['id']
      })
    ])
    const users = await session.browse({ schema: 'public', table: 'users' }, 10, 1)
    expect(users.foreignKeys).toEqual([])
  })

  it('tags query columns with their source table so FKs can be resolved', async () => {
    const res = await session.execute(
      'select oi.id as item_id, oi.user_id as buyer, u.name, 1 + 1 as two from order_items oi join users u on u.id = oi.user_id limit 3',
      { pageSize: 50 }
    )
    const cols = res.page!.columns
    const buyer = cols.find((c) => c.name === 'buyer')!
    expect(buyer.tableOid).toBeGreaterThan(0)
    expect(buyer.columnAttnum).toBeGreaterThan(0)
    expect(cols.find((c) => c.name === 'two')!.tableOid).toBeUndefined()

    const fks = await session.foreignKeysForTables(cols.map((c) => c.tableOid ?? 0))
    const fk = fks.find((f) => f.tableOid === buyer.tableOid)!
    expect(fk).toMatchObject({ refTable: 'users', refColumns: ['id'], columns: ['user_id'] })
    expect(fk.columnAttnums).toEqual([buyer.columnAttnum])
    if (res.sessionId) await session.closeSession(res.sessionId)
  })

  it('reports rowsAffected for DML', async () => {
    const upd = await session.execute('update users set name = name where id <= 10')
    expect(upd.kind).toBe('DML')
    expect(upd.rowsAffected).toBe(10)

    const ins = await session.execute(
      'insert into order_items (user_id, amount) values (1, 9.99), (2, 8.88)'
    )
    expect(ins.rowsAffected).toBe(2)

    const del = await session.execute('delete from order_items where amount = 9.99')
    expect(del.rowsAffected).toBe(1)
  })

  it('runs BEGIN … ROLLBACK typed in the editor on one transaction', async () => {
    const count = async (): Promise<number> => {
      const r = await session.execute("select count(*)::int as n from order_items where amount = 7.77")
      return Number(r.page?.rows[0]?.n)
    }
    const before = await count()
    const begin = await session.execute('BEGIN')
    expect(begin.message).toBe('BEGIN complete')
    expect((await session.txnStatus()).state).toBe('open')

    await session.execute(
      'with u as (select 1 as id) insert into order_items (user_id, amount) select id, 7.77 from u'
    )
    expect(await count()).toBe(before + 1) // visible inside the transaction

    const rb = await session.execute('ROLLBACK;')
    expect(rb.message).toBe('ROLLBACK complete')
    expect((await session.txnStatus()).state).toBe('none')
    expect(await count()).toBe(before) // nothing was autocommitted

    const stray = await session.execute('COMMIT')
    expect(stray.message).toMatch(/no transaction in progress/)
  })

  it('EXPLAIN ANALYZE of a DELETE reports a plan but deletes nothing', async () => {
    const count = async (): Promise<number> => {
      const r = await session.execute('select count(*)::int as n from order_items')
      return Number(r.page?.rows[0]?.n)
    }
    const before = await count()
    expect(before).toBeGreaterThan(0)
    const plan = await session.explain('delete from order_items', true)
    expect(plan.rows.join('\n')).toMatch(/Delete on order_items/)
    expect(await count()).toBe(before)

    // inside a user transaction it rolls back to a savepoint, keeping the txn usable
    await session.execute('BEGIN')
    await session.execute("insert into order_items (user_id, amount) values (1, 6.66)")
    await session.explain('delete from order_items', true)
    expect(await count()).toBe(before + 1)
    await session.execute('ROLLBACK')
    expect(await count()).toBe(before)
  })

  it('reports structured errors: SQLSTATE and position', async () => {
    // position is relative to the user's SQL, not the DECLARE CURSOR wrapper
    await expect(
      session.execute('select nonexistent_col from users limit 1')
    ).rejects.toMatchObject({ sqlState: '42703', position: 8 })
    await expect(session.explain('select nope from users', false)).rejects.toMatchObject({
      sqlState: '42703',
      position: 8
    })

    await expect(session.execute('selec 1')).rejects.toMatchObject({
      sqlState: '42601',
      position: 1
    })
  })

  it('cancels a long-running query (SQLSTATE 57014) and stays usable', async () => {
    const pending = session
      .execute('select pg_sleep(30), 1', { pageSize: 10, sessionKey: 'cancel-me' })
      .catch((err: unknown) => err as { sqlState?: string })

    await new Promise((r) => setTimeout(r, 400))
    const cancel = await session.cancel('cancel-me')
    expect(cancel.canceled).toBe(true)

    const rejected = (await pending) as { sqlState?: string }
    expect(rejected.sqlState).toBe('57014')

    const probe = await session.probe()
    expect(probe.ok).toBe(true)
  }, 20_000)
})
