// Table designer: the editable model of a table and the SQL that turns the
// loaded table into the draft. Everything is matched by identity (a column's
// attnum, a constraint's or index's loaded name), never by current name, so a
// rename is a RENAME and never a DROP + ADD that would lose data.
//
// Text the user types (types, defaults, CHECK and WHERE expressions) goes into
// the SQL as written: the server is the judge, and each error names its
// statement. Names are always quoted; comments are string literals.

import { quoteIdent, quoteLiteral } from '@shared/sql/filters'
import type { SqlDialect } from '@shared/sql/dialect'
import { assessStatements, type SafetyContext, type SafetyVerdict } from '@shared/sql/safety'
import type { SqliteTableExtras } from './sqliteDesign'

/** pg_constraint.confupdtype / confdeltype codes */
export type FkAction = 'a' | 'r' | 'c' | 'n' | 'd'
export const FK_ACTIONS: Record<FkAction, string> = {
  a: 'NO ACTION',
  r: 'RESTRICT',
  c: 'CASCADE',
  n: 'SET NULL',
  d: 'SET DEFAULT'
}
export const INDEX_METHODS = ['btree', 'hash', 'gin', 'gist', 'brin', 'spgist'] as const

export interface DesignColumn {
  /** 'a<attnum>' for a loaded column, 'n<k>' for a new one */
  key: string
  name: string
  type: string
  nullable: boolean
  /** '' = no default */
  defaultExpr: string
  comment: string
  /** '' none, 'a' GENERATED ALWAYS, 'd' BY DEFAULT (set on new columns only) */
  identity: '' | 'a' | 'd'
  /** generated-column expression; loaded columns only, not editable */
  generatedExpr: string
  /** the generated column is computed on read, not stored (PostgreSQL 18) */
  virtual?: boolean
  /** quoted collation name when it is not the type's own; loaded columns only */
  collation?: string
  /** MySQL: other attributes of a loaded column (INVISIBLE, SRID …), kept as they are */
  extra?: string
  /** comes from a parent table: cannot be renamed, retyped or dropped here */
  inherited: boolean
  dropped: boolean
  /** USING expression for a type change; '' = the default cast */
  using: string
}

export interface DesignConstraint {
  /** 'c:<loaded name>' for a loaded constraint, 'n<k>' for a new one */
  key: string
  /** the name it was loaded with; undefined when new */
  originalName?: string
  /** '' lets PostgreSQL choose (new constraints only) */
  name: string
  /** p primary key, u unique, c check, f foreign key, x exclusion (loaded only) */
  kind: 'p' | 'u' | 'c' | 'f' | 'x'
  /** column keys of this table */
  columns: string[]
  /** CHECK expression (new constraints) */
  check: string
  refSchema: string
  refTable: string
  /** referenced column names */
  refColumns: string[]
  onUpdate: FkAction
  onDelete: FkAction
  /** new foreign key on an existing table: add without checking rows, check after */
  notValid: boolean
  /** loaded: pg_get_constraintdef, shown as is; on a new constraint (schema diff) used as its SQL */
  definition: string
  dropped: boolean
}

export interface DesignIndex {
  /** 'i:<loaded name>' or 'n<k>' */
  key: string
  originalName?: string
  name: string
  /** column keys; loaded expression indexes have none */
  columns: string[]
  unique: boolean
  method: string
  /** partial index predicate; '' = whole table */
  where: string
  /** new index on an existing table: build without blocking writes, after the commit */
  concurrently: boolean
  /** MySQL: how many characters of a column to index, by column key */
  prefixes?: Record<string, number>
  /** loaded: pg_get_indexdef; on a new index (schema diff) used as its SQL */
  definition: string
  /** loaded index on expressions: kept or dropped, not edited */
  expression: boolean
  dropped: boolean
}

