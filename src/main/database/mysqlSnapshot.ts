// Schema diff, MySQL side: read everything the diff compares from one database.
// Runs on the designer's connection after USE, so views and foreign keys print
// without the database's own name and compare between differently named ones.

import { parseCreateTable, parseTableTail } from '@shared/design/mysqlDesign'
import type { BlindKind, MysqlEvent, MysqlObject, MysqlRoutine, MysqlTable, MysqlTrigger, MysqlView } from '@shared/diff/mysqlDiff'
import type { ObjectKey, SchemaSnapshot } from '@shared/diff/snapshot'
import { quoteIdentIn } from '@shared/sql/dialect'
import { DatabaseError } from './errors'
import { designUnsupported } from './mysqlDesign'
import type { MyQuery } from './mysqlMetadata'

type Row = Record<string, unknown>
const id = (name: string): string => quoteIdentIn('mysql', name)

/**
 * Kinds of objects this account may not see all of. information_schema leaves
 * them out without a word (no TRIGGER privilege: no triggers), which would read
 * as "the database has none".
 */
export function blindKinds(grants: string[], database: string): BlindKind[] {
  const global = new Set<string>()
  const revoked = new Set<string>()
  const local: Array<Set<string>> = []
  for (const line of grants) {
    const m = /^(GRANT|REVOKE) (.+?) ON (\*|`(?:``|[^`])+`)\.\* (?:TO|FROM) /.exec(line)
    if (!m) continue
    const privileges = m[2].split(',').map((p) => p.trim().toUpperCase())
    if (m[3] === '*') {
      for (const p of privileges) global.add(p)
      continue
    }
    // a pattern: _ and % match, unless escaped
    const pattern = m[3].slice(1, -1).replace(/``/g, '`').replace(/\\[_%]|[_%]|[\s\S]/g, (c) =>
      c === '_' ? '[\\s\\S]' : c === '%' ? '[\\s\\S]*' : c.slice(-1).replace(/[.*+?^${}()|[\]\\]/, '\\$&'))
    if (!new RegExp(`^${pattern}$`).test(database)) continue
    if (m[1] === 'REVOKE') for (const p of privileges) revoked.add(p)
    else local.push(new Set(privileges))
  }
  const has = (p: string): boolean =>
    ((global.has(p) || global.has('ALL PRIVILEGES')) && !revoked.has(p)) ||
    // several matching grants: the server applies one of them, so all have to agree
    (local.length > 0 && local.every((l) => l.has(p) || l.has('ALL PRIVILEGES')))
  const out: BlindKind[] = []
  if (!has('SELECT')) out.push('table')
  if (!has('TRIGGER')) out.push('trigger')
  if (!has('EVENT')) out.push('event')
  const globally = (p: string): boolean => (global.has(p) || global.has('ALL PRIVILEGES')) && !revoked.has(p)
  if (!globally('SELECT') && !global.has('SHOW_ROUTINE') && !['EXECUTE', 'CREATE ROUTINE', 'ALTER ROUTINE'].some(has)) out.push('routine')
  return out
}

