// Schema diff: compare two snapshots, and plan the script that turns the
// target schema into the source.
//
// An object is unchanged exactly when its SQL reads the same on both sides
// (column order aside). Things are matched by name, so a renamed table or
// column shows as one added and one removed. Constraints and indexes whose
// name differs but whose definition is the same are renamed.
//
// The script is one transaction with search_path set to the target schema.
// Whatever exists only in the target is a removal: commented out unless asked
// for. No statement ever uses CASCADE.

import { quoteIdent, quoteLiteral } from '../sql/filters'
import {
  columnDef,
  planDesign,
  type DesignColumn,
  type DesignConstraint,
  type DesignIndex,
  type TableDesign
} from '../design/tableDesign'
import {
  functionKey,
  triggerKey,
  viewKey,
  type ObjectKey,
  type SchemaSnapshot,
  type SnapshotDep,
  type SnapshotEnum,
  type SnapshotFunction,
  type SnapshotSequence,
  type SnapshotTable,
  type SnapshotTrigger,
  type SnapshotView
} from './snapshot'

export type ObjectKind = 'table' | 'view' | 'matview' | 'function' | 'procedure' | 'sequence' | 'type' | 'event'
export type DiffStatus = 'added' | 'removed' | 'changed' | 'same'

export interface DiffEntry {
  key: ObjectKey
  kind: ObjectKind
  name: string
  /** added: only in the source; removed: only in the target */
  status: DiffStatus
  /** the object's SQL; '' where it does not exist */
  sourceSql: string
  targetSql: string
}

// ---------------------------------------------------------------------------
// An object as SQL (shown side by side, and compared)
// ---------------------------------------------------------------------------

const q = quoteIdent
const commentOn = (what: string, text: string): string => `COMMENT ON ${what} IS ${text ? quoteLiteral(text) : 'NULL'}`

function triggerSql(relation: string, t: SnapshotTrigger): string[] {
  const state = { O: '', D: 'DISABLE', R: 'ENABLE REPLICA', A: 'ENABLE ALWAYS' }[t.enabled]
  return state ? [t.definition, `ALTER TABLE ${q(relation)} ${state} TRIGGER ${q(t.name)}`] : [t.definition]
}

const script = (statements: string[]): string => statements.map((s) => s + ';').join('\n')
const byName = <T extends { name: string }>(list: T[]): T[] => [...list].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

/** columnOrder: the other side's, so that order alone is no difference */
function tableSql(t: SnapshotTable, columnOrder: string[] = []): string {
  const d = t.design
  const at = (c: DesignColumn): number => {
    const i = columnOrder.indexOf(c.name)
    return i < 0 ? columnOrder.length : i
  }
  const columns = [...d.columns].sort((a, b) => at(a) - at(b))
  const rank = { p: 0, u: 1, c: 2, x: 3, f: 4 }
  const lines = [
    ...columns.map(columnDef),
    ...byName(d.constraints)
      .sort((a, b) => rank[a.kind] - rank[b.kind])
      .map((c) => `CONSTRAINT ${q(c.name)} ${c.definition}`)
  ]
  return script([
    `CREATE TABLE ${q(d.name)} (\n  ${lines.join(',\n  ')}\n)${t.partitionBy ? ` PARTITION BY ${t.partitionBy}` : ''}`,
    ...byName(d.indexes).map((i) => i.definition),
    ...byName(t.triggers).flatMap((x) => triggerSql(d.name, x)),
    ...(d.comment ? [commentOn(`TABLE ${q(d.name)}`, d.comment)] : []),
    ...columns.filter((c) => c.comment).map((c) => commentOn(`COLUMN ${q(d.name)}.${q(c.name)}`, c.comment))
  ])
}

function createView(v: SnapshotView, orReplace: boolean): string {
  const head = v.materialized ? 'CREATE MATERIALIZED VIEW' : orReplace ? 'CREATE OR REPLACE VIEW' : 'CREATE VIEW'
  return `${head} ${q(v.name)}${v.options ? ` WITH (${v.options})` : ''} AS\n${v.body}`
}
const viewWord = (v: SnapshotView): string => (v.materialized ? 'MATERIALIZED VIEW' : 'VIEW')
const viewComment = (v: SnapshotView): string => commentOn(`${viewWord(v)} ${q(v.name)}`, v.comment)

const viewSql = (v: SnapshotView): string =>
  script([
    createView(v, false),
    ...byName(v.indexes).map((i) => i.definition),
    ...byName(v.triggers).flatMap((x) => triggerSql(v.name, x)),
    ...(v.comment ? [viewComment(v)] : [])
  ])

