// Schema diff for SQLite: compare two files, and plan the statements that turn
// the target into the source.
//
// Things are matched by name, so a renamed table or column shows as one added
// and one removed. Not counted as differences: comments, spacing and quoting,
// column order, constraint names, and whether a key is written with its column
// or below the list.
//
// A table changes in one of two ways: ADD COLUMN, or a rebuild whose new
// definition is the source's own text, so nothing the app has no word for gets
// lost. (DROP COLUMN is not used: it fails when any view in the file is broken.)
// Everything runs in one transaction, so the order only has to keep names free:
// take away, change the tables, then make indexes, views and triggers.

import {
  STRICT_TYPES,
  again,
  constraintsOf,
  copyAndSwap,
  ended,
  foldName,
  id,
  isConstant,
  listText,
  normalizeSqliteType,
  objectNameAt,
  parseSqliteTable,
  sqlitePlanAsScript,
  withAutoincrement,
  type Entry,
  type Located,
  type ParsedSqliteColumn,
  type ParsedSqliteTable
} from '../design/sqliteDesign'
import type { PlannedStatement, TableDesign } from '../design/tableDesign'
import { sqliteAffinity, sqliteNameOf, sqliteTokens } from '../sql/sqliteTokens'
import type { DiffEntry } from './schemaDiff'
import type { ObjectKey, SchemaSnapshot } from './snapshot'

/** a view with its INSTEAD OF triggers, as the file keeps them */
export interface SqliteView {
  name: string
  sql: string
  triggers: Array<{ name: string; sql: string }>
  /** why it can't be read, when it can't */
  broken?: string
}
export interface SqliteSnapshot {
  /** as the table designer loads them */
  tables: TableDesign[]
  views: SqliteView[]
  /** there, but not compared: virtual tables, and definitions the app can't read */
  hidden: Array<{ name: string; reason: string }>
  /** names that belong to hidden ones: the tables a virtual table keeps its data in */
  shadows: string[]
  /** the stored schema, to notice any change */
  catalog: string
}

const same = (a: string, b: string): boolean => foldName(a) === foldName(b)
const tableKeyOf = (name: string): ObjectKey => 'table:' + foldName(name)
const viewKeyOf = (name: string): ObjectKey => 'view:' + foldName(name)

// ---------------------------------------------------------------------------
// When two texts mean the same
// ---------------------------------------------------------------------------

/** the names of both sides: a "quoted" word that is none of them may be a string */
type Known = ReadonlySet<string>

// words whose case never matters; others can be an alias, which results show as written
const KEYWORDS = new Set(
  `ABORT AFTER ALL AND AS ASC BEFORE BEGIN BETWEEN BY CASE CAST COLLATE CONFLICT CREATE CROSS CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP DELETE DESC
   DISTINCT DO EACH ELSE END ESCAPE EXCEPT EXISTS FAIL FALSE FILTER FOR FROM FULL GLOB GROUP HAVING IF IGNORE IN INNER INSERT INSTEAD INTERSECT INTO IS
   ISNULL JOIN LEFT LIKE LIMIT MATCH MATERIALIZED NATURAL NOT NOTHING NOTNULL NULL NULLS OF OFFSET ON OR ORDER OUTER OVER PARTITION RAISE RECURSIVE
   REGEXP REPLACE RETURNING RIGHT ROLLBACK ROW SELECT SET THEN TRIGGER TRUE UNION UNIQUE UPDATE USING VALUES VIEW WHEN WHERE WINDOW WITH`.split(/\s+/)
)

/** the text without comments, spacing and needless quotes; `exact` keeps the case of names */
function canon(sql: string, known: Known, exact = false): string {
  return sqliteTokens(sql)
    .filter((t) => t.type !== 'comment')
    .map((t) => {
      if (t.type === 'word') return exact ? (KEYWORDS.has(t.text.toUpperCase()) ? foldName(t.text) : t.text) : foldName(t.text)
      if (t.type === 'number') return t.text.toLowerCase()
      if (t.type !== 'name') return t.text
      const name = sqliteNameOf(t)!
      if (t.text[0] === '"' && !known.has(foldName(name))) return JSON.stringify(name)
      return exact ? name : foldName(name)
    })
    .join('\u0001')
}

const VALUE_WORD = /^(TRUE|FALSE|NULL|CURRENT_DATE|CURRENT_TIME|CURRENT_TIMESTAMP)$/i

/** DEFAULT abc and DEFAULT "abc" are the text 'abc', in that case */
function defaultKey(expr: string): string {
  const t = sqliteTokens(expr).filter((x) => x.type !== 'comment')
  if (/^NULL$/i.test(expr.trim())) return ''
  if (t.length === 1 && t[0].type === 'word' && !VALUE_WORD.test(t[0].text)) return JSON.stringify(t[0].text)
  return canon(expr, new Set())
}

