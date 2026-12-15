// Integration: real PostgreSQL plans through the Explain path (JSON) and typed
// EXPLAIN (text and JSON) give the same tree, parallel timing is counted
// once, and spills and full scans are flagged.

import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { pgAvailable, seedDatabase, connectSession } from './helpers'
import type { DriverSession } from '@main/database/DatabaseDriver'
import { parsePlanJson, planFromResultRows, type PlanDoc, type PlanNode } from '@shared/plan/plan'

const hasPg = await pgAvailable()
let session: DriverSession

beforeAll(async () => {
  if (!hasPg) return
  await seedDatabase()
  session = await connectSession()
  await session.execute('DROP TABLE IF EXISTS plan_big')
  await session.execute(`CREATE TABLE plan_big AS SELECT g AS id, md5(g::text) AS v, g % 100 AS grp FROM generate_series(1, 300000) g`)
  await session.execute('ANALYZE plan_big')
})

afterAll(async () => {
  await session?.execute('DROP TABLE IF EXISTS plan_big').catch(() => undefined)
  await session?.dispose()
})

const nodes = (doc: PlanDoc): PlanNode[] => {
  const out: PlanNode[] = []
  const visit = (n: PlanNode): void => {
    out.push(n)
    n.children.forEach(visit)
  }
  visit(doc.root)
  return out
}

const lines = (rows: Array<Record<string, unknown>> | undefined): string[] =>
  (rows ?? []).map((r) => {
    const v = r['QUERY PLAN']
    return typeof v === 'string' ? v : JSON.stringify(v)
  })

/** the steps' own times add up to the measured time of the whole plan */
const addsUp = (doc: PlanDoc): void => {
  const root = doc.root.inclusiveMs!
  expect(Math.abs(doc.total - root)).toBeLessThanOrEqual(root * 0.01 + 0.05)
}

/** runs statements on one connection: SET LOCAL needs the transaction's client */
async function inTxn<T>(fn: () => Promise<T>): Promise<T> {
  await session.begin()
  try {
    return await fn()
  } finally {
    await session.rollback()
  }
}

describe.skipIf(!hasPg)('query plans', () => {
  const JOIN_SQL = `WITH totals AS MATERIALIZED (SELECT user_id, sum(amount) s FROM order_items GROUP BY user_id)
    SELECT u.*, t.s FROM users u JOIN totals t ON t.user_id = u.id
    WHERE u.id IN (SELECT user_id FROM order_items WHERE amount > 1) ORDER BY t.s DESC`

  it('Explain Analyze returns JSON whose tree matches typed text EXPLAIN', async () => {
    const res = await session.explain(JOIN_SQL, true)
    expect(res.analyzed).toBe(true)
    const doc = parsePlanJson(res.json!)
    expect(doc.analyzed).toBe(true)
    expect(doc.executionMs).toBeGreaterThan(0)
    expect(res.rows[0]).toMatch(/\(actual time=/)
    expect(nodes(doc).some((n) => n.subplan === 'CTE totals')).toBe(true)
    // shares cover the whole time
    expect(nodes(doc).reduce((s, n) => s + n.share, 0)).toBeCloseTo(1, 5)
    addsUp(doc)

    const typed = await session.execute(`EXPLAIN (ANALYZE, BUFFERS) ${JOIN_SQL}`)
    const fromText = planFromResultRows(lines(typed.page?.rows))!
    expect(fromText).not.toBeNull()
    expect(nodes(fromText).map((n) => n.title)).toEqual(nodes(doc).map((n) => n.title))
    expect(nodes(fromText).map((n) => n.relation ?? null)).toEqual(nodes(doc).map((n) => n.relation ?? null))
    expect(nodes(fromText).map((n) => n.subplan ?? null)).toEqual(nodes(doc).map((n) => n.subplan ?? null))
    addsUp(fromText)
  })

  it('a CTE read twice is counted once', async () => {
    const res = await session.explain(
      `WITH c AS MATERIALIZED (SELECT g, md5(g::text) v FROM generate_series(1, 200000) g) SELECT count(*) FROM c a JOIN c b USING (g)`,
      true
    )
    addsUp(parsePlanJson(res.json!))
  })

  it('typed EXPLAIN (FORMAT JSON) parses from the result cell', async () => {
    const typed = await session.execute(`EXPLAIN (FORMAT JSON) ${JOIN_SQL}`)
    const doc = planFromResultRows(lines(typed.page?.rows))!
    expect(doc.analyzed).toBe(false)
    expect(doc.root.totalCost).toBeGreaterThan(0)
  })

  it('parallel plans count workers once', async () => {
    const doc = await inTxn(async () => {
      for (const s of ['parallel_setup_cost = 0', 'parallel_tuple_cost = 0', 'min_parallel_table_scan_size = 0', 'max_parallel_workers_per_gather = 2']) {
        await session.execute(`SET LOCAL ${s}`)
      }
      const res = await session.explain(`SELECT count(*) FROM plan_big a JOIN plan_big b USING (id) WHERE a.v LIKE 'ab%'`, true)
      return parsePlanJson(res.json!)
    })
    const gather = nodes(doc).find((n) => n.nodeType.startsWith('Gather'))
    expect(gather).toBeDefined()
    expect(gather!.workersLaunched).toBeGreaterThan(0)
    const below = nodes({ ...doc, root: gather! })
    // no step under the Gather can take longer than the Gather itself
    for (const n of below) expect(n.inclusiveMs!).toBeLessThanOrEqual(gather!.inclusiveMs! + 0.5)
    expect(doc.total).toBeLessThanOrEqual((doc.executionMs ?? 0) + 1)
    addsUp(doc)
  })

  it('flags sorts that spill to disk and scans whose filter discards most rows', async () => {
    const doc = await inTxn(async () => {
      await session.execute(`SET LOCAL work_mem = '64kB'`)
      await session.execute('SET LOCAL max_parallel_workers_per_gather = 0')
      const res = await session.explain(`SELECT * FROM plan_big WHERE grp = 7 OR v LIKE 'a%' ORDER BY v`, true)
      return parsePlanJson(res.json!)
    })
    const sort = nodes(doc).find((n) => n.nodeType === 'Sort')!
    expect(sort.spill).toMatch(/Disk: \d+kB/)
    expect(sort.hotspots.map((h) => h.kind)).toContain('disk')
    const scan = nodes(doc).find((n) => n.nodeType === 'Seq Scan')!
    expect(scan.hotspots.map((h) => h.kind)).toContain('seqscan')
  })

  it('Explain Analyze of an UPDATE changes nothing', async () => {
    const before = await session.execute('SELECT sum(amount)::text s FROM order_items')
    const res = await session.explain('UPDATE order_items SET amount = amount + 1', true)
    expect(parsePlanJson(res.json!).root.title).toBe('Update')
    const after = await session.execute('SELECT sum(amount)::text s FROM order_items')
    expect(after.page?.rows[0].s).toBe(before.page?.rows[0].s)
  })
})
