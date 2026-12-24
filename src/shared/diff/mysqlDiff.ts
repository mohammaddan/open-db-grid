// Schema diff for MySQL: compare two databases, and plan the statements that
// turn the target into the source.
//
// Things are matched by name, so a renamed table or column shows as one added
// and one removed. Not counted as differences: column order, the names of
// foreign keys and checks (MySQL can't rename them), the character set prefix
// MySQL puts on strings in expressions, DEFINER, and AUTO_INCREMENT counters.
//
// MySQL commits every statement by itself. So each table changes in one ALTER,
// and a routine, trigger or event (which has to be dropped to change) carries
// its old version along, to be put back if creating the new one fails.

import { mysqlColumnDef, normalizeType, planMysqlDesign } from '../design/mysqlDesign'
import type { DesignColumn, DesignConstraint, DesignIndex, PlannedStatement, StatementSession, TableDesign } from '../design/tableDesign'
import { quoteIdentIn } from '../sql/dialect'
import type { DiffEntry, ObjectKind } from './schemaDiff'
import type { ObjectKey, SchemaSnapshot } from './snapshot'

/** a view, routine, trigger or event as SHOW CREATE prints it */
export interface MysqlObject {
  name: string
  /** with its DEFINER, to put it back as it was */
  raw: string
  sqlMode: string
  /** collation_connection it was created under */
  collation: string
}
export interface MysqlTrigger extends MysqlObject {
  /** 'BEFORE INSERT': triggers of one group run in order */
  group: string
}
export interface MysqlEvent extends MysqlObject {
  timeZone: string
}
export interface MysqlRoutine extends MysqlObject {
  kind: 'function' | 'procedure'
}
export interface MysqlView extends MysqlObject {
  /** tables, views and functions of this database it uses */
  uses: ObjectKey[]
}
export interface MysqlTable {
  /** column collations are always spelled out */
  design: TableDesign
  /** ENGINE, CHARSET, COLLATE, ROW_FORMAT …, without the row counter and comment */
  options: Record<string, string>
  /** 'PARTITION BY …'; '' when not partitioned */
  partitionBy: string
  /** in the order they fire */
  triggers: MysqlTrigger[]
}
export interface MysqlSnapshot {
  version: string
  /** CURRENT_USER(): who owns what the migration creates */
  user: string
  charset: string
  collation: string
  tables: MysqlTable[]
  views: MysqlView[]
  routines: MysqlRoutine[]
  events: MysqlEvent[]
  /** there, but their code may not be read by this user */
  unreadable: ObjectKey[]
  /** kinds the server hides from this user without saying so: what is missing may exist */
  blind: BlindKind[]
}
export type BlindKind = 'table' | 'trigger' | 'event' | 'routine'

const id = (name: string): string => quoteIdentIn('mysql', name)

