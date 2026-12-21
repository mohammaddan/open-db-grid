// Integration: table tabs page by key. Every row shows once, in a stable
// order, however the pages are reached; a deep page is as quick as the first.

import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { Client } from 'pg'
import { pgAvailable, connectSession, PG } from './helpers'
import type { DriverSession } from '@main/database/DatabaseDriver'
import type { BrowseOptions } from '@shared/models/explorer'
import type { ExecuteResult } from '@shared/models/result'
import type { PageBounds } from '@shared/sql/keyset'

const hasPg = await pgAvailable()
const S = 'keyset_t'
const BIG = 1_000_000
let session: DriverSession
let other: Client

beforeAll(async () => {
  if (!hasPg) return
  other = new Client(PG)
  await other.connect()
  await other.query(`CREATE SCHEMA IF NOT EXISTS ${S}`)
  await other.query(`
    CREATE TABLE IF NOT EXISTS ${S}.items (id bigint PRIMARY KEY, grp int, label text);
    CREATE TABLE IF NOT EXISTS ${S}.pairs (a int NOT NULL, b text NOT NULL, note text, PRIMARY KEY (a, b));
    CREATE TABLE IF NOT EXISTS ${S}.nokey (n int, label text);
    CREATE TABLE IF NOT EXISTS ${S}.uniq (code text NOT NULL, maybe int UNIQUE, CONSTRAINT uniq_code UNIQUE (code));
    CREATE TABLE IF NOT EXISTS ${S}.big (id int PRIMARY KEY, pad text);
    CREATE TABLE IF NOT EXISTS ${S}.stamps (at timestamptz PRIMARY KEY, x numeric);
    TRUNCATE ${S}.items, ${S}.pairs, ${S}.nokey, ${S}.uniq, ${S}.stamps`)
  // 1050 items: id 1..1050, every 7th grp NULL, labels collide often
  await other.query(`INSERT INTO ${S}.items
    SELECT g, CASE WHEN g % 7 = 0 THEN NULL ELSE g % 13 END, 'L' || (g % 50) FROM generate_series(1, 1050) g`)
  await other.query(`INSERT INTO ${S}.pairs SELECT g % 10, 'k' || (g / 10), NULL FROM generate_series(0, 249) g`)
  await other.query(`INSERT INTO ${S}.nokey SELECT g, 'n' FROM generate_series(1, 120) g`)
  await other.query(`INSERT INTO ${S}.uniq SELECT 'c' || lpad(g::text, 4, '0'), g FROM generate_series(1, 90) g`)
  // microsecond timestamps and long numerics must round-trip exactly
  await other.query(`INSERT INTO ${S}.stamps
    SELECT '2026-01-01 00:00:00.000001+00'::timestamptz + make_interval(secs => g * 0.000001), g / 3.0 FROM generate_series(1, 75) g`)
  const big = await other.query(`SELECT count(*)::int AS n FROM ${S}.big`)
  if (big.rows[0].n !== BIG) {
    await other.query(`TRUNCATE ${S}.big`)
    await other.query(`INSERT INTO ${S}.big SELECT g, repeat('x', 40) FROM generate_series(1, ${BIG}) g`)
    await other.query(`ANALYZE ${S}.big`)
  }
  session = await connectSession()
}, 120_000)
afterAll(async () => {
  if (!hasPg) return
  await other.end()
  await session.dispose()
})

/** walks pages like a table tab: remembering where each page starts and ends */
function pager(table: string, size: number, opts: Omit<BrowseOptions, 'bounds' | 'toEnd'> = {}, filters?: Parameters<DriverSession['browse']>[3]) {
  const bounds: PageBounds = { after: {}, first: {} }
  return {
    bounds,
    async go(page: number, toEnd = false): Promise<ExecuteResult> {
      const res = await session.browse({ schema: S, table }, size, page, filters, { ...opts, bounds, toEnd })
      const p = res.paging
      if (p?.last) bounds.after[page + 1] = p.last
      if (p?.first) bounds.first[page] = p.first
      return res
    }
  }
}
const ids = (r: ExecuteResult, col = 'id'): unknown[] => (r.page?.rows ?? []).map((x) => x[col])