export interface TableDesign {
  schema: string
  /** the name the table was loaded with; undefined for a new table */
  originalName?: string
  name: string
  comment: string
  /** planner estimate (pg_class.reltuples); 0 when empty or new, -1 when it has rows of unknown count */
  estimatedRows: number
  columns: DesignColumn[]
  constraints: DesignConstraint[]
  indexes: DesignIndex[]
  /** MySQL: the table as SHOW CREATE TABLE prints it; SQLite: with its indexes and triggers. To notice any change by someone else */
  source?: string
  /** SQLite: what a rebuild has to repeat */
  sqlite?: SqliteTableExtras
}

/** a table as loaded from the server */
export interface LoadedTableDesign {
  design: TableDesign
  relkind: 'table' | 'partitioned' | 'view' | 'matview' | 'foreign'
  editable: boolean
  /** why it cannot be edited here */
  reason?: string
  /** MySQL: storage engine and collation, shown but not edited */
  options?: string
}

export interface ApplyDesignRequest {
  connectionId: string
  /** lets the run be cancelled */
  applyId: string
  schema: string
  /** the table as loaded; undefined when creating one */
  table?: string
  /** designFingerprint of what the plan was built from; applying refuses if the table changed */
  fingerprint?: string
  /** exactly the statements the user reviewed */
  statements: PlannedStatement[]
  after: PlannedStatement[]
  lockTimeoutMs: number
  /** MySQL and SQLite schema diff: the target's structure as it was compared; applying refuses if it changed */
  snapshotKey?: string
}

export interface ApplyDesignResult {
  durationMs: number
  /** ran inside the user's open transaction: nothing is final until they commit */
  inTransaction: boolean
  /** after-steps that finished */
  afterDone: number
  /** the after-step that failed; the main change is committed */
  afterError?: { sql: string; message: string }
}

export type DesignOp =
  | 'create-table'
  | 'drop-constraint'
  | 'drop-index'
  | 'drop-column'
  | 'rename-column'
  | 'rename-constraint'
  | 'rename-index'
  | 'add-column'
  | 'alter-type'
  | 'alter-identity'
  | 'drop-default'
  | 'set-default'
  | 'set-not-null'
  | 'drop-not-null'
  | 'comment'
  | 'add-constraint'
  | 'create-index'
  | 'add-foreign-key'
  | 'rename-table'
  | 'create-index-concurrently'
  | 'validate-constraint'
  // MySQL: every change in one ALTER TABLE
  | 'alter-table'
  // MySQL schema diff: a view, routine, trigger or event, or a foreign key change
  | 'object'
  // SQLite: a new table takes the place of the old one. The first step stands for the whole change
  | 'rebuild-create'
  | 'rebuild-copy'
  | 'rebuild-step'
  // SQLite schema diff: takes something away that is made again in the same transaction
  | 'replace'

export interface PlannedStatement {
  sql: string
  op: DesignOp
  /** index name for steps that may leave something behind on failure */
  indexName?: string
  /** how many changes one statement makes; 1 when not given */
  changes?: number
  /** what in a combined statement needs a yes from the user */
  reasons?: string[]
  /** SQLite schema diff: the table it makes, changes or drops */
  table?: string
  /** SQLite schema diff: what that table is called while it is rebuilt */
  temp?: string
  /** SQLite: a rebuild that leaves a column out */
  dropsData?: boolean
  /** MySQL: settings the server stores with a routine, trigger or event, so they have to be in force */
  session?: StatementSession
  /** MySQL: when this fails, puts back what the statement before it dropped */
  restore?: { sql: string; session: StatementSession }
}

export interface StatementSession {
  /** none is stored with a view */
  sqlMode?: string
  collation: string
  timeZone?: string
}

export interface DesignPlan {
  /** run in one transaction */
  statements: PlannedStatement[]
  /** run one by one after the commit (CONCURRENTLY, VALIDATE) */
  after: PlannedStatement[]
  /** what will lock or rewrite the table, and what goes away with a dropped column */
  warnings: string[]
  /** the draft cannot be applied until these are fixed */
  errors: string[]
  /** SQLite: the table is made anew, which can't happen inside a transaction */
  rebuild?: boolean
}

export function newColumn(key: string): DesignColumn {
  return {
    key,
    name: '',
    type: 'text',
    nullable: true,
    defaultExpr: '',
    comment: '',
    identity: '',
    generatedExpr: '',
    inherited: false,
    dropped: false,
    using: ''
  }
}