/** SQL in pieces: comments, strings, quoted names, words, single characters */
const scan = (sql: string): string[] =>
  sql.match(/\/\*[\s\S]*?\*\/|--(?=\s)[^\n]*|#[^\n]*|'(?:\\[\s\S]|''|[^'\\])*'|"(?:\\[\s\S]|""|[^"\\])*"|`(?:``|[^`])*`|[\w$\u0080-\uffff]+|[\s\S]/g) ?? []

/** _utf8mb4'x' and _latin1'x' are the same text: any ALTER makes MySQL switch between them */
function withoutPrefixes(sql: string): string {
  const parts = scan(sql)
  return parts.filter((p, i) => !(/^_[a-z]\w*$/i.test(p) && !/^_binary$/i.test(p) && parts[i + 1]?.[0] === "'")).join('')
}

/** a database, and the names in it */
interface Names {
  database: string
  objects: ReadonlySet<string>
}
const unquoted = (part = ''): string => (/^[`"]/.test(part) ? part.slice(1, -1).split(part[0] + part[0]).join(part[0]) : part)
/** what comes after these is a table or routine, never a column */
const BEFORE_OBJECT = /^(FROM|JOIN|INTO|UPDATE|TABLE|CALL|TRIGGER|EVENT|FUNCTION|PROCEDURE)$/i

/**
 * The database's own name before a dot, outside strings and comments, becomes
 * `to` (null leaves it out). `shop.id` can also be a column of a table that is
 * called like its database: that one stays.
 */
function requalify(sql: string, from: Names, to: string | null, ansiQuotes: boolean): string {
  const parts = scan(sql)
  const isName = (p: string): boolean => !/^'/.test(p) && (ansiQuotes || !/^"/.test(p)) && unquoted(p) === from.database
  let out = ''
  let before = ''
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (isName(p) && parts[i + 1] === '.' && before !== '.' && before !== '@') {
      const object = from.objects.has(unquoted(parts[i + 2]))
      if (parts[i + 3] === '.' || (object && (!from.objects.has(from.database) || BEFORE_OBJECT.test(before)))) {
        if (to === null) i++
        else out += id(to)
        before = p
        continue
      }
    }
    out += p
    if (p.trim()) before = p
  }
  return out
}

const DEFINER = /^(CREATE\s+(?:ALGORITHM\s*=\s*\w+\s+)?)DEFINER\s*=\s*(`(?:``|[^`])*`@`(?:``|[^`])*`)\s+/i
export const withoutDefiner = (raw: string): string => raw.replace(DEFINER, '$1')
const definerOf = (raw: string): string => (DEFINER.exec(raw)?.[2] ?? '').replace(/`/g, '')

/** mysql2 turns IGNORE_SPACE on for whoever creates something through it */
const modeKey = (mode: string): string =>
  mode.split(',').filter((m) => m && m !== 'IGNORE_SPACE').sort().join(',')

/** the server prints views without their own database: any `shop`.`id` in one is a column */
const renamed = (x: MysqlObject, from: Names, to: string | null): string =>
  'uses' in x ? withoutDefiner(x.raw) : requalify(withoutDefiner(x.raw), from, to, /ANSI/.test(x.sqlMode))
const objectText = (x: MysqlObject, from: Names): string => renamed(x, from, null)
const objectKey = (x: MysqlObject, from: Names): string =>
  [objectText(x, from), modeKey(x.sqlMode), (x as MysqlEvent).timeZone ?? ''].join('\u0001')

// ---------------------------------------------------------------------------
// Tables as SQL
// ---------------------------------------------------------------------------

const tableCollation = (o: Record<string, string>): string => `CHARACTER SET ${o.CHARSET} COLLATE ${o.COLLATE}`
const columnSql = (t: MysqlTable, c: DesignColumn): string =>
  `${id(c.name)} ${mysqlColumnDef(c.collation === tableCollation(t.options) ? { ...c, collation: '' } : c)}`
/** equal for columns that behave the same */
const columnKey = (c: DesignColumn): string => withoutPrefixes(mysqlColumnDef({ ...c, type: normalizeType(c.type) }))
const definitionKey = (x: { definition: string }): string => withoutPrefixes(x.definition)

function indexSql(i: DesignIndex): string {
  const [, kind, rest] = /^(UNIQUE |FULLTEXT |SPATIAL )?([\s\S]*)$/.exec(i.definition)!
  return `${kind ?? ''}KEY ${id(i.name)} ${rest}`
}
const constraintSql = (c: DesignConstraint, name = c.name): string =>
  c.kind === 'p' || !name ? c.definition : `CONSTRAINT ${id(name)} ${c.definition}`

const byName = <T extends { name: string }>(list: T[]): T[] => [...list].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
const optionsSql = (o: Record<string, string>): string =>
  Object.entries(o).map(([k, v]) => (k === 'CHARSET' ? `DEFAULT CHARSET=${v}` : `${k}=${v}`)).join(' ')

function createTable(t: MysqlTable, p: { order?: string[]; foreignKeys: boolean; nameOf?: (c: DesignConstraint) => string }): string {
  const d = t.design
  const at = (c: DesignColumn): number => {
    const i = p.order?.indexOf(c.name) ?? -1
    return i < 0 ? (p.order?.length ?? 0) : i
  }
  const columns = p.order ? [...d.columns].sort((a, b) => at(a) - at(b)) : d.columns
  const kind = (k: string): DesignConstraint[] => byName(d.constraints.filter((c) => c.kind === k))
  const name = p.nameOf ?? ((c) => c.name)
  const lines = [
    ...columns.map((c) => columnSql(t, c)),
    ...kind('p').map((c) => c.definition),
    ...byName(d.indexes).map(indexSql),
    ...kind('c').map((c) => constraintSql(c, name(c))),
    ...(p.foreignKeys ? kind('f').map((c) => constraintSql(c, name(c))) : [])
  ]
  const comment = d.comment ? ` COMMENT='${d.comment.replace(/\\/g, '\\\\').replace(/'/g, "''")}'` : ''
  return `CREATE TABLE ${id(d.name)} (\n  ${lines.join(',\n  ')}\n) ${optionsSql(t.options)}${comment}${t.partitionBy ? '\n' + t.partitionBy : ''}`
}

function tableKey(t: MysqlTable, from: Names): string {
  const d = t.design
  return JSON.stringify([
    byName(d.columns).map((c) => [c.name, columnKey(c)]),
    d.constraints.map((c) => c.kind + definitionKey(c)).sort(),
    byName(d.indexes).map((i) => [i.name, definitionKey(i)]),
    d.comment,
    Object.entries(t.options).sort(),
    t.partitionBy,
    [...groups(t)].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, list]) => list.map((x) => objectKey(x, from)))
  ])
}

function groups(t: MysqlTable): Map<string, MysqlTrigger[]> {
  const out = new Map<string, MysqlTrigger[]>()
  for (const x of t.triggers) out.set(x.group, [...(out.get(x.group) ?? []), x])
  return out
}

// ---------------------------------------------------------------------------
// Compare
// ---------------------------------------------------------------------------

const routineKey = (r: MysqlRoutine): ObjectKey => `${r.kind}:${r.name}`
const tableKeyOf = (name: string): ObjectKey => 'table:' + name

interface Side extends Names {
  tables: Map<ObjectKey, MysqlTable>
  views: Map<ObjectKey, MysqlView>
  routines: Map<ObjectKey, MysqlRoutine>
  events: Map<ObjectKey, MysqlEvent>
}

/**
 * Both sides, without what one of them could not read: that is unknown, not
 * missing. `unknown` are objects found on one side while the other can't see
 * all of their kind: not listed, and left as they are.
 */
function sides(source: SchemaSnapshot, target: SchemaSnapshot): [Side, Side, Set<ObjectKey>] {
  const hidden = new Set([...source.mysql!.unreadable, ...target.mysql!.unreadable])
  const map = <T>(list: T[], key: (x: T) => ObjectKey): Map<ObjectKey, T> =>
    new Map(list.map((x) => [key(x), x] as [ObjectKey, T]).filter(([k]) => !hidden.has(k)))
  const side = (s: SchemaSnapshot): Side => ({
    database: s.schema,
    objects: new Set([
      ...s.mysql!.tables.flatMap((t) => [t.design.name, ...t.triggers.map((x) => x.name)]),
      ...[...s.mysql!.views, ...s.mysql!.routines, ...s.mysql!.events].map((x) => x.name),
      ...s.mysql!.unreadable.map((k) => k.slice(k.indexOf(':') + 1))
    ]),
    tables: map(s.mysql!.tables, (t) => tableKeyOf(t.design.name)),
    views: map(s.mysql!.views, (v) => 'view:' + v.name),
    routines: map(s.mysql!.routines, routineKey),
    events: map(s.mysql!.events, (e) => 'event:' + e.name)
  })
  const src = side(source)
  const tgt = side(target)
  const unknown = new Set<ObjectKey>()
  const maps = { tables: 'table', views: 'table', routines: 'routine', events: 'event' } as const
  for (const [here, there, blind] of [[src, tgt, target.mysql!.blind], [tgt, src, source.mysql!.blind]] as const) {
    for (const name of ['tables', 'views', 'routines', 'events'] as const)
      if (blind.includes(maps[name])) for (const k of here[name].keys()) if (!there[name].has(k)) unknown.add(k)
    if (blind.includes('trigger'))
      for (const [k, t] of here.tables) {
        const other = there.tables.get(k)
        if (other) here.tables.set(k, { ...t, triggers: t.triggers.filter((x) => other.triggers.some((y) => y.name === x.name)) })
      }
  }
  return [src, tgt, unknown]
}