export async function loadMysqlSnapshot(q: MyQuery, database: string): Promise<SchemaSnapshot> {
  const info = (
    await q.rows<Row>(
      `SELECT VERSION() AS version, CURRENT_USER() AS user, DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation
         FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?`,
      [database]
    )
  )[0]
  if (!info) throw new DatabaseError({ message: `The database "${database}" does not exist, or you have no access to it.` })
  const version = String(info.version)
  if (designUnsupported(version))
    throw new DatabaseError({ message: `Comparing databases needs MySQL 8.0.16 or newer, and does not support MariaDB yet (this server is ${version}).` })
  await q.rows(`USE ${id(database)}`)

  const grants = (await q.rows<Row>('SHOW GRANTS')).map((r) => String(Object.values(r)[0]))
  const unreadable: ObjectKey[] = []
  /** what SHOW CREATE says, or null (and noted) when this user may not see it */
  const show = async (word: string, name: string, column: string, key: ObjectKey): Promise<Row | null> => {
    let row: Row | undefined
    try {
      row = (await q.rows<Row>(`SHOW CREATE ${word} ${id(name)}`))[0]
    } catch (err) {
      const errno = (err as { errno?: number }).errno
      // access denied, or a view whose tables are gone
      if (![1044, 1142, 1143, 1227, 1305, 1345, 1356, 1360, 1370, 1539].includes(errno ?? 0)) throw err
    }
    if (row && typeof row[column] === 'string') return row
    unreadable.push(key)
    return null
  }
  const object = (name: string, row: Row, column: string): MysqlObject => ({
    name,
    raw: String(row[column]),
    sqlMode: String(row.sql_mode ?? ''),
    collation: String(row.collation_connection ?? '')
  })

  const collations = await q.rows<Row>(
    `SELECT TABLE_NAME AS t, COLUMN_NAME AS c, CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND COLLATION_NAME IS NOT NULL`,
    [database]
  )
  const collationOf = new Map(collations.map((r) => [`${String(r.t)}\u0001${String(r.c)}`, `CHARACTER SET ${String(r.cs)} COLLATE ${String(r.co)}`]))

  const tables: MysqlTable[] = []
  for (const r of await q.rows<Row>(
    `SELECT t.TABLE_NAME AS name, t.TABLE_COMMENT AS comment, t.TABLE_ROWS AS est, t.TABLE_COLLATION AS collation, c.CHARACTER_SET_NAME AS charset
       FROM information_schema.TABLES t LEFT JOIN information_schema.COLLATIONS c ON c.COLLATION_NAME = t.TABLE_COLLATION
      WHERE t.TABLE_SCHEMA = ? AND t.TABLE_TYPE = 'BASE TABLE' ORDER BY t.TABLE_NAME`,
    [database]
  )) {
    const name = String(r.name)
    const ddl = await show('TABLE', name, 'Create Table', 'table:' + name)
    if (!ddl) continue
    const sql = String(ddl['Create Table'])
    const design = parseCreateTable(database, name, sql)
    design.comment = String(r.comment ?? '')
    design.estimatedRows = Number(r.est) || 0
    // spelled out: varchar(9) means another thing in a table with another default
    design.columns = design.columns.map((c) => ({ ...c, collation: collationOf.get(`${name}\u0001${c.name}`) ?? '' }))
    const { options, partitionBy } = parseTableTail(sql)
    // the collation is only printed when it is not the character set's default
    if (r.collation) Object.assign(options, { CHARSET: String(r.charset), COLLATE: String(r.collation) })
    tables.push({ design, options, partitionBy, triggers: [] })
  }

  const byTable = new Map(tables.map((t) => [t.design.name, t]))
  for (const r of await q.rows<Row>(
    `SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS t, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event
       FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORDER`,
    [database]
  )) {
    const name = String(r.name)
    // without its trigger a table can't be compared either
    const row = await show('TRIGGER', name, 'SQL Original Statement', 'table:' + String(r.t))
    if (row)
      byTable.get(String(r.t))?.triggers.push({ ...object(name, row, 'SQL Original Statement'), group: `${String(r.timing)} ${String(r.event)}` } as MysqlTrigger)
  }

  const routines: MysqlRoutine[] = []
  for (const r of await q.rows<Row>(
    `SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS type FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME`,
    [database]
  )) {
    const name = String(r.name)
    const kind = String(r.type) === 'FUNCTION' ? 'function' : 'procedure'
    const column = kind === 'function' ? 'Create Function' : 'Create Procedure'
    const row = await show(kind.toUpperCase(), name, column, `${kind}:${name}`)
    if (row) routines.push({ ...object(name, row, column), kind })
  }

  const uses = new Map<string, ObjectKey[]>()
  const use = (view: unknown, key: ObjectKey): void => void uses.set(String(view), [...(uses.get(String(view)) ?? []), key])
  const viewNames = (await q.rows<Row>(`SELECT TABLE_NAME AS name FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`, [database])).map((r) => String(r.name))
  const isView = new Set(viewNames)
  for (const r of await q.rows<Row>(`SELECT VIEW_NAME AS v, TABLE_NAME AS t FROM information_schema.VIEW_TABLE_USAGE WHERE VIEW_SCHEMA = ? AND TABLE_SCHEMA = ?`, [database, database]))
    use(r.v, `${isView.has(String(r.t)) ? 'view' : 'table'}:${String(r.t)}`)
  for (const r of await q.rows<Row>(`SELECT TABLE_NAME AS v, SPECIFIC_NAME AS f FROM information_schema.VIEW_ROUTINE_USAGE WHERE TABLE_SCHEMA = ? AND SPECIFIC_SCHEMA = ?`, [database, database]))
    use(r.v, `function:${String(r.f)}`)
  const views: MysqlView[] = []
  for (const name of viewNames) {
    const row = await show('VIEW', name, 'Create View', 'view:' + name)
    if (row) views.push({ ...object(name, row, 'Create View'), uses: uses.get(name) ?? [] })
  }

  const events: MysqlEvent[] = []
  for (const r of await q.rows<Row>(`SELECT EVENT_NAME AS name FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ? ORDER BY EVENT_NAME`, [database])) {
    const name = String(r.name)
    const row = await show('EVENT', name, 'Create Event', 'event:' + name)
    if (row) events.push({ ...object(name, row, 'Create Event'), timeZone: String(row.time_zone ?? 'SYSTEM') })
  }

  return {
    database,
    schema: database,
    version: 0,
    tables: [],
    views: [],
    sequences: [],
    enums: [],
    functions: [],
    deps: [],
    extensions: [],
    schemaExtensions: [],
    notCompared: [],
    mysql: {
      version,
      user: String(info.user),
      charset: String(info.charset),
      collation: String(info.collation),
      tables,
      views,
      routines,
      events,
      unreadable: [...new Set(unreadable)],
      blind: blindKinds(grants, database)
    }
  }
}
