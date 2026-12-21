import { describe, expect, it } from 'vitest'
import { formatPlanText, parsePlan, planFromResultRows } from '@shared/plan/plan'
import { classicExplainToTree, looksLikeMysqlTree, parseMysqlTree } from '@shared/plan/mysqlPlan'
import { insertFileIntoTable, literalFor } from '../../src/main/database/mysqlImport'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// real MySQL 8.4 output
const FILTER_SCAN = `-> Filter: (my_items.label = 'L5')  (cost=106 rows=105) (actual time=0.278..0.515 rows=21 loops=1)
    -> Table scan on my_items  (cost=106 rows=1050) (actual time=0.0105..0.217 rows=1050 loops=1)`

const JOIN = `-> Limit: 5 row(s)  (actual time=0.219..0.219 rows=0 loops=1)
    -> Sort: i.label, limit input to 5 row(s) per chunk  (actual time=0.218..0.218 rows=0 loops=1)
        -> Stream results  (cost=1.15 rows=1.19) (actual time=0.215..0.215 rows=0 loops=1)
            -> Nested loop inner join  (cost=1.15 rows=1.19) (actual time=0.215..0.215 rows=0 loops=1)
                -> Covering index scan on c using my_child_item  (cost=0.45 rows=2) (actual time=0.00631..0.00749 rows=2 loops=1)
                -> Filter: (i.grp > 3)  (cost=0.28 rows=0.594) (actual time=0.101..0.101 rows=0 loops=2)
                    -> Single-row index lookup on i using PRIMARY (id=c.item_id)  (cost=0.28 rows=1) (actual time=0.00243..0.00246 rows=1 loops=2)`

const HASH = `-> Inner hash join (b.label = a.label)  (cost=5157 rows=5145) (actual time=0.0405..0.392 rows=1029 loops=1)
    -> Table scan on b  (cost=0.247 rows=1050) (actual time=0.00252..0.225 rows=1050 loops=1)
    -> Hash
        -> Filter: (a.id < 50)  (cost=10.1 rows=49) (actual time=0.00842..0.0218 rows=49 loops=1)
            -> Index range scan on a using PRIMARY over (id < 50)  (cost=10.1 rows=49) (actual time=0.00657..0.0184 rows=49 loops=1)`

const CTE = `-> Table scan on s  (cost=4.19..5.45 rows=2) (actual time=0.00854..0.00883 rows=5 loops=1)
    -> Materialize recursive CTE s  (cost=2.93..2.93 rows=2) (actual time=0.00826..0.00826 rows=5 loops=1)
        -> Rows fetched before execution  (cost=0..0 rows=1) (actual time=70e-6..93e-6 rows=1 loops=1)
        -> Repeat until convergence
            -> Filter: (s.i < 5)  (cost=2.73 rows=1) (actual time=0.0014..0.00164 rows=2 loops=2)
                -> Scan new records on s  (cost=2.73 rows=2) (actual time=447e-6..514e-6 rows=2.5 loops=2)`

const titles = (text: string): string[] => {
  const out: string[] = []
  const walk = (n: ReturnType<typeof parseMysqlTree>['root'], d: number): void => {
    out.push(`${'  '.repeat(d)}${n.title}${n.relation ? ` on ${n.relation}` : ''}${n.index ? ` using ${n.index}` : ''}`)
    n.children.forEach((c) => walk(c, d + 1))
  }
  walk(parseMysqlTree(text).root, 0)
  return out
}