export function newConstraint(key: string, kind: DesignConstraint['kind']): DesignConstraint {
  return {
    key,
    name: '',
    kind,
    columns: [],
    check: '',
    refSchema: '',
    refTable: '',
    refColumns: [],
    onUpdate: 'a',
    onDelete: 'a',
    notValid: false,
    definition: '',
    dropped: false
  }
}

export function newIndex(key: string): DesignIndex {
  return {
    key,
    name: '',
    columns: [],
    unique: false,
    method: 'btree',
    where: '',
    concurrently: false,
    definition: '',
    expression: false,
    dropped: false
  }
}

export function emptyTable(schema: string): TableDesign {
  return { schema, name: '', comment: '', estimatedRows: 0, columns: [], constraints: [], indexes: [] }
}

/** a name PostgreSQL would choose, for the designer to fill in */
export function suggestName(
  design: TableDesign,
  kind: 'p' | 'u' | 'c' | 'f' | 'i',
  columnKeys: string[],
  dialect: SqlDialect = 'postgresql'
): string {
  // MySQL's primary key has no name of its own
  if (dialect === 'mysql' && kind === 'p') return ''
  // constraints rarely have one in SQLite; its indexes need one
  if (dialect === 'sqlite' && kind !== 'i') return ''
  const cols = columnKeys.map((k) => design.columns.find((c) => c.key === k)?.name).filter(Boolean)
  const suffix = { p: 'pkey', u: 'key', c: 'check', f: 'fkey', i: 'idx' }[kind]
  const parts = kind === 'p' ? [design.name, suffix] : [design.name, ...cols, suffix]
  return parts.filter(Boolean).join('_').slice(0, dialect === 'mysql' ? 64 : 63)
}

/** a short fingerprint of what the designer was built from; applying refuses if the table changed since */
export function designFingerprint(d: TableDesign): string {
  if (d.source) return [d.schema, d.originalName ?? '', d.source].join('\u0002')
  const parts = [
    d.schema,
    d.originalName ?? '',
    ...d.columns.map((c) => [c.key, c.name, c.type, c.nullable, c.defaultExpr, c.identity].join('\u0001')),
    ...d.constraints.map((c) => c.originalName ?? '').sort(),
    ...d.indexes.map((i) => i.originalName ?? '').sort()
  ]
  return parts.join('\u0002')
}

/**
 * Constraints and indexes that use a dropped column go away with it.
 * Returns the draft with those marked dropped, and their names.
 */
export function withCascadedDrops(draft: TableDesign): { design: TableDesign; cascaded: string[] } {
  const dropped = new Set(draft.columns.filter((c) => c.dropped).map((c) => c.key))
  if (dropped.size === 0) return { design: draft, cascaded: [] }
  const cascaded: string[] = []
  const constraints = draft.constraints.map((c) => {
    if (c.dropped || !c.originalName || !c.columns.some((k) => dropped.has(k))) return c
    cascaded.push(c.originalName)
    return { ...c, dropped: true }
  })
  const indexes = draft.indexes.map((i) => {
    if (i.dropped || !i.originalName || !i.columns.some((k) => dropped.has(k))) return i
    cascaded.push(i.originalName)
    return { ...i, dropped: true }
  })
  return { design: { ...draft, constraints, indexes }, cascaded }
}

