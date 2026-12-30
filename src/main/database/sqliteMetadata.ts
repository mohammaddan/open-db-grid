// SQLite catalog queries for the explorer, structure view, search and editing.
//
// A "schema" in the shared models is a database of the connection: "main" is
// the file itself, "temp" its temporary tables, others come from ATTACH.

import type { ImportKey } from '@shared/models/importData'
import type {
  ExplorerNode,
  ExploreSource,
  TableColumnMeta,
  TableConstraintInfo,
  TableForeignKeyInfo,
  TableIndexInfo,
  TableSearchResult,
  TableStructureInfo,
  TableTriggerInfo
} from '@shared/models/explorer'
import type { ForeignKeyRef } from '@shared/models/result'
import { quoteIdentIn } from '@shared/sql/dialect'
import { sqliteAffinity, sqliteNameOf, sqliteTokens, type SqliteAffinity } from '@shared/sql/sqliteTokens'
import type { SqliteConn } from './SqliteProcess'
import { DatabaseError } from './errors'

const q = (name: string): string => quoteIdentIn('sqlite', name)
/** SQLite's own tables: names starting with sqlite_ are reserved for them */
const NOT_INTERNAL = `name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`

/** rows of a catalog query as objects */
export async function sqliteRows<T>(c: SqliteConn, sql: string, params?: unknown[]): Promise<T[]> {
  const r = await c.query(sql, { params })
  return r.rows.map((row) => Object.fromEntries(r.columns.map((col, i) => [col.name, row[i]])) as T)
}

function node(kind: ExplorerNode['kind'], name: string, key: string, hasChildren: boolean, extra: Partial<ExplorerNode> = {}): ExplorerNode {
  return { kind, name, key, hasChildren, ...extra }
}

export async function databases(c: SqliteConn): Promise<string[]> {
  const rows = await sqliteRows<{ name: string }>(c, 'PRAGMA database_list')
  const names: string[] = []
  for (const r of rows) {
    // the temporary database is always there: worth showing once it holds something
    if (r.name === 'temp' && (await tableNames(c, 'temp', 'table')).length + (await tableNames(c, 'temp', 'view')).length === 0) continue
    names.push(r.name)
  }
  return names
}

/** tables a virtual table (full-text search, R-tree) keeps its data in */
async function shadowTables(c: SqliteConn, schema: string): Promise<Set<string>> {
  try {
    const rows = await sqliteRows<{ name: string }>(c, `SELECT name FROM pragma_table_list WHERE schema = ? AND type = 'shadow'`, [schema])
    return new Set(rows.map((r) => r.name))
  } catch {
    // a virtual table whose module isn't built in makes the list fail
    return new Set()
  }
}

async function tableNames(c: SqliteConn, schema: string, type: 'table' | 'view'): Promise<string[]> {
  const rows = await sqliteRows<{ name: string }>(
    c,
    `SELECT name FROM ${q(schema)}.sqlite_schema WHERE type = '${type}' AND ${NOT_INTERNAL} ORDER BY name COLLATE NOCASE`
  )
  if (type === 'view') return rows.map((r) => r.name)
  const shadow = await shadowTables(c, schema)
  return rows.map((r) => r.name).filter((n) => !shadow.has(n))
}

