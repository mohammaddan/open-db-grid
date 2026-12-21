// Query plans: MySQL's tree (EXPLAIN FORMAT=TREE / EXPLAIN ANALYZE) → the
// same PlanDoc model PostgreSQL plans use, so one plan view shows both.
//
//   -> Filter: (t.a = 1)  (cost=106 rows=105) (actual time=0.27..0.51 rows=21 loops=1)
//       -> Table scan on t  (cost=106 rows=1050) (actual time=0.01..0.21 rows=1050 loops=1)
//
// "actual time=first..all" is per loop in ms, as in PostgreSQL. Pure.

import { finishPlan, fmtCount, type PlanDoc, type PlanNode } from './plan'

const N = String.raw`\d+(?:\.\d+)?(?:e[+-]?\d+)?`
const ACTUAL = new RegExp(String.raw`\s*\((?:actual time=(${N})\.\.(${N}) rows=(${N}) loops=(\d+)|(never executed))\)$`)
const COST = new RegExp(String.raw`\s*\((?:cost=(${N})(?:\.\.(${N}))? )?rows=(${N})\)$`)

/** a MySQL tree plan: its first line starts with "->" */
export function looksLikeMysqlTree(text: string): boolean {
  const first = text.split(/\r?\n/).find((l) => l.trim() !== '')
  return first !== undefined && /^\s*->\s/.test(first)
}

function headParts(head: string): Pick<PlanNode, 'title' | 'nodeType' | 'relation' | 'index'> & { detail?: [string, string] } {
  // Table scan on t / Covering index scan on c using idx / Single-row index lookup on i using PRIMARY (id=c.item_id)
  let m = /^(.*?\b(?:scan|lookup|records))\s+on\s+(\S+)(?:\s+using\s+(\S+))?(?:\s+(.+))?$/i.exec(head)
  if (m) {
    return {
      title: m[1],
      nodeType: m[1],
      relation: m[2],
      index: m[3],
      detail: m[4] ? [/^over\b/.test(m[4]) ? 'Range' : 'Condition', m[4].replace(/^over\s+/, '')] : undefined
    }
  }
  // Insert into t / Update t / Delete from t
  m = /^(Insert into|Update|Delete from|Delete)\s+(\S+)$/i.exec(head)
  if (m) return { title: m[1], nodeType: m[1], relation: m[2] }
  // Filter: (cond) / Sort: a, b / Limit: 5 row(s) / Group aggregate: count(0): the title says it all
  m = /^([A-Za-z][\w -]*?):\s+(.+)$/.exec(head)
  if (m) return { title: head, nodeType: m[1] }
  // Inner hash join (b.x = a.x)
  m = /^(.*?\bjoin)\s+(\(.+\))$/i.exec(head)
  if (m) return { title: m[1], nodeType: m[1], detail: ['Condition', m[2]] }
  return { title: head, nodeType: head }
}

function treeNode(raw: string, id: number): PlanNode {
  let head = raw.replace(/^->\s*/, '').trim()
  const num = (v: string | undefined): number | undefined => (v === undefined ? undefined : Number(v))
  const node: PlanNode = {
    id,
    title: head,
    nodeType: head,
    neverExecuted: false,
    details: [],
    children: [],
    share: 0,
    hotspots: []
  }
  const a = ACTUAL.exec(head)
  if (a) {
    head = head.slice(0, a.index)
    if (a[5]) {
      node.neverExecuted = true
      node.loops = 0
    } else {
      node.actualStartup = num(a[1])
      node.actualTotal = num(a[2])
      node.actualRows = num(a[3])
      node.loops = num(a[4])
    }
  }
  const c = COST.exec(head)
  if (c) {
    head = head.slice(0, c.index)
    if (c[2] !== undefined) {
      node.startupCost = num(c[1])
      node.totalCost = num(c[2])
    } else {
      node.totalCost = num(c[1])
    }
    node.planRows = num(c[3])
  }
  const { detail, ...parts } = headParts(head.trim())
  Object.assign(node, parts)
  if (detail) node.details.push(detail)
  return node
}

const walk = (n: PlanNode, fn: (n: PlanNode, parent: PlanNode | null) => void, parent: PlanNode | null = null): void => {
  fn(n, parent)
  for (const c of n.children) walk(c, fn, n)
}