export function diffMysql(source: SchemaSnapshot, target: SchemaSnapshot): DiffEntry[] {
  const [src, tgt, unknown] = sides(source, target)
  const out: DiffEntry[] = []
  function compare<T>(
    s: Map<ObjectKey, T>, t: Map<ObjectKey, T>, kind: (x: T) => ObjectKind, name: (x: T) => string,
    same: (x: T, y: T) => boolean, sql: (x: T, from: Side, other?: T) => string
  ): void {
    for (const [key, x] of s) {
      if (unknown.has(key)) continue
      const y = t.get(key)
      out.push({
        key, kind: kind(x), name: name(x),
        status: !y ? 'added' : same(x, y) ? 'same' : 'changed',
        sourceSql: sql(x, src, y),
        targetSql: y ? sql(y, tgt, x) : ''
      })
    }
    for (const [key, y] of t)
      if (!s.has(key) && !unknown.has(key)) out.push({ key, kind: kind(y), name: name(y), status: 'removed', sourceSql: '', targetSql: sql(y, tgt) })
  }
  const text = (x: MysqlObject, from: Names, other?: MysqlObject): string => {
    const zone = (x as MysqlEvent).timeZone
    return [
      ...(other && modeKey(x.sqlMode) !== modeKey(other.sqlMode) ? [`-- sql_mode: ${x.sqlMode || '(none)'}`] : []),
      ...(other && zone !== (other as MysqlEvent).timeZone ? [`-- time_zone: ${zone}`] : []),
      objectText(x, from) + ';'
    ].join('\n')
  }
  const sameObject = (x: MysqlObject, y: MysqlObject): boolean => objectKey(x, src) === objectKey(y, tgt)
  compare(src.tables, tgt.tables, () => 'table', (t) => t.design.name,
    (x, y) => tableKey(x, src) === tableKey(y, tgt),
    (t, from, other) =>
      [createTable(t, { foreignKeys: true, order: from === src && other ? undefined : other?.design.columns.map((c) => c.name) }) + ';',
        ...[...groups(t)].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([, list]) =>
          list.map((x) => text(x, from, other?.triggers.find((o) => o.name === x.name))))
      ].join('\n'))
  compare(src.views, tgt.views, () => 'view', (v) => v.name, (x, y) => objectText(x, src) === objectText(y, tgt),
    (v, from) => objectText(v, from) + ';')
  compare(src.routines, tgt.routines, (r) => r.kind, (r) => r.name, sameObject, text)
  compare(src.events, tgt.events, () => 'event', (e) => e.name, sameObject, text)
  const order: ObjectKind[] = ['table', 'view', 'function', 'procedure', 'event']
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

export interface MysqlMigration {
  statements: PlannedStatement[]
  /** what only the target has and keeps, as the SQL that would drop it */
  removals: string[]
  warnings: string[]
  /** differences left for the user */
  byHand: string[]
  /** what this account could not see, so the comparison says nothing about it */
  limits: string[]
}

interface Options {
  includeDrops: boolean
  /** objects to leave as they are in the target */
  skip?: ReadonlySet<ObjectKey>
}

const session = (x: MysqlObject): StatementSession => ({
  ...('uses' in x ? {} : { sqlMode: x.sqlMode }),
  collation: x.collation,
  ...((x as MysqlEvent).timeZone ? { timeZone: (x as MysqlEvent).timeZone } : {})
})

/** a drop with nothing to it, or the object's SQL */
const statement = (sql: string, extra: Partial<PlannedStatement> = {}): PlannedStatement => ({ sql, op: 'object', ...extra })