export async function exploreSqlite(c: SqliteConn, source: ExploreSource): Promise<ExplorerNode[]> {
  switch (source.kind) {
    case 'roots':
      return [node('schemas', 'Databases', 'schemas', true)]
    case 'schemas': {
      const out: ExplorerNode[] = []
      for (const name of await databases(c)) {
        out.push(node('schema', name, `schema:${name}`, true, { count: (await tableNames(c, name, 'table')).length }))
      }
      return out
    }
    case 'schema-sections':
      return [
        node('tables', 'Tables', `tables:${source.schema}`, true),
        node('views', 'Views', `views:${source.schema}`, true)
      ]
    case 'table-sections': {
      const id = `${source.schema}:${source.table}`
      return [
        node('columns', 'Columns', `table-columns:${id}`, true),
        node('indexes', 'Indexes', `table-indexes:${id}`, true),
        node('foreign-keys', 'Foreign Keys', `table-fks:${id}`, true),
        node('constraints', 'Constraints', `table-constraints:${id}`, true),
        node('triggers', 'Triggers', `table-triggers:${id}`, true)
      ]
    }
    case 'schema-tables':
    case 'schema-views': {
      const view = source.kind === 'schema-views'
      return (await tableNames(c, source.schema, view ? 'view' : 'table')).map((name) =>
        node(view ? 'view' : 'table', name, `${view ? 'view-columns' : 'table'}:${source.schema}:${name}`, true, {
          meta: { schema: source.schema, table: name }
        })
      )
    }
    case 'table-columns':
    case 'view-columns':
      return (await sqliteTable(c, source.schema, source.table)).columns.map((col) =>
        node('column', col.name, `column:${source.schema}:${source.table}:${col.name}`, false, {
          meta: { dataType: col.dataType, nullable: col.nullable, isPk: col.isPk }
        })
      )
    case 'table-indexes':
      return (await sqliteIndexes(c, source.schema, source.table)).map((i) =>
        node('index', i.name, `index:${source.schema}:${source.table}:${i.name}`, false, {
          comment: i.definition,
          meta: { schema: source.schema, table: source.table, isPrimary: i.isPrimary, isUnique: i.isUnique, definition: i.definition }
        })
      )
    case 'table-fks':
      return (await foreignKeyDefs(c, source.schema, source.table)).map((f) =>
        node('foreign-key', f.name, `foreign-key:${source.schema}:${source.table}:${f.name}`, false, {
          comment: f.definition,
          meta: { schema: source.schema, table: source.table, definition: f.definition }
        })
      )
    case 'table-constraints':
      return (await constraints(c, source.schema, source.table))
        .filter((x) => x.type !== 'FOREIGN KEY')
        .map((x) =>
          node('constraint', `${x.name} (${x.type.toLowerCase()})`, `constraint:${source.schema}:${source.table}:${x.name}`, false, {
            comment: x.definition
          })
        )
    case 'table-triggers':
      return (await triggers(c, source.schema, source.table)).map((t) =>
        node('trigger', t.name, `trigger:${source.schema}:${source.table}:${t.name}`, false, { comment: t.definition })
      )
    default:
      return []
  }
}

export interface SqliteTableInfo {
  kind: 'table' | 'view'
  virtual: boolean
  columns: TableColumnMeta[]
  /** primary-key columns in key order */
  pk: string[]
  /** the primary key is the rowid itself (INTEGER PRIMARY KEY) */
  rowidAlias: string | null
  /** a name that reads the rowid; null when the table has none, or its columns take all three */
  rowidName: string | null
  affinity: Record<string, SqliteAffinity>
  /** the CREATE statement as stored */
  sql: string | null
}

