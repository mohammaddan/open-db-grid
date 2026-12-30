// MySQL catalog queries for the explorer, structure view, search and editing.
//
// MySQL has no schemas inside a database: a "schema" in the shared models is
// a MySQL database. Every column read from information_schema is aliased:
// MySQL 8 returns their names in upper case otherwise.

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

/** runs one query and gives back its rows */
export interface MyQuery {
  rows<T>(sql: string, params?: unknown[]): Promise<T[]>
}

/** databases MySQL keeps for itself */
export const SYSTEM_DATABASES = ['mysql', 'information_schema', 'performance_schema', 'sys']
const NOT_SYSTEM = `NOT IN (${SYSTEM_DATABASES.map((d) => `'${d}'`).join(', ')})`

const q = (name: string): string => quoteIdentIn('mysql', name)

function node(
  kind: ExplorerNode['kind'],
  name: string,
  key: string,
  hasChildren: boolean,
  extra: Partial<ExplorerNode> = {}
): ExplorerNode {
  return { kind, name, key, hasChildren, ...extra }
}

export async function exploreMysql(db: MyQuery, source: ExploreSource): Promise<ExplorerNode[]> {
  switch (source.kind) {
    case 'roots':
      // one level: MySQL databases play the part of schemas
      return [node('schemas', 'Databases', 'schemas', true)]

    case 'databases':
      // the connection switcher reconnects to another PostgreSQL database;
      // on MySQL every database is in the tree already
      return []

    case 'schemas': {
      const rows = await db.rows<{ name: string; count: number | string }>(
        `SELECT s.SCHEMA_NAME AS name,
                (SELECT COUNT(*) FROM information_schema.TABLES t
                  WHERE t.TABLE_SCHEMA = s.SCHEMA_NAME AND t.TABLE_TYPE = 'BASE TABLE') AS count
           FROM information_schema.SCHEMATA s
          WHERE s.SCHEMA_NAME ${NOT_SYSTEM}
          ORDER BY s.SCHEMA_NAME`
      )
      return rows.map((r) => node('schema', r.name, `schema:${r.name}`, true, { count: Number(r.count) }))
    }

    case 'schema-sections': {
      const s = source.schema
      return [
        node('tables', 'Tables', `tables:${s}`, true),
        node('views', 'Views', `views:${s}`, true),
        node('functions', 'Functions', `functions:${s}`, true),
        node('procedures', 'Procedures', `procedures:${s}`, true)
      ]
    }

    case 'table-sections': {
      const s = source.schema
      const t = source.table
      return [
        node('columns', 'Columns', `table-columns:${s}:${t}`, true),
        node('indexes', 'Indexes', `table-indexes:${s}:${t}`, true),
        node('foreign-keys', 'Foreign Keys', `table-fks:${s}:${t}`, true),
        node('constraints', 'Constraints', `table-constraints:${s}:${t}`, true),
        node('triggers', 'Triggers', `table-triggers:${s}:${t}`, true)
      ]
    }

    case 'schema-tables':
    case 'schema-views': {
      const view = source.kind === 'schema-views'
      const rows = await db.rows<{ name: string; comment: string | null }>(
        `SELECT TABLE_NAME AS name, TABLE_COMMENT AS comment
           FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = ? AND TABLE_TYPE ${view ? "= 'VIEW'" : "IN ('BASE TABLE', 'SYSTEM VERSIONED')"}
          ORDER BY TABLE_NAME`,
        [source.schema]
      )
      return rows.map((r) =>
        node(view ? 'view' : 'table', r.name, `${view ? 'view-columns' : 'table'}:${source.schema}:${r.name}`, true, {
          // views report "VIEW" as their comment
          comment: !view && r.comment ? r.comment : undefined,
          meta: { schema: source.schema, table: r.name }
        })
      )
    }

    case 'schema-functions':
    case 'schema-procedures': {
      const fn = source.kind === 'schema-functions'
      const rows = await db.rows<{ name: string; returns: string | null }>(
        `SELECT ROUTINE_NAME AS name, DTD_IDENTIFIER AS returns
           FROM information_schema.ROUTINES
          WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = ?
          ORDER BY ROUTINE_NAME`,
        [source.schema, fn ? 'FUNCTION' : 'PROCEDURE']
      )
      return rows.map((r) =>
        node(fn ? 'function' : 'procedure', r.name, `${fn ? 'function' : 'procedure'}:${source.schema}:${r.name}`, false, {
          comment: r.returns ? `returns ${r.returns}` : undefined
        })
      )
    }

    case 'table-columns':
    case 'view-columns':
    case 'matview-columns':
      return (await mysqlColumns(db, source.schema, source.table)).map((c) =>
        node('column', c.name, `column:${source.schema}:${source.table}:${c.name}`, false, {
          meta: { dataType: c.dataType, nullable: c.nullable, isPk: c.isPk }
        })
      )

    case 'table-indexes':
      return (await mysqlIndexes(db, source.schema, source.table)).map((i) =>
        node('index', i.name, `index:${source.schema}:${source.table}:${i.name}`, false, {
          comment: i.definition,
          meta: {
            schema: source.schema,
            table: source.table,
            isPrimary: i.isPrimary,
            isUnique: i.isUnique,
            definition: i.definition
          }
        })
      )

    case 'table-fks':
      return (await mysqlForeignKeyDefs(db, source.schema, source.table)).map((f) =>
        node('foreign-key', f.name, `foreign-key:${source.schema}:${source.table}:${f.name}`, false, {
          comment: f.definition,
          meta: { schema: source.schema, table: source.table, definition: f.definition }
        })
      )

    case 'table-constraints':
      return (await mysqlConstraints(db, source.schema, source.table))
        .filter((c) => c.type !== 'FOREIGN KEY')
        .map((c) =>
          node('constraint', `${c.name} (${c.type.toLowerCase()})`, `constraint:${source.schema}:${source.table}:${c.name}`, false, {
            comment: c.definition
          })
        )

    case 'table-triggers':
      return (await mysqlTriggers(db, source.schema, source.table)).map((t) =>
        node('trigger', t.name, `trigger:${source.schema}:${source.table}:${t.name}`, false, { comment: t.definition })
      )

    default:
      return []
  }
}