const sequenceOptions = (s: SnapshotSequence): string =>
  `AS ${s.type} INCREMENT BY ${s.increment} MINVALUE ${s.min} MAXVALUE ${s.max} START WITH ${s.start} CACHE ${s.cache} ${s.cycle ? 'CYCLE' : 'NO CYCLE'}`
const ownedBy = (s: SnapshotSequence): string =>
  `ALTER SEQUENCE ${q(s.name)} OWNED BY ${s.ownedBy ? `${q(s.ownedBy.table)}.${q(s.ownedBy.column)}` : 'NONE'}`
const sequenceSql = (s: SnapshotSequence): string =>
  script([
    `CREATE SEQUENCE ${q(s.name)} ${sequenceOptions(s)}`,
    ...(s.ownedBy ? [ownedBy(s)] : []),
    ...(s.comment ? [commentOn(`SEQUENCE ${q(s.name)}`, s.comment)] : [])
  ])

const createEnum = (e: SnapshotEnum): string =>
  `CREATE TYPE ${q(e.name)} AS ENUM (\n  ${e.labels.map(quoteLiteral).join(',\n  ')}\n)`
const enumSql = (e: SnapshotEnum): string =>
  script([createEnum(e), ...(e.comment ? [commentOn(`TYPE ${q(e.name)}`, e.comment)] : [])])

const functionRef = (f: SnapshotFunction): string => `${f.procedure ? 'PROCEDURE' : 'FUNCTION'} ${q(f.name)}(${f.args})`
const functionSql = (f: SnapshotFunction): string =>
  script([f.definition, ...(f.comment ? [commentOn(functionRef(f), f.comment)] : [])])

// ---------------------------------------------------------------------------
// Compare
// ---------------------------------------------------------------------------

export function diffSchemas(source: SchemaSnapshot, target: SchemaSnapshot): DiffEntry[] {
  const out: DiffEntry[] = []
  function compare<T>(s: T[], t: T[], key: (x: T) => ObjectKey, kind: (x: T) => ObjectKind, name: (x: T) => string, sql: (x: T, other?: T) => string): void {
    const targets = new Map(t.map((x) => [key(x), x]))
    const seen = new Set<ObjectKey>()
    for (const x of s) {
      const k = key(x)
      seen.add(k)
      const y = targets.get(k)
      const sourceSql = sql(x)
      const targetSql = y ? sql(y, x) : ''
      out.push({ key: k, kind: kind(x), name: name(x), status: !y ? 'added' : sourceSql === targetSql ? 'same' : 'changed', sourceSql, targetSql })
    }
    for (const y of t)
      if (!seen.has(key(y))) out.push({ key: key(y), kind: kind(y), name: name(y), status: 'removed', sourceSql: '', targetSql: sql(y) })
  }
  compare(source.tables, target.tables, (t) => 'table:' + t.design.name, () => 'table', (t) => t.design.name, (t, o) => tableSql(t, o?.design.columns.map((c) => c.name)))
  compare(source.views, target.views, viewKey, (v) => (v.materialized ? 'matview' : 'view'), (v) => v.name, viewSql)
  compare(source.functions, target.functions, functionKey, (f) => (f.procedure ? 'procedure' : 'function'), (f) => `${f.name}(${f.args})`, functionSql)
  compare(source.sequences, target.sequences, (s) => 'sequence:' + s.name, () => 'sequence', (s) => s.name, sequenceSql)
  compare(source.enums, target.enums, (e) => 'type:' + e.name, () => 'type', (e) => e.name, enumSql)
  const order: ObjectKind[] = ['table', 'view', 'matview', 'function', 'procedure', 'sequence', 'type']
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

export interface MigrationPlan {
  /** new enum values: committed one by one before the transaction, which could not use them otherwise */
  before: string[]
  /** run in one transaction */
  statements: string[]
  /** drops of what exists only in the target, in order; empty when they are part of the statements */
  removals: string[]
  warnings: string[]
  /** differences PostgreSQL cannot change in place: left for the user */
  byHand: string[]
}

/** casts to these cut off what does not fit, silently when explicit: let the assignment cast fail instead */
const TRUNCATING = /^(character|char|varchar|bpchar|bit)\b/i
const baseType = (t: string): string => t.replace(/\s*\([^)]*\)/, '')

interface TablePlan {
  /** live statements, foreign keys and removals left out */
  statements: string[]
  removedConstraints: string[]
  removedColumns: string[]
  warnings: string[]
  byHand: string[]
  retyped: Set<string>
  droppedColumns: Set<string>
  /** column sets that were unique and lose their constraint or index, at least for a moment */
  lostKeys: Set<string>
}