// volatile defaults make ADD COLUMN rewrite every row; stable ones (now()) do not
const VOLATILE_DEFAULT = /\b(random|gen_random_uuid|uuid_generate_v\d\w*|clock_timestamp|timeofday|nextval)\s*\(/i
const SERIAL_TYPE = /^\s*(small|big)?serial\d?\s*$/i

export function columnDef(c: DesignColumn): string {
  let s = `${quoteIdent(c.name)} ${c.type.trim()}`
  if (c.collation) s += ` COLLATE ${c.collation}`
  if (c.generatedExpr) s += ` GENERATED ALWAYS AS (${c.generatedExpr}) ${c.virtual ? 'VIRTUAL' : 'STORED'}`
  else if (c.identity) s += ` GENERATED ${c.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`
  else if (c.defaultExpr.trim()) s += ` DEFAULT ${c.defaultExpr.trim()}`
  if (!c.nullable) s += ' NOT NULL'
  return s
}

function constraintBody(c: DesignConstraint, colName: (key: string) => string): string {
  if (c.definition) return c.definition
  const cols = (keys: string[]): string => keys.map((k) => quoteIdent(colName(k))).join(', ')
  switch (c.kind) {
    case 'p':
      return `PRIMARY KEY (${cols(c.columns)})`
    case 'u':
      return `UNIQUE (${cols(c.columns)})`
    case 'c':
      return `CHECK (${c.check.trim()})`
    case 'f': {
      let s = `FOREIGN KEY (${cols(c.columns)}) REFERENCES ${quoteIdent(c.refSchema)}.${quoteIdent(c.refTable)} (${c.refColumns
        .map(quoteIdent)
        .join(', ')})`
      if (c.onUpdate !== 'a') s += ` ON UPDATE ${FK_ACTIONS[c.onUpdate]}`
      if (c.onDelete !== 'a') s += ` ON DELETE ${FK_ACTIONS[c.onDelete]}`
      return s
    }
    case 'x':
      return c.definition
  }
}

function constraintClause(c: DesignConstraint, colName: (key: string) => string): string {
  const body = constraintBody(c, colName)
  return c.name.trim() ? `CONSTRAINT ${quoteIdent(c.name.trim())} ${body}` : body
}

function validate(d: TableDesign, isNew: boolean): string[] {
  const errors: string[] = []
  if (!d.name.trim()) errors.push('The table needs a name.')
  const live = d.columns.filter((c) => !c.dropped)
  if (isNew && live.length === 0) errors.push('Add at least one column.')
  const seen = new Set<string>()
  for (const c of live) {
    if (!c.name.trim()) errors.push('Every column needs a name.')
    else if (seen.has(c.name)) errors.push(`Two columns are named "${c.name}".`)
    seen.add(c.name)
    if (!c.type.trim()) errors.push(c.name.trim() ? `Column "${c.name}" needs a type.` : 'Every column needs a type.')
  }
  const liveKeys = new Set(live.map((c) => c.key))
  const label = (c: { name: string; kind?: string }): string => (c.name ? `"${c.name}"` : 'A new constraint')
  const pks = d.constraints.filter((c) => !c.dropped && c.kind === 'p')
  if (pks.length > 1) errors.push('A table can have only one primary key.')
  for (const c of d.constraints) {
    if (c.dropped || c.originalName || c.definition) continue
    if (c.kind === 'c') {
      if (!c.check.trim()) errors.push(`${label(c)} needs a CHECK expression.`)
      continue
    }
    if (c.columns.length === 0) errors.push(`${label(c)} needs at least one column.`)
    if (c.columns.some((k) => !liveKeys.has(k))) errors.push(`${label(c)} uses a column that is being dropped.`)
    if (c.kind === 'f') {
      if (!c.refTable.trim()) errors.push(`${label(c)} needs a referenced table.`)
      else if (c.refColumns.length !== c.columns.length)
        errors.push(`${label(c)} needs as many referenced columns as columns (${c.columns.length}).`)
    }
  }
  for (const i of d.indexes) {
    if (i.dropped || i.originalName || i.definition) continue
    const name = i.name ? `Index "${i.name}"` : 'A new index'
    if (i.columns.length === 0) errors.push(`${name} needs at least one column.`)
    if (i.columns.some((k) => !liveKeys.has(k))) errors.push(`${name} uses a column that is being dropped.`)
    if (i.concurrently && !i.name.trim()) errors.push('An index built concurrently needs a name.')
  }
  return [...new Set(errors)]
}

/**
 * Renames in an order that never collides: a rename waits while another live
 * item still has its target name, and a cycle (a↔b) goes through a temporary name.
 */
function orderRenames(
  items: Array<{ key: string; from: string; to: string }>,
  occupied: Map<string, string>
): Array<{ key: string; from: string; to: string }> {
  const out: Array<{ key: string; from: string; to: string }> = []
  const names = new Map(occupied) // name → key holding it
  const pending = items.map((r) => ({ ...r }))
  let tmp = 0
  while (pending.length) {
    const i = pending.findIndex((r) => !names.has(r.to) || names.get(r.to) === r.key)
    if (i >= 0) {
      const [r] = pending.splice(i, 1)
      names.delete(r.from)
      names.set(r.to, r.key)
      out.push(r)
      continue
    }
    // a target held by something that is not renamed never frees up: the draft
    // has a duplicate name (validation reports it); emit as is and stop waiting
    const pendingKeys = new Set(pending.map((p) => p.key))
    const stuck = pending.findIndex((p) => !pendingKeys.has(names.get(p.to)!))
    if (stuck >= 0) {
      const [r] = pending.splice(stuck, 1)
      out.push(r)
      continue
    }
    // every rename waits on another: break the cycle with a temporary name
    const r = pending[0]
    let t: string
    do t = `odg_tmp_${++tmp}_${r.from}`.slice(0, 63)
    while (names.has(t))
    names.delete(r.from)
    names.set(t, r.key)
    out.push({ key: r.key, from: r.from, to: t })
    r.from = t
  }
  return out
}

/** The statements that turn `original` (null: a new table) into `draft`. */
export function planDesign(original: TableDesign | null, draftIn: TableDesign): DesignPlan {
  const { design: draft, cascaded } = withCascadedDrops(draftIn)
  const errors = validate(draft, !original)
  const warnings: string[] = []
  const statements: PlannedStatement[] = []
  const after: PlannedStatement[] = []
  const schema = quoteIdent(draft.schema)
  const colName = (key: string): string => draft.columns.find((c) => c.key === key)?.name ?? key
  const comment = (text: string): string => (text.trim() ? quoteLiteral(text) : 'NULL')

  if (!original) {
    const table = `${schema}.${quoteIdent(draft.name.trim())}`
    const live = draft.columns.filter((c) => !c.dropped)
    const lines = [
      ...live.map(columnDef),
      ...draft.constraints.filter((c) => !c.dropped).map((c) => constraintClause(c, colName))
    ]
    statements.push({ sql: `CREATE TABLE ${table} (\n  ${lines.join(',\n  ')}\n)`, op: 'create-table' })
    if (draft.comment.trim()) statements.push({ sql: `COMMENT ON TABLE ${table} IS ${comment(draft.comment)}`, op: 'comment' })
    for (const c of live) {
      if (c.comment.trim())
        statements.push({ sql: `COMMENT ON COLUMN ${table}.${quoteIdent(c.name)} IS ${comment(c.comment)}`, op: 'comment' })
    }
    for (const i of draft.indexes.filter((x) => !x.dropped)) statements.push(createIndex(i, table, colName, false))
    return { statements, after, warnings, errors }
  }

  const table = `${schema}.${quoteIdent(original.originalName ?? original.name)}`
  // steps after the commit see the table under its final name
  const finalTable = `${schema}.${quoteIdent(draft.name.trim())}`
  const alter = (rest: string): string => `ALTER TABLE ${table} ${rest}`
  const origCols = new Map(original.columns.map((c) => [c.key, c]))
  const origCons = new Map(original.constraints.map((c) => [c.key, c]))
  const origIdx = new Map(original.indexes.map((i) => [i.key, i]))
  const rows = original.estimatedRows
  const many = rows >= 1 ? ` (about ${Math.round(rows).toLocaleString('en-US')} rows)` : ''
  const hasRows = rows !== 0

  if (cascaded.length) warnings.push(`Dropped with their columns: ${cascaded.join(', ')}.`)

  // 1. drop constraints (foreign keys first) and indexes
  const droppedCons = draft.constraints.filter((c) => c.dropped && c.originalName)
  droppedCons.sort((a, b) => Number(b.kind === 'f') - Number(a.kind === 'f'))
  for (const c of droppedCons)
    statements.push({ sql: alter(`DROP CONSTRAINT ${quoteIdent(c.originalName!)}`), op: 'drop-constraint' })
  for (const i of draft.indexes.filter((x) => x.dropped && x.originalName))
    statements.push({ sql: `DROP INDEX ${schema}.${quoteIdent(i.originalName!)}`, op: 'drop-index' })

  // 2. drop columns (before renames, so a renamed column may take a dropped one's name)
  for (const c of draft.columns) {
    const o = origCols.get(c.key)
    if (c.dropped && o) statements.push({ sql: alter(`DROP COLUMN ${quoteIdent(o.name)}`), op: 'drop-column' })
  }

  // 3. renames: columns, then constraints and indexes (they share one namespace)
  const liveOrig = draft.columns.filter((c) => !c.dropped && origCols.has(c.key))
  const colRenames = liveOrig
    .filter((c) => c.name !== origCols.get(c.key)!.name)
    .map((c) => ({ key: c.key, from: origCols.get(c.key)!.name, to: c.name }))
  const colOccupied = new Map(liveOrig.map((c) => [origCols.get(c.key)!.name, c.key]))
  for (const r of orderRenames(colRenames, colOccupied))
    statements.push({ sql: alter(`RENAME COLUMN ${quoteIdent(r.from)} TO ${quoteIdent(r.to)}`), op: 'rename-column' })

  const keptCons = draft.constraints.filter((c) => !c.dropped && c.originalName)
  const keptIdx = draft.indexes.filter((i) => !i.dropped && i.originalName)
  const relRenames = [
    ...keptCons.filter((c) => c.name.trim() && c.name !== c.originalName).map((c) => ({ key: c.key, from: c.originalName!, to: c.name })),
    ...keptIdx.filter((i) => i.name.trim() && i.name !== i.originalName).map((i) => ({ key: i.key, from: i.originalName!, to: i.name }))
  ]
  const relOccupied = new Map<string, string>([
    ...keptCons.map((c) => [c.originalName!, c.key] as [string, string]),
    ...keptIdx.map((i) => [i.originalName!, i.key] as [string, string])
  ])
  const isCon = new Set(keptCons.map((c) => c.key))
  for (const r of orderRenames(relRenames, relOccupied)) {
    statements.push(
      isCon.has(r.key)
        ? { sql: alter(`RENAME CONSTRAINT ${quoteIdent(r.from)} TO ${quoteIdent(r.to)}`), op: 'rename-constraint' }
        : { sql: `ALTER INDEX ${schema}.${quoteIdent(r.from)} RENAME TO ${quoteIdent(r.to)}`, op: 'rename-index' }
    )
  }

  // 4. add columns
  for (const c of draft.columns) {
    if (c.dropped || origCols.has(c.key)) continue
    statements.push({ sql: alter(`ADD COLUMN ${columnDef(c)}`), op: 'add-column' })
    if (SERIAL_TYPE.test(c.type) || VOLATILE_DEFAULT.test(c.defaultExpr) || c.identity)
      warnings.push(`Adding "${c.name}" fills every existing row and rewrites the table${many}, blocking it meanwhile.`)
    else if (!c.nullable && !c.defaultExpr.trim() && hasRows)
      warnings.push(`"${c.name}" is NOT NULL without a default: adding it fails if the table has rows.`)
  }

  // 5. change existing columns: type, default, nullability
  for (const c of draft.columns) {
    const o = origCols.get(c.key)
    if (!o || c.dropped) continue
    const col = quoteIdent(c.name)
    const typeChanged = c.type.trim() !== o.type
    const def = c.defaultExpr.trim()
    if (o.identity && !c.identity) statements.push({ sql: alter(`ALTER COLUMN ${col} DROP IDENTITY`), op: 'alter-identity' })
    if (typeChanged) {
      // the old default may not cast to the new type: take it off around the change
      if (o.defaultExpr) statements.push({ sql: alter(`ALTER COLUMN ${col} DROP DEFAULT`), op: 'drop-default' })
      const using = c.using.trim() ? ` USING ${c.using.trim()}` : ''
      statements.push({ sql: alter(`ALTER COLUMN ${col} TYPE ${c.type.trim()}${using}`), op: 'alter-type' })
      if (def) statements.push({ sql: alter(`ALTER COLUMN ${col} SET DEFAULT ${def}`), op: 'set-default' })
      warnings.push(`Changing the type of "${c.name}" can rewrite the table${many} and blocks reads and writes while it runs.`)
    } else if (def !== o.defaultExpr) {
      statements.push(
        def
          ? { sql: alter(`ALTER COLUMN ${col} SET DEFAULT ${def}`), op: 'set-default' }
          : { sql: alter(`ALTER COLUMN ${col} DROP DEFAULT`), op: 'drop-default' }
      )
    }
    if (o.nullable && !c.nullable) {
      statements.push({ sql: alter(`ALTER COLUMN ${col} SET NOT NULL`), op: 'set-not-null' })
      warnings.push(`NOT NULL on "${c.name}" reads the whole table${many} to check it, blocking writes meanwhile.`)
    } else if (!o.nullable && c.nullable) {
      statements.push({ sql: alter(`ALTER COLUMN ${col} DROP NOT NULL`), op: 'drop-not-null' })
    }
    if (c.identity && c.identity !== o.identity) {
      const kind = c.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'
      statements.push({
        sql: alter(`ALTER COLUMN ${col} ${o.identity ? `SET GENERATED ${kind}` : `ADD GENERATED ${kind} AS IDENTITY`}`),
        op: 'alter-identity'
      })
      if (!o.identity && hasRows)
        warnings.push(`"${c.name}" becomes an identity column that starts counting at 1: set its sequence past the existing values.`)
    }
  }

  // 6. comments (the table is still under its old name)
  for (const c of draft.columns) {
    if (c.dropped) continue
    const o = origCols.get(c.key)
    if ((o ? o.comment : '') !== c.comment && (o || c.comment.trim()))
      statements.push({ sql: `COMMENT ON COLUMN ${table}.${quoteIdent(c.name)} IS ${comment(c.comment)}`, op: 'comment' })
  }
  if (draft.comment !== original.comment)
    statements.push({ sql: `COMMENT ON TABLE ${table} IS ${comment(draft.comment)}`, op: 'comment' })

  // 7. new primary key, unique and check constraints
  const newCons = draft.constraints.filter((c) => !c.dropped && !origCons.has(c.key))
  for (const c of newCons.filter((x) => x.kind !== 'f')) {
    statements.push({ sql: alter(`ADD ${constraintClause(c, colName)}`), op: 'add-constraint' })
    if (c.kind === 'p' || c.kind === 'u')
      warnings.push(`${c.kind === 'p' ? 'The primary key' : `Unique "${c.name || 'constraint'}"`} builds an index${many}, blocking writes meanwhile.`)
  }

  // 8. new indexes
  for (const i of draft.indexes) {
    if (i.dropped || origIdx.has(i.key)) continue
    if (i.concurrently) after.push(createIndex(i, finalTable, colName, true))
    else {
      statements.push(createIndex(i, table, colName, false))
      if (hasRows) warnings.push(`Building index "${i.name || 'new index'}" blocks writes to the table${many} until it is done.`)
    }
  }

  // 9. foreign keys last: they may need a unique key added above
  for (const c of newCons.filter((x) => x.kind === 'f')) {
    const clause = constraintClause(c, colName) + (c.notValid ? ' NOT VALID' : '')
    statements.push({ sql: alter(`ADD ${clause}`), op: 'add-foreign-key' })
    if (c.notValid && c.name.trim())
      after.push({ sql: `ALTER TABLE ${finalTable} VALIDATE CONSTRAINT ${quoteIdent(c.name.trim())}`, op: 'validate-constraint' })
    else if (!c.notValid && hasRows)
      warnings.push(`Foreign key "${c.name || 'new'}" checks every existing row${many} while the table is locked.`)
  }
  if (newCons.some((c) => c.kind === 'f' && c.notValid && !c.name.trim()))
    errors.push('A foreign key checked later needs a name.')

  // 10. the table's own name, last: everything above uses the old one
  if (draft.name.trim() && draft.name !== (original.originalName ?? original.name))
    statements.push({ sql: alter(`RENAME TO ${quoteIdent(draft.name.trim())}`), op: 'rename-table' })

  // after-steps use the final name
  return { statements, after, warnings, errors }
}

function createIndex(i: DesignIndex, table: string, colName: (key: string) => string, concurrently: boolean): PlannedStatement {
  if (i.definition) return { sql: i.definition, op: 'create-index', indexName: i.name }
  const name = i.name.trim() ? ` ${quoteIdent(i.name.trim())}` : ''
  const method = i.method && i.method !== 'btree' ? ` USING ${i.method}` : ''
  const where = i.where.trim() ? ` WHERE ${i.where.trim()}` : ''
  const cols = i.columns.map((k) => quoteIdent(colName(k))).join(', ')
  return {
    sql: `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX${concurrently ? ' CONCURRENTLY' : ''}${name} ON ${table}${method} (${cols})${where}`,
    op: concurrently ? 'create-index-concurrently' : 'create-index',
    indexName: i.name.trim() || undefined
  }
}

/**
 * The whole change as one script, for "Open in editor". Inside the user's
 * open transaction it has no BEGIN/COMMIT: a COMMIT would end their work too.
 */
export function planAsScript(plan: DesignPlan, inTransaction = false): string {
  const body = plan.statements.map((s) => s.sql + ';').join('\n\n')
  if (inTransaction) return `-- joins your open transaction\n\n${body}\n`
  const tail = plan.after.length
    ? '\n\n-- run after the commit, outside a transaction\n' + plan.after.map((s) => s.sql + ';').join('\n\n')
    : ''
  return `BEGIN;\n\n${body}\n\nCOMMIT;${tail}\n`
}

const DANGEROUS_OPS: Partial<Record<DesignOp, string>> = {
  'drop-column': 'drops a column and its data',
  'alter-type': 'changes a column type',
  'drop-index': 'drops an index',
  'drop-constraint': 'drops a constraint'
}

/**
 * SQLite: the DROP TABLE of a rebuild loses nothing, and the DROP INDEX of a
 * rename neither. The step that makes the new table is judged for all of them.
 */
function judgedAs(s: PlannedStatement): string {
  if (s.op === 'rebuild-create') return s.dropsData ? 'ALTER TABLE t DROP COLUMN c' : 'ALTER TABLE t ADD c'
  if (s.op === 'rebuild-copy' || s.op === 'rebuild-step') return 'SELECT 1'
  if (s.op === 'rename-index' || s.op === 'replace') return 'ALTER TABLE t ADD c'
  return s.sql
}

/**
 * The designer's safety decision: the editor's, plus a question about changes
 * that read as a harmless ALTER to the statement classifier.
 */
export function assessDesign(plan: DesignPlan, ctx: SafetyContext): SafetyVerdict {
  const all = [...plan.statements, ...plan.after]
  const base = assessStatements(all.map(judgedAs), ctx)
  if (base.action === 'block') return base
  const flagged = base.action === 'confirm' ? base.flagged.map((f) => ({ ...f, text: all[f.index].sql })) : []
  if (ctx.protection.confirmDangerous || ctx.production) {
    all.forEach((s, index) => {
      const at = flagged.findIndex((f) => f.index === index)
      if (s.reasons?.length) {
        // a combined ALTER: name every dangerous part, not only the first one found
        const reason = s.reasons.join('; ')
        if (at >= 0) flagged[at] = { ...flagged[at], reason }
        else flagged.push({ index, kind: 'ALTER', text: s.sql, reason })
        return
      }
      const reason = DANGEROUS_OPS[s.op]
      if (reason && at < 0) flagged.push({ index, kind: 'ALTER', text: s.sql, reason })
    })
  }
  flagged.sort((a, b) => a.index - b.index)
  return flagged.length ? { action: 'confirm', flagged } : { action: 'run' }
}
