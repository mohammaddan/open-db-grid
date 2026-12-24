// Query plans: PostgreSQL EXPLAIN output (JSON or text), MySQL's tree
// (mysqlPlan.ts) and SQLite's steps (sqlitePlan.ts) → one tree model with time spent in each step itself, its
// share of the total, and hotspots. Pure: used by the renderer, main and tests.

import { looksLikeMysqlTree, parseMysqlTree } from './mysqlPlan'
import { looksLikeSqlitePlan, parseSqlitePlan } from './sqlitePlan'

export type HotspotKind = 'slow' | 'estimate' | 'seqscan' | 'disk' | 'loops' | 'sort' | 'temp' | 'autoindex'

export interface Hotspot {
  kind: HotspotKind
  text: string
}

export interface PlanNode {
  id: number
  /** as PostgreSQL prints it: "Parallel Hash Semi Join", "HashAggregate" */
  title: string
  nodeType: string
  relation?: string
  alias?: string
  index?: string
  /** "InitPlan 1 (returns $0)", "SubPlan 2", "CTE c" */
  subplan?: string
  startupCost?: number
  totalCost?: number
  planRows?: number
  planWidth?: number
  /** per loop, ms */
  actualStartup?: number
  actualTotal?: number
  /** per loop */
  actualRows?: number
  loops?: number
  neverExecuted: boolean
  workersPlanned?: number
  workersLaunched?: number
  rowsRemoved?: number
  /** sort/hash went to disk: "external merge  Disk: 624kB", "Batches: 4" */
  spill?: string
  /** label/value lines shown in the details */
  details: Array<[string, string]>
  children: PlanNode[]
  // computed by analyzePlan()
  /** wall-clock ms including children (parallel workers counted once) */
  inclusiveMs?: number
  /** ms spent in this step alone */
  exclusiveMs?: number
  /** this step alone: share of the total time (or cost when not analyzed), 0..1 */
  share: number
  /** exclusive cost when not analyzed */
  exclusiveCost?: number
  hotspots: Hotspot[]
}