const keySet = (columns: string[]): string => [...columns].sort().join('\u0001')
const indexBody = (i: { name: string; definition: string }): string => i.definition.replace(`INDEX ${q(i.name)} ON`, 'INDEX ON')

/** pairs by name, then what is left by equal definition (a different name for the same thing) */
function pair<T extends { name: string }>(source: T[], target: T[], same: (a: T, b: T) => boolean, compatible: (a: T, b: T) => boolean = () => true): Array<[T, T]> {
  const pairs: Array<[T, T]> = []
  const left = new Set(target)
  const rest: T[] = []
  for (const s of source) {
    const t = target.find((x) => x.name === s.name && compatible(s, x))
    if (t) {
      pairs.push([s, t])
      left.delete(t)
    } else rest.push(s)
  }
  for (const s of rest) {
    const t = [...left].find((x) => same(s, x))
    if (t) {
      pairs.push([s, t])
      left.delete(t)
    }
  }
  return pairs
}

function planTable(s: SnapshotTable, t: SnapshotTable, enums: Set<string>): TablePlan {
  const name = t.design.name
  const table = q(name)
  const out: TablePlan = {
    statements: [], removedConstraints: [], removedColumns: [], warnings: [], byHand: [],
    retyped: new Set(), droppedColumns: new Set(), lostKeys: new Set()
  }
  const alter = (rest: string): string => `ALTER TABLE ${table} ${rest}`
  if (s.partitionBy !== t.partitionBy)
    out.byHand.push(`${name}: partitioning differs (${t.partitionBy || 'none'} → ${s.partitionBy || 'none'}). The table has to be created again and its rows moved.`)

  // columns, under the target's keys so the designer sees the same column
  const sourceCols = new Map(s.design.columns.map((c) => [c.name, c]))
  const targetCols = new Set(t.design.columns.map((c) => c.name))
  const columns: DesignColumn[] = t.design.columns.map((c) => {
    const n = sourceCols.get(c.name)
    if (!n) {
      out.droppedColumns.add(c.name)
      out.removedColumns.push(alter(`DROP COLUMN ${q(c.name)}`))
      return c
    }
    if (c.generatedExpr !== n.generatedExpr || !!c.virtual !== !!n.virtual) {
      out.byHand.push(`${name}.${c.name}: the generated expression differs. The column has to be dropped and added again.`)
      return { ...c, comment: n.comment }
    }
    if ((c.collation ?? '') !== (n.collation ?? '')) out.byHand.push(`${name}.${c.name}: the collation differs (${c.collation || 'default'} → ${n.collation || 'default'}).`)
    let using = ''
    if (n.type !== c.type) {
      out.retyped.add(c.name)
      if (baseType(n.type) !== baseType(c.type) && !TRUNCATING.test(n.type))
        using = `${q(c.name)}${enums.has(baseType(c.type)) || enums.has(baseType(n.type)) ? '::text' : ''}::${n.type}`
    }
    return { ...n, key: c.key, using }
  })
  for (const c of s.design.columns) if (!targetCols.has(c.name)) columns.push({ ...c, key: 'n:' + c.name, inherited: false })

  const columnName = new Map(t.design.columns.map((c) => [c.key, c.name]))
  const lose = (keys: string[]): void => void out.lostKeys.add(keySet(keys.map((k) => columnName.get(k) ?? k)))
  const isKey = (c: DesignConstraint): boolean => c.kind === 'p' || c.kind === 'u'

  // constraints; a table has one primary key, whatever it is called
  const sCons = s.design.constraints.filter((c) => c.kind !== 'f')
  const tCons = t.design.constraints.filter((c) => c.kind !== 'f')
  const conPairs = pair(
    sCons, tCons,
    (a, b) => a.kind === b.kind && (a.kind === 'p' || a.definition === b.definition),
    (a, b) => a.kind === b.kind
  )
  const idxPairs = pair(s.design.indexes, t.design.indexes, (a, b) => indexBody(a) === indexBody(b))
  const conFor = new Map(conPairs.map(([a, b]) => [b, a]))
  const idxFor = new Map(idxPairs.map(([a, b]) => [b, a]))
  const sameCon = (a: DesignConstraint, b: DesignConstraint): boolean => a.definition === b.definition
  const newCons = sCons.filter((a) => !conPairs.some(([x, y]) => x === a && sameCon(x, y)))
  const newIdx = s.design.indexes.filter((a) => !idxPairs.some(([x, y]) => x === a && indexBody(x) === indexBody(y)))
  // names about to be taken: whatever holds one now has to go first
  const taken = new Set([...newCons, ...newIdx].map((x) => x.name))

  const constraints: DesignConstraint[] = []
  for (const c of tCons) {
    const a = conFor.get(c)
    if (a && sameCon(a, c)) constraints.push({ ...c, name: a.name })
    else if (a || taken.has(c.name)) {
      constraints.push({ ...c, dropped: true })
      if (isKey(c)) lose(c.columns)
    } else {
      constraints.push(c)
      out.removedConstraints.push(alter(`DROP CONSTRAINT ${q(c.name)}`))
    }
  }
  for (const c of newCons) constraints.push({ ...c, key: 'n:c:' + c.name, originalName: undefined, columns: [] })
  const indexes: DesignIndex[] = []
  for (const i of t.design.indexes) {
    const a = idxFor.get(i)
    if (a && indexBody(a) === indexBody(i)) indexes.push({ ...i, name: a.name })
    else if (a || taken.has(i.name)) {
      indexes.push({ ...i, dropped: true })
      if (i.unique) lose(i.columns)
    } else {
      indexes.push(i)
      out.removedConstraints.push(`DROP INDEX ${q(i.name)}`)
    }
  }
  for (const i of newIdx) indexes.push({ ...i, key: 'n:i:' + i.name, originalName: undefined, columns: [], concurrently: false })

  const plan = planDesign({ ...t.design, constraints: tCons }, { ...t.design, comment: s.design.comment, columns, constraints, indexes })
  out.statements = plan.statements.map((x) => x.sql)
  out.warnings.push(...[...plan.warnings, ...plan.errors].map((w) => `${name}: ${w}`))
  return out
}

