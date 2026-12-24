// Query plans: SQLite's EXPLAIN QUERY PLAN → the PlanDoc model of the other
// engines. As text it is the tree the sqlite3 shell prints, so a plan copied
// from there opens too:
//
//   QUERY PLAN
//   |--SCAN book
//   |--SEARCH author USING INTEGER PRIMARY KEY (rowid=?)
//   `--USE TEMP B-TREE FOR ORDER BY
//
// SQLite gives steps and indexes only: no costs, row counts or times. Steps of
// a join stand side by side, the first one outermost. Pure.

import { finishPlan, type Hotspot, type PlanDoc, type PlanNode } from './plan'

export interface SqlitePlanRow {
  id: number
  parent: number
  detail: string
}

/** the rows of EXPLAIN QUERY PLAN as the sqlite3 shell draws them */
export function sqlitePlanLines(rows: SqlitePlanRow[]): string[] {
  const children = new Map<number, SqlitePlanRow[]>()
  const ids = new Set(rows.map((r) => r.id))
  for (const r of rows) {
    const parent = ids.has(r.parent) && r.parent !== r.id ? r.parent : 0
    children.set(parent, [...(children.get(parent) ?? []), r])
  }
  const out = ['QUERY PLAN']
  const draw = (parent: number, prefix: string): void => {
    const list = children.get(parent) ?? []
    // taken out first: a loop in the ids can't go round for ever
    children.delete(parent)
    list.forEach((r, i) => {
      const last = i === list.length - 1
      out.push(prefix + (last ? '`--' : '|--') + r.detail.replace(/\s*[\r\n]+\s*/g, ' '))
      draw(r.id, prefix + (last ? '   ' : '|  '))
    })
  }
  draw(0, '')
  return out
}

const STEP = /^((?:\| {2}| {3})*)(?:\|--|`--)(.*)$/

/** by its branches: psql prints a "QUERY PLAN" heading too */
export function looksLikeSqlitePlan(text: string): boolean {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '')
  const first = /^\s*QUERY PLAN\s*$/.test(lines[0] ?? '') ? lines[1] : lines[0]
  return first !== undefined && /^(?:\|--|`--)\S/.test(first)
}

type Head = Pick<PlanNode, 'title' | 'nodeType' | 'relation' | 'alias' | 'index'> & { details: Array<[string, string]> }