export async function mysqlColumns(db: MyQuery, schema: string, table: string): Promise<TableColumnMeta[]> {
  const rows = await db.rows<{
    name: string
    dataType: string
    nullable: string
    position: number | string
    defaultValue: string | null
    comment: string | null
    columnKey: string
    extra: string
    generation: string | null
  }>(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS dataType, IS_NULLABLE AS nullable,
            ORDINAL_POSITION AS position, COLUMN_DEFAULT AS defaultValue, COLUMN_COMMENT AS comment,
            COLUMN_KEY AS columnKey, EXTRA AS extra, GENERATION_EXPRESSION AS generation
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
      ORDER BY ORDINAL_POSITION`,
    [schema, table]
  )
  return rows.map((r) => {
    const autoIncrement = /auto_increment/i.test(r.extra ?? '')
    return {
      name: r.name,
      dataType: r.dataType,
      nullable: r.nullable === 'YES',
      isPk: r.columnKey === 'PRI',
      position: Number(r.position),
      defaultValue: r.defaultValue,
      comment: r.comment || null,
      // AUTO_INCREMENT takes a value when one is given, like BY DEFAULT identity
      identity: autoIncrement ? 'd' : '',
      generated: Boolean(r.generation)
    }
  })
}

async function mysqlIndexes(db: MyQuery, schema: string, table: string): Promise<TableIndexInfo[]> {
  const rows = await db.rows<{ name: string; nonUnique: number | string; col: string | null; expr: string | null; sub: number | null; type: string }>(
    `SELECT INDEX_NAME AS name, NON_UNIQUE AS nonUnique, COLUMN_NAME AS col, EXPRESSION AS expr,
            SUB_PART AS sub, INDEX_TYPE AS type
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
      ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX`,
    [schema, table]
  )
  const byName = new Map<string, TableIndexInfo & { parts: string[]; type: string }>()
  for (const r of rows) {
    let idx = byName.get(r.name)
    if (!idx) {
      const isPrimary = r.name === 'PRIMARY'
      idx = { name: r.name, definition: '', isPrimary, isUnique: isPrimary || Number(r.nonUnique) === 0, columns: [], parts: [], type: r.type }
      byName.set(r.name, idx)
    }
    if (r.col) {
      idx.columns!.push(r.col)
      idx.parts.push(r.sub ? `${q(r.col)}(${r.sub})` : q(r.col))
    } else if (r.expr) {
      idx.parts.push(`(${r.expr})`)
    }
  }
  return [...byName.values()].map(({ parts, type, ...i }) => ({
    ...i,
    definition: i.isPrimary
      ? `PRIMARY KEY (${parts.join(', ')})`
      : `${i.isUnique ? 'UNIQUE ' : type === 'FULLTEXT' ? 'FULLTEXT ' : type === 'SPATIAL' ? 'SPATIAL ' : ''}INDEX ${q(i.name)} (${parts.join(', ')})${type === 'BTREE' || type === 'FULLTEXT' || type === 'SPATIAL' ? '' : ` USING ${type}`}`
  }))
}

/** outgoing foreign keys with their referenced table and columns */
export async function mysqlForeignKeys(db: MyQuery, schema: string, table: string): Promise<(ForeignKeyRef & { onDelete: string; onUpdate: string })[]> {
  const rows = await db.rows<{ name: string; col: string; refSchema: string; refTable: string; refCol: string; onDelete: string; onUpdate: string }>(
    `SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col,
            k.REFERENCED_TABLE_SCHEMA AS refSchema, k.REFERENCED_TABLE_NAME AS refTable,
            k.REFERENCED_COLUMN_NAME AS refCol, r.DELETE_RULE AS onDelete, r.UPDATE_RULE AS onUpdate
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
        AND r.TABLE_NAME = k.TABLE_NAME
      WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
      ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`,
    [schema, table]
  )
  const byName = new Map<string, ForeignKeyRef & { onDelete: string; onUpdate: string }>()
  for (const r of rows) {
    let fk = byName.get(r.name)
    if (!fk) {
      fk = { name: r.name, columns: [], refSchema: r.refSchema, refTable: r.refTable, refColumns: [], onDelete: r.onDelete, onUpdate: r.onUpdate }
      byName.set(r.name, fk)
    }
    fk.columns.push(r.col)
    fk.refColumns.push(r.refCol)
  }
  return [...byName.values()]
}

async function mysqlForeignKeyDefs(db: MyQuery, schema: string, table: string): Promise<TableForeignKeyInfo[]> {
  return (await mysqlForeignKeys(db, schema, table)).map((fk) => ({
    name: fk.name,
    definition:
      `FOREIGN KEY (${fk.columns.map(q).join(', ')}) REFERENCES ` +
      `${fk.refSchema === schema ? '' : q(fk.refSchema) + '.'}${q(fk.refTable)} (${fk.refColumns.map(q).join(', ')})` +
      (fk.onDelete && fk.onDelete !== 'NO ACTION' && fk.onDelete !== 'RESTRICT' ? ` ON DELETE ${fk.onDelete}` : '') +
      (fk.onUpdate && fk.onUpdate !== 'NO ACTION' && fk.onUpdate !== 'RESTRICT' ? ` ON UPDATE ${fk.onUpdate}` : '')
  }))
}

async function mysqlConstraints(db: MyQuery, schema: string, table: string): Promise<TableConstraintInfo[]> {
  const rows = await db.rows<{ name: string; type: string; check: string | null }>(
    `SELECT tc.CONSTRAINT_NAME AS name, tc.CONSTRAINT_TYPE AS type, cc.CHECK_CLAUSE AS \`check\`
       FROM information_schema.TABLE_CONSTRAINTS tc
       LEFT JOIN information_schema.CHECK_CONSTRAINTS cc
         ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
      WHERE tc.TABLE_SCHEMA = ? AND tc.TABLE_NAME = ?
      ORDER BY tc.CONSTRAINT_TYPE, tc.CONSTRAINT_NAME`,
    [schema, table]
  )
  const indexes = new Map((await mysqlIndexes(db, schema, table)).map((i) => [i.name, i]))
  const fks = new Map((await mysqlForeignKeyDefs(db, schema, table)).map((f) => [f.name, f]))
  return rows.map((r) => {
    let definition = r.type
    if (r.type === 'CHECK') definition = `CHECK ${r.check ?? ''}`
    else if (r.type === 'FOREIGN KEY') definition = fks.get(r.name)?.definition ?? r.type
    else {
      const idx = indexes.get(r.name)
      if (idx) definition = `${r.type} (${(idx.columns ?? []).map(q).join(', ')})`
    }
    return { name: r.name, type: r.type, definition }
  })
}