export function parseMysqlTree(text: string): PlanDoc {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/, ''))
    .filter((l) => l.trim() !== '')
  let id = 0
  let root: PlanNode | null = null
  const stack: Array<{ indent: number; node: PlanNode }> = []
  for (const raw of lines) {
    const indent = raw.length - raw.trimStart().length
    const line = raw.trim()
    if (!line.startsWith('->')) {
      // a detail under the node above (the classic-EXPLAIN tree has these)
      const owner = stack[stack.length - 1]?.node
      if (owner) {
        const i = line.indexOf(': ')
        owner.details.push(i > 0 ? [line.slice(0, i), line.slice(i + 2)] : [line, ''])
      }
      continue
    }
    const node = treeNode(line, id++)
    if (!root) {
      root = node
      stack.push({ indent, node })
      continue
    }
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop()
    stack[stack.length - 1].node.children.push(node)
    stack.push({ indent, node })
  }
  if (!root) throw new Error('The plan is empty.')

  const doc = finishPlan(root, undefined, undefined, [])
  if (doc.analyzed && root.inclusiveMs !== undefined) doc.executionMs = root.inclusiveMs

  // MySQL prints no "Rows Removed by Filter", and its scan passes on every
  // row it reads: a filter right over a table scan removed the difference
  if (doc.analyzed) {
    walk(root, (n) => {
      const scan = n.children[0]
      if (n.nodeType !== 'Filter' || n.children.length !== 1 || !/^Table scan$/i.test(scan.nodeType)) return
      if (n.neverExecuted || n.actualRows === undefined || scan.actualRows === undefined) return
      const loops = scan.loops ?? 1
      const read = scan.actualRows * loops
      const removed = Math.max(0, read - n.actualRows * (n.loops ?? 1))
      scan.rowsRemoved = Math.max(0, scan.actualRows - n.actualRows)
      if (read >= 10_000 && removed / read >= 0.9) {
        scan.hotspots.push({
          kind: 'seqscan',
          text: `Reads ${fmtCount(read)} rows and the filter discards ${removed < read ? Math.min(99, Math.round((removed / read) * 100)) : 100}%. An index on the filtered columns may help.`
        })
      }
    })
  }

  walk(root, (n) => {
    // the shared wording names PostgreSQL's command
    for (const h of n.hotspots) {
      if (h.kind === 'estimate') h.text = h.text.replace('Try ANALYZE on the table.', 'Try ANALYZE TABLE on it.')
    }
    const extra = n.details.find(([k]) => k === 'Extra')?.[1] ?? ''
    // a sort MySQL can't read in index order (filesort), over many rows
    const input = n.children[0]
    const sorted = input ? (doc.analyzed && input.actualRows !== undefined ? input.actualRows * (input.loops ?? 1) : input.planRows) : undefined
    if ((n.nodeType === 'Sort' && (sorted ?? 0) >= 10_000) || /\bUsing filesort\b/.test(extra)) {
      n.hotspots.push({
        kind: 'sort',
        text: `${sorted !== undefined ? `Sorts ${doc.analyzed ? '' : '≈'}${fmtCount(sorted)} rows` : 'Sorts the rows'} (filesort). An index in the ORDER BY order lets MySQL read them sorted.`
      })
    }
    // GROUP BY / DISTINCT / UNION through a temporary table
    if (/temporary table/i.test(n.title) || /\bUsing temporary\b/.test(extra)) {
      n.hotspots.push({
        kind: 'temp',
        text: 'Builds a temporary table (GROUP BY, DISTINCT or UNION). An index on the grouped columns can let MySQL skip it.'
      })
    }
  })

  // without actual rows: a filtered full scan of a big table is still worth a mark
  if (!doc.analyzed) {
    walk(root, (n, parent) => {
      if (/^Table scan$/i.test(n.nodeType) && parent?.nodeType === 'Filter' && (n.planRows ?? 0) >= 10_000) {
        n.hotspots.push({
          kind: 'seqscan',
          text: `Reads all ≈${fmtCount(n.planRows ?? 0)} rows of ${n.relation ?? 'the table'} and filters them. An index on the filtered columns may help.`
        })
      }
    })
  }
  return doc
}

const ACCESS: Record<string, string> = {
  ALL: 'Table scan',
  index: 'Index scan',
  range: 'Index range scan',
  ref: 'Index lookup',
  ref_or_null: 'Index lookup',
  eq_ref: 'Single-row index lookup',
  const: 'Constant row',
  system: 'Constant row',
  index_merge: 'Index merge',
  fulltext: 'Full-text index lookup'
}

/**
 * Classic EXPLAIN rows (a single-table UPDATE or DELETE, which the tree
 * format can't show) as a small tree in the same text form.
 */
export function classicExplainToTree(keyword: string, rows: Record<string, unknown>[]): string {
  const verb = keyword.toUpperCase() === 'DELETE' ? 'Delete from' : keyword.toUpperCase() === 'UPDATE' ? 'Update' : keyword
  const first = rows.find((r) => r.table)
  const out = [`-> ${verb}${first ? ` ${String(first.table)}` : ''}`]
  for (const r of rows) {
    const type = String(r.type ?? '')
    const access = ACCESS[type] ?? (type ? `Access (${type})` : 'Access')
    const table = r.table ? ` on ${String(r.table)}` : ''
    const key = r.key ? ` using ${String(r.key)}` : ''
    const est = r.rows !== null && r.rows !== undefined ? `  (rows=${Number(r.rows)})` : ''
    out.push(`    -> ${access}${table}${key}${est}`)
    if (r.filtered !== null && r.filtered !== undefined && Number(r.filtered) < 100) {
      out.push(`        Filtered: ${Number(r.filtered)}%`)
    }
    if (r.Extra) out.push(`        Extra: ${String(r.Extra)}`)
  }
  return out.join('\n')
}