export function planMysqlMigration(source: SchemaSnapshot, target: SchemaSnapshot, options: Options): MysqlMigration {
  const { includeDrops } = options
  const [src, tgt, unknown] = sides(source, target)
  const skip = new Set<ObjectKey>([...(options.skip ?? []), ...unknown])
  const warnings: string[] = []
  const byHand: string[] = []
  const removals: string[] = []

  // what is left out counts as already being what the source wants
  for (const kind of ['tables', 'views', 'routines', 'events'] as const) {
    const s = src[kind] as Map<ObjectKey, unknown>
    const t = tgt[kind] as Map<ObjectKey, unknown>
    for (const k of skip) {
      if (t.has(k)) s.set(k, t.get(k))
      else s.delete(k)
    }
  }
  const fksOf = (t: MysqlTable | undefined): DesignConstraint[] => t?.design.constraints.filter((c) => c.kind === 'f') ?? []
  const plain = (k: ObjectKey): string => k.slice(k.indexOf(':') + 1)
  /** the plan with more tables left as they are; ends, since each time there are fewer to change */
  const without = (held: Map<ObjectKey, string>): MysqlMigration => {
    const again = planMysqlMigration(source, target, { includeDrops, skip: new Set([...skip, ...held.keys()]) })
    return { ...again, byHand: [...new Set([...held.values(), ...again.byHand])] }
  }

  // what stays keeps its name: nothing else can take it
  for (const k of skip) {
    const name = plain(k)
    const [mine, other, others] = k.startsWith('table:') ? [tgt.tables, 'view:' + name, src.views] : [tgt.views, 'table:' + name, src.tables]
    if (/^(table|view):/.test(k) && mine.has(k) && others.has(other) && !tgt.tables.has(other) && !tgt.views.has(other)) {
      others.delete(other)
      byHand.push(`The ${other.slice(0, other.indexOf(':'))} "${name}" can't be created: the target's ${k.slice(0, k.indexOf(':'))} of that name stays.`)
    }
  }
  // a table can't go while one that stays refers to it
  if (includeDrops) {
    const held = new Map<ObjectKey, string>()
    for (const k of skip)
      for (const fk of fksOf(tgt.tables.get(k))) {
        const ref = tableKeyOf(fk.refTable)
        if (fk.refSchema === tgt.database && tgt.tables.has(ref) && !src.tables.has(ref))
          held.set(ref, `"${fk.refTable}" is not dropped: "${plain(k)}", which stays, has a foreign key to it.`)
      }
    if (held.size) return without(held)
  }

  // a left-out trigger or routine is the target's own: nothing in it names the source
  const targets = new Set<unknown>([
    ...tgt.views.values(), ...tgt.routines.values(), ...tgt.events.values(), ...[...tgt.tables.values()].flatMap((t) => t.triggers)
  ])

  /** the source's object under the target's database name, owned by whoever runs this */
  const createOf = (x: MysqlObject): PlannedStatement => {
    const own = withoutDefiner(x.raw)
    const sql = src.database === tgt.database ? own : renamed(x, src, tgt.database)
    if (sql !== own) warnings.push(`"${x.name}" names the database "${src.database}" in its code: it is created with "${tgt.database}" instead.`)
    return statement(sql, { session: session(x) })
  }
  const sameObject = (x: MysqlObject, y: MysqlObject): boolean => targets.has(x) || objectKey(x, src) === objectKey(y, tgt)
  const owned: string[] = []
  const replace = (word: string, x: MysqlObject, old: MysqlObject | undefined): PlannedStatement[] => {
    const create = createOf(x)
    if (!old) return [create]
    if (definerOf(old.raw) !== target.mysql!.user) owned.push(old.name)
    return [
      statement(`DROP ${word} ${id(old.name)}`, { reasons: [`replaces the ${word.toLowerCase()} "${old.name}"`] }),
      { ...create, restore: { sql: old.raw, session: session(old) } }
    ]
  }

  // -- a table and a view can't share a name ---------------------------------
  const early: PlannedStatement[] = []
  const blocked = new Set<ObjectKey>()
  const clash = (name: string, has: 'table' | 'view', wants: 'table' | 'view'): void => {
    if (includeDrops) early.push(statement(`DROP ${has.toUpperCase()} ${id(name)}`))
    else {
      blocked.add(`${wants}:${name}`)
      byHand.push(`"${name}" is a ${has} in the target and a ${wants} in the source. Drop or rename the ${has}, or include drops.`)
    }
  }
  for (const t of tgt.tables.values()) {
    const name = t.design.name
    if (!src.tables.has(tableKeyOf(name)) && src.views.has('view:' + name)) clash(name, 'table', 'view')
  }
  for (const v of tgt.views.values()) if (!src.views.has('view:' + v.name) && src.tables.has(tableKeyOf(v.name))) clash(v.name, 'view', 'table')
  for (const k of blocked) {
    src.tables.delete(k)
    src.views.delete(k)
  }
  const cleared = new Set(early.map((s) => s.sql))

  // -- which columns change, for the foreign keys on them ---------------------
  const retyped = new Map<ObjectKey, Set<string>>()
  const lostKeys = new Map<ObjectKey, string[][]>()
  const pairs = [...src.tables].flatMap(([k, s]) => (tgt.tables.has(k) && tgt.tables.get(k) !== s ? [[k, s, tgt.tables.get(k)!] as const] : []))
  for (const [k, s, t] of pairs) {
    const shape = (c: DesignColumn): string => normalizeType(c.type) + '|' + (c.collation ?? '')
    const cols = new Map(s.design.columns.map((c) => [c.name.toLowerCase(), c]))
    retyped.set(k, new Set(t.design.columns.filter((c) => {
      const n = cols.get(c.name.toLowerCase())
      return n ? shape(n) !== shape(c) : includeDrops
    }).map((c) => c.name.toLowerCase())))
    const names = new Map(t.design.columns.map((c) => [c.key, c.name.toLowerCase()]))
    const kept = new Set([...s.design.constraints.filter((c) => c.kind === 'p'), ...s.design.indexes].map(definitionKey))
    lostKeys.set(k, [...t.design.constraints.filter((c) => c.kind === 'p'), ...t.design.indexes]
      .filter((x) => !kept.has(definitionKey(x)))
      .map((x) => x.columns.map((c) => names.get(c) ?? '')))
  }

  // -- foreign keys: off before their columns change, on when all tables are there
  const fkDrops = new Map<string, string[]>()
  const fkAdds: Array<{ table: string; fk: DesignConstraint; fresh: boolean }> = []
  const fkGone = new Set<DesignConstraint>()
  const put = (m: Map<string, string[]>, k: string, v: string): void => void m.set(k, [...(m.get(k) ?? []), v])
  const disturbed = (t: MysqlTable, fk: DesignConstraint): boolean => {
    const names = new Map(t.design.columns.map((c) => [c.key, c.name.toLowerCase()]))
    const own = retyped.get(tableKeyOf(t.design.name))
    if (fk.columns.some((c) => own?.has(names.get(c) ?? ''))) return true
    if (fk.refSchema !== tgt.database) return false
    const ref = tableKeyOf(fk.refTable)
    const cols = fk.refColumns.map((c) => c.toLowerCase())
    return cols.some((c) => retyped.get(ref)?.has(c)) || !!lostKeys.get(ref)?.some((key) => cols.every((c, i) => key[i] === c))
  }
  const dropFk = (table: string, fk: DesignConstraint): void => {
    put(fkDrops, table, `DROP FOREIGN KEY ${id(fk.name)}`)
    fkGone.add(fk)
  }
  for (const [k, t] of tgt.tables) {
    const s = src.tables.get(k)
    const table = t.design.name
    const mine = fksOf(s)
    const wanted = s === t ? [] : [...mine]
    for (const fk of fksOf(t)) {
      // equal ones by the same name first, then by any name
      const match = wanted.find((x) => x.name === fk.name && x.definition === fk.definition) ?? wanted.find((x) => x.definition === fk.definition && !fksOf(t).some((o) => o.name === x.name && o.definition === x.definition))
      const again = disturbed(t, fk)
      if (match) wanted.splice(wanted.indexOf(match), 1)
      if (match || s === t) {
        if (again) {
          dropFk(table, fk)
          fkAdds.push({ table, fk, fresh: false })
        }
      } else if (includeDrops || wanted.some((x) => x.name === fk.name)) dropFk(table, fk)
      else {
        removals.push(`ALTER TABLE ${id(table)} DROP FOREIGN KEY ${id(fk.name)}`)
        if (again) {
          dropFk(table, fk)
          fkAdds.push({ table, fk, fresh: false })
        }
      }
    }
    for (const fk of wanted) fkAdds.push({ table, fk, fresh: true })
  }
  for (const [k, s] of src.tables) if (!tgt.tables.has(k)) for (const fk of fksOf(s)) fkAdds.push({ table: s.design.name, fk, fresh: true })

  // both ends of a foreign key need the same type, and the far end a key: when
  // only one end changes, the change waits (3780 and 1822 would come too late)
  const after = (k: ObjectKey): { type: (column: string) => string; keys: string[][] } => {
    const now = tgt.tables.get(k)?.design
    const next = src.tables.get(k)?.design
    const list = [next, ...(next && includeDrops ? [] : [now])].filter((d): d is TableDesign => !!d)
    return {
      type: (column) => {
        const c = list.map((d) => d.columns.find((x) => x.name.toLowerCase() === column)).find((x) => x)
        if (!c) return ''
        const type = normalizeType(c.type)
        // lengths of text may differ, its collation may not
        return /^(var)?(char|binary)\b/i.test(type) ? type.replace(/^var|\(.*/gi, '') + '|' + (c.collation ?? '') : type
      },
      keys: list.flatMap((d) => {
        const names = new Map(d.columns.map((c) => [c.key, c.name.toLowerCase()]))
        return [...d.constraints.filter((c) => c.kind === 'p'), ...d.indexes].map((x) => x.columns.map((c) => names.get(c) ?? ''))
      })
    }
  }
  const mismatched = new Set<DesignConstraint>()
  const waiting = new Map<ObjectKey, string>()
  for (const { table, fk, fresh } of fkAdds) {
    const child = tableKeyOf(table)
    const ref = tableKeyOf(fk.refTable)
    if (fk.refSchema !== (fresh ? src.database : tgt.database) || !(src.tables.has(ref) || tgt.tables.has(ref))) continue
    const own = (fresh ? src : tgt).tables.get(child)!.design
    const names = new Map(own.columns.map((c) => [c.key, c.name.toLowerCase()]))
    const [near, far] = [after(child), after(ref)]
    const refs = fk.refColumns.map((c) => c.toLowerCase())
    if (fk.columns.every((c, i) => near.type(names.get(c) ?? '') === far.type(refs[i])) && far.keys.some((key) => refs.every((c, i) => key[i] === c))) continue
    if (fresh) {
      mismatched.add(fk)
      byHand.push(`${table}: foreign key "${fk.name}" does not fit "${fk.refTable}" as it is in the target.`)
      continue
    }
    for (const [k] of pairs)
      if (k === child || k === ref)
        waiting.set(k, `"${plain(k)}" is left as it is: foreign key "${fk.name}" of "${table}" needs the same change on "${k === child ? fk.refTable : table}".`)
  }
  if (waiting.size) return without(waiting)

  // -- tables -----------------------------------------------------------------
  const tableSteps: PlannedStatement[] = []
  const failed = new Map<ObjectKey, string>()
  // check names are taken database-wide
  const checkNames = new Map([...tgt.tables.values()].flatMap((t) => t.design.constraints.filter((c) => c.kind === 'c').map((c) => [c.name.toLowerCase(), t.design.name] as [string, string])))
  const freeName = (table: string) => (c: DesignConstraint): string => {
    const holder = checkNames.get(c.name.toLowerCase())
    return holder !== undefined && holder !== table ? '' : c.name
  }
  for (const [k, s] of src.tables) {
    const t = tgt.tables.get(k)
    if (!t) {
      tableSteps.push({ sql: createTable(s, { foreignKeys: false, nameOf: freeName(s.design.name) }), op: 'create-table' })
      continue
    }
    if (s === t || tableKey(s, src) === tableKey(t, tgt)) continue
    const plan = planTable(s, t, { database: tgt.database, includeDrops, gone: fkGone, nameOf: freeName(s.design.name) })
    if (plan.errors.length) {
      failed.set(k, plan.errors.join(' '))
      continue
    }
    tableSteps.push(...plan.statements)
    warnings.push(...plan.warnings)
    byHand.push(...plan.byHand)
    removals.push(...plan.removals)
  }
  // a table that can't be altered is left out, and what hangs on it planned again
  if (failed.size) return without(failed)

  // -- what will be there when views and foreign keys are created -------------
  const present = new Set<ObjectKey>([...src.tables.keys(), ...src.routines.keys(), ...tgt.tables.keys(), ...tgt.views.keys(), ...tgt.routines.keys()])
  for (const s of cleared) {
    const m = /^DROP (TABLE|VIEW) `([\s\S]*)`$/.exec(s)
    if (m) present.delete(`${m[1].toLowerCase()}:${m[2].replace(/``/g, '`')}`)
  }

  // names of foreign keys are taken database-wide too
  const fkNames = new Set([...tgt.tables.values()].flatMap((t) => fksOf(t).filter((f) => !fkGone.has(f)).map((f) => f.name.toLowerCase())))
  const fkAddSql = new Map<string, string[]>()
  for (const { table, fk, fresh } of fkAdds) {
    if (mismatched.has(fk)) continue
    const local = fk.refSchema === (fresh ? src.database : tgt.database)
    if (local && !present.has(tableKeyOf(fk.refTable))) {
      byHand.push(`${table}: foreign key "${fk.name}" refers to "${fk.refTable}", which is not in the target${skip.has(tableKeyOf(fk.refTable)) ? ' because you left it out' : ''}.`)
      continue
    }
    const name = fkNames.has(fk.name.toLowerCase()) ? '' : fk.name
    fkNames.add(fk.name.toLowerCase())
    put(fkAddSql, table, `ADD ${constraintSql(fk, name)}`)
    if (tgt.tables.get(tableKeyOf(table))?.design.estimatedRows) warnings.push(`${table}: foreign key "${fk.name}" checks every existing row, blocking writes meanwhile.`)
  }
  const alterAll = (m: Map<string, string[]>): PlannedStatement[] =>
    [...m].map(([table, clauses]) => statement(`ALTER TABLE ${id(table)}${clauses.length > 1 ? '\n  ' : ' '}${clauses.join(',\n  ')}`, { changes: clauses.length }))

  // -- routines ---------------------------------------------------------------
  const routineSteps: PlannedStatement[] = []
  const replacedRoutines: string[] = []
  for (const [k, s] of src.routines) {
    const t = tgt.routines.get(k)
    if (t && sameObject(s, t)) continue
    if (t) replacedRoutines.push(t.name)
    routineSteps.push(...replace(s.kind.toUpperCase(), s, t))
  }

  // -- views, the ones others use first ---------------------------------------
  const viewSteps: PlannedStatement[] = []
  const todo = new Map([...src.views].filter(([k, s]) => {
    const t = tgt.views.get(k)
    return !t || (s !== t && objectText(s, src) !== objectText(t, tgt))
  }))
  while (todo.size) {
    const names = [...todo.keys()].sort()
    const next = names.find((k) => !todo.get(k)!.uses.some((u) => u !== k && todo.has(u))) ?? names[0]
    const v = todo.get(next)!
    todo.delete(next)
    const missing = v.uses.filter((u) => !present.has(u))
    if (missing.length) {
      byHand.push(`View "${v.name}" uses ${missing.map((u) => `"${plain(u)}"`).join(', ')}, which ${missing.length === 1 ? 'is' : 'are'} not in the target.`)
      continue
    }
    const left = v.uses.filter((u) => skip.has(u))
    if (left.length) warnings.push(`View "${v.name}" uses ${left.map((u) => `"${plain(u)}"`).join(', ')}, which stays as it is: the view fails if it needs those changes.`)
    const create = createOf(v)
    viewSteps.push({ ...create, sql: create.sql.replace(/^CREATE\s/i, 'CREATE OR REPLACE ') })
    present.add(next)
    const old = tgt.views.get(next)
    if (old && definerOf(old.raw) !== target.mysql!.user) owned.push(old.name)
  }

  // -- triggers, whole groups at a time: a new one always fires last -----------
  const triggerSteps: PlannedStatement[] = []
  const triggerRemovals: PlannedStatement[] = []
  /** a trigger that is put back fires last, unless told which one it came before */
  const before = (raw: string, next: string): string => {
    const parts = scan(raw)
    const at = parts.findIndex((p, i) => /^FOR$/i.test(p) && /^EACH$/i.test(parts[i + 2] ?? '') && /^ROW$/i.test(parts[i + 4] ?? ''))
    return at < 0 ? raw : [...parts.slice(0, at + 5), ` PRECEDES ${id(next)}`, ...parts.slice(at + 5)].join('')
  }
  const triggerHome = new Map([...tgt.tables.values()].flatMap((t) => t.triggers.map((x) => [x.name, t.design.name] as [string, string])))
  for (const [k, t] of tgt.tables) {
    const s = src.tables.get(k)
    if (!s) continue
    for (const x of t.triggers)
      if (!s.triggers.some((y) => y.name === x.name)) {
        if (includeDrops) {
          triggerRemovals.push(statement(`DROP TRIGGER ${id(x.name)}`))
          triggerHome.delete(x.name)
        } else removals.push(`DROP TRIGGER ${id(x.name)}`)
      }
  }
  if (includeDrops) for (const [k, t] of tgt.tables) if (!src.tables.has(k)) for (const x of t.triggers) triggerHome.delete(x.name)
  for (const [k, s] of src.tables) {
    const t = tgt.tables.get(k)
    if (s === t) continue
    for (const [group, list] of groups(s)) {
      const have = t ? (groups(t).get(group) ?? []).filter((x) => s.triggers.some((y) => y.name === x.name)) : []
      if (have.length === list.length && list.every((x, i) => sameObject(x, have[i]))) continue
      const waiting = (t ? (groups(t).get(group) ?? []) : []).filter((x) => !includeDrops || s.triggers.some((y) => y.name === x.name)).map((x) => x.name)
      for (const x of list) {
        const old = t?.triggers.find((y) => y.name === x.name)
        const home = triggerHome.get(x.name)
        if (!old && home !== undefined) {
          byHand.push(`Trigger "${x.name}" belongs to "${home}" in the target and to "${s.design.name}" in the source.`)
          continue
        }
        const steps = replace('TRIGGER', x, old)
        const at = waiting.indexOf(x.name)
        if (at >= 0) {
          const next = waiting[at + 1]
          const restore = steps[1]?.restore
          if (restore && next !== undefined) restore.sql = before(restore.sql, next)
          waiting.splice(at, 1)
        }
        triggerSteps.push(...steps)
      }
    }
  }

  // -- events -----------------------------------------------------------------
  const eventSteps: PlannedStatement[] = []
  const starting: string[] = []
  for (const [k, s] of src.events) {
    const t = tgt.events.get(k)
    if (t && sameObject(s, t)) continue
    eventSteps.push(...replace('EVENT', s, t))
    if (!/\sDISABLE\s/i.test(scan(withoutDefiner(s.raw)).filter((p) => !/^['"`]/.test(p)).join('').split(/\bDO\b/i)[0] + ' ')) starting.push(s.name)
  }

  // -- what only the target has -----------------------------------------------
  const goneTables = [...tgt.tables].filter(([k]) => !src.tables.has(k)).map(([, t]) => t)
  const late = [
    ...[...tgt.events].filter(([k]) => !src.events.has(k)).map(([, e]) => `DROP EVENT ${id(e.name)}`),
    ...[...tgt.views].filter(([k]) => !src.views.has(k)).map(([, v]) => `DROP VIEW ${id(v.name)}`),
    ...[...tgt.routines].filter(([k]) => !src.routines.has(k)).map(([, r]) => `DROP ${r.kind.toUpperCase()} ${id(r.name)}`),
    ...goneTables.map((t) => `DROP TABLE ${id(t.design.name)}`)
  ].filter((sql) => !cleared.has(sql))
  if (!includeDrops) removals.push(...late)
  else {
    // views that stay may still use what goes
    const gone = new Set([...goneTables.map((t) => tableKeyOf(t.design.name)), ...[...tgt.views.keys(), ...tgt.routines.keys()].filter((k) => !src.views.has(k) && !src.routines.has(k))])
    for (const k of skip) {
      const broken = tgt.views.get(k)?.uses.filter((u) => gone.has(u)) ?? []
      if (broken.length) warnings.push(`View "${plain(k)}", which stays, no longer works: it uses ${broken.map((u) => `"${plain(u)}"`).join(', ')}.`)
    }
  }

  const statements = [
    ...alterAll(fkDrops),
    ...early,
    ...routineSteps,
    ...tableSteps,
    ...alterAll(fkAddSql),
    ...viewSteps,
    ...triggerRemovals,
    ...triggerSteps,
    ...eventSteps,
    ...(includeDrops ? late.map((sql) => statement(sql)) : [])
  ]

  // -- what the user should know ----------------------------------------------
  if (starting.length) warnings.push(`These events are enabled, so they start running in the target: ${starting.join(', ')}.`)
  if (replacedRoutines.length) warnings.push(`Dropped and created again, so privileges granted on them are lost: ${replacedRoutines.join(', ')}.`)
  if (owned.length) warnings.push(`You (${target.mysql!.user}) become the DEFINER of: ${[...new Set(owned)].join(', ')}. Code that runs with its definer's rights then runs with yours.`)
  const mode = (s: SchemaSnapshot): string => `${s.mysql!.charset}, ${s.mysql!.collation}`
  if (mode(source) !== mode(target)) warnings.push(`The databases have different default collations (${mode(target)} and ${mode(source)}). That is not changed; it applies to tables created later without one.`)
  const major = (s: SchemaSnapshot): string => s.mysql!.version.split('.').slice(0, 2).join('.')
  if (major(source) !== major(target)) warnings.push(`The servers run different MySQL versions (${major(target)} and ${major(source)}), which can print the same definition differently.`)
  const hidden = [...new Set([...source.mysql!.unreadable, ...target.mysql!.unreadable])]
  const limits: string[] = []
  if (hidden.length) limits.push(`Not compared, because you may not read their code: ${hidden.map((k) => k.replace(':', ' ')).join(', ')}.`)

  const missing = { table: 'tables and views', trigger: 'triggers', event: 'events', routine: 'functions and procedures' }
  for (const [label, s] of [['source', source], ['target', target]] as const)
    if (s.mysql!.blind.length)
      limits.push(`Your account may not see all ${s.mysql!.blind.map((b) => missing[b]).join(', ')} in the ${label}. Ones found only on the other side are not listed and stay as they are.`)

  return { statements, removals, warnings: [...new Set([...limits, ...warnings])], byHand: [...new Set(byHand)], limits }
}

function planTable(
  s: MysqlTable, t: MysqlTable,
  p: { database: string; includeDrops: boolean; gone: Set<DesignConstraint>; nameOf: (c: DesignConstraint) => string }
): { statements: PlannedStatement[]; warnings: string[]; errors: string[]; byHand: string[]; removals: string[] } {
  const name = t.design.name
  const byHand: string[] = []
  const removals: string[] = []
  const remove = (clause: string): void => void removals.push(`ALTER TABLE ${id(name)} ${clause}`)

  // columns, under the target's keys so the designer sees the same column
  const sourceCols = new Map(s.design.columns.map((c) => [c.name.toLowerCase(), c]))
  const targetNames = new Set(t.design.columns.map((c) => c.name.toLowerCase()))
  const keyFor = new Map<string, string>()
  const columns: DesignColumn[] = t.design.columns.map((c) => {
    const n = sourceCols.get(c.name.toLowerCase())
    if (!n) {
      if (!p.includeDrops) remove(`DROP COLUMN ${id(c.name)}`)
      return { ...c, dropped: p.includeDrops }
    }
    keyFor.set(n.key, c.key)
    if (columnKey(n) === columnKey(c) && n.name === c.name) return c
    const how = (x: DesignColumn): string => (!x.generatedExpr ? 'an ordinary column' : x.virtual ? 'a virtual generated column' : 'a stored generated column')
    if (how(n) !== how(c)) {
      byHand.push(`${name}.${c.name} is ${how(c)} in the target and ${how(n)} in the source. It has to be dropped and added again.`)
      return c
    }
    return { ...n, key: c.key }
  })
  for (const c of s.design.columns) {
    if (targetNames.has(c.name.toLowerCase())) continue
    keyFor.set(c.key, 'n:' + c.key)
    columns.push({ ...c, key: 'n:' + c.key })
  }
  const keys = (list: string[]): string[] => list.map((k) => keyFor.get(k) ?? k)

  // the primary key and checks, by what they say; foreign keys are planned apart,
  // but the ones that stay tell the designer which indexes are needed
  const stay = t.design.constraints.filter((c) => c.kind === 'f' && !p.gone.has(c))
  const constraints: DesignConstraint[] = [...stay]
  const wanted = s.design.constraints.filter((c) => c.kind !== 'f')
  const here = t.design.constraints.filter((c) => c.kind !== 'f')
  for (const c of here) {
    const at = wanted.findIndex((x) => x.kind === c.kind && definitionKey(x) === definitionKey(c))
    if (at >= 0) {
      wanted.splice(at, 1)
      constraints.push(c)
    } else {
      // replaced under the same name, or the one primary key
      const replaced = s.design.constraints.some((x) => x.kind === c.kind && (c.kind === 'p' || x.name === c.name))
      if (!p.includeDrops && !replaced) remove(c.kind === 'p' ? 'DROP PRIMARY KEY' : `DROP CHECK ${id(c.name)}`)
      constraints.push({ ...c, dropped: p.includeDrops || replaced })
    }
  }
  const held = new Set(constraints.filter((c) => !c.dropped).map((c) => c.name.toLowerCase()))
  for (const c of wanted)
    constraints.push({ ...c, key: 'n:' + c.key, originalName: undefined, name: held.has(c.name.toLowerCase()) ? '' : p.nameOf(c), columns: keys(c.columns) })

  // indexes by name, then by what they are (a rename)
  const indexes: DesignIndex[] = []
  const left = [...s.design.indexes]
  const take = (test: (x: DesignIndex) => boolean): DesignIndex | undefined => {
    const at = left.findIndex(test)
    return at < 0 ? undefined : left.splice(at, 1)[0]
  }
  const rest: DesignIndex[] = []
  for (const i of t.design.indexes) {
    const same = take((x) => x.name === i.name && definitionKey(x) === definitionKey(i))
    if (same) indexes.push(i)
    else rest.push(i)
  }
  for (const i of rest) {
    const byName = left.some((x) => x.name === i.name)
    const renamed = byName ? undefined : take((x) => definitionKey(x) === definitionKey(i) && !rest.some((y) => y.name === x.name))
    if (renamed) indexes.push({ ...i, name: renamed.name })
    else {
      if (!p.includeDrops && !byName) remove(`DROP INDEX ${id(i.name)}`)
      indexes.push({ ...i, dropped: p.includeDrops || byName })
    }
  }
  for (const i of left) indexes.push({ ...i, key: 'n:' + i.key, originalName: undefined, columns: keys(i.columns) })

  // the draft lives in the target's database
  const original: TableDesign = { ...t.design, schema: p.database, constraints: [...stay, ...here] }
  const plan = planMysqlDesign(original, { ...original, comment: s.design.comment, columns, constraints, indexes })
  const statements = [...plan.statements]

  if (s.options.CHARSET !== t.options.CHARSET || s.options.COLLATE !== t.options.COLLATE) {
    const clause = `DEFAULT ${tableCollation(s.options)}`
    const first = statements[0]
    if (first) statements[0] = { ...first, sql: `${first.sql},\n  ${clause}`, changes: (first.changes ?? 1) + 1 }
    else statements.push({ sql: `ALTER TABLE ${id(p.database)}.${id(name)} ${clause}`, op: 'alter-table' })
  }
  const others = (o: Record<string, string>): string => optionsSql(Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'CHARSET' && k !== 'COLLATE').sort()))
  if (others(s.options) !== others(t.options)) byHand.push(`${name}: the storage options differ (${others(t.options)} → ${others(s.options)}).`)
  if (s.partitionBy !== t.partitionBy) byHand.push(`${name}: the partitioning differs.`)
  // the planner's note on several statements is about one table; the dialog says it for all
  const about = plan.warnings.filter((w) => !w.startsWith('MySQL needs '))
  return {
    statements,
    warnings: about.map((w) => `${name}: ${w}`),
    errors: plan.errors.map((e) => `${name}: ${e}`),
    byHand,
    removals
  }
}

// ---------------------------------------------------------------------------
// Script and staleness
// ---------------------------------------------------------------------------

/** changes with the database's structure, not with its rows */
export function mysqlSnapshotKey(s: SchemaSnapshot): string {
  return JSON.stringify(s, (k, v) => (k === 'estimatedRows' ? undefined : (v as unknown)))
}

const setSql = (s: StatementSession): string =>
  'SET SESSION ' +
  [...(s.sqlMode === undefined ? [] : [`sql_mode = '${s.sqlMode}'`]), `collation_connection = '${s.collation}'`, ...(s.timeZone ? [`time_zone = '${s.timeZone}'`] : [])].join(', ')

/** The migration as one script for the mysql client. */
export function mysqlMigrationScript(plan: MysqlMigration, target: { schema: string; label: string }, source: { label: string }): string {
  const oneLine = (s: string): string => s.replace(/\s+/g, ' ')
  const out: string[] = [
    `-- Changes ${oneLine(target.label)} to match ${oneLine(source.label)}`,
    '-- MySQL commits each statement by itself: if one fails, the ones before it stay.',
    '-- Run this with the mysql client, or use Apply in the dialog. Not in the editor of this',
    '-- app: each SET lasts for one statement there, and the script needs strict mode.'
  ]
  for (const h of plan.byHand) out.push(`-- By hand: ${oneLine(h)}`)
  for (const w of plan.warnings) out.push(`-- Note: ${oneLine(w)}`)
  out.push('')
  if (plan.statements.length) {
    out.push(
      `USE ${id(target.schema)};`,
      'SET @odg_mode = @@SESSION.sql_mode, @odg_collation = @@SESSION.collation_connection, @odg_zone = @@SESSION.time_zone;',
      "SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',STRICT_ALL_TABLES');",
      ''
    )
    for (const s of plan.statements) {
      const body = s.sql.includes(';')
      const end = ['$$', '//', '|||'].find((d) => !s.sql.includes(d)) ?? '$$$$'
      if (s.session) out.push(setSql(s.session) + ';')
      out.push(...(body ? [`DELIMITER ${end}`, s.sql + end, 'DELIMITER ;'] : [s.sql + ';']))
      if (s.session) out.push("SET SESSION sql_mode = CONCAT(@odg_mode, ',STRICT_ALL_TABLES'), collation_connection = @odg_collation, time_zone = @odg_zone;")
      out.push('')
    }
    out.push('SET SESSION sql_mode = @odg_mode;')
  }
  if (plan.removals.length)
    out.push('', '-- Only in the target, so left alone. To drop them too:', ...plan.removals.map((s) => `-- ${oneLine(s)};`))
  return out.join('\n').trimEnd() + '\n'
}