describe('MySQL tree plans', () => {
  it('are recognised by their arrow, PostgreSQL text plans are not', () => {
    expect(looksLikeMysqlTree(FILTER_SCAN)).toBe(true)
    expect(looksLikeMysqlTree('Seq Scan on t  (cost=0.00..1.00 rows=1 width=4)')).toBe(false)
    expect(parsePlan(FILTER_SCAN).root.nodeType).toBe('Filter')
  })

  it('reads costs, estimates and actual times', () => {
    const doc = parseMysqlTree(FILTER_SCAN)
    expect(doc.analyzed).toBe(true)
    const scan = doc.root.children[0]
    expect(scan).toMatchObject({
      title: 'Table scan',
      relation: 'my_items',
      totalCost: 106,
      planRows: 1050,
      actualStartup: 0.0105,
      actualTotal: 0.217,
      actualRows: 1050,
      loops: 1
    })
    expect(doc.root).toMatchObject({ nodeType: 'Filter', title: "Filter: (my_items.label = 'L5')", details: [] })
    expect(doc.executionMs).toBeCloseTo(0.515)
  })

  it('builds the tree from the indentation', () => {
    expect(titles(JOIN)).toEqual([
      'Limit: 5 row(s)',
      '  Sort: i.label, limit input to 5 row(s) per chunk',
      '    Stream results',
      '      Nested loop inner join',
      '        Covering index scan on c using my_child_item',
      '        Filter: (i.grp > 3)',
      '          Single-row index lookup on i using PRIMARY'
    ])
    const lookup = parseMysqlTree(JOIN).root.children[0].children[0].children[0].children[1].children[0]
    expect(lookup.details).toEqual([['Condition', '(id=c.item_id)']])
    expect(lookup.loops).toBe(2)
  })

  it('reads joins, ranges, cost ranges and e-notation', () => {
    const hash = parseMysqlTree(HASH)
    expect(hash.root).toMatchObject({ title: 'Inner hash join', details: [['Condition', '(b.label = a.label)']] })
    const range = hash.root.children[1].children[0].children[0]
    expect(range).toMatchObject({ title: 'Index range scan', relation: 'a', index: 'PRIMARY', details: [['Range', '(id < 50)']] })

    const cte = parseMysqlTree(CTE)
    expect(cte.root).toMatchObject({ startupCost: 4.19, totalCost: 5.45 })
    const fetched = cte.root.children[0].children[0]
    expect(fetched.actualStartup).toBeCloseTo(70e-6)
    expect(fetched.actualTotal).toBeCloseTo(93e-6)
    expect(cte.root.children[0].children[1].children[0].children[0]).toMatchObject({ title: 'Scan new records', relation: 's', actualRows: 2.5 })
  })

  it('gives a step printed without times what its children took', () => {
    const doc = parseMysqlTree(HASH)
    const hashNode = doc.root.children[1]
    expect(hashNode.actualTotal).toBeUndefined()
    expect(hashNode.inclusiveMs).toBeCloseTo(0.0218)
    // the join's own time leaves out the build side under Hash
    expect(doc.root.exclusiveMs).toBeCloseTo(0.392 - 0.225 - 0.0218)
  })

  it('shares cost over steps without a cost of their own (not analyzed)', () => {
    const doc = parseMysqlTree(`-> Sort: t.a
    -> Filter: (t.b = 1)  (cost=100 rows=10)
        -> Table scan on t  (cost=90 rows=20000)`)
    expect(doc.analyzed).toBe(false)
    const sum = (n: typeof doc.root): number => (n.exclusiveCost ?? 0) + n.children.reduce((s, c) => s + sum(c), 0)
    expect(sum(doc.root)).toBeCloseTo(100)
    const scan = doc.root.children[0].children[0]
    expect(scan.hotspots.map((h) => h.kind)).toEqual(['seqscan'])
  })

  it('marks a filtered table scan that throws most rows away', () => {
    const doc = parseMysqlTree(`-> Filter: (t.b = 1)  (cost=2000 rows=2000) (actual time=0.5..20 rows=12 loops=1)
    -> Table scan on t  (cost=2000 rows=20000) (actual time=0.01..15 rows=20000 loops=1)`)
    const scan = doc.root.children[0]
    expect(scan.rowsRemoved).toBe(19988)
    expect(scan.hotspots.map((h) => h.kind)).toContain('seqscan')
  })

  it('shows as a plan when typed as EXPLAIN ANALYZE in the editor (one cell)', () => {
    expect(planFromResultRows([JOIN])?.nodeCount).toBe(7)
  })

  it('renders as text from the model', () => {
    const lines = formatPlanText(parseMysqlTree(FILTER_SCAN))
    expect(lines[0]).toMatch(/^Filter: \(my_items.label = 'L5'\)/)
    expect(lines[1]).toMatch(/^\s+->\s+Table scan on my_items/)
  })
})

describe('classic EXPLAIN as a tree (single-table UPDATE and DELETE)', () => {
  it('turns the access row into a step with its key, estimate and Extra', () => {
    const text = classicExplainToTree('UPDATE', [
      { id: 1, select_type: 'UPDATE', table: 'my_items', type: 'range', key: 'by_grp', rows: 624, filtered: 100, Extra: 'Using where; Using filesort' }
    ])
    expect(text).toBe(
      ['-> Update my_items', '    -> Index range scan on my_items using by_grp  (rows=624)', '        Extra: Using where; Using filesort'].join('\n')
    )
    const doc = parseMysqlTree(text)
    expect(doc.root).toMatchObject({ title: 'Update', relation: 'my_items' })
    expect(doc.root.children[0]).toMatchObject({ title: 'Index range scan', index: 'by_grp', planRows: 624 })
    expect(doc.root.children[0].details).toEqual([['Extra', 'Using where; Using filesort']])
  })

  it('names a full scan of a DELETE', () => {
    const text = classicExplainToTree('DELETE', [{ table: 't', type: 'ALL', key: null, rows: 1050, filtered: 10, Extra: 'Using where' }])
    expect(text.split('\n').slice(0, 3)).toEqual(['-> Delete from t', '    -> Table scan on t  (rows=1050)', '        Filtered: 10%'])
  })
})

