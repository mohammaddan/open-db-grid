// Integration: opening table data must stay fast. A browse page is a plain
// LIMIT/OFFSET query: it must not pin a pooled connection afterwards, or a
// few open table tabs starve the pool and the next open waits for the sweeper.

import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { pgAvailable, seedDatabase, connectSession } from './helpers'
import type { DriverSession } from '@main/database/DatabaseDriver'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const hasPg = await pgAvailable()
let session: DriverSession

beforeAll(async () => {
  if (!hasPg) return
  await seedDatabase()
  session = await connectSession() // pool of 4
})

afterAll(async () => {
  await session?.dispose()
})

describe.skipIf(!hasPg)('browse performance', () => {
  it('opens more full pages than the pool has connections without waiting', async () => {
    const started = Date.now()
    for (let page = 1; page <= 10; page++) {
      const res = await session.browse({ schema: 'public', table: 'users' }, 50, page)
      expect(res.page?.rows).toHaveLength(50)
      expect(res.page?.rows[0].id).toBe((page - 1) * 50 + 1)
      expect(res.totalRows).toBe(1200)
    }
    expect(Date.now() - started).toBeLessThan(5_000)
  }, 20_000)

  it('shows the planner estimate for a large unfiltered table instead of counting it', async () => {
    await session.execute('DROP TABLE IF EXISTS browse_big')
    await session.execute(
      'CREATE TABLE browse_big AS SELECT g AS id, md5(g::text) AS v FROM generate_series(1, 250000) g'
    )
    await session.execute('ANALYZE browse_big')
    const res = await session.browse({ schema: 'public', table: 'browse_big' }, 100, 1)
    expect(res.page?.rows).toHaveLength(100)
    expect(res.totalRowsEstimated).toBe(true)
    expect(res.page?.totalRowsEstimated).toBe(true)
    expect(Math.abs((res.totalRows ?? 0) - 250000)).toBeLessThan(25000)
    expect(res.page?.hasMore).toBe(true)

    // a filter makes the count small and exact again
    const filtered = await session.browse({ schema: 'public', table: 'browse_big' }, 100, 1, [
      { id: 'a', connector: 'AND', column: 'id', operator: '<=', value: '150', enabled: true }
    ])
    expect(filtered.totalRows).toBe(150)
    expect(filtered.totalRowsEstimated).toBeUndefined()
    expect(filtered.page?.hasMore).toBe(true)
    await session.execute('DROP TABLE browse_big')
  }, 30_000)

  it('reuses the count while paging, and refreshes it after data changes', async () => {
    const target = { schema: 'public', table: 'order_items' }
    const first = await session.browse(target, 50, 1)
    const before = first.totalRows!
    await session.execute('insert into order_items (user_id, amount) values (1, 1.23)')
    // the insert invalidated the cached count
    const second = await session.browse(target, 50, 2)
    expect(second.totalRows).toBe(before + 1)
    await session.execute('delete from order_items where amount = 1.23')
  })

  it('keeps the page exportable after the connection is released', async () => {
    const res = await session.browse({ schema: 'public', table: 'users' }, 25, 2)
    const dir = await mkdtemp(join(tmpdir(), 'odg-browse-'))
    const filePath = join(dir, 'page.csv')
    const out = await session.exportResult({
      connectionId: 'it',
      sessionId: res.sessionId!,
      format: 'csv',
      filePath
    })
    expect(out.rows).toBe(25)
    const lines = (await readFile(filePath, 'utf8')).trim().split('\n')
    expect(lines[1].startsWith('26,')).toBe(true)
  })
})