export interface PlanDoc {
  root: PlanNode
  analyzed: boolean
  /** SQLite: which steps and indexes, without costs, rows or times */
  stepsOnly?: boolean
  planningMs?: number
  executionMs?: number
  /** trigger times, JIT and other footer lines */
  footer: Array<[string, string]>
  /** sum of exclusive time (or cost) the shares are measured against */
  total: number
  /** node count, for the header */
  nodeCount: number
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>

const NODE_KEYS_SHOWN_ELSEWHERE = new Set([
  'Node Type', 'Plans', 'Parent Relationship', 'Subplan Name', 'Relation Name', 'Alias', 'Schema',
  'Index Name', 'Startup Cost', 'Total Cost', 'Plan Rows', 'Plan Width', 'Actual Startup Time',
  'Actual Total Time', 'Actual Rows', 'Actual Loops', 'Parallel Aware', 'Async Capable', 'Join Type',
  'Strategy', 'Partial Mode', 'Operation', 'Inner Unique', 'Workers Planned', 'Workers Launched',
  'Workers', 'Scan Direction', 'CTE Name', 'Function Name', 'Tuplestore Name'
])
const BUFFER_KEYS = /^(Shared|Local|Temp) (Hit|Read|Dirtied|Written) Blocks$/

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function jsonTitle(p: Json): string {
  const type = String(p['Node Type'] ?? '?')
  let title = type
  if (type === 'Aggregate') {
    const s = p['Strategy']
    title = s === 'Hashed' ? 'HashAggregate' : s === 'Sorted' ? 'GroupAggregate' : s === 'Mixed' ? 'MixedAggregate' : 'Aggregate'
    const mode = p['Partial Mode']
    if (mode === 'Partial') title = 'Partial ' + title
    else if (mode === 'Finalize') title = 'Finalize ' + title
  } else if (type === 'ModifyTable' && typeof p['Operation'] === 'string') {
    title = String(p['Operation'])
  }
  const jt = p['Join Type']
  if (typeof jt === 'string' && jt !== 'Inner') {
    if (type === 'Nested Loop') title = `Nested Loop ${jt} Join`
    else if (type.endsWith(' Join')) title = `${type.slice(0, -5)} ${jt} Join`
  }
  if (p['Parallel Aware'] === true) title = 'Parallel ' + title
  if (p['Scan Direction'] === 'Backward') title += ' Backward'
  return title
}

function bufferText(p: Json, prefix = ''): string | undefined {
  const part = (kind: string): string => {
    const items: string[] = []
    for (const op of ['Hit', 'Read', 'Dirtied', 'Written']) {
      const v = num(p[`${prefix}${kind} ${op} Blocks`])
      if (v) items.push(`${op.toLowerCase()}=${v}`)
    }
    return items.length ? `${kind.toLowerCase()} ${items.join(' ')}` : ''
  }
  const text = ['Shared', 'Local', 'Temp'].map(part).filter(Boolean).join(', ')
  return text || undefined
}

function fmtValue(v: unknown): string {
  if (Array.isArray(v)) return v.map(fmtValue).join(', ')
  if (v && typeof v === 'object') return JSON.stringify(v)
  return String(v)
}

let nextId = 0

/** what the text format prints after "on": table, CTE, function or subquery alias */
function jsonRelation(p: Json): string | undefined {
  for (const key of ['Relation Name', 'CTE Name', 'Function Name', 'Tuplestore Name']) {
    if (typeof p[key] === 'string') return String(p[key])
  }
  if (p['Node Type'] === 'Subquery Scan' && typeof p['Alias'] === 'string') return String(p['Alias'])
  return undefined
}

function fromJsonNode(p: Json): PlanNode {
  const loops = num(p['Actual Loops'])
  const node: PlanNode = {
    id: nextId++,
    title: jsonTitle(p),
    nodeType: String(p['Node Type'] ?? '?'),
    relation: jsonRelation(p),
    alias: typeof p['Alias'] === 'string' ? String(p['Alias']) : undefined,
    index: typeof p['Index Name'] === 'string' ? String(p['Index Name']) : undefined,
    subplan: typeof p['Subplan Name'] === 'string' ? String(p['Subplan Name']) : undefined,
    startupCost: num(p['Startup Cost']),
    totalCost: num(p['Total Cost']),
    planRows: num(p['Plan Rows']),
    planWidth: num(p['Plan Width']),
    actualStartup: num(p['Actual Startup Time']),
    actualTotal: num(p['Actual Total Time']),
    actualRows: num(p['Actual Rows']),
    loops,
    neverExecuted: loops === 0,
    workersPlanned: num(p['Workers Planned']),
    workersLaunched: num(p['Workers Launched']),
    rowsRemoved: num(p['Rows Removed by Filter']) ?? num(p['Rows Removed by Join Filter']),
    details: [],
    children: [],
    share: 0,
    hotspots: []
  }
  if (p['Sort Space Type'] === 'Disk') node.spill = `${p['Sort Method'] ?? 'sort'}  Disk: ${p['Sort Space Used']}kB`
  const batches = num(p['Hash Batches'])
  if (batches !== undefined && batches > 1) node.spill = `Batches: ${batches}`
  if (!node.spill && (num(p['Temp Written Blocks']) ?? 0) > 0 && /Sort|Hash|Material|Aggregate/.test(node.nodeType)) {
    node.spill = `temp written=${p['Temp Written Blocks']} blocks`
  }
  for (const [k, v] of Object.entries(p)) {
    if (NODE_KEYS_SHOWN_ELSEWHERE.has(k) || BUFFER_KEYS.test(k) || v === null || v === undefined) continue
    if (/^(Planning|Execution)/.test(k)) continue
    // groups PostgreSQL prints on one line
    if (k === 'Sort Method') {
      const used = p['Sort Space Used']
      node.details.push([k, used !== undefined ? `${v}  ${p['Sort Space Type'] === 'Disk' ? 'Disk' : 'Memory'}: ${used}kB` : String(v)])
      continue
    }
    if (k === 'Sort Space Used' || k === 'Sort Space Type') continue
    if (k === 'Hash Buckets') {
      const orig = (key: string, cur: unknown): string =>
        p[key] !== undefined && p[key] !== cur ? ` (originally ${p[key]})` : ''
      let line = `${v}${orig('Original Hash Buckets', v)}`
      if (p['Hash Batches'] !== undefined) line += `  Batches: ${p['Hash Batches']}${orig('Original Hash Batches', p['Hash Batches'])}`
      if (p['Peak Memory Usage'] !== undefined) line += `  Memory Usage: ${p['Peak Memory Usage']}kB`
      node.details.push(['Buckets', line])
      continue
    }
    if (/^(Original Hash Buckets|Hash Batches|Original Hash Batches|Peak Memory Usage)$/.test(k) && p['Hash Buckets'] !== undefined) continue
    node.details.push([k, fmtValue(v)])
  }
  if (node.workersPlanned !== undefined) node.details.unshift(['Workers Planned', String(node.workersPlanned)])
  if (node.workersLaunched !== undefined) node.details.splice(1, 0, ['Workers Launched', String(node.workersLaunched)])
  const buffers = bufferText(p)
  if (buffers) node.details.push(['Buffers', buffers])
  if (Array.isArray(p['Plans'])) node.children = (p['Plans'] as Json[]).map(fromJsonNode)
  return node
}

export function parsePlanJson(input: unknown): PlanDoc {
  let data = input
  if (typeof data === 'string') data = JSON.parse(data)
  if (Array.isArray(data)) data = data[0]
  const top = data as Json | undefined
  if (!top || typeof top !== 'object' || !top['Plan'] || typeof top['Plan'] !== 'object') {
    throw new Error('Not a PostgreSQL JSON plan (expected [{ "Plan": … }]).')
  }
  nextId = 0
  const root = fromJsonNode(top['Plan'] as Json)
  const footer: Array<[string, string]> = []
  if (Array.isArray(top['Triggers'])) {
    for (const t of top['Triggers'] as Json[]) {
      footer.push([`Trigger ${t['Trigger Name']}`, `time=${t['Time']} calls=${t['Calls']}`])
    }
  }
  if (top['JIT'] && typeof top['JIT'] === 'object') {
    const jit = top['JIT'] as Json
    const timing = jit['Timing'] as Json | undefined
    footer.push(['JIT', `functions=${jit['Functions']}${timing?.['Total'] ? ` total=${num(timing['Total'])?.toFixed(3)} ms` : ''}`])
  }
  const planning = top['Planning'] as Json | undefined
  const planningBuffers = planning ? bufferText(planning) : undefined
  if (planningBuffers) footer.unshift(['Planning Buffers', planningBuffers])
  return finishPlan(root, num(top['Planning Time']), num(top['Execution Time']), footer)
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

const HEAD_RE =
  /^(?<head>.+?)(?:\s{2}\(cost=(?<sc>[\d.]+)\.\.(?<tc>[\d.]+) rows=(?<pr>[\d.]+) width=(?<pw>\d+)\))?(?:\s{1,2}\((?:actual time=(?<as>[\d.]+)\.\.(?<at>[\d.]+) rows=(?<ar>[\d.]+) loops=(?<al>\d+)|actual rows=(?<ar2>[\d.]+) loops=(?<al2>\d+)|(?<never>never executed))\))?$/

function splitHead(head: string): Pick<PlanNode, 'nodeType' | 'relation' | 'alias' | 'index'> {
  let m = /^(.*?) using (\S+) on (\S+)(?: (\S+))?$/.exec(head)
  if (m) return { nodeType: m[1], index: m[2], relation: m[3], alias: m[4] }
  m = /^(.*?) on (\S+)(?: (\S+))?$/.exec(head)
  if (m) {
    if (/Bitmap Index Scan/.test(m[1])) return { nodeType: m[1], index: m[2] }
    return { nodeType: m[1], relation: m[2], alias: m[3] }
  }
  return { nodeType: head }
}

function textNode(head: string): PlanNode {
  const m = HEAD_RE.exec(head.trim())
  const g = m?.groups ?? { head: head.trim() }
  const f = (v: string | undefined): number | undefined => (v === undefined ? undefined : Number(v))
  const loops = f(g.al ?? g.al2)
  const parts = splitHead(g.head)
  return {
    id: nextId++,
    title: parts.nodeType,
    ...parts,
    startupCost: f(g.sc),
    totalCost: f(g.tc),
    planRows: f(g.pr),
    planWidth: f(g.pw),
    actualStartup: f(g.as),
    actualTotal: f(g.at),
    actualRows: f(g.ar ?? g.ar2),
    loops: g.never ? 0 : loops,
    neverExecuted: Boolean(g.never) || loops === 0,
    details: [],
    children: [],
    share: 0,
    hotspots: []
  }
}

function addTextDetail(node: PlanNode, line: string): void {
  const i = line.indexOf(': ')
  const label = i > 0 ? line.slice(0, i) : line
  const value = i > 0 ? line.slice(i + 2) : ''
  node.details.push([label, value])
  if (label === 'Rows Removed by Filter' || label === 'Rows Removed by Join Filter') {
    node.rowsRemoved = (node.rowsRemoved ?? 0) + Number(value)
  } else if (label === 'Workers Planned') node.workersPlanned = Number(value)
  else if (label === 'Workers Launched') node.workersLaunched = Number(value)
  else if (label === 'Sort Method' && /Disk:/.test(value)) node.spill = value
  else if (label === 'Buckets') {
    const b = /Batches: (\d+)/.exec(value)
    if (b && Number(b[1]) > 1) node.spill = `Batches: ${b[1]}`
  }
}

export function parsePlanText(text: string): PlanDoc {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+$/, ''))
    // psql decorations: header, dashes, "(12 rows)"
    .filter((l) => l.trim() !== '' && !/^\s*QUERY PLAN\s*$/.test(l) && !/^-+$/.test(l.trim()) && !/^\(\d+ rows?\)$/.test(l.trim()))
  // a psql-pasted plan may carry a leading space and trailing "+"
  const clean = lines.map((l) => l.replace(/\s*\+$/, ''))
  const pad = Math.min(...clean.map((l) => l.length - l.trimStart().length))
  const rows = clean.map((l) => l.slice(pad))

