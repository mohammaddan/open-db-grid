// Query plans: text and JSON parse to the same tree, time per step (loops and
// parallel workers), shares, hotspots, and the Text view of a JSON plan.

import { describe, expect, it } from 'vitest'
import { formatPlanText, parsePlan, parsePlanJson, parsePlanText, planFromResultRows, type PlanNode } from '@shared/plan/plan'

const PARALLEL = `Finalize Aggregate  (cost=8425.45..8425.47 rows=1 width=8) (actual time=13.196..14.891 rows=1 loops=1)
  Buffers: shared hit=4802 read=480
  ->  Gather  (cost=8425.44..8425.45 rows=2 width=8) (actual time=13.131..14.888 rows=3 loops=1)
        Workers Planned: 2
        Workers Launched: 2
        Buffers: shared hit=4802 read=480
        ->  Partial Aggregate  (cost=8425.44..8425.45 rows=1 width=8) (actual time=11.088..11.089 rows=1 loops=3)
              Buffers: shared hit=4802 read=480
              ->  Parallel Hash Join  (cost=4138.27..8422.28 rows=1262 width=0) (actual time=4.764..11.074 rows=383 loops=3)
                    Hash Cond: (b.id = a.id)
                    Buffers: shared hit=4802 read=480
                    ->  Parallel Seq Scan on plan_par b  (cost=0.00..3810.00 rows=125000 width=4) (actual time=0.002..2.911 rows=100000 loops=3)
                          Buffers: shared hit=2560
                    ->  Parallel Hash  (cost=4122.50..4122.50 rows=1262 width=4) (actual time=4.462..4.462 rows=383 loops=3)
                          Buckets: 4096  Batches: 1  Memory Usage: 128kB
                          Buffers: shared hit=2080 read=480
                          ->  Parallel Seq Scan on plan_par a  (cost=0.00..4122.50 rows=1262 width=4) (actual time=0.021..4.404 rows=383 loops=3)
                                Filter: (v ~~ 'ab%'::text)
                                Rows Removed by Filter: 99617
                                Buffers: shared hit=2080 read=480
Planning:
  Buffers: shared hit=64
Planning Time: 0.196 ms
Execution Time: 14.928 ms`

const SORT_DISK = `Sort  (cost=5715.12..5745.42 rows=12121 width=37) (actual time=16.087..17.782 rows=12409 loops=1)
  Sort Key: v
  Sort Method: external merge  Disk: 624kB
  Buffers: local read=1728, temp read=151 written=169
  ->  Seq Scan on t  (cost=0.00..4228.00 rows=12121 width=37) (actual time=0.008..8.819 rows=12409 loops=1)
        Filter: (v ~~ 'a%'::text)
        Rows Removed by Filter: 187591
        Buffers: local read=1728
Planning Time: 0.091 ms
Execution Time: 18.073 ms`

const SUBPLANS = `Gather  (cost=4122.66..8354.58 rows=10 width=37)
  Workers Planned: 2
  Params Evaluated: $0
  InitPlan 1 (returns $0)
    ->  Result  (cost=0.00..0.01 rows=1 width=4)
  ->  Parallel Hash Semi Join  (cost=4122.65..8354.57 rows=4 width=37)
        Hash Cond: (plan_par.id = plan_par_1.id)
        ->  Parallel Seq Scan on plan_par  (cost=0.00..4122.50 rows=41667 width=37)
              Filter: (id > $0)
        ->  Parallel Hash  (cost=4122.50..4122.50 rows=12 width=4)
              ->  Parallel Seq Scan on plan_par plan_par_1  (cost=0.00..4122.50 rows=12 width=4)
                    Filter: (id < 5)`

const find = (n: PlanNode, pred: (n: PlanNode) => boolean): PlanNode | undefined => {
  if (pred(n)) return n
  for (const c of n.children) {
    const hit = find(c, pred)
    if (hit) return hit
  }
  return undefined
}
const close = (a: number | undefined, b: number): void => expect(a).toBeCloseTo(b, 2)