export async function sqliteTable(c: SqliteConn, schema: string, table: string): Promise<SqliteTableInfo> {
  const obj = await sqliteRows<{ type: string; sql: string | null }>(
    c,
    `SELECT type, sql FROM ${q(schema)}.sqlite_schema WHERE type IN ('table', 'view') AND name = ? COLLATE NOCASE`,
    [table]
  )
  const cols = await sqliteRows<{ cid: number; name: string; type: string; notnull: number; dflt_value: string | null; pk: number; hidden: number }>(
    c,
    'SELECT * FROM pragma_table_xinfo(?, ?)',
    [table, schema]
  )
  const view = obj[0]?.type === 'view'
  const virtual = /^\s*CREATE\s+VIRTUAL\b/i.test(obj[0]?.sql ?? '')
  // hidden = 1: a virtual table's inner columns, which SELECT * leaves out too
  const shown = cols.filter((x) => x.hidden !== 1)
  const pkCols = shown.filter((x) => x.pk > 0).sort((a, b) => a.pk - b.pk)
  let rowidName: string | null = null
  let rowidAlias: string | null = null
  if (!view && obj.length > 0) {
    const taken = new Set(cols.map((x) => x.name.toLowerCase()))
    const candidate = ['rowid', '_rowid_', 'oid'].find((n) => !taken.has(n)) ?? null
    // WITHOUT ROWID tables, and some virtual ones, have none: preparing the SELECT tells
    if (candidate) {
      const has = await c.describe(`SELECT ${q(candidate)} FROM ${q(schema)}.${q(table)}`).then(
        (d) => ({ source: d[0]?.column ?? null }),
        () => null
      )
      if (has) {
        rowidName = candidate
        // SQLite itself names the column that stands for the rowid
        rowidAlias = pkCols.length === 1 && has.source === pkCols[0].name ? pkCols[0].name : null
      }
    }
  }
  const withoutRowid = !view && !virtual && obj.length > 0 && !rowidName && pkCols.length > 0
  return {
    kind: view ? 'view' : 'table',
    virtual,
    columns: shown.map((x, i) => ({
      name: x.name,
      dataType: x.type,
      nullable: x.notnull === 0 && x.name !== rowidAlias && !(withoutRowid && x.pk > 0),
      isPk: x.pk > 0,
      position: i + 1,
      defaultValue: x.dflt_value,
      comment: null,
      // filled in when left out, like an identity column that takes a value too
      identity: x.name === rowidAlias ? 'd' : '',
      generated: x.hidden === 2 || x.hidden === 3
    })),
    pk: pkCols.map((x) => x.name),
    rowidAlias,
    rowidName,
    affinity: Object.fromEntries(shown.map((x) => [x.name, sqliteAffinity(x.type)])),
    sql: obj[0]?.sql ?? null
  }
}

async function sqliteIndexes(c: SqliteConn, schema: string, table: string): Promise<TableIndexInfo[]> {
  const list = await sqliteRows<{ name: string; unique: number; origin: string; partial: number }>(
    c,
    'SELECT name, "unique", origin, partial FROM pragma_index_list(?, ?) ORDER BY origin <> \'pk\', name',
    [table, schema]
  )
  const out: TableIndexInfo[] = []
  for (const i of list) {
    const parts = await sqliteRows<{ name: string | null }>(c, 'SELECT name FROM pragma_index_info(?, ?) ORDER BY seqno', [i.name, schema])
    const sql = (
      await sqliteRows<{ sql: string | null }>(c, `SELECT sql FROM ${q(schema)}.sqlite_schema WHERE type = 'index' AND name = ?`, [i.name])
    )[0]?.sql
    const names = parts.map((p) => p.name).filter((n): n is string => n !== null)
    out.push({
      name: i.name,
      // an index made by a constraint has no statement of its own
      definition: sql ?? `${i.origin === 'pk' ? 'PRIMARY KEY' : 'UNIQUE'} (${names.map(q).join(', ')})`,
      isPrimary: i.origin === 'pk',
      isUnique: i.unique === 1,
      columns: names
    })
  }
  return out
}

/** outgoing foreign keys with the table and columns they point at */
export async function sqliteForeignKeys(
  c: SqliteConn,
  schema: string,
  table: string
): Promise<(ForeignKeyRef & { onDelete: string; onUpdate: string })[]> {
  const rows = await sqliteRows<{ id: number; from: string; table: string; to: string | null; on_update: string; on_delete: string }>(
    c,
    'SELECT id, "from", "table", "to", on_update, on_delete FROM pragma_foreign_key_list(?, ?) ORDER BY id DESC, seq',
    [table, schema]
  )
  const byId = new Map<number, ForeignKeyRef & { onDelete: string; onUpdate: string; open: boolean }>()
  for (const r of rows) {
    let fk = byId.get(r.id)
    if (!fk) {
      fk = { name: '', columns: [], refSchema: schema, refTable: r.table, refColumns: [], onDelete: r.on_delete, onUpdate: r.on_update, open: false }
      byId.set(r.id, fk)
    }
    fk.columns.push(r.from)
    if (r.to === null) fk.open = true
    else fk.refColumns.push(r.to)
  }
  const out: (ForeignKeyRef & { onDelete: string; onUpdate: string })[] = []
  const used = new Set<string>()
  for (const { open, ...fk } of byId.values()) {
    // REFERENCES t without columns means t's primary key
    if (open) fk.refColumns = (await sqliteTable(c, schema, fk.refTable)).pk
    // SQLite doesn't report the names given to foreign keys
    let name = fk.columns.join(', ')
    for (let n = 2; used.has(name); n++) name = `${fk.columns.join(', ')} (${n})`
    used.add(name)
    out.push({ ...fk, name })
  }
  return out.filter((fk) => fk.refColumns.length === fk.columns.length)
}