/** the index part of a SCAN or SEARCH; a table's name may hold spaces, so this is found from the end */
const USING = / USING (INTEGER PRIMARY KEY|PRIMARY KEY|(?:AUTOMATIC )?(?:PARTIAL )?(?:COVERING )?INDEX)(?: (?!\()(.+?))?(?: \((.+)\))?$/

function readStep(detail: string): Head {
  const details: Array<[string, string]> = []
  let m = /^(SCAN|SEARCH) (.+)$/.exec(detail)
  if (!m || /^(?:CONSTANT ROW|\d+(?:-ROW VALUES CLAUSE| CONSTANT ROWS?))$/.test(m[2])) {
    return { title: detail, nodeType: detail, details }
  }
  const verb = m[1]
  let rest = m[2]
  let title = verb === 'SCAN' ? 'Scan' : 'Search'
  const join = / LEFT-JOIN$/.exec(rest)
  if (join) {
    rest = rest.slice(0, join.index)
    details.push(['Join', 'LEFT JOIN: rows without a match are kept'])
  }
  let index: string | undefined
  const virtual = / VIRTUAL TABLE INDEX (.*)$/.exec(rest)
  const using = virtual ? null : USING.exec(rest)
  if (virtual) {
    rest = rest.slice(0, virtual.index)
    title += ' (virtual table)'
    details.push(['Virtual table index', virtual[1]])
  } else if (using) {
    rest = rest.slice(0, using.index)
    const how = using[1]
    if (how === 'INTEGER PRIMARY KEY') {
      title += ' by rowid'
      details.push(['Index', 'the table itself, by its INTEGER PRIMARY KEY or rowid'])
    } else if (how === 'PRIMARY KEY') {
      title += ' by primary key'
      details.push(['Index', 'the table itself, by its primary key'])
    } else {
      index = using[2]
      title += how.startsWith('AUTOMATIC') ? ' with an automatic index' : how.includes('COVERING') ? ' with a covering index' : ' with an index'
      if (how.includes('COVERING')) details.push(['Covering', 'everything needed is in the index: the table is not read'])
    }
    if (using[3]) details.push(['Condition', using[3]])
  }
  const exists = / EXISTS$/.exec(rest)
  if (exists) {
    rest = rest.slice(0, exists.index)
    details.push(['Exists', 'stops at the first match'])
  }
  // SQLite before 3.36 wrote SCAN TABLE t AS x
  rest = rest.replace(/^(?:TABLE|SUBQUERY) /, '')
  m = /^(.+) AS (\S+)$/.exec(rest)
  return { title, nodeType: title, relation: m ? m[1] : rest, alias: m?.[2], index, details }
}

const sentence = (s: string): string => s.charAt(0) + s.slice(1).toLowerCase()

/** what a new index, or another query, could save */
function hotspotsOf(node: PlanNode, raw: string, made: Set<string>, before: PlanNode[]): Hotspot[] {
  const temp = /^USE TEMP B-TREE FOR (.+)$/.exec(raw)
  if (temp) {
    const what = temp[1]
    return [
      /ORDER BY/.test(what)
        ? { kind: 'sort', text: 'Sorts the rows itself. An index in that order would give them sorted.' }
        : { kind: 'temp', text: `Collects the rows for ${what} in a temporary structure. An index on those columns would let SQLite do without.` }
    ]
  }
  if (/ USING AUTOMATIC /.test(raw)) {
    const on = node.details.find(([k]) => k === 'Condition')?.[1].match(/[^\s(]+(?=[=<>])/g)?.join(', ')
    return [
      {
        kind: 'autoindex',
        text: `Builds an index on ${node.relation} just for this query, every time it runs. A real one${on ? ` on ${on}` : ''} would save that.`
      }
    ]
  }
  // a CTE's or subquery's rows are no table: there is nothing to index
  if (!raw.startsWith('SCAN ') || !node.relation || made.has(node.relation) || node.relation.startsWith('(') || / VIRTUAL TABLE /.test(raw)) return []
  // for WITH m … FROM m x SQLite makes "m" but scans "x": then x may be no table
  const maybe = made.size > 0 && !node.index
  const inner = before.some((n) => /^S(?:can|earch)\b/.test(n.nodeType) && n.relation !== undefined)
  if (node.index && !inner) return []
  return [
    {
      kind: 'seqscan',
      text:
        `Reads ${node.index ? `the whole index ${node.index}` : `every row of ${node.relation}`}` +
        (inner ? ', again for each row of the steps before it.' : '.') +
        (maybe ? ` If ${node.relation} is a table and only some rows are needed` : ' If only some rows are needed') +
        ', an index on the columns the query filters or joins by would help.'
    }
  ]
}

export function parseSqlitePlan(text: string): PlanDoc {
  let id = 0
  const node = (head: Head): PlanNode => ({ id: id++, ...head, neverExecuted: false, children: [], share: 0, hotspots: [] })
  const root = node({ title: 'Query', nodeType: 'Query', details: [] })
  const raw = new Map<PlanNode, string>()
  /** the last step at each depth */
  const path: PlanNode[] = [root]
  for (const line of text.split(/\r?\n/)) {
    const m = STEP.exec(line.replace(/\s+$/, ''))
    if (!m) {
      if (line.trim() === '' || /^\s*QUERY PLAN\s*$/.test(line)) continue
      throw new Error(`Not a line of a SQLite plan: ${line.trim().slice(0, 80)}`)
    }
    const depth = m[1].length / 3 + 1
    const parent = path[Math.min(depth, path.length) - 1]
    const detail = m[2].trim()
    const n = node(readStep(detail))
    // MERGE (UNION ALL), CO-ROUTINE x…: easier to read in lower case, names kept as they are
    if (n.title === detail) {
      const named = /^(CO-ROUTINE|MATERIALIZE|RIGHT-JOIN) (.+)$/.exec(detail)
      n.title = named ? sentence(named[1]) : /^BLOOM FILTER/.test(detail) ? detail.replace('BLOOM FILTER ON', 'Bloom filter on') : detail.replace(/^[A-Z]+(?=[ -]|$)/, sentence)
      if (named) n.relation = named[2]
    }
    if (detail.startsWith('USE TEMP B-TREE FOR ')) n.title = `Temporary B-tree for ${detail.slice(20)}`
    raw.set(n, detail)
    parent.children.push(n)
    path.length = Math.min(depth, path.length)
    path.push(n)
  }
  if (root.children.length === 0) throw new Error('The plan is empty.')

  const doc = finishPlan(root, undefined, undefined, [])
  doc.stepsOnly = true
  // "Query" only holds the steps together
  doc.nodeCount--
  const made = new Set([...raw.values()].map((d) => /^(?:CO-ROUTINE|MATERIALIZE) (.+)$/.exec(d)?.[1]).filter((x): x is string => x !== undefined))
  const visit = (n: PlanNode): void => {
    n.children.forEach((c, i) => {
      c.hotspots = hotspotsOf(c, raw.get(c) ?? '', made, n.children.slice(0, i))
      visit(c)
    })
  }
  visit(root)
  return doc
}