describe('text plans', () => {
  it('builds the tree with relations, aliases, details and footer times', () => {
    const doc = parsePlanText(PARALLEL)
    expect(doc.analyzed).toBe(true)
    expect(doc.nodeCount).toBe(7)
    expect(doc.planningMs).toBe(0.196)
    expect(doc.executionMs).toBe(14.928)
    const scanA = find(doc.root, (n) => n.alias === 'a')!
    expect(scanA).toMatchObject({ nodeType: 'Parallel Seq Scan', relation: 'plan_par', rowsRemoved: 99617, actualRows: 383, loops: 3 })
    expect(scanA.details).toContainEqual(['Filter', "(v ~~ 'ab%'::text)"])
    // the "Planning:" block's buffers are not details of any node
    expect(doc.root.details).toEqual([['Buffers', 'shared hit=4802 read=480']])
  })

  it('counts parallel workers once: per-process averages are not multiplied by loops', () => {
    const doc = parsePlanText(PARALLEL)
    const gather = find(doc.root, (n) => n.nodeType === 'Gather')!
    const partial = find(doc.root, (n) => n.nodeType === 'Partial Aggregate')!
    const join = find(doc.root, (n) => n.nodeType === 'Parallel Hash Join')!
    close(partial.inclusiveMs, 11.089)
    close(gather.exclusiveMs, 14.888 - 11.089)
    close(join.exclusiveMs, 11.074 - 2.911 - 4.462)
    // shares add up to the whole
    let sum = 0
    const add = (n: PlanNode): void => {
      sum += n.share
      n.children.forEach(add)
    }
    add(doc.root)
    expect(sum).toBeCloseTo(1, 5)
    close(doc.total, 14.891)
  })

  it('flags a sort that spills to disk and a scan whose filter discards most rows', () => {
    const doc = parsePlanText(SORT_DISK)
    expect(doc.root.spill).toBe('external merge  Disk: 624kB')
    expect(doc.root.hotspots.map((h) => h.kind)).toEqual(['slow', 'disk'])
    const scan = doc.root.children[0]
    expect(scan.hotspots.map((h) => h.kind)).toEqual(['slow', 'seqscan'])
    expect(scan.hotspots[1].text).toMatch(/Reads 200,000 rows and the filter discards 94%/)
  })

  it('attaches InitPlan names to the next child; costs drive shares when not analyzed', () => {
    const doc = parsePlanText(SUBPLANS)
    expect(doc.analyzed).toBe(false)
    expect(doc.root.children.map((c) => [c.subplan, c.title])).toEqual([
      ['InitPlan 1 (returns $0)', 'Result'],
      [undefined, 'Parallel Hash Semi Join']
    ])
    expect(doc.root.details).toEqual([
      ['Workers Planned', '2'],
      ['Params Evaluated', '$0']
    ])
    const inner = find(doc.root, (n) => n.alias === 'plan_par_1')!
    expect(inner.exclusiveCost).toBe(4122.5)
    expect(doc.root.hotspots).toEqual([])
  })

  it('reads psql output with header, dashes, "+" continuations and row count', () => {
    const pasted =
      '                QUERY PLAN\n------------------------------------------\n Seq Scan on t  (cost=0.00..1.10 rows=10 width=4) +\n   Filter: (id > 1)                              +\n(2 rows)\n'
    const doc = parsePlan(pasted)
    expect(doc.root).toMatchObject({ nodeType: 'Seq Scan', relation: 't', planRows: 10 })
    expect(doc.root.details).toEqual([['Filter', '(id > 1)']])
  })

  it('handles never executed, index scans and estimate hotspots', () => {
    const doc = parsePlanText(`Nested Loop  (cost=0.29..50.00 rows=5 width=8) (actual time=0.02..90.0 rows=4000 loops=1)
  ->  Seq Scan on a  (cost=0.00..20.00 rows=5 width=4) (actual time=0.01..1.0 rows=4000 loops=1)
  ->  Index Scan using b_pkey on b bb  (cost=0.29..6.00 rows=1 width=4) (actual time=0.02..0.02 rows=1 loops=4000)
        Index Cond: (id = a.id)
  ->  Seq Scan on c  (cost=0.00..1.00 rows=1 width=4) (never executed)`)
    const idx = find(doc.root, (n) => n.index === 'b_pkey')!
    expect(idx).toMatchObject({ nodeType: 'Index Scan', relation: 'b', alias: 'bb', loops: 4000 })
    close(idx.inclusiveMs, 80)
    expect(find(doc.root, (n) => n.relation === 'c')!.neverExecuted).toBe(true)
    expect(doc.root.hotspots.map((h) => h.kind)).toEqual(['estimate', 'loops'])
    expect(doc.root.hotspots[0].text).toMatch(/Estimated 5 rows, got 4,000 \(underestimated 800×\)/)
  })

  it('counts a materialized CTE once: inside the scans that read it, not under its parent', () => {
    const doc = parsePlanText(`Aggregate  (actual time=0.000..260.000 rows=1 loops=1)
  CTE c
    ->  Function Scan on generate_series g  (actual time=10.000..100.000 rows=200000 loops=1)
  ->  Hash Join  (actual time=150.000..250.000 rows=200000 loops=1)
        Hash Cond: (a.g = b.g)
        ->  CTE Scan on c a  (actual time=10.000..140.000 rows=200000 loops=1)
        ->  Hash  (actual time=100.000..100.000 rows=200000 loops=1)
              ->  CTE Scan on c b  (actual time=0.000..60.000 rows=200000 loops=1)
Execution Time: 260.500 ms`)
    const own = (pred: (n: PlanNode) => boolean): number | undefined => find(doc.root, pred)!.exclusiveMs
    close(own((n) => n.nodeType === 'Aggregate'), 10)
    close(own((n) => n.subplan === 'CTE c'), 100)
    close(own((n) => n.alias === 'a'), 40)
    close(own((n) => n.alias === 'b'), 60)
    close(own((n) => n.nodeType === 'Hash Join'), 10)
    // the steps add up to the measured time
    close(doc.total, 260)
  })

  it('rejects text that is not a plan', () => {
    expect(() => parsePlan('hello world')).toThrow(/does not look like/)
    expect(planFromResultRows(['hello'])).toBeNull()
  })
})