async function foreignKeyDefs(c: SqliteConn, schema: string, table: string): Promise<TableForeignKeyInfo[]> {
  return (await sqliteForeignKeys(c, schema, table)).map((fk) => ({
    name: fk.name,
    definition:
      `FOREIGN KEY (${fk.columns.map(q).join(', ')}) REFERENCES ${q(fk.refTable)} (${fk.refColumns.map(q).join(', ')})` +
      (fk.onDelete !== 'NO ACTION' ? ` ON DELETE ${fk.onDelete}` : '') +
      (fk.onUpdate !== 'NO ACTION' ? ` ON UPDATE ${fk.onUpdate}` : '')
  }))
}

/** CHECK constraints, read from the CREATE TABLE statement: no PRAGMA lists them */
export function checkConstraints(createSql: string): { name: string | null; definition: string }[] {
  const t = sqliteTokens(createSql).filter((x) => x.type !== 'comment')
  const out: { name: string | null; definition: string }[] = []
  for (let i = 0; i < t.length; i++) {
    if (t[i].type !== 'word' || t[i].text.toUpperCase() !== 'CHECK' || t[i + 1]?.text !== '(') continue
    let depth = 0
    let j = i + 1
    for (; j < t.length; j++) {
      if (t[j].text === '(') depth++
      else if (t[j].text === ')' && --depth === 0) break
    }
    if (j >= t.length) break
    const named = t[i - 2]?.text.toUpperCase() === 'CONSTRAINT'
    out.push({ name: named ? sqliteNameOf(t[i - 1]) : null, definition: createSql.slice(t[i].start, t[j].end) })
    i = j
  }
  return out
}

async function constraints(c: SqliteConn, schema: string, table: string): Promise<TableConstraintInfo[]> {
  const info = await sqliteTable(c, schema, table)
  const out: TableConstraintInfo[] = []
  if (info.pk.length) out.push({ name: 'primary key', type: 'PRIMARY KEY', definition: `PRIMARY KEY (${info.pk.map(q).join(', ')})` })
  const uniques = await sqliteRows<{ name: string }>(c, `SELECT name FROM pragma_index_list(?, ?) WHERE origin = 'u' ORDER BY name`, [table, schema])
  const indexes = new Map((await sqliteIndexes(c, schema, table)).map((i) => [i.name, i]))
  for (const u of uniques) {
    out.push({ name: u.name, type: 'UNIQUE', definition: `UNIQUE (${(indexes.get(u.name)?.columns ?? []).map(q).join(', ')})` })
  }
  checkConstraints(info.sql ?? '').forEach((x, i) => out.push({ name: x.name ?? `check ${i + 1}`, type: 'CHECK', definition: x.definition }))
  for (const f of await foreignKeyDefs(c, schema, table)) out.push({ name: f.name, type: 'FOREIGN KEY', definition: f.definition })
  return out
}

async function triggers(c: SqliteConn, schema: string, table: string): Promise<TableTriggerInfo[]> {
  const rows = await sqliteRows<{ name: string; sql: string }>(
    c,
    `SELECT name, sql FROM ${q(schema)}.sqlite_schema WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE ORDER BY name`,
    [table]
  )
  return rows.map((r) => ({ name: r.name, definition: r.sql, enabled: 'enabled' }))
}