async function mysqlTriggers(db: MyQuery, schema: string, table: string): Promise<TableTriggerInfo[]> {
  const rows = await db.rows<{ name: string; timing: string; event: string; body: string }>(
    `SELECT TRIGGER_NAME AS name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event, ACTION_STATEMENT AS body
       FROM information_schema.TRIGGERS
      WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ?
      ORDER BY TRIGGER_NAME`,
    [schema, table]
  )
  return rows.map((r) => ({
    name: r.name,
    definition: `${r.timing} ${r.event} ON ${q(table)} FOR EACH ROW ${r.body}`,
    enabled: 'enabled'
  }))
}

export async function mysqlStructure(db: MyQuery, schema: string, table: string): Promise<TableStructureInfo> {
  const rel = await db.rows<{ type: string; comment: string | null }>(
    `SELECT TABLE_TYPE AS type, TABLE_COMMENT AS comment FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
    [schema, table]
  )
  const view = rel[0]?.type === 'VIEW'
  const columns = await mysqlColumns(db, schema, table)
  const indexes = view ? [] : await mysqlIndexes(db, schema, table)
  const constraints = view ? [] : await mysqlConstraints(db, schema, table)
  const foreignKeys = view ? [] : await mysqlForeignKeyDefs(db, schema, table)
  const triggers = view ? [] : await mysqlTriggers(db, schema, table)
  // the server's own DDL, exactly as it would recreate the object
  let ddl: string | undefined
  try {
    const shown = await db.rows<Record<string, string>>(`SHOW CREATE ${view ? 'VIEW' : 'TABLE'} ${q(schema)}.${q(table)}`)
    ddl = shown[0]?.[view ? 'Create View' : 'Create Table']
    if (ddl) ddl += ';'
  } catch {
    ddl = undefined
  }
  return {
    schema,
    table,
    kind: view ? 'view' : 'table',
    columns,
    indexes,
    constraints,
    foreignKeys,
    triggers,
    comment: !view && rel[0]?.comment ? rel[0].comment : undefined,
    ddl
  }
}

export async function mysqlSearchTables(db: MyQuery, query: string, loose = false): Promise<TableSearchResult[]> {
  const text = query.trim()
  const literal = (s: string): string => s.replace(/[!%_]/g, (m) => '!' + m)
  const pattern = '%' + (loose ? [...text].map(literal).join('%') : literal(text)) + '%'
  const rows = await db.rows<{ schema: string; name: string; type: string; comment: string | null }>(
    `SELECT TABLE_SCHEMA AS \`schema\`, TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_COMMENT AS comment
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA ${NOT_SYSTEM}
        AND (? = '' OR LOWER(TABLE_NAME) LIKE LOWER(?) ESCAPE '!')
      ORDER BY ${loose ? 'COALESCE(NULLIF(LOCATE(LOWER(?), LOWER(TABLE_NAME)), 0), 1000), CHAR_LENGTH(TABLE_NAME),' : ''} TABLE_NAME
      LIMIT 200`,
    loose ? [text, pattern, text] : [text, pattern]
  )
  return rows.map((r) => ({
    schema: r.schema,
    name: r.name,
    kind: r.type === 'VIEW' ? 'view' : 'table',
    comment: r.type !== 'VIEW' && r.comment ? r.comment : undefined
  }))
}