describe('JSON plans', () => {
  const json = [
    {
      Plan: {
        'Node Type': 'Aggregate', Strategy: 'Hashed', 'Partial Mode': 'Simple', 'Parallel Aware': false,
        'Startup Cost': 10, 'Total Cost': 20, 'Plan Rows': 5, 'Plan Width': 8,
        'Actual Startup Time': 3, 'Actual Total Time': 4, 'Actual Rows': 5, 'Actual Loops': 1,
        'Group Key': ['a.x'], 'Shared Hit Blocks': 7, 'Shared Read Blocks': 0, 'Temp Written Blocks': 0,
        Plans: [
          {
            'Node Type': 'Hash Join', 'Join Type': 'Left', 'Parent Relationship': 'Outer', 'Parallel Aware': false,
            'Startup Cost': 1, 'Total Cost': 9, 'Plan Rows': 50, 'Plan Width': 8,
            'Actual Startup Time': 0.5, 'Actual Total Time': 3, 'Actual Rows': 60, 'Actual Loops': 1,
            'Hash Cond': '(a.id = b.id)',
            Plans: [
              { 'Node Type': 'Seq Scan', 'Relation Name': 'a', Alias: 'a', 'Parallel Aware': false, 'Startup Cost': 0, 'Total Cost': 4, 'Plan Rows': 50, 'Plan Width': 8, 'Actual Startup Time': 0, 'Actual Total Time': 1, 'Actual Rows': 50, 'Actual Loops': 1 },
              { 'Node Type': 'Hash', 'Parallel Aware': false, 'Startup Cost': 2, 'Total Cost': 2, 'Plan Rows': 10, 'Plan Width': 4, 'Actual Startup Time': 1.5, 'Actual Total Time': 1.5, 'Actual Rows': 10, 'Actual Loops': 1, 'Hash Batches': 4, 'Original Hash Batches': 1, 'Temp Written Blocks': 12,
                Plans: [{ 'Node Type': 'Seq Scan', 'Subplan Name': 'CTE b', 'Relation Name': 'b', Alias: 'b', 'Parallel Aware': true, 'Startup Cost': 0, 'Total Cost': 2, 'Plan Rows': 10, 'Plan Width': 4, 'Actual Startup Time': 0, 'Actual Total Time': 1, 'Actual Rows': 10, 'Actual Loops': 1 }] }
            ]
          }
        ]
      },
      'Planning Time': 0.2,
      'Execution Time': 4.1,
      Triggers: [{ 'Trigger Name': 'audit', Time: 0.3, Calls: 5 }]
    }
  ]

  it('names nodes like the text format and keeps details', () => {
    const doc = parsePlanJson(JSON.stringify(json))
    expect(doc.root.title).toBe('HashAggregate')
    expect(doc.root.children[0].title).toBe('Hash Left Join')
    const b = find(doc.root, (n) => n.relation === 'b')!
    expect(b).toMatchObject({ title: 'Parallel Seq Scan', subplan: 'CTE b' })
    expect(doc.root.details).toEqual([
      ['Group Key', 'a.x'],
      ['Buffers', 'shared hit=7']
    ])
    expect(doc.footer).toEqual([['Trigger audit', 'time=0.3 calls=5']])
    expect(find(doc.root, (n) => n.nodeType === 'Hash')!.hotspots.map((h) => h.kind)).toContain('disk')
  })

  it('parses from a result cell and renders a text view', () => {
    const doc = planFromResultRows([JSON.stringify(json)])!
    const text = formatPlanText(doc)
    expect(text[0]).toBe('HashAggregate  (cost=10.00..20.00 rows=5 width=8) (actual time=3.000..4.000 rows=5 loops=1)')
    expect(text).toContain('  ->  Hash Left Join  (cost=1.00..9.00 rows=50 width=8) (actual time=0.500..3.000 rows=60 loops=1)')
    expect(text).toContain('        Hash Cond: (a.id = b.id)')
    expect(text.at(-1)).toBe('Execution Time: 4.100 ms')
    // the rendered text parses back to the same shape
    const again = parsePlanText(text.join('\n'))
    expect(again.nodeCount).toBe(doc.nodeCount)
    expect(find(again.root, (n) => n.relation === 'b')!.subplan).toBe('CTE b')
  })
})