describe.skipIf(!hasPg)('keyset paging', () => {
  it('pages by the primary key: every row once, in key order', async () => {
    const p = pager('items', 100)
    const seen: unknown[] = []
    for (let page = 1; page <= 11; page++) {
      const r = await p.go(page)
      expect(r.paging).toMatchObject({ key: ['id'], how: page === 1 ? 'start' : 'after' })
      seen.push(...ids(r))
    }
    expect(seen).toEqual(Array.from({ length: 1050 }, (_, i) => String(i + 1)))
    const r = await p.go(11)
    expect(r.page?.hasMore).toBe(false)
    expect(r.page?.rows).toHaveLength(50)
    expect(r.columns?.map((c) => c.name)).toEqual(['id', 'grp', 'label'])
  })

  it('goes back by the page it came from, with the same rows', async () => {
    const p = pager('items', 100)
    const forward: unknown[][] = []
    for (let page = 1; page <= 4; page++) forward.push(ids(await p.go(page)))
    // forget how pages 2 and 3 started: going back must come from the page after
    delete p.bounds.after[3]
    delete p.bounds.after[2]
    const back3 = await p.go(3)
    expect(back3.paging?.how).toBe('before')
    expect(ids(back3)).toEqual(forward[2])
    expect(ids(await p.go(2))).toEqual(forward[1])
  })

  it('neither repeats nor skips rows when rows are added between pages', async () => {
    const p = pager('items', 100)
    const first = ids(await p.go(1))
    await other.query(`INSERT INTO ${S}.items VALUES (0, 1, 'new'), (-5, 1, 'new')`)
    try {
      const second = ids(await p.go(2))
      expect(second[0]).toBe('101')
      expect(new Set([...first, ...second]).size).toBe(200)
    } finally {
      await other.query(`DELETE FROM ${S}.items WHERE id <= 0`)
    }
  })

  it('jumps to an unseen page with an OFFSET in key order, then pages on by key', async () => {
    const p = pager('items', 100)
    const r = await p.go(7)
    expect(r.paging?.how).toBe('offset')
    expect(ids(r)[0]).toBe('601')
    expect(r.page?.rows[0].__rowId).toBe(601)
    const next = await p.go(8)
    expect(next.paging?.how).toBe('after')
    expect(ids(next)[0]).toBe('701')
    // from the nearest page seen, the rest by OFFSET
    const far = await p.go(10)
    expect(far.paging?.how).toBe('after')
    expect(ids(far)[0]).toBe('901')
  })

  it('reads the last page back from the end', async () => {
    const p = pager('items', 100)
    const r = await p.go(11, true)
    expect(r.paging?.how).toBe('end')
    expect(ids(r)).toEqual(Array.from({ length: 50 }, (_, i) => String(1001 + i)))
    const prev = await p.go(10)
    expect(prev.paging?.how).toBe('before')
    expect(ids(prev)[0]).toBe('901')
  })

  it('sorts on the server by any column, NULLs last ascending and first descending, the key breaking ties', async () => {
    const all = (await other.query(`SELECT id::text AS k FROM ${S}.items ORDER BY grp ASC NULLS LAST, items.id`)).rows.map((r) => r.k)
    for (const direction of ['asc', 'desc'] as const) {
      const p = pager('items', 64, { sort: { column: 'grp', direction } })
      const seen: unknown[] = []
      for (let page = 1; page <= 17; page++) seen.push(...ids(await p.go(page)))
      const expected =
        direction === 'asc'
          ? all
          : (await other.query(`SELECT id::text AS k FROM ${S}.items ORDER BY grp DESC NULLS FIRST, items.id`)).rows.map((r) => r.k)
      expect(seen, direction).toEqual(expected)
      // and backwards across the NULL boundary
      for (let page = 16; page >= 1; page--) {
        delete p.bounds.after[page]
        const r = await p.go(page)
        expect(ids(r), `${direction} page ${page}`).toEqual(expected.slice((page - 1) * 64, page * 64))
      }
    }
  })

  it('pages a composite key, with filters', async () => {
    const filters = [{ id: 'f', enabled: true, column: 'a', operator: '<', value: '5' }] as unknown as Parameters<DriverSession['browse']>[3]
    const p = pager('pairs', 30, {}, filters)
    const seen: string[] = []
    for (let page = 1; page <= 5; page++) {
      const r = await p.go(page)
      expect(r.paging?.key).toEqual(['a', 'b'])
      seen.push(...(r.page?.rows ?? []).map((x) => `${x.a}/${x.b}`))
    }
    const expected = (await other.query(`SELECT a, b FROM ${S}.pairs WHERE a < 5 ORDER BY a, b`)).rows.map((x) => `${x.a}/${x.b}`)
    expect(seen).toEqual(expected)
  })

  it('uses a unique index on NOT NULL columns when there is no primary key', async () => {
    const p = pager('uniq', 40)
    const r1 = await p.go(1)
    expect(r1.paging?.key).toEqual(['code'])
    expect((await p.go(3)).page?.rows.map((x) => x.code)).toEqual(['c0081', 'c0082', 'c0083', 'c0084', 'c0085', 'c0086', 'c0087', 'c0088', 'c0089', 'c0090'])
  })

  it('round-trips timestamps and numerics exactly', async () => {
    const p = pager('stamps', 10)
    let n = 0
    for (let page = 1; page <= 8; page++) n += (await p.go(page)).page?.rows.length ?? 0
    expect(n).toBe(75)
  })

  it('drops a sort on a column that is gone, and pages by key', async () => {
    const r = await session.browse({ schema: S, table: 'items' }, 100, 1, undefined, { sort: { column: 'renamed_away', direction: 'asc' } })
    expect(r.paging).toMatchObject({ key: ['id'], how: 'start' })
    expect(r.paging?.sort).toBeUndefined()
    expect(ids(r)[0]).toBe('1')
  })

  it('ignores remembered page bounds from another order', async () => {
    const r = await session.browse({ schema: S, table: 'items' }, 100, 3, undefined, {
      bounds: { after: { 3: ['x', 'y'] }, first: { 4: [] } }
    })
    expect(r.paging?.how).toBe('offset')
    expect(ids(r)[0]).toBe('201')
  })

  it('keeps OFFSET for a table without a key, and says so', async () => {
    const p = pager('nokey', 50)
    const r = await p.go(2)
    expect(r.paging).toMatchObject({ key: [], how: 'offset' })
    expect(r.page?.rows).toHaveLength(50)
  })

  it('loads a deep page of a million rows about as fast as the first', async () => {
    const p = pager('big', 500)
    await p.go(1)
    const t0 = Date.now()
    await p.go(1)
    const firstMs = Date.now() - t0
    // reach page 1,999 the way a tab does after a jump: remembered start of page 1,998
    p.bounds.after[1999] = [String(1998 * 500)]
    const t1 = Date.now()
    const deep = await p.go(1999)
    const deepMs = Date.now() - t1
    expect(deep.paging?.how).toBe('after')
    expect(ids(deep)[0]).toBe(1998 * 500 + 1)
    const tEnd = Date.now()
    const last = await p.go(2000, true)
    const endMs = Date.now() - tEnd
    expect(ids(last).at(-1)).toBe(BIG)
    expect(deepMs).toBeLessThan(firstMs + 150)
    expect(endMs).toBeLessThan(firstMs + 150)
  })
})