describe('MySQL import values', () => {
  it('quotes text, escaping what needs it', () => {
    expect(literalFor('varchar(20)')("it's")).toBe("'it''s'")
  })
  it('turns true/false words into 1/0 for BOOLEAN', () => {
    const b = literalFor('tinyint(1)')
    expect(['true', 'F', 'yes', 'no', '1'].map(b)).toEqual(['1', '0', '1', '0', "'1'"])
  })
  it('writes BIT digits as numbers, not characters', () => {
    expect(literalFor('bit(1)')('1')).toBe('1')
    expect(literalFor('bit(8)')("b'101'")).toBe("b'101'")
  })
  it('reads 0x… as bytes for binary columns, as the grid shows them', () => {
    expect(literalFor('varbinary(16)')('0x00ff')).toBe("X'00ff'")
    expect(literalFor('varchar(16)')('0x00ff')).toBe("'0x00ff'")
    expect(literalFor('blob')('0xabc')).toBe("'0xabc'")
  })
})

describe('MySQL plan hotspots: filesort and temporary tables', () => {
  it('marks a sort over many rows, and a temporary table', () => {
    const doc = parseMysqlTree(`-> Sort: t.label  (cost=2000 rows=20000)
    -> Table scan on <temporary>  (cost=10 rows=20000)
        -> Aggregate using temporary table  (cost=5 rows=20000)
            -> Table scan on t  (cost=2000 rows=20000)`)
    expect(doc.root.hotspots.map((h) => h.kind)).toEqual(['sort'])
    expect(doc.root.hotspots[0].text).toMatch(/^Sorts ≈20,000 rows \(filesort\)/)
    const scanTemp = doc.root.children[0]
    expect(scanTemp.hotspots).toEqual([])
    expect(scanTemp.children[0].hotspots.map((h) => h.kind)).toEqual(['temp'])
  })

  it('leaves a small sort alone', () => {
    const doc = parseMysqlTree(`-> Sort: t.a  (actual time=0.1..0.1 rows=50 loops=1)
    -> Table scan on t  (cost=5 rows=50) (actual time=0.01..0.05 rows=50 loops=1)`)
    expect(doc.root.hotspots).toEqual([])
  })

  it('reads filesort and temporary from the classic EXPLAIN', () => {
    const text = classicExplainToTree('UPDATE', [{ table: 't', type: 'range', key: 'k', rows: 5, filtered: 100, Extra: 'Using where; Using temporary; Using filesort' }])
    const kinds = parseMysqlTree(text).root.children[0].hotspots.map((h) => h.kind)
    expect(kinds).toEqual(['sort', 'temp'])
  })

  it("names MySQL's command in the estimate hint", () => {
    const doc = parseMysqlTree(`-> Filter: (t.a = 1)  (cost=10 rows=1) (actual time=0.1..9 rows=5000 loops=1)
    -> Index lookup on t using k (a=1)  (cost=10 rows=1) (actual time=0.1..8 rows=5000 loops=1)`)
    const est = doc.root.hotspots.find((h) => h.kind === 'estimate')
    expect(est?.text).toMatch(/Try ANALYZE TABLE on it\.$/)
  })
})

describe('MySQL import: a deadlock ends the transaction', () => {
  it('does not retry rows one by one (each would commit)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odg-myimp-unit-'))
    const filePath = join(dir, 'f.csv')
    writeFileSync(filePath, 'n\n1\n2\n')
    const calls: string[] = []
    const err = await insertFileIntoTable(
      {
        filePath,
        totalBytes: 7,
        format: 'csv',
        csv: { delimiter: ',', header: true, emptyIsNull: true },
        schema: 'd',
        table: 't',
        sourceColumns: ['n'],
        mapping: ['n']
      },
      [{ name: 'n', dataType: 'int', nullable: true, isPk: false, position: 1, defaultValue: null, comment: null, identity: '', generated: false }] as never,
      {
        run: async (sql) => {
          calls.push(sql)
          throw Object.assign(new Error('Deadlock found when trying to get lock; try restarting transaction'), { errno: 1213 })
        },
        cancelled: () => false,
        onProgress: () => undefined,
        inTransaction: async () => false
      }
    ).catch((e) => e)
    expect(err.errno).toBe(1213)
    expect(calls).toHaveLength(1)
  })
})