/** InnoDB's row estimate for a table; undefined when unknown */
export async function mysqlEstimateRows(db: MyQuery, schema: string, table: string): Promise<number | undefined> {
  const rows = await db.rows<{ n: number | string | null }>(
    `SELECT TABLE_ROWS AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
    [schema, table]
  )
  const n = rows[0]?.n
  return n === null || n === undefined ? undefined : Number(n)
}

/**
 * The columns that identify a row, for keyset paging: the primary key, else a
 * unique index on NOT NULL columns. Prefix and expression indexes don't count.
 */
export async function mysqlTableKey(
  db: MyQuery,
  schema: string,
  table: string
): Promise<{ key: string[]; notNull: Record<string, boolean>; types: Record<string, string> }> {
  const cols = await db.rows<{ name: string; nullable: string; type: string }>(
    `SELECT COLUMN_NAME AS name, IS_NULLABLE AS nullable, COLUMN_TYPE AS type
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
    [schema, table]
  )
  const notNull: Record<string, boolean> = {}
  const types: Record<string, string> = {}
  for (const c of cols) {
    notNull[c.name] = c.nullable === 'NO'
    types[c.name] = c.type
  }
  const parts = await db.rows<{ name: string; col: string | null; sub: number | null; nonUnique: number | string }>(
    `SELECT INDEX_NAME AS name, COLUMN_NAME AS col, SUB_PART AS sub, NON_UNIQUE AS nonUnique
       FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND NON_UNIQUE = 0
      ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME, SEQ_IN_INDEX`,
    [schema, table]
  )
  const byName = new Map<string, { cols: string[]; ok: boolean }>()
  for (const p of parts) {
    const idx = byName.get(p.name) ?? { cols: [], ok: true }
    if (!p.col || p.sub) idx.ok = false
    else {
      idx.cols.push(p.col)
      if (!notNull[p.col]) idx.ok = false
    }
    byName.set(p.name, idx)
  }
  const usable = [...byName.entries()].filter(([, i]) => i.ok && i.cols.length > 0)
  usable.sort((a, b) => (a[0] === 'PRIMARY' ? -1 : b[0] === 'PRIMARY' ? 1 : a[1].cols.length - b[1].cols.length))
  return { key: usable[0]?.[1].cols ?? [], notNull, types }
}

