// Table designer, SQLite side: read a table into the designer's model, and find
// out what a change broke before it is saved.

import type { LoadedTableDesign, TableDesign } from '@shared/design/tableDesign'
import { SqliteParseError, foldName, sqliteDesignOf } from '@shared/design/sqliteDesign'
import { quoteIdentIn } from '@shared/sql/dialect'
import { sqliteEstimateRows, sqliteRows } from './sqliteMetadata'
import { SqliteError, type SqliteConn } from './SqliteProcess'

const q = (name: string): string => quoteIdentIn('sqlite', name)
/** SQLite reads a type that starts with a quote only up to the closing one */
const cleanType = (t: string): string => (/^("[^"]*"|`[^`]*`|\[[^\]]*\]|'[^']*')/.exec(t)?.[0] ?? t).replace(/\s+/g, '').replace(/["'`[\]]/g, '').toUpperCase()

export async function loadSqliteTableDesign(c: SqliteConn, schema: string, table: string): Promise<LoadedTableDesign | null> {
  const catalog = `${q(schema)}.sqlite_schema`
  const obj = (
    await sqliteRows<{ type: string; name: string; sql: string | null }>(
      c,
      `SELECT type, name, sql FROM ${catalog} WHERE type IN ('table', 'view') AND name = ? COLLATE NOCASE`,
      [table]
    )
  )[0]
  if (!obj) return null
  const name = obj.name
  const locked = (relkind: LoadedTableDesign['relkind'], reason: string, columns: TableDesign['columns'] = []): LoadedTableDesign => ({
    design: { schema, originalName: name, name, comment: '', estimatedRows: 0, columns, constraints: [], indexes: [] },
    relkind,
    editable: false,
    reason
  })
  if (obj.type === 'view') return locked('view', 'This is a view; edit its query instead.')
  if (/^\s*CREATE\s+VIRTUAL\b/i.test(obj.sql ?? '')) return locked('table', 'This is a virtual table: its module decides what it looks like.')
  if (/^sqlite_/i.test(name) || !obj.sql) return locked('table', 'This table belongs to SQLite itself.')
  const kind = await sqliteRows<{ type: string }>(c, 'SELECT type FROM pragma_table_list WHERE schema = ? AND name = ?', [schema, name]).catch(() => [])
  if (kind[0]?.type === 'shadow') return locked('table', 'This table holds the data of a virtual table.')

  const indexes = await sqliteRows<{ name: string; sql: string; u: number }>(
    c,
    `SELECT s.name, s.sql, l."unique" AS u FROM ${catalog} s JOIN pragma_index_list(?, ?) l ON l.name = s.name
      WHERE s.type = 'index' AND s.sql IS NOT NULL ORDER BY s.rowid`,
    [name, schema]
  )
  const triggersOf = (where: string): Promise<Array<{ name: string; sql: string }>> =>
    sqliteRows(c, `SELECT name, sql FROM ${q(where)}.sqlite_schema WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE ORDER BY rowid`, [name])
  const taken = new Set((await sqliteRows<{ name: string }>(c, `SELECT name FROM ${catalog}`)).map((r) => foldName(r.name)))
  let tempName = `odg_new_${name}`
  for (let n = 2; taken.has(foldName(tempName)); n++) tempName = `odg_new${n}_${name}`
  const estimate = await sqliteEstimateRows(c, schema, name).catch(() => undefined)

  let design: TableDesign
  try {
    design = sqliteDesignOf(
      schema,
      name,
      {
        create: obj.sql,
        triggers: await triggersOf(schema),
        tempTriggers: schema === 'temp' ? [] : (await triggersOf('temp')).map((t) => t.name),
        tempName,
        analyzed: estimate !== undefined
      },
      indexes.map((i) => ({ name: i.name, sql: i.sql, unique: Number(i.u) === 1 }))
    )
    await crossCheck(c, design)
  } catch (err) {
    if (!(err instanceof SqliteParseError)) throw err
    return locked('table', `The definition of this table could not be read with certainty (${err.message}), so it is not changed here.`)
  }
  const any = (await c.query(`SELECT 1 FROM ${q(schema)}.${q(name)} LIMIT 1`)).rows.length > 0
  design.estimatedRows = any ? (estimate ?? -1) : 0
  const options = /\)([^)]*)$/.exec(obj.sql)?.[1].trim()
  return { design, relkind: 'table', editable: true, ...(options ? { options } : {}) }
}