  nextId = 0
  let root: PlanNode | null = null
  const stack: Array<{ indent: number; node: PlanNode; pendingSubplan?: string }> = []
  let inFooter = false
  let planningMs: number | undefined
  let executionMs: number | undefined
  const footer: Array<[string, string]> = []

  for (const raw of rows) {
    const indent = raw.length - raw.trimStart().length
    const line = raw.trim()
    if (!root) {
      root = textNode(line)
      stack.push({ indent: -1, node: root })
      continue
    }
    if (indent === 0) {
      inFooter = true
      const t = /^(Planning|Execution) Time: ([\d.]+) ms$/.exec(line)
      if (t) {
        if (t[1] === 'Planning') planningMs = Number(t[2])
        else executionMs = Number(t[2])
      } else if (/^Trigger /.test(line)) {
        const i = line.indexOf(': ')
        footer.push([line.slice(0, i), line.slice(i + 2)])
      } else if (line !== 'Planning:' && line !== 'JIT:') {
        footer.push([line, ''])
      }
      continue
    }
    if (inFooter) continue
    if (line.startsWith('->')) {
      const arrow = indent
      while (stack.length > 1 && stack[stack.length - 1].indent >= arrow) stack.pop()
      const parent = stack[stack.length - 1]
      const node = textNode(line.replace(/^->\s+/, ''))
      if (parent.pendingSubplan) {
        node.subplan = parent.pendingSubplan
        parent.pendingSubplan = undefined
      }
      parent.node.children.push(node)
      stack.push({ indent: arrow, node })
      continue
    }
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop()
    const owner = stack[stack.length - 1]
    if (/^(InitPlan|SubPlan|CTE)\b/.test(line) && !line.includes(': ')) owner.pendingSubplan = line
    else addTextDetail(owner.node, line)
  }
  if (!root) throw new Error('The plan is empty.')
  if (!/\(cost=|\(actual|never executed/.test(text) && root.children.length === 0 && root.details.length === 0) {
    throw new Error('This does not look like a PostgreSQL plan.')
  }
  return finishPlan(root, planningMs, executionMs, footer)
}

/** JSON when it looks like JSON, a MySQL tree when it starts with "->", SQLite's by its branches, PostgreSQL text otherwise */
export function parsePlan(input: string): PlanDoc {
  const t = input.trim()
  if (t.startsWith('[') || t.startsWith('{')) return parsePlanJson(t)
  if (looksLikeMysqlTree(input)) return parseMysqlTree(input)
  if (looksLikeSqlitePlan(input)) return parseSqlitePlan(input)
  return parsePlanText(input)
}

/** an EXPLAIN result grid: one JSON cell, or one text line per row */
export function planFromResultRows(lines: string[]): PlanDoc | null {
  if (lines.length === 0) return null
  try {
    return parsePlan(lines.length === 1 ? lines[0] : lines.join('\n'))
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------

const walk = (n: PlanNode, fn: (n: PlanNode, parent: PlanNode | null) => void, parent: PlanNode | null = null): void => {
  fn(n, parent)
  for (const c of n.children) walk(c, fn, n)
}

export function finishPlan(
  root: PlanNode,
  planningMs: number | undefined,
  executionMs: number | undefined,
  footer: Array<[string, string]>
): PlanDoc {
  let analyzed = false
  let count = 0
  walk(root, (n) => {
    count++
    if (n.actualTotal !== undefined || n.neverExecuted) analyzed = true
  })
  const doc: PlanDoc = { root, analyzed, planningMs, executionMs, footer, total: 0, nodeCount: count }
  analyzePlan(doc)
  return doc
}

/** a step's total cost; one printed without a cost (MySQL's "Hash", "Sort") costs what its children do */
function costOf(n: PlanNode): number {
  return n.totalCost ?? n.children.reduce((s, c) => s + costOf(c), 0)
}

/** time per step, shares and hotspots */
export function analyzePlan(doc: PlanDoc): void {
  const { root } = doc
  // 1. inclusive wall time: parallel workers report per-process averages
  const inclusive = (n: PlanNode, processes: number): void => {
    const own = n.neverExecuted ? 0 : (n.actualTotal ?? 0) * (n.loops ?? 1)
    n.inclusiveMs = processes > 1 ? own / processes : own
    const isGather = /^Gather/.test(n.nodeType)
    const below = isGather ? (n.workersLaunched ?? n.workersPlanned ?? 0) + 1 : processes
    for (const c of n.children) inclusive(c, below)
    // a step printed without times (MySQL's "Hash") takes what its children took
    if (n.actualTotal === undefined && !n.neverExecuted) {
      n.inclusiveMs = n.children.reduce((sum, c) => sum + (c.inclusiveMs ?? 0), 0)
    }
  }
  if (doc.analyzed) inclusive(root, 1)

  // 2. exclusive time (or cost)
  // A materialized CTE runs while its CTE Scans read it: its time is inside
  // the scans, not in the node it hangs under. Each CTE's time is taken out
  // of its scans (at most once in total) instead of out of that parent.
  const isCte = (n: PlanNode): boolean => /^CTE /.test(n.subplan ?? '')
  const cteBudget = new Map<string, number>()
  walk(root, (n) => {
    if (isCte(n)) cteBudget.set(n.subplan!.slice(4), n.inclusiveMs ?? 0)
  })
  walk(root, (n) => {
    if (doc.analyzed) {
      const kids = n.children.reduce((s, c) => s + (isCte(c) ? 0 : (c.inclusiveMs ?? 0)), 0)
      let own = (n.inclusiveMs ?? 0) - kids
      if (n.nodeType === 'CTE Scan' && n.relation && cteBudget.has(n.relation)) {
        const take = Math.min(cteBudget.get(n.relation)!, Math.max(0, own))
        cteBudget.set(n.relation, cteBudget.get(n.relation)! - take)
        own -= take
      }
      n.exclusiveMs = Math.max(0, own)
    } else {
      const kids = n.children.reduce((s, c) => s + costOf(c), 0)
      n.exclusiveCost = Math.max(0, costOf(n) - kids)
    }
  })
  let total = 0
  walk(root, (n) => {
    total += (doc.analyzed ? n.exclusiveMs : n.exclusiveCost) ?? 0
  })
  doc.total = total
  walk(root, (n) => {
    const own = (doc.analyzed ? n.exclusiveMs : n.exclusiveCost) ?? 0
    n.share = total > 0 ? own / total : 0
  })

  // 3. hotspots
  walk(root, (n) => {
    n.hotspots = []
    if (doc.analyzed && !n.neverExecuted) {
      if (n.share >= 0.3 && (n.exclusiveMs ?? 0) >= 1) {
        n.hotspots.push({ kind: 'slow', text: `${Math.round(n.share * 100)}% of the time is spent in this step.` })
      }
      const a = n.actualRows
      const p = n.planRows
      if (a !== undefined && p !== undefined) {
        const hi = Math.max(a, p)
        const lo = Math.max(1, Math.min(a, p))
        const factor = hi / lo
        if (factor >= 10 && hi >= 100) {
          n.hotspots.push({
            kind: 'estimate',
            text: `Estimated ${fmtCount(p)} rows, got ${fmtCount(a)} (${a > p ? 'under' : 'over'}estimated ${Math.round(factor).toLocaleString('en-US')}×). Outdated statistics? Try ANALYZE on the table.`
          })
        }
      }
      if (/Seq Scan/.test(n.nodeType) && n.relation && n.rowsRemoved !== undefined) {
        const loops = n.loops ?? 1
        const kept = (n.actualRows ?? 0) * loops
        const removed = n.rowsRemoved * loops
        const read = kept + removed
        if (read >= 10_000 && removed / read >= 0.9) {
          n.hotspots.push({
            kind: 'seqscan',
            text: `Reads ${fmtCount(read)} rows and the filter discards ${removed < read ? Math.min(99, Math.round((removed / read) * 100)) : 100}%. An index on the filtered columns may help.`
          })
        }
      }
      if (/^Nested loop/i.test(n.nodeType) && n.children.length >= 2) {
        const inner = n.children[1]
        if ((inner.loops ?? 0) >= 1000) {
          n.hotspots.push({
            kind: 'loops',
            text: `The inner side ran ${fmtCount(inner.loops ?? 0)} times. A hash or merge join, or an index on the join key, may be faster.`
          })
        }
      }
    }
    if (n.spill) n.hotspots.push({ kind: 'disk', text: `Spilled to disk (${n.spill}). More work_mem, or fewer rows here, keeps it in memory.` })
  })
}

export function fmtCount(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

export function fmtMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`
  if (ms >= 100) return `${ms.toFixed(0)} ms`
  if (ms >= 1) return `${ms.toFixed(1)} ms`
  return `${ms.toFixed(3)} ms`
}

// ---------------------------------------------------------------------------
// Text rendering (the Text view of a JSON plan)
// ---------------------------------------------------------------------------

const fixed = (v: number | undefined, d = 2): string => (v === undefined ? '?' : v.toFixed(d))

export function formatPlanText(doc: PlanDoc): string[] {
  const out: string[] = []
  const head = (n: PlanNode): string => {
    let s = n.title
    if (n.index) s += ` using ${n.index}`
    if (n.relation) s += ` on ${n.relation}${n.alias && n.alias !== n.relation ? ' ' + n.alias : ''}`
    else if (n.index && /Bitmap Index Scan/.test(n.nodeType)) s = `${n.title} on ${n.index}`
    if (n.totalCost !== undefined) {
      s += `  (cost=${fixed(n.startupCost)}..${fixed(n.totalCost)} rows=${n.planRows ?? '?'} width=${n.planWidth ?? '?'})`
    }
    if (n.neverExecuted) s += ' (never executed)'
    else if (n.actualTotal !== undefined) {
      s += ` (actual time=${fixed(n.actualStartup, 3)}..${fixed(n.actualTotal, 3)} rows=${n.actualRows ?? '?'} loops=${n.loops ?? 1})`
    }
    return s
  }
  const emit = (n: PlanNode, depth: number, isRoot: boolean): void => {
    const indent = isRoot ? '' : ' '.repeat(depth * 6 - 4)
    const detailIndent = isRoot ? '  ' : ' '.repeat(depth * 6 + 2)
    if (n.subplan) out.push(' '.repeat(Math.max(0, depth * 6 - 4)) + n.subplan)
    out.push(isRoot ? head(n) : `${indent}->  ${head(n)}`)
    for (const [k, v] of n.details) out.push(`${detailIndent}${k}: ${v}`)
    for (const c of n.children) emit(c, depth + 1, false)
  }
  emit(doc.root, 0, true)
  for (const [k, v] of doc.footer) {
    if (k === 'Planning Buffers') out.push('Planning:', `  Buffers: ${v}`)
    else out.push(v ? `${k}: ${v}` : k)
  }
  if (doc.planningMs !== undefined) out.push(`Planning Time: ${doc.planningMs.toFixed(3)} ms`)
  if (doc.executionMs !== undefined) out.push(`Execution Time: ${doc.executionMs.toFixed(3)} ms`)
  return out
}