function createTable(t: SnapshotTable, schema: string): string[] {
  const design: TableDesign = {
    ...t.design,
    schema,
    originalName: undefined,
    constraints: t.design.constraints.filter((c) => c.kind !== 'f').map((c) => ({ ...c, originalName: undefined }))
  }
  const statements = planDesign(null, design).statements.map((x) => x.sql)
  if (t.partitionBy) statements[0] += ` PARTITION BY ${t.partitionBy}`
  return statements
}

/** dependencies first; ties, and cycles, go by rank and then name */
function sortByDeps(keys: ObjectKey[], deps: SnapshotDep[], rank: (k: ObjectKey) => number): ObjectKey[] {
  const todo = new Set(keys)
  const needs = new Map<ObjectKey, Set<ObjectKey>>(keys.map((k) => [k, new Set()]))
  for (const d of deps) if (d.from !== d.to && todo.has(d.from) && todo.has(d.to)) needs.get(d.from)!.add(d.to)
  const order = [...keys].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))
  const out: ObjectKey[] = []
  while (todo.size) {
    const next = order.find((k) => todo.has(k) && ![...needs.get(k)!].some((n) => todo.has(n))) ?? order.find((k) => todo.has(k))!
    todo.delete(next)
    out.push(next)
  }
  return out
}

const RANKS = ['type', 'sequence', 'function', 'table', 'view', 'matview', 'trigger']
const kindOf = (k: ObjectKey): string => k.slice(0, k.indexOf(':'))
const rankOf = (k: ObjectKey): number => RANKS.indexOf(kindOf(k))

interface TriggerOn {
  relation: string
  trigger: SnapshotTrigger
}
interface ForeignKeyOn {
  table: string
  fk: DesignConstraint
}