/** a key or check as it reads below the column list */
function tableForm(l: Located): string {
  const c = l.clause
  if (!l.inline || c.kind === 'c') return c.body
  const column = id(l.columns[0])
  if (c.kind === 'f') return `FOREIGN KEY (${column}) ${c.body}`
  if (c.kind === 'u') return c.body.replace(/^UNIQUE/i, `UNIQUE (${column})`)
  const conflict = /\bON\s+CONFLICT\s+\w+/i.exec(c.body)?.[0]
  return `PRIMARY KEY (${column}${c.descending ? ' DESC' : ''}${c.autoincrement ? ' AUTOINCREMENT' : ''})${conflict ? ' ' + conflict : ''}`
}
/** INTEGER PRIMARY KEY DESC is, only when written with the column, not the rowid */
const isQuirk = (l: Located): boolean => !!l.inline && l.clause.kind === 'p' && !!l.clause.descending
const constraintKey = (l: Located, known: Known): string => `${l.clause.kind}${isQuirk(l) ? '!' : ''}:${canon(tableForm(l), known)}`

function columnKey(c: ParsedSqliteColumn, known: Known): string {
  const find = (kind: string): ParsedSqliteColumn['clauses'][number] | undefined => c.clauses.find((x) => x.kind === kind)
  const generated = find('generated')
  return JSON.stringify([
    normalizeSqliteType(c.type),
    canon(find('notnull')?.body ?? '', known),
    defaultKey(find('default')?.expr ?? ''),
    foldName(find('collate')?.expr ?? ''),
    generated ? [canon(generated.expr, known), !!generated.stored] : null
  ])
}

/** a table taken apart, with what each part means */
interface Shape {
  parsed: ParsedSqliteTable
  columns: Map<string, { column: ParsedSqliteColumn; key: string }>
  constraints: Array<Located & { key: string }>
  key: string
}
function shapeOf(create: string, known: Known): Shape {
  const parsed = parseSqliteTable(create)
  const columns = new Map(parsed.columns.map((c) => [foldName(c.name), { column: c, key: columnKey(c, known) }]))
  const constraints = constraintsOf(parsed).map((l) => ({ ...l, key: constraintKey(l, known) }))
  return {
    parsed,
    columns,
    constraints,
    key: JSON.stringify([
      [...columns].map(([name, c]) => [name, c.key]).sort(([a], [b]) => (a < b ? -1 : 1)),
      [...new Set(constraints.map((c) => c.key))].sort(),
      parsed.withoutRowid,
      parsed.strict
    ])
  }
}

// ---------------------------------------------------------------------------
// The two sides
// ---------------------------------------------------------------------------

interface Part {
  name: string
  sql: string
  key: string
}
interface Relation {
  kind: 'table' | 'view'
  name: string
  sql: string
  /** of its own definition, without indexes and triggers */
  key: string
  indexes: Part[]
  triggers: Part[]
  design?: TableDesign
  shape?: Shape
  view?: SqliteView
}
type Side = Map<ObjectKey, Relation>

/** without the file's own name before a dot (main.book): stored code always means its own file */
function unqualified(sql: string, from: string, known: Known): string {
  if (known.has(foldName(from))) return sql
  const t = sqliteTokens(sql)
  let out = ''
  let at = 0
  t.forEach((x, i) => {
    const name = sqliteNameOf(x)
    if (name === null || !same(name, from) || t[i + 1]?.text !== '.' || t[i - 1]?.text === '.') return
    out += sql.slice(at, x.start)
    at = t[i + 1].end
  })
  return out + sql.slice(at)
}

function read(s: SchemaSnapshot, known: Known, hidden: ReadonlySet<string>): Side {
  const lite = s.sqlite!
  // what follows the name says what it is
  const part = (what: 'INDEX' | 'TRIGGER') => (x: { name: string; sql: string }): Part => {
    const at = objectNameAt(x.sql, what)
    const rest = unqualified(x.sql.slice(0, at.start) + x.sql.slice(at.end), s.schema, known)
    return { name: x.name, sql: x.sql, key: canon(rest, known, what === 'TRIGGER') }
  }
  const out: Side = new Map()
  for (const d of lite.tables) {
    if (hidden.has(foldName(d.name))) continue
    const shape = shapeOf(d.sqlite!.create, known)
    out.set(tableKeyOf(d.name), {
      kind: 'table', name: d.name, sql: d.sqlite!.create, key: shape.key, design: d, shape,
      indexes: d.indexes.map((i) => part('INDEX')({ name: i.name, sql: i.definition })),
      triggers: d.sqlite!.triggers.map(part('TRIGGER'))
    })
  }
  for (const v of lite.views) {
    if (hidden.has(foldName(v.name))) continue
    const rest = unqualified(v.sql.slice(objectNameAt(v.sql, 'VIEW').end), s.schema, known)
    out.set(viewKeyOf(v.name), { kind: 'view', name: v.name, sql: v.sql, key: canon(rest, known, true), view: v, indexes: [], triggers: v.triggers.map(part('TRIGGER')) })
  }
  return out
}