/**
 * How a keyset value read back as text is cast for comparison, or null when
 * the column can't be paged by value (binary, floating point, spatial, JSON).
 * Comparing a number column with a string param compares doubles and loses
 * digits past 2^53, so numbers get their own type back.
 */
export function mysqlKeysetCast(columnType: string): string | null | undefined {
  const t = columnType.toLowerCase()
  if (/^(tinyint|smallint|mediumint|int|integer|bigint)\b/.test(t)) return /unsigned/.test(t) ? 'UNSIGNED' : 'SIGNED'
  const dec = /^(decimal|numeric)\s*\((\d+)\s*(?:,\s*(\d+))?\)/.exec(t)
  if (dec) return `DECIMAL(${dec[2]},${dec[3] ?? 0})`
  if (/^(decimal|numeric)/.test(t)) return 'DECIMAL(10,0)'
  if (/^(float|double|real)/.test(t)) return null
  // ENUM and SET sort by their position in the list but compare as text
  if (/^(enum|set)\b/.test(t)) return null
  if (/^(binary|varbinary|tinyblob|blob|mediumblob|longblob|bit|geometry|point|linestring|polygon|multi|geometrycollection|json)/.test(t)) return null
  if (/^datetime/.test(t)) return 'DATETIME(6)'
  if (/^timestamp/.test(t)) return 'DATETIME(6)'
  if (/^date\b/.test(t)) return 'DATE'
  if (/^time\b/.test(t)) return 'TIME(6)'
  // text and year: compared in the column's own collation, as ORDER BY sorts it
  return undefined
}

/** keys an import can match rows by: whole unique indexes on whole columns */
export async function mysqlImportKeys(db: MyQuery, schema: string, table: string): Promise<ImportKey[]> {
  // EXPRESSION is missing before 8.0.13; there, and for an expression part, the column is what counts
  const rows = await db.rows<{ name: string; col: string | null; part: number | string | null }>(
    `SELECT INDEX_NAME AS name, COLUMN_NAME AS col, SUB_PART AS part FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND NON_UNIQUE = 0 ORDER BY INDEX_NAME <> 'PRIMARY', INDEX_NAME, SEQ_IN_INDEX`,
    [schema, table]
  )
  const keys = new Map<string, ImportKey>()
  const partial = new Set<string>()
  for (const r of rows) {
    if (r.col === null || r.part !== null) partial.add(r.name)
    const key = keys.get(r.name) ?? { name: r.name, columns: [], primary: r.name === 'PRIMARY' }
    if (r.col !== null) key.columns.push(r.col)
    keys.set(r.name, key)
  }
  return [...keys.values()].filter((k) => !partial.has(k.name))
}
