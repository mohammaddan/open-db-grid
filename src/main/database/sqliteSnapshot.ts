// Schema diff, SQLite side: read everything the diff compares from one file.
// Tables load as in the designer, which also says which of them the app can't
// read with certainty: those are named, never guessed at.

import type { TableDesign } from '@shared/design/tableDesign'
import { foldName } from '@shared/design/sqliteDesign'
import type { SqliteSnapshot, SqliteView } from '@shared/diff/sqliteDiff'
import type { SchemaSnapshot } from '@shared/diff/snapshot'
import { quoteIdentIn } from '@shared/sql/dialect'
import { DatabaseError } from './errors'
import { loadSqliteTableDesign } from './sqliteDesign'
import { sqliteRows } from './sqliteMetadata'
import { SqliteError, type SqliteConn } from './SqliteProcess'

const q = (name: string): string => quoteIdentIn('sqlite', name)

interface Stored {
  type: string
  name: string
  tbl_name: string
  sql: string | null
}
const stored = (c: SqliteConn, schema: string): Promise<Stored[]> =>
  sqliteRows<Stored>(c, `SELECT type, name, tbl_name, sql FROM ${q(schema)}.sqlite_schema WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name`)

/** the stored schema as one text: it changes with any object, and not with rows */
export async function sqliteCatalog(c: SqliteConn, schema: string): Promise<string> {
  return JSON.stringify((await stored(c, schema)).map((r) => [r.type, r.name, r.tbl_name, r.sql]))
}

// what FTS and R-Tree tables call the tables they keep their data in. SQLite knows
// them as shadow tables only while the module is there
const SHADOW = /_(data|idx|content|docsize|config|segments|segdir|stat|node|parent|rowid)$/i

export async function loadSqliteSnapshot(c: SqliteConn, file: string, schema: string): Promise<SchemaSnapshot> {
  for (let attempt = 1; ; attempt++) {
    const before = await sqliteCatalog(c, schema)
    let sqlite: SqliteSnapshot | null = null
    try {
      sqlite = { ...(await load(c, schema)), catalog: before }
    } catch (err) {
      // a table can be gone by the time it is read
      if (!(err instanceof SqliteError) || (await sqliteCatalog(c, schema)) === before) throw err
    }
    // read table by table: another program may have changed the file in between
    if (sqlite && (await sqliteCatalog(c, schema)) === before) {
      return {
        database: file, schema, version: 0, tables: [], views: [], sequences: [], enums: [], functions: [], deps: [],
        extensions: [], schemaExtensions: [], notCompared: [], sqlite
      }
    }
    if (attempt === 3) throw new DatabaseError({ message: 'The tables of this file keep changing while they are read. Try again when nothing else changes them.' })
  }
}

async function load(c: SqliteConn, schema: string): Promise<Omit<SqliteSnapshot, 'catalog'>> {
  const all = await stored(c, schema)
  const isVirtual = (r: Stored): boolean => /^\s*CREATE\s+VIRTUAL\b/i.test(r.sql ?? '')
  const virtual = all.filter((r) => r.type === 'table' && isVirtual(r)).map((r) => foldName(r.name))
  const marked = new Set(
    (await sqliteRows<{ name: string }>(c, `SELECT name FROM pragma_table_list WHERE schema = ? AND type = 'shadow'`, [schema]).catch(() => [])).map((r) => foldName(r.name))
  )
  const looksIt = (name: string): boolean => virtual.some((v) => name.startsWith(v + '_') && SHADOW.test(name.slice(v.length)))

  const tables: TableDesign[] = []
  const hidden: SqliteSnapshot['hidden'] = []
  const shadows: string[] = []
  for (const r of all.filter((x) => x.type === 'table')) {
    if (isVirtual(r)) hidden.push({ name: r.name, reason: 'virtual table' })
    else if (marked.has(foldName(r.name))) shadows.push(r.name)
    else if (looksIt(foldName(r.name))) hidden.push({ name: r.name, reason: 'named like a part of a virtual table' })
    else {
      const loaded = await loadSqliteTableDesign(c, schema, r.name)
      if (!loaded) continue
      if (loaded.editable) tables.push(loaded.design)
      else hidden.push({ name: r.name, reason: 'the definition could not be read with certainty' })
    }
  }

  const views: SqliteView[] = []
  for (const r of all.filter((x) => x.type === 'view')) {
    let broken: string | undefined
    try {
      await c.describe(`SELECT * FROM ${q(schema)}.${q(r.name)}`)
    } catch (err) {
      if (!(err instanceof SqliteError)) throw err
      broken = err.message
    }
    const triggers = all.filter((x) => x.type === 'trigger' && foldName(x.tbl_name) === foldName(r.name)).map((x) => ({ name: x.name, sql: x.sql ?? '' }))
    views.push({ name: r.name, sql: r.sql ?? '', triggers, ...(broken ? { broken } : {}) })
  }
  return { tables, views, hidden, shadows }
}