/** both sides without what one of them hides: that is unknown, not missing */
function sides(source: SchemaSnapshot, target: SchemaSnapshot): { src: Side; tgt: Side; known: Known; hidden: ReadonlySet<string> } {
  const both = [source.sqlite!, target.sqlite!]
  const known = new Set(both.flatMap((s) => [...s.tables.flatMap((t) => [t.name, ...t.columns.map((c) => c.name)]), ...s.views.map((v) => v.name)]).map(foldName))
  const hidden = new Set(both.flatMap((s) => [...s.hidden.map((h) => h.name), ...s.shadows]).map(foldName))
  return { src: read(source, known, hidden), tgt: read(target, known, hidden), known, hidden }
}

const partsKey = (list: Part[]): string => JSON.stringify(list.map((x) => [foldName(x.name), x.key]).sort(([a], [b]) => (a < b ? -1 : 1)))
const equal = (a: Relation, b: Relation): boolean => a.key === b.key && partsKey(a.indexes) === partsKey(b.indexes) && partsKey(a.triggers) === partsKey(b.triggers)

// ---------------------------------------------------------------------------
// Compare
// ---------------------------------------------------------------------------

const byName = <T extends { name: string }>(list: T[]): T[] => [...list].sort((a, b) => (foldName(a.name) < foldName(b.name) ? -1 : 1))

/** One item per line. What means the same as on the `like` side is written, and ordered, as it is there. */
function relationSql(r: Relation, like?: Relation): string {
  const parts = (own: Part[], other: Part[] = []): string[] =>
    byName(own).map((x) => ended(other.find((y) => same(x.name, y.name) && x.key === y.key)?.sql ?? x.sql))
  const rest = [...parts(r.indexes, like?.indexes), ...parts(r.triggers, like?.triggers)]
  if (!r.shape) return [ended(like && like.key === r.key ? like.sql : r.sql), ...rest].join('\n')

  const other = like?.shape
  const inlineKeys = (s: Shape, c: ParsedSqliteColumn): string => s.constraints.filter((x) => x.inline === c).map((x) => x.key).sort().join('\u0002')
  const place = other ? [...other.columns.keys()] : []
  const at = (name: string): number => (place.indexOf(name) + place.length + 1) % (place.length + 1)
  const columns = [...r.shape.columns]
    .sort(([a], [b]) => (other ? at(a) - at(b) : 0))
    .map(([name, c]) => {
      const twin = other?.columns.get(name)
      return twin && twin.key === c.key && inlineKeys(other!, twin.column) === inlineKeys(r.shape!, c.column) ? twin.column.entry.text : c.column.entry.text
    })
  const below = (s: Shape): Shape['constraints'] => s.constraints.filter((c) => c.table)
  const twins = other ? below(other) : []
  const rank = (key: string): number => (twins.findIndex((c) => c.key === key) + twins.length + 1) % (twins.length + 1)
  const constraints = below(r.shape)
    .sort((a, b) => rank(a.key) - rank(b.key))
    .map((c) => (twins.find((x) => x.key === c.key) ?? c).table!.entry.text)
  const options = r.shape.parsed.options
  return [`CREATE TABLE ${id(like?.name ?? r.name)} (\n  ${[...columns, ...constraints].join(',\n  ')}\n)${options ? ' ' + options : ''};`, ...rest].join('\n')
}

export function diffSqlite(source: SchemaSnapshot, target: SchemaSnapshot): DiffEntry[] {
  const { src, tgt } = sides(source, target)
  const out: DiffEntry[] = []
  for (const [key, x] of src) {
    const y = tgt.get(key)
    const status = !y ? 'added' : equal(x, y) ? 'same' : 'changed'
    const sourceSql = relationSql(x)
    out.push({ key, kind: x.kind, name: y?.name ?? x.name, status, sourceSql, targetSql: !y ? '' : status === 'same' ? sourceSql : relationSql(y, x) })
  }
  for (const [key, y] of tgt) if (!src.has(key)) out.push({ key, kind: y.kind, name: y.name, status: 'removed', sourceSql: '', targetSql: relationSql(y) })
  return out.sort((a, b) => (a.kind === b.kind ? (foldName(a.name) < foldName(b.name) ? -1 : 1) : a.kind === 'table' ? -1 : 1))
}

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