/** what the reader understood has to be what SQLite itself says about the table */
async function crossCheck(c: SqliteConn, d: TableDesign): Promise<void> {
  const differs = (what: string): never => {
    throw new SqliteParseError(what)
  }
  const args = [d.originalName!, d.schema]
  const info = await sqliteRows<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number; hidden: number }>(
    c,
    'SELECT * FROM pragma_table_xinfo(?, ?)',
    args
  )
  if (info.length !== d.columns.length) differs('its columns')
  const pk = d.constraints.find((x) => x.kind === 'p')
  info.forEach((x, i) => {
    const col = d.columns[i]
    const ok =
      x.name === col.name &&
      // SQLite leaves GENERATED ALWAYS out of the type, and so does the reader
      cleanType(x.type) === cleanType(col.type) &&
      // in a WITHOUT ROWID table the key is NOT NULL by itself
      ((x.notnull === 1) === !col.nullable || x.pk > 0) &&
      (x.dflt_value !== null) === (col.defaultExpr !== '') &&
      (x.hidden === 2 || x.hidden === 3) === (col.generatedExpr !== '') &&
      x.pk > 0 === !!pk?.columns.includes(col.key)
    if (!ok) differs(`column ${x.name}`)
  })
  const names = (keys: string[]): string => keys.map((k) => foldName(d.columns.find((x) => x.key === k)?.name ?? '?')).join('\u0001')
  const uniques = new Set(d.constraints.filter((x) => x.kind === 'u' || x.kind === 'p').map((x) => names(x.columns)))
  const lists = await sqliteRows<{ name: string }>(c, `SELECT name FROM pragma_index_list(?, ?) WHERE origin = 'u'`, args)
  for (const l of lists) {
    const cols = await sqliteRows<{ name: string }>(c, 'SELECT name FROM pragma_index_info(?, ?) ORDER BY seqno', [l.name, d.schema])
    if (!uniques.has(cols.map((x) => foldName(x.name)).join('\u0001'))) differs('a unique constraint')
  }
  const fks = await sqliteRows<{ id: number; table: string; from: string }>(c, 'SELECT id, "table", "from" FROM pragma_foreign_key_list(?, ?) ORDER BY id, seq', args)
  const byId = new Map<number, string>()
  for (const f of fks) byId.set(f.id, (byId.get(f.id) ?? foldName(f.table)) + '\u0001' + foldName(f.from))
  const own = d.constraints.filter((x) => x.kind === 'f').map((x) => foldName(x.refTable) + '\u0001' + names(x.columns))
  if ([...byId.values()].sort().join('\u0002') !== own.sort().join('\u0002')) differs('a foreign key')
}

/** views and triggers that don't compile, by name, with the reason */
export async function brokenObjects(c: SqliteConn, schema: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const compiles = async (what: string, sql: string): Promise<void> => {
    try {
      await c.describe(sql)
    } catch (err) {
      if (!(err instanceof SqliteError)) throw err
      // a view without a trigger for this kind of write
      if (/^cannot modify .* because it is a view/s.test(err.message)) return
      out.set(what, err.message)
    }
  }
  // temporary views and triggers may use the file's tables too
  for (const db of schema === 'temp' ? ['temp'] : [schema, 'temp']) {
    const catalog = `${q(db)}.sqlite_schema`
    for (const v of await sqliteRows<{ name: string }>(c, `SELECT name FROM ${catalog} WHERE type = 'view'`)) {
      await compiles(`the view ${v.name}`, `SELECT * FROM ${q(db)}.${q(v.name)}`)
    }
    // preparing a write compiles the triggers it would run, without running anything
    for (const t of await sqliteRows<{ name: string }>(c, `SELECT DISTINCT tbl_name AS name FROM ${catalog} WHERE type = 'trigger'`)) {
      const at = db === 'temp' ? q(t.name) : `${q(db)}.${q(t.name)}`
      // a view that doesn't compile has no columns to list: it is in the map already
      const cols = await sqliteRows<{ name: string }>(
        c,
        `SELECT name FROM pragma_table_xinfo(?${db === 'temp' ? '' : ', ?'}) WHERE hidden = 0`,
        db === 'temp' ? [t.name] : [t.name, db]
      ).catch((err: unknown) => {
        if (err instanceof SqliteError) return []
        throw err
      })
      await compiles(`a trigger that runs on INSERT into ${t.name}`, `INSERT INTO ${at} DEFAULT VALUES`)
      await compiles(`a trigger that runs on DELETE from ${t.name}`, `DELETE FROM ${at}`)
      if (cols.length) {
        await compiles(`a trigger that runs on UPDATE of ${t.name}`, `UPDATE ${at} SET ${cols.map((x) => `${q(x.name)} = ${q(x.name)}`).join(', ')}`)
      }
    }
  }
  return out
}

export interface KeyProblems {
  /** rows without their parent, by "table → parent" */
  orphans: Map<string, number>
  /** keys that can't work at all: what they refer to is not unique, or is missing */
  invalid: Map<string, string>
}

/** foreign key problems of these tables and of every table that refers to one of them */
export async function keyProblems(c: SqliteConn, schema: string, tables: string[]): Promise<KeyProblems> {
  const out: KeyProblems = { orphans: new Map(), invalid: new Map() }
  const names = JSON.stringify(tables)
  const children = await sqliteRows<{ name: string }>(
    c,
    `SELECT DISTINCT m.name FROM ${q(schema)}.sqlite_schema m, pragma_foreign_key_list(m.name, ?) f
      WHERE m.type = 'table' AND (f."table" COLLATE NOCASE IN (SELECT value FROM json_each(?)) OR m.name COLLATE NOCASE IN (SELECT value FROM json_each(?)))`,
    [schema, names, names]
  )
  for (const child of children) {
    try {
      const rows = await sqliteRows<{ parent: string; n: number }>(
        c,
        'SELECT parent, count(*) AS n FROM pragma_foreign_key_check(?, ?) GROUP BY parent',
        [child.name, schema]
      )
      for (const r of rows) out.orphans.set(`${child.name} → ${r.parent}`, Number(r.n))
    } catch (err) {
      if (!(err instanceof SqliteError)) throw err
      out.invalid.set(child.name, err.message)
    }
  }
  return out
}