export function planMigration(source: SchemaSnapshot, target: SchemaSnapshot, options: { includeDrops: boolean }): MigrationPlan {
  const { includeDrops } = options
  const before: string[] = []
  const warnings: string[] = []
  const byHand: string[] = []

  const map = <T>(list: T[], key: (x: T) => ObjectKey): Map<ObjectKey, T> => new Map(list.map((x) => [key(x), x]))
  const side = (s: SchemaSnapshot): {
    tables: Map<ObjectKey, SnapshotTable>
    views: Map<ObjectKey, SnapshotView>
    sequences: Map<ObjectKey, SnapshotSequence>
    enums: Map<ObjectKey, SnapshotEnum>
    functions: Map<ObjectKey, SnapshotFunction>
    triggers: Map<ObjectKey, TriggerOn>
    relations: Map<string, ObjectKey>
  } => {
    const triggers: TriggerOn[] = [
      ...s.tables.flatMap((t) => t.triggers.map((trigger) => ({ relation: t.design.name, trigger }))),
      ...s.views.flatMap((v) => v.triggers.map((trigger) => ({ relation: v.name, trigger })))
    ]
    return {
      tables: map(s.tables, (t) => 'table:' + t.design.name),
      views: map(s.views, viewKey),
      sequences: map(s.sequences, (x) => 'sequence:' + x.name),
      enums: map(s.enums, (x) => 'type:' + x.name),
      functions: map(s.functions, functionKey),
      triggers: map(triggers, (x) => triggerKey(x.relation, x.trigger.name)),
      // tables, views and sequences share one namespace
      relations: new Map([
        ...s.tables.map((t) => [t.design.name, 'table:' + t.design.name] as [string, ObjectKey]),
        ...s.views.map((v) => [v.name, viewKey(v)] as [string, ObjectKey]),
        ...s.sequences.map((x) => [x.name, 'sequence:' + x.name] as [string, ObjectKey])
      ])
    }
  }
  const src = side(source)
  const tgt = side(target)
  const enumNames = new Set([...source.enums, ...target.enums].flatMap((e) => [e.name, q(e.name)]))

  const plans = new Map<ObjectKey, TablePlan>()
  for (const [k, s] of src.tables) {
    const t = tgt.tables.get(k)
    if (t) plans.set(k, planTable(s, t, enumNames))
  }

  // -- what has to be dropped and created again -----------------------------
  // replaced views, functions with a new signature, and everything built on
  // them or on a column that changes type or goes away
  const recreate = new Set<ObjectKey>()
  const queue: ObjectKey[] = []
  const mark = (k: ObjectKey): void => {
    if (recreate.has(k) || !(tgt.views.has(k) || tgt.functions.has(k) || tgt.triggers.has(k))) return
    recreate.add(k)
    queue.push(k)
  }
  const usersOf = (k: ObjectKey, column?: string): ObjectKey[] =>
    target.deps.filter((d) => d.to === k && (column === undefined || d.column === column)).map((d) => d.from)

  const replaceable = (s: SnapshotView, t: SnapshotView): boolean =>
    !s.materialized && t.columns.every((c, i) => s.columns[i]?.name === c.name && s.columns[i].type === c.type)
  const sameView = (s: SnapshotView, t: SnapshotView): boolean => s.body === t.body && s.options === t.options
  const sameTrigger = (s: SnapshotTrigger, t: SnapshotTrigger): boolean => s.definition === t.definition && s.enabled === t.enabled

  for (const [k, t] of tgt.views) {
    const s = src.views.get(k)
    if (s ? !sameView(s, t) && !replaceable(s, t) : includeDrops) mark(k)
    // a view that turned into something else holds the name the new one needs
    else if (!s && src.relations.has(t.name)) mark(k)
  }
  for (const [k, t] of tgt.functions) {
    const s = src.functions.get(k)
    if (s && (s.result !== t.result || s.params !== t.params || s.procedure !== t.procedure || s.defaults < t.defaults)) mark(k)
    if (!s && includeDrops) usersOf(k).forEach(mark)
  }
  for (const [k, t] of tgt.triggers) {
    const s = src.triggers.get(k)
    if (s ? !sameTrigger(s.trigger, t.trigger) : includeDrops) mark(k)
  }
  for (const [k, plan] of plans) {
    for (const c of plan.retyped) usersOf(k, c).forEach(mark)
    if (includeDrops) for (const c of plan.droppedColumns) usersOf(k, c).forEach(mark)
  }
  if (includeDrops) for (const k of tgt.tables.keys()) if (!src.tables.has(k)) usersOf(k).forEach(mark)
  while (queue.length) {
    const k = queue.shift()!
    usersOf(k).forEach(mark)
    const view = tgt.views.get(k)
    if (view) for (const t of view.triggers) mark(triggerKey(view.name, t.name))
  }

  /** the object is there when the script is done */
  const stays = (k: ObjectKey, inSource: boolean): boolean =>
    inSource || (!includeDrops && !(tgt.views.has(k) && src.relations.has(tgt.views.get(k)!.name)))

  // -- foreign keys ---------------------------------------------------------
  const fkDrops: string[] = []
  const fkRemovals: string[] = []
  const fkAdds: string[] = []
  const addFk = (x: ForeignKeyOn): void => void fkAdds.push(`ALTER TABLE ${q(x.table)} ADD CONSTRAINT ${q(x.fk.name)} ${x.fk.definition}`)
  const dropFk = (x: ForeignKeyOn): string => `ALTER TABLE ${q(x.table)} DROP CONSTRAINT ${q(x.fk.name)}`
  const fksOf = (t: SnapshotTable | undefined): DesignConstraint[] => t?.design.constraints.filter((c) => c.kind === 'f') ?? []
  const disturbed = (t: SnapshotTable, fk: DesignConstraint): boolean => {
    const own = plans.get('table:' + t.design.name)
    const names = new Map(t.design.columns.map((c) => [c.key, c.name]))
    if (fk.columns.some((c) => own?.retyped.has(names.get(c) ?? ''))) return true
    const ref = fk.refSchema === target.schema ? plans.get('table:' + fk.refTable) : undefined
    return !!ref && (fk.refColumns.some((c) => ref.retyped.has(c)) || ref.lostKeys.has(keySet(fk.refColumns)))
  }
  for (const [k, t] of tgt.tables) {
    const s = src.tables.get(k)
    const table = t.design.name
    const pairs = pair(fksOf(s), fksOf(t), (a, b) => a.definition === b.definition)
    for (const fk of fksOf(t)) {
      const a = pairs.find(([, y]) => y === fk)?.[0]
      const again = disturbed(t, fk)
      if (!a) {
        if (again && !includeDrops) {
          fkDrops.push(dropFk({ table, fk }))
          addFk({ table, fk })
        }
        fkRemovals.push(dropFk({ table, fk }))
      } else if (a.definition !== fk.definition || again) {
        fkDrops.push(dropFk({ table, fk }))
        addFk({ table, fk: a })
        if (t.design.estimatedRows !== 0) warnings.push(`${table}: foreign key "${a.name}" checks every existing row while the table is locked.`)
      } else if (a.name !== fk.name) fkAdds.push(`ALTER TABLE ${q(table)} RENAME CONSTRAINT ${q(fk.name)} TO ${q(a.name)}`)
    }
    for (const fk of fksOf(s))
      if (!pairs.some(([x]) => x === fk)) {
        addFk({ table, fk })
        if (t.design.estimatedRows !== 0) warnings.push(`${table}: foreign key "${fk.name}" checks every existing row while the table is locked.`)
      }
  }
  for (const [k, s] of src.tables) if (!tgt.tables.has(k)) for (const fk of fksOf(s)) addFk({ table: s.design.name, fk })

  // -- drops ----------------------------------------------------------------
  const dropOf = (k: ObjectKey): string => {
    const g = tgt.triggers.get(k)
    if (g) return `DROP TRIGGER ${q(g.trigger.name)} ON ${q(g.relation)}`
    const v = tgt.views.get(k)
    return v ? `DROP ${viewWord(v)} ${q(v.name)}` : `DROP ${functionRef(tgt.functions.get(k)!)}`
  }
  const usersFirst = (keys: ObjectKey[]): ObjectKey[] => {
    // a view's triggers count as built on it
    const own = [...tgt.triggers].flatMap(([k, g]) => {
      const rel = tgt.relations.get(g.relation)
      return rel ? [{ from: k, to: rel }] : []
    })
    return sortByDeps(keys, [...target.deps, ...own], rankOf).reverse()
  }
  const liveDrops = usersFirst([...recreate]).map(dropOf)

  // removals that are not part of `recreate`, in an order that works
  const only = <T>(a: Map<ObjectKey, T>, b: Map<ObjectKey, unknown>): Array<[ObjectKey, T]> => [...a].filter(([k]) => !b.has(k))
  const goneTables = only(tgt.tables, src.tables)
  const goneColumn = (o: { table: string; column: string }): boolean => {
    const k = 'table:' + o.table
    return goneTables.some(([x]) => x === k) || !!plans.get(k)?.droppedColumns.has(o.column)
  }
  const lateRemovals = [
    ...goneTables.map(([, t]) => `DROP TABLE ${q(t.design.name)}`),
    ...usersFirst(only(tgt.functions, src.functions).map(([k]) => k).filter((k) => !recreate.has(k))).map(dropOf),
    // a serial column's sequence goes with its column
    ...only(tgt.sequences, src.sequences).filter(([, s]) => !(s.ownedBy && goneColumn(s.ownedBy))).map(([, s]) => `DROP SEQUENCE ${q(s.name)}`),
    ...only(tgt.enums, src.enums).map(([, e]) => `DROP TYPE ${q(e.name)}`)
  ]
  const removedConstraints = [...plans.values()].flatMap((p) => p.removedConstraints)
  const removedColumns = [...plans.values()].flatMap((p) => p.removedColumns)

  // -- create and alter, dependencies first ---------------------------------
  const work = new Map<ObjectKey, string[]>()
  const add = (k: ObjectKey, ...sql: string[]): void => {
    if (sql.length) work.set(k, [...(work.get(k) ?? []), ...sql])
  }
  const late: string[] = []

  for (const [k, s] of src.enums) {
    const t = tgt.enums.get(k)
    if (!t) add(k, createEnum(s))
    else planEnum(s, t)
    if ((t?.comment ?? '') !== s.comment) add(k, commentOn(`TYPE ${q(s.name)}`, s.comment))
  }
  function planEnum(s: SnapshotEnum, t: SnapshotEnum): void {
    const name = `${q(target.schema)}.${q(t.name)}`
    const has = new Set(t.labels)
    s.labels.forEach((label, i) => {
      if (has.has(label)) return
      // next to a neighbour that is there by now; the ones before it are
      const after = i > 0 ? ` AFTER ${quoteLiteral(s.labels[i - 1])}` : t.labels.length ? ` BEFORE ${quoteLiteral(t.labels[0])}` : ''
      before.push(`ALTER TYPE ${name} ADD VALUE IF NOT EXISTS ${quoteLiteral(label)}${after}`)
    })
    const gone = t.labels.filter((l) => !s.labels.includes(l))
    if (gone.length) byHand.push(`Type ${t.name}: PostgreSQL cannot remove an enum value (${gone.join(', ')}).`)
    const common = s.labels.filter((l) => has.has(l))
    if (common.join('\u0001') !== t.labels.filter((l) => s.labels.includes(l)).join('\u0001'))
      byHand.push(`Type ${t.name}: the enum values are in a different order, which PostgreSQL cannot change.`)
  }

  for (const [k, s] of src.sequences) {
    const t = tgt.sequences.get(k)
    if (!t) add(k, `CREATE SEQUENCE ${q(s.name)} ${sequenceOptions(s)}`)
    else if (sequenceOptions(s) !== sequenceOptions(t)) add(k, `ALTER SEQUENCE ${q(s.name)} ${sequenceOptions(s)}`)
    if ((t?.comment ?? '') !== s.comment) add(k, commentOn(`SEQUENCE ${q(s.name)}`, s.comment))
    // once its table is there
    if (JSON.stringify(t?.ownedBy ?? null) !== JSON.stringify(s.ownedBy)) late.push(ownedBy(s))
  }

  for (const [k, f] of [...src.functions, ...only(tgt.functions, src.functions)]) {
    const t = tgt.functions.get(k)
    const again = recreate.has(k)
    if (again ? stays(k, src.functions.has(k)) : !t || t.definition !== f.definition) add(k, f.definition)
    if (again && !stays(k, src.functions.has(k))) continue
    if ((again ? '' : (t?.comment ?? '')) !== f.comment) add(k, commentOn(functionRef(f), f.comment))
  }

  for (const [k, s] of src.tables) {
    const plan = plans.get(k)
    if (!plan) {
      add(k, ...createTable(s, target.schema))
      if (s.partitionBy) warnings.push(`${s.design.name}: created without partitions. Add them before inserting rows.`)
      continue
    }
    add(k, ...(includeDrops ? plan.removedColumns : []), ...plan.statements)
    warnings.push(...plan.warnings)
    byHand.push(...plan.byHand)
  }

  for (const [k, v] of [...src.views, ...only(tgt.views, src.views)]) {
    const t = tgt.views.get(k)
    const fresh = !t || recreate.has(k)
    if (recreate.has(k) && !stays(k, src.views.has(k))) continue
    if (fresh || !sameView(v, t)) add(k, createView(v, !fresh))
    // indexes of a materialized view that itself stays
    const old = fresh ? [] : t.indexes
    const pairs = pair(v.indexes, old, (a, b) => indexBody(a) === indexBody(b))
    for (const [a, b] of pairs) {
      if (indexBody(a) !== indexBody(b)) add(k, `DROP INDEX ${q(b.name)}`, a.definition)
      else if (a.name !== b.name) add(k, `ALTER INDEX ${q(b.name)} RENAME TO ${q(a.name)}`)
    }
    for (const i of v.indexes) if (!pairs.some(([a]) => a === i)) add(k, i.definition)
    for (const i of old) if (!pairs.some(([, b]) => b === i)) removedConstraints.push(`DROP INDEX ${q(i.name)}`)
    if ((fresh ? '' : t.comment) !== v.comment) add(k, viewComment(v))
    if (v.materialized && fresh) warnings.push(`${v.name}: the materialized view is built from scratch, which runs its query.`)
  }

  // triggers go last: a new one must not fire on what the script itself does
  for (const [k, g] of [...src.triggers, ...only(tgt.triggers, src.triggers)]) {
    if (tgt.triggers.has(k) && !recreate.has(k)) continue
    if (stays(k, src.triggers.has(k))) late.push(...triggerSql(g.relation, g.trigger))
  }

  const statements = [
    ...fkDrops,
    ...(includeDrops ? fkRemovals : []),
    ...liveDrops,
    ...(includeDrops ? removedConstraints : []),
    ...sortByDeps([...work.keys()], [...source.deps, ...target.deps], rankOf).flatMap((k) => work.get(k)!),
    ...fkAdds,
    ...late,
    ...(includeDrops ? lateRemovals : [])
  ]
  const removals = includeDrops
    ? []
    : [
        ...fkRemovals,
        ...usersFirst([
          ...only(tgt.triggers, src.triggers).map(([k]) => k),
          ...only(tgt.views, src.views).map(([k]) => k)
        ].filter((k) => stays(k, false))).map(dropOf),
        ...removedConstraints,
        ...removedColumns,
        ...lateRemovals
      ]

  // -- what the user should know --------------------------------------------
  for (const [k, t] of tgt.relations) {
    const kind = src.relations.get(k)
    if (kind && kind !== t && !tgt.views.has(t))
      warnings.push(`"${k}" is a ${kindOf(t)} in the target and a ${kindOf(kind)} in the source: the script fails until the ${kindOf(t)} is dropped or renamed.`)
  }
  const lostGrants = [...recreate].filter(
    (k) => stays(k, src.views.has(k) || src.functions.has(k)) && (tgt.views.get(k)?.hasGrants || tgt.functions.get(k)?.hasGrants)
  )
  if (lostGrants.length)
    warnings.push(`Dropped and created again, so privileges granted on them are lost: ${lostGrants.map((k) => k.slice(k.indexOf(':') + 1)).join(', ')}.`)
  const missing = source.extensions.filter((e) => !target.extensions.includes(e))
  if (missing.length) warnings.push(`Installed in the source database only: ${missing.join(', ')}. Objects that use ${missing.length === 1 ? 'it' : 'them'} fail until CREATE EXTENSION runs in the target.`)
  if (Math.floor(source.version / 10000) !== Math.floor(target.version / 10000))
    warnings.push(`The servers run different PostgreSQL versions (${Math.floor(target.version / 10000)} and ${Math.floor(source.version / 10000)}), which can print the same view or expression differently.`)
  if (source.schema !== target.schema) {
    const shared = [...new Set([...source.schemaExtensions, ...target.schemaExtensions])]
    if (shared.length) warnings.push(`One schema holds extension objects (${shared.join(', ')}): columns and functions using them can show as changed.`)
    const mention = new RegExp(`(^|[^\\w$.])"?${source.schema.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"?\\s*\\.`, 'i')
    const naming = [...src.functions].filter(([k, f]) => work.has(k) && mention.test(f.definition)).map(([, f]) => f.name)
    if (naming.length) warnings.push(`These functions name the schema "${source.schema}" in their code: ${[...new Set(naming)].join(', ')}. Change it by hand if they should use "${target.schema}".`)
  }
  for (const [label, s] of [['source', source], ['target', target]] as const)
    if (s.notCompared.length) warnings.push(`Not compared, in the ${label}: ${s.notCompared.join(', ')}.`)

  return { before, statements, removals, warnings: [...new Set(warnings)], byHand }
}