export interface SqliteMigration {
  statements: PlannedStatement[]
  /** what only the target has and keeps: the SQL that would drop it, or for a key in words */
  removals: string[]
  warnings: string[]
  /** differences left for the user */
  byHand: string[]
  /** what is not compared */
  limits: string[]
  /** a table is made anew: needs foreign keys off while it runs */
  rebuild: boolean
}

interface Options {
  includeDrops: boolean
  /** objects to leave as they are in the target */
  skip?: ReadonlySet<ObjectKey>
}

const plain = (text: string): Entry => ({ lead: [], text, tail: [] })
const list = (names: string[]): string => (names.length > 6 ? `${names.slice(0, 6).join(', ')} and ${names.length - 6} more` : names.join(', '))
const shorten = (sql: string): string => sql.replace(/\s+/g, ' ')

/** the INTEGER PRIMARY KEY column that is the rowid itself */
function rowidAlias(s: Shape): string | undefined {
  const pk = s.constraints.find((c) => c.clause.kind === 'p')
  if (!pk || s.parsed.withoutRowid || pk.columns.length !== 1 || isQuirk(pk)) return undefined
  const name = foldName(pk.columns[0])
  return normalizeSqliteType(s.columns.get(name)?.column.type ?? '') === 'INTEGER' ? name : undefined
}

