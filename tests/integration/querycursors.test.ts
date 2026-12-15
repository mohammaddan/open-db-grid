// Integration: query tabs. The first page must not wait for the row count, and
// results that keep a cursor open must never use up the connection pool.

import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { Client } from 'pg'
import { pgAvailable, seedDatabase, connectSession, PG_URL } from './helpers'
import type { DriverSession } from '@main/database/DatabaseDriver'

const hasPg = await pgAvailable()
let session: DriverSession

beforeAll(async () => {
  if (!hasPg) return
  await seedDatabase()
  session = await connectSession() // pool of 4 → at most 2 open result cursors
})

afterAll(async () => {
  await session?.dispose()
})

/** rows are cheap to fetch one page at a time but slow to count in full */
const slowRows = (n: number, sleep: number): string =>
  `SELECT g, pg_sleep(${sleep}) AS s FROM generate_series(1, ${n}) g`

async function activeCounts(): Promise<number> {
  const c = new Client({ connectionString: PG_URL })
  await c.connect()
  try {
    const r = await c.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%_total_count_sub%' AND pid <> pg_backend_pid()`
    )
    return r.rows[0].n
  } finally {
    await c.end()
  }
}

describe.skipIf(!hasPg)('query results', () => {
  it('returns the first page before the total is counted', async () => {
    // pg_sleep(0.001) takes ~2 ms on PostgreSQL 16: the full count must stay well
    // under the 3 s count timeout (500 rows ≈ 1 s), the first page is 100 rows
    const started = Date.now()
    const res = await session.execute(slowRows(500, 0.001), { pageSize: 100 })
    const firstPageMs = Date.now() - started
    expect(res.page?.rows).toHaveLength(100)
    expect(res.page?.hasMore).toBe(true)
    expect(res.totalRows).toBeUndefined()
    expect(firstPageMs).toBeLessThan(1_000)

    const total = await session.totalRows(res.sessionId!)
    expect(total).toBe(500)
    expect(Date.now() - started).toBeGreaterThan(firstPageMs)

    // later pages know the total
    const next = await session.fetchPage(res.sessionId!, 100)
    expect(next.totalRows).toBe(500)
    await session.closeSession(res.sessionId!)
  }, 20_000)

  it('gives up on a count that takes too long', async () => {
    const res = await session.execute(slowRows(6000, 0.001), { pageSize: 100 })
    const started = Date.now()
    expect(await session.totalRows(res.sessionId!)).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(4_500)
    await session.closeSession(res.sessionId!)
  }, 20_000)

  it('closing a result stops its count', async () => {
    const res = await session.execute(slowRows(6000, 0.001), { pageSize: 100 })
    await new Promise((r) => setTimeout(r, 300))
    expect(await activeCounts()).toBe(1)
    await session.closeSession(res.sessionId!)
    await new Promise((r) => setTimeout(r, 300))
    expect(await activeCounts()).toBe(0)
  }, 20_000)

  it('many open results never block a table open', async () => {
    const ids: string[] = []
    for (let i = 0; i < 10; i++) {
      const r = await session.execute('SELECT g FROM generate_series(1, 20000) g ORDER BY g', { pageSize: 100 })
      expect(r.page?.rows).toHaveLength(100)
      ids.push(r.sessionId!)
    }
    const started = Date.now()
    const browse = await session.browse({ schema: 'public', table: 'users' }, 50, 1)
    expect(browse.page?.rows).toHaveLength(50)
    expect(Date.now() - started).toBeLessThan(2_000)
    for (const id of ids) await session.closeSession(id)
  }, 30_000)

  it('"load more" continues where an evicted result stopped', async () => {
    const sql = 'SELECT g FROM generate_series(1, 1000) g ORDER BY g'
    const first = await session.execute(sql, { pageSize: 100 })
    // three newer results push the first one's cursor out (limit 2)
    const others: string[] = []
    for (let i = 0; i < 3; i++) others.push((await session.execute(sql, { pageSize: 100 })).sessionId!)

    const p2 = await session.fetchPage(first.sessionId!, 100)
    expect(p2.rows.map((r) => r.g)).toEqual(Array.from({ length: 100 }, (_, i) => 101 + i))
    expect(p2.rows[0].__rowId).toBe(101)
    expect(p2.fetched).toBe(200)
    expect(p2.hasMore).toBe(true)

    const p3 = await session.fetchPage(first.sessionId!, 100)
    expect(p3.rows[0].g).toBe(201)
    expect(p3.fetched).toBe(300)

    for (const id of [first.sessionId!, ...others]) await session.closeSession(id)
  }, 20_000)

  it('results inside a transaction keep their cursors', async () => {
    await session.begin()
    try {
      await session.execute('CREATE TEMP TABLE txn_rows AS SELECT g FROM generate_series(1, 500) g')
      const ids: string[] = []
      for (let i = 0; i < 4; i++) {
        ids.push((await session.execute('SELECT g FROM txn_rows ORDER BY g', { pageSize: 50 })).sessionId!)
      }
      // each continues from its own cursor, seeing the transaction's temp table
      for (const id of ids) {
        const page = await session.fetchPage(id, 50)
        expect(page.rows[0].g).toBe(51)
      }
    } finally {
      await session.rollback()
    }
  }, 20_000)
})