export const planIsEmpty = (p: MigrationPlan): boolean => p.before.length + p.statements.length === 0

/** The migration as one script for the editor. */
export function migrationScript(plan: MigrationPlan, target: { schema: string; label: string }, source: { schema: string; label: string }): string {
  const oneLine = (s: string): string => s.replace(/\s+/g, ' ')
  const comment = (s: string): string => s.split('\n').map((l) => '-- ' + l).join('\n')
  const out: string[] = [`-- Changes ${oneLine(target.label)} to match ${oneLine(source.label)}`]
  for (const h of plan.byHand) out.push(`-- By hand: ${oneLine(h)}`)
  for (const w of plan.warnings) out.push(`-- Note: ${oneLine(w)}`)
  out.push('')
  if (plan.before.length) out.push('-- New enum values can only be used once they are committed', ...plan.before.map((s) => s + ';'), '')
  if (plan.statements.length) {
    out.push(
      '-- If a statement fails, nothing below is kept: roll back to end the transaction',
      'BEGIN;',
      `SET LOCAL search_path TO ${q(target.schema)};`,
      "SET LOCAL lock_timeout = '5s';",
      'SET LOCAL check_function_bodies = off;',
      '',
      ...plan.statements.flatMap((s) => [s + ';', '']),
      'COMMIT;'
    )
  }
  if (plan.removals.length) {
    out.push(
      '',
      '-- Only in the target, so left alone. To drop them too, run this:',
      ...[ 'BEGIN;', `SET LOCAL search_path TO ${q(target.schema)};`, ...plan.removals.map((s) => s + ';'), 'COMMIT;'].map(comment)
    )
  }
  return out.join('\n').trimEnd() + '\n'
}