export function planSqliteMigration(source: SchemaSnapshot, target: SchemaSnapshot, options: Options): SqliteMigration {
  const { includeDrops } = options
  const { src, tgt, known, hidden } = sides(source, target)
  const schema = target.schema
  const warnings: string[] = []
  const byHand: string[] = []
  const removals: string[] = []
  const at = (name: string): string => `${id(schema)}.${id(name)}`
  const word = (r: Relation): string => (r.kind === 'table' ? 'TABLE' : 'VIEW')
  /**
   * The source's statement, for the target's file. Never with the target's name in it: that
   * is what the file is called on this connection, and opened alone it could not be read.
   */
  const moved = (sql: string): string => (same(source.schema, schema) ? sql : unqualified(sql, source.schema, known))

  // what is left out counts as already being what the source wants
  const leave = (key: ObjectKey): void => {
    const mine = tgt.get(key)
    if (mine) src.set(key, mine)
    else src.delete(key)
  }
  for (const key of options.skip ?? []) leave(key)

  // a view that doesn't work in the source would not work here either
  for (const [key, r] of src) {
    if (!r.view?.broken || src.get(key) === tgt.get(key)) continue
    const mine = tgt.get(key)
    if (mine && equal(r, mine)) continue
    byHand.push(`The view ${r.name} is left as it is: it doesn't work in the source (${r.view.broken}).`)
    leave(key)
  }

  // tables and views share their names, and the target's may have to stay
  const twinOf = (r: Relation): ObjectKey => (r.kind === 'table' ? viewKeyOf(r.name) : tableKeyOf(r.name))
  for (const [key, r] of [...src]) {
    const other = tgt.get(twinOf(r))
    if (tgt.has(key) || !other || (includeDrops && !src.has(twinOf(r)))) continue
    src.delete(key)
    byHand.push(`${r.name} is a ${other.kind} in the target and a ${r.kind} in the source. ${includeDrops ? `The ${other.kind} is left as it is, so the ${r.kind} can't be created.` : `Include drops, or drop the ${other.kind} yourself.`}`)
  }

  // -- tables ----------------------------------------------------------------
  /** the table as it will be: the source's, and what only the target has unless drops are included */
  interface Change {
    old: Relation
    want: Shape
    entries: Entry[]
    /** columns to add in place; null: rebuild */
    add: ParsedSqliteColumn[] | null
    gone: string[]
    lost: string[]
    notes: string[]
  }
  const changes = new Map<ObjectKey, Change>()

  const changeOf = (s: Relation, t: Relation): Change | string => {
    const from = s.shape!
    const now = t.shape!
    const notes: string[] = []
    const extra = [...now.columns].filter(([name]) => !from.columns.has(name)).map(([, c]) => c.column)
    const sourceKeys = new Set(from.constraints.map((c) => c.key))
    const targetKeys = new Set(now.constraints.map((c) => c.key))
    const hasPk = from.constraints.some((c) => c.clause.kind === 'p')
    const set = (l: Located): string => [...new Set(l.columns.map(foldName))].sort().join('\u0001')
    // the source has another version of it: the same name, or the same kind on the same columns
    const replacement = (l: Located): Located | undefined =>
      l.clause.kind === 'p' ? from.constraints.find((x) => x.clause.kind === 'p')
        : from.constraints.find((x) => x.clause.kind === l.clause.kind && !targetKeys.has(x.key) &&
            ((!!x.clause.name && !!l.clause.name && same(x.clause.name, l.clause.name)) || set(x) === set(l)))
    const own = now.constraints.filter((c) => !sourceKeys.has(c.key) && !(c.inline && extra.includes(c.inline)))
    const only = own.filter((c) => !replacement(c))
    const describe = (c: Located): string => `${t.name}: ${shorten(tableForm(c))}`

    for (const c of own) {
      const by = replacement(c)
      if (by) notes.push(`${describe(c)} becomes ${shorten(tableForm(by))}.`)
    }

    const entries = from.parsed.columns.map((c) => c.entry)
    const places = from.parsed.columns.map((c) => foldName(c.name))
    const below = from.parsed.constraints.map((c) => c.entry)
    if (!includeDrops) {
      for (const c of extra) {
        removals.push(`ALTER TABLE ${at(t.name)} DROP COLUMN ${id(c.name)}`)
        const clauses = c.clauses.filter((x) => !(x.kind === 'p' && hasPk))
        places.push(foldName(c.name))
        entries.push(clauses.length === c.clauses.length ? c.entry : { ...c.entry, text: [c.nameText, c.type, ...clauses.map((x) => x.text)].filter(Boolean).join(' ') })
        if (from.parsed.strict && !STRICT_TYPES.has(c.type.trim().toUpperCase())) return `${t.name} can't become STRICT while its column ${c.name} has the type ${c.type || '(none)'}.`
      }
      for (const c of only) {
        if (isQuirk(c)) return `${t.name}: its primary key is INTEGER … DESC and the source has none. Change it in the table designer.`
        removals.push(describe(c))
        // AUTOINCREMENT is only possible on an INTEGER, which the source may have made something else
        const counts = !from.parsed.withoutRowid && normalizeSqliteType((from.columns.get(foldName(c.columns[0] ?? '')) ?? now.columns.get(foldName(c.columns[0] ?? '')))?.column.type ?? '') === 'INTEGER'
        const text = c.clause.autoincrement && !counts ? withAutoincrement(tableForm(c), true, false) : tableForm(c)
        below.push(plain((c.clause.name ? `CONSTRAINT ${id(c.clause.name)} ` : '') + text))
      }
    }
    // columns stay where they are, new ones come last: INSERT INTO t VALUES (…) goes by place
    const before = [...now.columns.keys()]
    const placeOf = (i: number): number => (before.includes(places[i]) ? before.indexOf(places[i]) : before.length + i)
    const all = [...entries.map((e, i) => ({ e, place: placeOf(i) })).sort((a, b) => a.place - b.place).map((x) => x.e), ...below]
    const want = shapeOf(`CREATE TABLE t (\n${listText(all)}\n) ${from.parsed.options}`, known)

    const added = [...want.columns].filter(([name]) => !now.columns.has(name)).map(([, c]) => c.column)
    const inPlace = (c: ParsedSqliteColumn): boolean => {
      const def = c.clauses.find((x) => x.kind === 'default')
      if (c.clauses.some((x) => x.kind === 'p' || x.kind === 'u' || (x.kind === 'generated' && x.stored))) return false
      if (def && !isConstant(def.expr)) return false
      // refused while foreign keys are on, as they are in the editor
      if (def && !/^NULL$/i.test(def.expr.trim()) && c.clauses.some((x) => x.kind === 'f')) return false
      return !c.clauses.some((x) => x.kind === 'notnull') || (!!def && !/^NULL$/i.test(def.expr.trim()))
    }
    // everything else as it was: then the new columns are all there is to do
    const rest = shapeKeyWithout(want, added)
    return {
      old: t, want, entries: all,
      add: rest === now.key && added.every(inPlace) ? added : null,
      gone: includeDrops ? extra.map((c) => c.name) : [],
      lost: includeDrops ? only.map(describe) : [],
      notes
    }
  }

  for (const [key, s] of src) {
    const t = tgt.get(key)
    if (s.kind !== 'table' || !t || s === t || equal(s, t)) continue
    const c = changeOf(s, t)
    if (typeof c === 'string') {
      byHand.push(c)
      leave(key)
    } else if (c.want.key !== t.key) changes.set(key, c)
  }

  // -- what goes -------------------------------------------------------------
  const goes = new Set<ObjectKey>()
  if (includeDrops) for (const key of tgt.keys()) if (!src.has(key)) goes.add(key)
  // a table can't go while one that stays refers to it
  const parents = (s?: Shape): string[] => (s?.constraints ?? []).flatMap((c) => (c.clause.ref ? [c.clause.ref.table] : []))
  const finalShape = (key: ObjectKey): Shape | undefined => changes.get(key)?.want ?? src.get(key)?.shape ?? tgt.get(key)?.shape
  for (let more = true; more; ) {
    more = false
    for (const key of new Set([...src.keys(), ...tgt.keys()])) {
      if (goes.has(key)) continue
      for (const parent of parents(finalShape(key))) {
        if (!goes.delete(tableKeyOf(parent))) continue
        more = true
        byHand.push(`${parent} is not dropped: ${(tgt.get(key) ?? src.get(key))!.name}, which stays, has a foreign key to it.`)
        const twin = src.get(viewKeyOf(parent))
        if (twin) {
          src.delete(viewKeyOf(parent))
          byHand.push(`The view ${twin.name} can't be created: the table of that name stays.`)
        }
      }
    }
  }
  if (!includeDrops) for (const [key, t] of tgt) if (!src.has(key)) removals.push(`DROP ${word(t)} ${at(t.name)}`)

  // -- indexes and triggers: one set of names each, for the whole file --------
  const early: PlannedStatement[] = []
  const late = { indexes: [] as PlannedStatement[], views: [] as PlannedStatement[], triggers: [] as PlannedStatement[] }
  /** relations that are there afterwards */
  const relations = new Set([...tgt.keys()].filter((k) => !goes.has(k)).concat([...src.keys()]).map((k) => k.slice(k.indexOf(':') + 1)))
  for (const name of hidden) relations.add(name)

  const isNew = (key: ObjectKey): boolean => src.has(key) && !tgt.has(key)
  const isChanged = (key: ObjectKey): boolean => src.has(key) && tgt.has(key) && src.get(key) !== tgt.get(key)
  const viewReplaced = (key: ObjectKey): boolean => key.startsWith('view:') && isChanged(key) && src.get(key)!.key !== tgt.get(key)!.key
  /** its indexes and triggers go with it */
  const remade = (key: ObjectKey): boolean => changes.get(key)?.add === null || viewReplaced(key)

  for (const what of ['indexes', 'triggers'] as const) {
    const kind = what === 'indexes' ? 'INDEX' : 'TRIGGER'
    const make = (sql: string, own: boolean): PlannedStatement => ({
      sql: again(own ? sql : moved(sql), kind, schema),
      op: what === 'indexes' ? 'create-index' : 'object',
      ...(own ? { changes: 0 } : {})
    })
    const holder = new Map([...tgt].flatMap(([key, r]) => r[what].map((x) => [foldName(x.name), { key, part: x }] as const)))
    const wanted = new Set([...src].filter(([k]) => isNew(k) || isChanged(k)).flatMap(([, r]) => r[what].map((x) => foldName(x.name))))
    const droppedNow = new Set<string>()
    const drop = (name: string, op: PlannedStatement['op'], extra: Partial<PlannedStatement> = {}): void => {
      if (droppedNow.has(foldName(name))) return
      droppedNow.add(foldName(name))
      early.push({ sql: `DROP ${kind} ${at(name)}`, op, ...(op === 'replace' ? { changes: 0 } : {}), ...extra })
    }

    for (const [key, t] of tgt) {
      if (goes.has(key)) continue
      const s = isChanged(key) ? src.get(key)! : t
      const table = t.kind === 'table' ? { table: t.name } : {}
      for (const x of t[what]) {
        const twin = s[what].find((y) => same(y.name, x.name))
        if (twin?.key === x.key) {
          // untouched, unless what it stands on is made anew
          if (remade(key)) late[what].push(make(x.sql, true))
        } else if (twin || (isChanged(key) && wanted.has(foldName(x.name)))) drop(x.name, 'replace', table)
        // the same index under another name
        else if (what === 'indexes' && s[what].some((y) => y.key === x.key && !t[what].some((z) => same(z.name, y.name)))) drop(x.name, 'replace', table)
        else if (includeDrops) drop(x.name, what === 'indexes' ? 'drop-index' : 'object', what === 'triggers' ? { reasons: [`drops the trigger ${x.name}`] } : table)
        else {
          removals.push(`DROP ${kind} ${at(x.name)}`)
          if (remade(key)) late[what].push(make(x.sql, true))
        }
      }
    }
    for (const [key, s] of src) {
      if (!isNew(key) && !isChanged(key)) continue
      for (const x of s[what]) {
        const there = holder.get(foldName(x.name))
        if (there?.key === key && there.part.key === x.key) continue
        const stays = there && !goes.has(there.key) && !droppedNow.has(foldName(x.name))
        if (stays || (what === 'indexes' && relations.has(foldName(x.name)))) {
          byHand.push(`The ${kind.toLowerCase()} ${x.name} on ${s.name} can't be created: ${stays ? `${tgt.get(there.key)!.name} has one of that name, and it stays` : 'a table or view has that name'}.`)
          continue
        }
        late[what].push(make(x.sql, false))
      }
    }
    // an index that stays keeps its name from a new table or view
    if (what === 'indexes') {
      for (const [name, there] of holder) {
        if (goes.has(there.key) || droppedNow.has(name)) continue
        for (const key of ['table:' + name, 'view:' + name]) {
          if (!isNew(key)) continue
          byHand.push(`The ${src.get(key)!.kind} ${src.get(key)!.name} can't be created: ${tgt.get(there.key)!.name} has an index of that name, and it stays.`)
          const rest = planSqliteMigration(source, target, { includeDrops, skip: new Set([...(options.skip ?? []), key]) })
          return { ...rest, byHand: [...new Set([...byHand.slice(-1), ...rest.byHand])] }
        }
      }
    }
  }

  // -- views, and tables that go or come --------------------------------------
  const middle: PlannedStatement[] = []
  const firsts: PlannedStatement[] = []
  for (const [key, t] of tgt) {
    if (viewReplaced(key)) firsts.push({ sql: `DROP VIEW ${at(t.name)}`, op: 'replace', changes: 0 })
    else if (goes.has(key)) {
      const many = t.kind === 'table' && t.design!.estimatedRows >= 1 ? ` and its rows (about ${Math.round(t.design!.estimatedRows).toLocaleString('en-US')})` : t.kind === 'table' && t.design!.estimatedRows < 0 ? ' and its rows' : ''
      firsts.push({ sql: `DROP ${word(t)} ${at(t.name)}`, op: 'object', reasons: [`drops the ${t.kind} ${t.name}${many}`], ...(t.kind === 'table' ? { table: t.name } : {}) })
    }
  }
  for (const [key, s] of src) {
    if (s.kind === 'view') {
      if (isNew(key) || viewReplaced(key)) late.views.push({ sql: again(moved(s.sql), 'VIEW', schema), op: 'object' })
    } else if (isNew(key)) middle.push({ sql: again(moved(s.sql), 'TABLE', schema), op: 'create-table', table: s.name })
  }

  // -- tables that change -----------------------------------------------------
  const rebuilt: string[] = []
  const analyzed: string[] = []
  for (const c of changes.values()) {
    const name = c.old.name
    const rows = c.old.design!.estimatedRows
    const now = c.old.shape!
    if (c.add) {
      for (const x of c.add) middle.push({ sql: `ALTER TABLE ${at(name)} ADD COLUMN ${x.entry.text}`, op: 'add-column', table: name })
    } else {
      const temp = c.old.design!.sqlite!.tempName
      rebuilt.push(rows >= 1 ? `${name} (about ${Math.round(rows).toLocaleString('en-US')} rows)` : name)
      if (c.old.design!.sqlite!.analyzed) analyzed.push(name)
      const copied = [...c.want.columns].filter(([key, x]) => now.columns.has(key) && !x.column.clauses.some((y) => y.kind === 'generated'))
      const into = copied.map(([, x]) => id(x.column.name))
      const from = copied.map(([key]) => id(now.columns.get(key)!.column.name))
      const alias = rowidAlias(c.want)
      if (!c.want.parsed.withoutRowid && !now.parsed.withoutRowid && !(alias && copied.some(([key]) => key === alias))) {
        const rowid = ['rowid', '_rowid_', 'oid'].find((n) => !c.want.columns.has(n) && !now.columns.has(n))
        if (rowid) {
          into.unshift(rowid)
          from.unshift(rowid)
        } else warnings.push(`${name}: the rows get new rowid numbers, because its columns take all three names a rowid can be read by.`)
      }
      warnings.push(...c.notes)
      const auto = (s: Shape): boolean => s.constraints.some((x) => x.clause.autoincrement)
      const reasons = [...c.gone.map((x) => `drops column "${x}" of ${name} and its data`), ...c.lost.map((x) => `drops ${x}`)]
      const steps: PlannedStatement[] = [
        {
          sql: `CREATE TABLE ${at(temp)} (\n${listText(c.entries)}\n)${c.want.parsed.options ? ' ' + c.want.parsed.options : ''}`,
          op: 'rebuild-create',
          ...(reasons.length ? { reasons } : {}),
          ...(c.gone.length ? { dropsData: true } : {})
        },
        ...copyAndSwap({ schema, table: name, temp, into, from, carryCounter: auto(now) && auto(c.want) })
      ]
      middle.push(...steps.map((x) => ({ ...x, table: name, temp })))

      for (const [key, x] of copied) {
        const old = now.columns.get(key)!.column
        const [a, b] = [sqliteAffinity(old.type), sqliteAffinity(x.column.type)]
        if (rows !== 0 && c.want.parsed.strict && (!now.parsed.strict || a !== b)) warnings.push(`${name}: values of "${old.name}" that don't fit ${x.column.type} stop the change.`)
        else if (a !== b) warnings.push(`${name}: values of "${old.name}" that fit ${x.column.type || 'no type'} are converted; the others stay as they are.${a === 'text' && b !== 'none' ? " Text like '007' becomes the number 7." : ''}`)
        const required = (y: ParsedSqliteColumn): boolean => y.clauses.some((z) => z.kind === 'notnull')
        if (rows !== 0 && required(x.column) && !required(old)) warnings.push(`${name}: NOT NULL on "${old.name}": a row without a value stops the change.`)
      }
      const oldKeys = new Set(now.constraints.map((x) => x.key))
      if (rows !== 0 && c.want.constraints.some((x) => !oldKeys.has(x.key))) warnings.push(`${name}: rows that break a new key or check stop the change.`)
      const oldAlias = rowidAlias(now)
      if (oldAlias && !alias && !c.want.parsed.withoutRowid && c.want.columns.has(oldAlias)) warnings.push(`${name}: "${now.columns.get(oldAlias)!.column.name}" no longer numbers new rows by itself: only an INTEGER primary key does.`)
      if (rows !== 0 && alias && now.columns.has(alias) && alias !== oldAlias) warnings.push(`${name}: rows without a value in "${now.columns.get(alias)!.column.name}" get a new number: it becomes the INTEGER primary key.`)
      if (rows !== 0) {
        for (const [key, x] of c.want.columns) {
          const has = (kind: string): boolean => x.column.clauses.some((y) => y.kind === kind)
          if (!now.columns.has(key) && key !== alias && has('notnull') && !has('default') && !has('generated')) warnings.push(`${name}: "${x.column.name}" is NOT NULL without a default: adding it fails if the table has rows.`)
        }
      }
    }
  }
  if (rebuilt.length) {
    warnings.unshift(
      `SQLite can't change ${rebuilt.length === 1 ? 'this table' : 'these tables'} in place, so ${rebuilt.length === 1 ? 'it is' : 'they are'} rebuilt: ${list(rebuilt)}. Every row is copied, which takes about as much free disk space as the table, and other programs can't write to the file meanwhile.`
    )
  }
  if (analyzed.length) warnings.push(`The statistics ANALYZE stored about ${list(analyzed)} go away: run ANALYZE again afterwards.`)
  for (const [key, s] of src) {
    if (!isNew(key) && !changes.has(key)) continue
    for (const parent of new Set(parents(finalShape(key)))) {
      if (!relations.has(foldName(parent))) warnings.push(`${s.name} has a foreign key to ${parent}, which the target doesn't have.`)
    }
  }

  const limits = [source, target].flatMap((s, i) => {
    const groups = new Map<string, string[]>()
    for (const h of s.sqlite!.hidden) groups.set(h.reason, [...(groups.get(h.reason) ?? []), h.name])
    return [...groups].map(([reason, names]) => `Not compared in the ${i ? 'target' : 'source'}: ${list(names)} (${reason}).`)
  })
  return {
    statements: [...early, ...firsts, ...middle, ...late.indexes, ...late.views, ...late.triggers],
    removals, warnings, byHand: [...new Set(byHand)], limits,
    rebuild: rebuilt.length > 0 || firsts.some((s) => s.table)
  }

  function shapeKeyWithout(s: Shape, added: ParsedSqliteColumn[]): string {
    const names = new Set(added.map((c) => foldName(c.name)))
    return JSON.stringify([
      [...s.columns].filter(([n]) => !names.has(n)).map(([n, c]) => [n, c.key]).sort(([a], [b]) => (a < b ? -1 : 1)),
      [...new Set(s.constraints.filter((c) => !(c.inline && names.has(foldName(c.inline.name)))).map((c) => c.key))].sort(),
      s.parsed.withoutRowid,
      s.parsed.strict
    ])
  }
}

/** The migration as one script, for the editor or the sqlite3 shell. */
export function sqliteMigrationScript(plan: SqliteMigration, target: { label: string }, source: { label: string }): string {
  const out = [`-- Changes ${shorten(target.label)} to match ${shorten(source.label)}`]
  for (const h of plan.byHand) out.push(`-- By hand: ${shorten(h)}`)
  for (const w of plan.warnings) out.push(`-- Note: ${shorten(w)}`)
  if (plan.statements.length) out.push('', sqlitePlanAsScript(plan).trimEnd())
  if (plan.removals.length) out.push('', '-- Only in the target, so left alone. To drop them too:', ...plan.removals.map((s) => `-- ${shorten(s)}${/^(DROP|ALTER) /.test(s) ? ';' : ''}`))
  return out.join('\n').trimEnd() + '\n'
}