export async function sqliteStructure(c: SqliteConn, schema: string, table: string): Promise<TableStructureInfo> {
  const info = await sqliteTable(c, schema, table)
  if (info.columns.length === 0) throw new DatabaseError({ message: `There is no table or view named "${table}" in ${schema}.` })
  const view = info.kind === 'view'
  const indexes = view ? [] : await sqliteIndexes(c, schema, table)
  const trig = await triggers(c, schema, table)
  // the statements exactly as the file keeps them
  const own = await sqliteRows<{ sql: string }>(
    c,
    `SELECT sql FROM ${q(schema)}.sqlite_schema WHERE type = 'index' AND tbl_name = ? COLLATE NOCASE AND sql IS NOT NULL ORDER BY name`,
    [table]
  )
  return {
    schema,
    table,
    kind: info.kind,
    columns: info.columns,
    indexes,
    constraints: view ? [] : await constraints(c, schema, table),
    foreignKeys: view ? [] : await foreignKeyDefs(c, schema, table),
    triggers: trig,
    ddl: info.sql ? [info.sql, ...own.map((r) => r.sql), ...trig.map((t) => t.definition)].map((s) => s + ';').join('\n\n') : undefined
  }
}

export async function sqliteSearchTables(c: SqliteConn, query: string, loose = false): Promise<TableSearchResult[]> {
  const text = query.trim().toLowerCase()
  const out: TableSearchResult[] = []
  const inOrder = (name: string): boolean => {
    let from = 0
    return [...text].every((ch) => (from = name.indexOf(ch, from) + 1) > 0)
  }
  for (const schema of await databases(c)) {
    for (const kind of ['table', 'view'] as const) {
      for (const name of await tableNames(c, schema, kind)) {
        const lower = name.toLowerCase()
        if (lower.includes(text) || (loose && inOrder(lower))) out.push({ schema, name, kind })
      }
    }
  }
  const rank = (name: string): number => {
    const at = name.toLowerCase().indexOf(text)
    return at < 0 ? 1000 : at
  }
  return out
    .sort((a, b) => (loose ? rank(a.name) - rank(b.name) || a.name.length - b.name.length : 0) || a.name.localeCompare(b.name))
    .slice(0, 200)
}

/** the row count ANALYZE stored, for a table too big to count now */
export async function sqliteEstimateRows(c: SqliteConn, schema: string, table: string): Promise<number | undefined> {
  const rows = await sqliteRows<{ stat: string }>(c, `SELECT stat FROM ${q(schema)}.sqlite_stat1 WHERE tbl = ? COLLATE NOCASE`, [table])
  const n = Math.max(...rows.map((r) => Number(String(r.stat).split(' ')[0])).filter(Number.isFinite))
  return Number.isFinite(n) ? n : undefined
}

/** keys an import can match rows by: whole unique indexes on plain columns, and the rowid's own column */
export async function sqliteImportKeys(c: SqliteConn, schema: string, table: string): Promise<ImportKey[]> {
  const { pk } = await sqliteTable(c, schema, table)
  const list = await sqliteRows<{ name: string; origin: string; partial: number }>(
    c,
    `SELECT name, origin, partial FROM pragma_index_list(?, ?) WHERE "unique" = 1 ORDER BY origin <> 'pk', name`,
    [table, schema]
  )
  const keys: ImportKey[] = []
  for (const i of list) {
    if (i.partial) continue
    const parts = await sqliteRows<{ name: string | null; coll: string }>(
      c,
      'SELECT name, coll FROM pragma_index_xinfo(?, ?) WHERE key = 1 ORDER BY seqno',
      [i.name, schema]
    )
    if (parts.length === 0 || parts.some((p) => p.name === null)) continue
    keys.push({ name: i.name, columns: parts.map((p) => p.name!), primary: i.origin === 'pk', collations: parts.map((p) => p.coll) })
  }
  // INTEGER PRIMARY KEY has no index of its own
  if (pk.length && !keys.some((k) => k.primary)) keys.unshift({ name: 'PRIMARY KEY', columns: pk, primary: true, collations: pk.map(() => 'BINARY') })
  return keys
}
