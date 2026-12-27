// Table designer for SQLite: reads the stored CREATE TABLE statement into the
// shared model and writes the SQL that turns the loaded table into the draft.
//
// SQLite changes little in place: names, a simple new column, a column nothing
// uses. For the rest the table is rebuilt: a new one is made, the rows are
// copied, the old one is dropped and the new one takes its name. What the user
// did not touch goes into the new table word for word, comments included.
//
// The rebuild keeps the old names; renames come after it, as ALTER TABLE, so
// SQLite itself carries them into triggers, views and other tables' keys.

import { quoteIdentIn } from '@shared/sql/dialect'
import { sqliteAffinity, sqliteNameOf, sqliteTokens, type SqliteToken } from '@shared/sql/sqliteTokens'
import { FK_ACTIONS, withCascadedDrops } from './tableDesign'
import type { DesignColumn, DesignConstraint, DesignIndex, DesignPlan, FkAction, PlannedStatement, TableDesign } from './tableDesign'

export const id = (name: string): string => quoteIdentIn('sqlite', name)
/** SQLite's names ignore the case of ASCII letters only */
export const foldName = (name: string): string => name.replace(/[A-Z]/g, (c) => c.toLowerCase())
const same = (a: string, b: string): boolean => foldName(a) === foldName(b)

// ---------------------------------------------------------------------------
// Reading CREATE TABLE
// ---------------------------------------------------------------------------

type ConstraintKind = 'p' | 'u' | 'c' | 'f'

interface Clause {
  kind: ConstraintKind | 'notnull' | 'null' | 'default' | 'collate' | 'generated'
  /** as written, with its CONSTRAINT name */
  text: string
  name?: string
  /** without the CONSTRAINT name */
  body: string
  /** p, u, f: this table's columns (empty for a clause of a column) */
  columns: string[]
  /** default, check, generated: the expression */
  expr: string
  autoincrement?: boolean
  descending?: boolean
  stored?: boolean
  ref?: { table: string; columns: string[]; onDelete: FkAction; onUpdate: FkAction }
}

/** one item of the column list, with the comments around it */
export interface Entry {
  /** comments on the lines above it */
  lead: string[]
  text: string
  /** comments behind it */
  tail: string[]
}

export interface ParsedSqliteColumn {
  name: string
  /** the name as written */
  nameText: string
  type: string
  clauses: Clause[]
  entry: Entry
}

export interface ParsedSqliteTable {
  columns: ParsedSqliteColumn[]
  constraints: Array<Clause & { entry: Entry }>
  /** what follows the list: WITHOUT ROWID, STRICT */
  options: string
  withoutRowid: boolean
  strict: boolean
}

/** the statement uses something this reader doesn't know: the table must not be changed then */
export class SqliteParseError extends Error {}

const FK_CODES = Object.fromEntries(Object.entries(FK_ACTIONS).map(([k, v]) => [v, k])) as Record<string, FkAction>
const CLAUSE_START = new Set(['CONSTRAINT', 'PRIMARY', 'NOT', 'NULL', 'UNIQUE', 'CHECK', 'DEFAULT', 'COLLATE', 'REFERENCES', 'GENERATED', 'AS'])
const TABLE_CONSTRAINT = new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN'])

/** reads tokens one after another; anything unexpected is an error, never skipped */
class Reader {
  at = 0
  constructor(
    readonly sql: string,
    readonly tokens: SqliteToken[]
  ) {}
  get done(): boolean {
    return this.at >= this.tokens.length
  }
  peek(offset = 0): SqliteToken | undefined {
    return this.tokens[this.at + offset]
  }
  is(...words: string[]): boolean {
    return words.every((w, i) => {
      const t = this.peek(i)
      return !!t && (t.type === 'word' || t.type === 'punct') && t.text.toUpperCase() === w
    })
  }
  accept(...words: string[]): boolean {
    if (!this.is(...words)) return false
    this.at += words.length
    return true
  }
  expect(...words: string[]): void {
    if (!this.accept(...words)) this.fail()
  }
  fail(): never {
    throw new SqliteParseError(`near "${this.peek()?.text ?? 'the end'}"`)
  }
  next(): SqliteToken {
    return this.tokens[this.at++] ?? this.fail()
  }
  name(): string {
    const t = this.next()
    // old files may hold 'quoted' names
    const n = t.type === 'string' ? t.text.slice(1, -1).replace(/''/g, "'") : sqliteNameOf(t)
    if (n === null) {
      this.at--
      this.fail()
    }
    return n
  }
  /** a (…) group: the tokens inside, and the text */
  group(): { text: string; tokens: SqliteToken[] } {
    const open = this.peek()
    this.expect('(')
    const from = this.at
    let depth = 1
    while (depth > 0) {
      const t = this.next()
      if (t.type !== 'punct') continue
      if (t.text === '(') depth++
      else if (t.text === ')') depth--
    }
    const close = this.tokens[this.at - 1]
    return { text: this.sql.slice(open!.end, close.start).trim(), tokens: this.tokens.slice(from, this.at - 1) }
  }
  textFrom(index: number): string {
    return this.sql.slice(this.tokens[index].start, this.tokens[this.at - 1].end)
  }
}

/** the first name of each comma-separated part: the columns of a key */
function keyColumns(tokens: SqliteToken[]): string[] {
  const out: string[] = []
  let depth = 0
  let first = true
  for (const t of tokens) {
    if (t.text === '(') depth++
    else if (t.text === ')') depth--
    else if (t.text === ',' && depth === 0) {
      first = true
      continue
    }
    if (first) {
      const n = t.type === 'string' ? t.text.slice(1, -1) : sqliteNameOf(t)
      if (n === null) throw new SqliteParseError(`near "${t.text}"`)
      out.push(n)
      first = false
    }
  }
  return out
}

function conflictClause(r: Reader): void {
  if (r.accept('ON', 'CONFLICT')) r.name()
}

function reference(r: Reader): Clause['ref'] {
  const table = r.name()
  const columns = r.is('(') ? keyColumns(r.group().tokens) : []
  const ref = { table, columns, onDelete: 'a' as FkAction, onUpdate: 'a' as FkAction }
  for (;;) {
    if (r.accept('ON')) {
      const event = r.next().text.toUpperCase()
      let action = r.next().text.toUpperCase()
      if (action === 'SET' || action === 'NO') action += ' ' + r.next().text.toUpperCase()
      const code = FK_CODES[action]
      if (!code) r.fail()
      if (event === 'DELETE') ref.onDelete = code
      else if (event === 'UPDATE') ref.onUpdate = code
      else r.fail()
    } else if (r.accept('MATCH')) r.name()
    else if (r.accept('NOT', 'DEFERRABLE') || r.accept('DEFERRABLE')) {
      if (r.accept('INITIALLY')) r.next()
    } else return ref
  }
}

/** one clause of a column, or one table constraint */
function clause(r: Reader, ofTable: boolean): Clause {
  const start = r.at
  const name = r.accept('CONSTRAINT') ? r.name() : undefined
  const body = r.at
  const c: Omit<Clause, 'text' | 'body'> = { kind: 'c', name, columns: [], expr: '' }
  if (r.accept('PRIMARY', 'KEY')) {
    c.kind = 'p'
    if (ofTable) {
      const g = r.group()
      const auto = g.tokens.at(-1)
      c.autoincrement = auto?.type === 'word' && auto.text.toUpperCase() === 'AUTOINCREMENT' && g.tokens.length > 1
      c.columns = keyColumns(g.tokens)
      conflictClause(r)
    } else {
      if (r.accept('DESC')) c.descending = true
      else r.accept('ASC')
      conflictClause(r)
      c.autoincrement = r.accept('AUTOINCREMENT')
    }
  } else if (r.accept('UNIQUE')) {
    c.kind = 'u'
    if (ofTable) c.columns = keyColumns(r.group().tokens)
    conflictClause(r)
  } else if (r.accept('CHECK')) {
    c.expr = r.group().text
    conflictClause(r)
  } else if (ofTable) {
    r.expect('FOREIGN', 'KEY')
    c.kind = 'f'
    c.columns = keyColumns(r.group().tokens)
    r.expect('REFERENCES')
    c.ref = reference(r)
  } else if (r.accept('REFERENCES')) {
    c.kind = 'f'
    c.ref = reference(r)
  } else if (r.accept('NOT', 'NULL')) {
    c.kind = 'notnull'
    conflictClause(r)
  } else if (r.accept('NULL')) {
    c.kind = 'null'
    conflictClause(r)
  } else if (r.accept('DEFAULT')) {
    c.kind = 'default'
    const from = r.at
    if (r.is('(')) r.group()
    else {
      if (!r.accept('-')) r.accept('+')
      if (r.next().type === 'punct') r.fail()
    }
    c.expr = r.textFrom(from)
  } else if (r.accept('COLLATE')) {
    c.kind = 'collate'
    c.expr = r.name()
  } else {
    if (r.accept('GENERATED')) r.expect('ALWAYS')
    r.expect('AS')
    c.kind = 'generated'
    c.expr = r.group().text
    c.stored = r.accept('STORED')
    if (!c.stored) r.accept('VIRTUAL')
  }
  return { ...c, text: r.textFrom(start), body: r.textFrom(body) }
}

export function parseSqliteTable(sql: string): ParsedSqliteTable {
  const all = sqliteTokens(sql)
  const tokens = all.filter((t) => t.type !== 'comment')
  const head = new Reader(sql, tokens)
  head.expect('CREATE')
  if (!head.accept('TEMP')) head.accept('TEMPORARY')
  head.expect('TABLE')
  head.accept('IF', 'NOT', 'EXISTS')
  head.name()
  if (head.accept('.')) head.name()
  const open = head.peek()
  const list = head.group()
  const close = tokens[head.at - 1]

  // cut the list at its commas; a comment behind a comma belongs to the line it stands on
  const out: ParsedSqliteTable = { columns: [], constraints: [], options: sql.slice(close.end).trim(), withoutRowid: false, strict: false }
  const entries: Array<{ entry: Entry; tokens: SqliteToken[] }> = []
  let current: { entry: Entry; tokens: SqliteToken[] } = { entry: { lead: [], text: '', tail: [] }, tokens: [] }
  let depth = 0
  let comma = -1
  for (const t of all) {
    if (t.start < open!.end || t.end > close.start) continue
    if (t.type === 'comment') {
      if (current.tokens.length === 0) {
        const before = entries.at(-1)
        if (before && !sql.slice(comma, t.start).includes('\n')) before.entry.tail.push(t.text)
        else current.entry.lead.push(t.text)
      } else current.entry.tail.push(t.text)
      continue
    }
    if (t.type === 'punct') {
      if (t.text === '(') depth++
      else if (t.text === ')') depth--
      else if (t.text === ',' && depth === 0) {
        entries.push(current)
        current = { entry: { lead: [], text: '', tail: [] }, tokens: [] }
        comma = t.end
        continue
      }
    }
    current.tokens.push(t)
    // comments between two tokens are part of the text, not behind it
    current.entry.tail = []
  }
  entries.push(current)
  if (list.tokens.length === 0) throw new SqliteParseError('the column list is empty')

  for (const e of entries) {
    if (e.tokens.length === 0) throw new SqliteParseError('near ","')
    e.entry.text = sql.slice(e.tokens[0].start, e.tokens.at(-1)!.end)
    const r = new Reader(sql, e.tokens)
    const first = e.tokens[0]
    if (out.columns.length > 0 && first.type === 'word' && TABLE_CONSTRAINT.has(first.text.toUpperCase())) {
      out.constraints.push({ ...clause(r, true), entry: e.entry })
    } else {
      if (out.constraints.length > 0) r.fail()
      const name = r.name()
      const from = r.at
      while (!r.done && r.peek()!.type !== 'punct' && !(r.peek()!.type === 'word' && CLAUSE_START.has(r.peek()!.text.toUpperCase()))) r.next()
      if (r.at > from && r.is('(')) r.group()
      const type = r.at > from ? r.textFrom(from) : ''
      const clauses: Clause[] = []
      while (!r.done) clauses.push(clause(r, false))
      out.columns.push({ name, nameText: first.text, type, clauses, entry: e.entry })
    }
    if (!r.done) r.fail()
  }

  const opts = new Reader(sql, tokens.slice(head.at))
  while (!opts.done) {
    if (opts.accept('WITHOUT', 'ROWID')) out.withoutRowid = true
    else if (opts.accept('STRICT')) out.strict = true
    else opts.fail()
    if (!opts.done) opts.expect(',')
  }
  return out
}

/** the columns an expression names */
export function columnsIn(expr: string, columns: string[]): string[] {
  const t = sqliteTokens(expr).filter((x) => x.type !== 'comment')
  const used = new Set(
    t
      // date(…) is a function, whatever the columns are called
      .map((x, i) => (x.type === 'word' && t[i + 1]?.text === '(' ? null : sqliteNameOf(x)))
      .filter((n): n is string => n !== null)
      .map(foldName)
  )
  return columns.filter((c) => used.has(foldName(c)))
}

export interface Located {
  clause: Clause
  /** the column whose definition holds it; undefined for a table constraint */
  inline?: ParsedSqliteColumn
  table?: ParsedSqliteTable['constraints'][number]
  columns: string[]
}

/** every key and check, in the order their design keys count them */
export function constraintsOf(p: ParsedSqliteTable): Located[] {
  const names = p.columns.map((c) => c.name)
  const out: Located[] = []
  for (const col of p.columns) {
    for (const c of col.clauses) {
      if (c.kind === 'c') out.push({ clause: c, inline: col, columns: columnsIn(c.expr, names) })
      else if (c.kind === 'p' || c.kind === 'u' || c.kind === 'f') out.push({ clause: c, inline: col, columns: [col.name] })
    }
  }
  for (const c of p.constraints) {
    out.push({ clause: c, table: c, columns: c.kind === 'c' ? columnsIn(c.expr, names) : c.columns })
  }
  return out
}

/** what the loader found next to the CREATE TABLE statement */
export interface SqliteTableExtras {
  /** CREATE TABLE as the file keeps it */
  create: string
  /** the table's triggers, as the file keeps them */
  triggers: Array<{ name: string; sql: string }>
  /** temporary triggers on it: a rebuild would lose them */
  tempTriggers: string[]
  /** a free name for the new table while it is built */
  tempName: string
  /** ANALYZE has stored statistics about it */
  analyzed: boolean
}

const KIND_WORDS: Record<ConstraintKind, string> = { p: 'primary key', u: 'unique', c: 'check', f: 'foreign key' }

export function sqliteDesignOf(
  schema: string,
  table: string,
  extras: SqliteTableExtras,
  indexes: Array<{ name: string; sql: string; unique: boolean }>
): TableDesign {
  const p = parseSqliteTable(extras.create)
  const keyOf = new Map(p.columns.map((c, i) => [foldName(c.name), 'a' + (i + 1)]))
  const keysOf = (names: string[]): string[] => names.map((n) => keyOf.get(foldName(n))).filter((k): k is string => !!k)
  const find = (c: ParsedSqliteColumn, kind: Clause['kind']): Clause | undefined => c.clauses.find((x) => x.kind === kind)
  const located = constraintsOf(p)
  const auto = located.find((l) => l.clause.kind === 'p' && l.clause.autoincrement)?.columns[0]
  const names = p.columns.map((c) => c.name)

  return {
    schema,
    originalName: table,
    name: table,
    comment: '',
    estimatedRows: 0,
    // everything a rebuild repeats: a change to any of it by someone else must be noticed
    source: JSON.stringify([extras.create, indexes.map((i) => [i.name, i.sql]), extras.triggers, extras.tempTriggers]),
    sqlite: extras,
    columns: p.columns.map((c, i) => {
      const generated = find(c, 'generated')
      const collate = find(c, 'collate')
      return {
        key: 'a' + (i + 1),
        name: c.name,
        type: c.type,
        nullable: !find(c, 'notnull'),
        defaultExpr: find(c, 'default')?.expr ?? '',
        comment: '',
        identity: auto !== undefined && same(auto, c.name) ? 'd' : '',
        generatedExpr: generated?.expr ?? '',
        ...(generated ? { virtual: !generated.stored } : {}),
        collation: collate?.text ?? '',
        inherited: false,
        dropped: false,
        using: ''
      }
    }),
    constraints: located.map((l, i): DesignConstraint => {
      const c = l.clause
      const kind = c.kind as ConstraintKind
      const list = l.columns.map(id).join(', ')
      const definition = !l.inline || kind === 'c' ? c.body : kind === 'f' ? `FOREIGN KEY (${list}) ${c.body}` : c.body.replace(/^(PRIMARY\s+KEY|UNIQUE)/i, (m) => `${m} (${list})`)
      return {
        key: 'c:' + (i + 1),
        // most have no name in SQLite: this one is only for the screen, never for SQL
        originalName: c.name ?? `${KIND_WORDS[kind]}${kind === 'p' ? '' : ` (${l.columns.join(', ')})`}`,
        name: c.name ?? '',
        kind,
        columns: keysOf(l.columns),
        check: '',
        refSchema: c.ref ? schema : '',
        refTable: c.ref?.table ?? '',
        refColumns: c.ref?.columns ?? [],
        onUpdate: c.ref?.onUpdate ?? 'a',
        onDelete: c.ref?.onDelete ?? 'a',
        notValid: false,
        definition,
        dropped: false
      }
    }),
    indexes: indexes.map((i): DesignIndex => {
      const parts = i.sql.slice(objectNameAt(i.sql, 'INDEX').end)
      return {
        key: 'i:' + i.name,
        originalName: i.name,
        name: i.name,
        columns: keysOf(columnsIn(parts, names)),
        unique: i.unique,
        method: 'btree',
        where: '',
        concurrently: false,
        definition: i.sql,
        expression: false,
        dropped: false
      }
    })
  }
}

// ---------------------------------------------------------------------------
// Writing the change
// ---------------------------------------------------------------------------

/** where the name (with its database, if given) of a CREATE INDEX / CREATE TRIGGER stands */
export function objectNameAt(sql: string, what: 'TABLE' | 'VIEW' | 'INDEX' | 'TRIGGER'): { start: number; last: number; end: number } {
  const t = sqliteTokens(sql).filter((x) => x.type !== 'comment')
  let i = t.findIndex((x) => x.type === 'word' && x.text.toUpperCase() === what) + 1
  if (t[i]?.text.toUpperCase() === 'IF' && t[i + 1]?.text.toUpperCase() === 'NOT') i += 3
  const start = t[i]?.start ?? 0
  if (t[i + 1]?.text === '.') i += 2
  return { start, last: t[i]?.start ?? 0, end: t[i]?.end ?? 0 }
}

/** the stored statement again, in the same database (the file keeps it without), with another name if one is given */
export function again(sql: string, what: 'TABLE' | 'VIEW' | 'INDEX' | 'TRIGGER', schema: string, name?: string): string {
  const at = objectNameAt(sql, what)
  return `${sql.slice(0, at.start)}${id(schema)}.${name === undefined ? sql.slice(at.last, at.end) : id(name)}${sql.slice(at.end)}`
}

/** column names in an expression the user typed, as they are while the statement runs */
function mapNames(expr: string, names: Map<string, string>): string {
  if (names.size === 0) return expr
  const t = sqliteTokens(expr)
  let out = ''
  let at = 0
  for (let i = 0; i < t.length; i++) {
    const name = sqliteNameOf(t[i])
    const to = name === null ? undefined : names.get(foldName(name))
    const before = t[i - 1]?.text.toUpperCase()
    // a collation, a CAST's type, a function
    if (to === undefined || before === 'COLLATE' || before === 'AS' || (t[i].type === 'word' && t[i + 1]?.text === '(')) continue
    out += expr.slice(at, t[i].start) + id(to)
    at = t[i].end
  }
  return out + expr.slice(at)
}

/** a type in one spelling, so VARCHAR (10) and varchar(10) are not a change */
export const normalizeSqliteType = (type: string): string => type.trim().replace(/\s+/g, ' ').replace(/\s*([(),])\s*/g, '$1').toUpperCase()

/** DEFAULT takes a plain value; anything more needs parentheses */
function defaultText(expr: string): string {
  const text = expr.trim()
  const t = sqliteTokens(text).filter((x) => x.type !== 'comment')
  const sign = t[0]?.text === '-' || t[0]?.text === '+'
  if (t.length === 1 || (t.length === 2 && sign && t[1].type === 'number')) return text
  if (t[0]?.text === '(') {
    let depth = 0
    const end = t.findIndex((x) => (x.text === '(' && x.type === 'punct' ? (depth++, false) : x.text === ')' && x.type === 'punct' ? --depth === 0 : false))
    if (end === t.length - 1) return text
  }
  return `(${text})`
}

/** ALTER TABLE ADD COLUMN takes these; the time of the change or an expression it does not */
export function isConstant(expr: string): boolean {
  const t = sqliteTokens(defaultText(expr))
  return t[0]?.text !== '(' && !/^CURRENT_/i.test(t[0]?.text ?? '')
}

function newColumnText(c: DesignColumn, name: string): string {
  const parts = [id(name)]
  if (c.type.trim()) parts.push(c.type.trim())
  if (!c.nullable) parts.push('NOT NULL')
  if (c.defaultExpr.trim()) parts.push(`DEFAULT ${defaultText(c.defaultExpr)}`)
  return parts.join(' ')
}

function referenceText(c: DesignConstraint, table: string, columns: string[]): string {
  let s = `REFERENCES ${id(table)} (${columns.map(id).join(', ')})`
  if (c.onDelete !== 'a') s += ` ON DELETE ${FK_ACTIONS[c.onDelete]}`
  if (c.onUpdate !== 'a') s += ` ON UPDATE ${FK_ACTIONS[c.onUpdate]}`
  return s
}

const named = (c: DesignConstraint, body: string): string => (c.name.trim() ? `CONSTRAINT ${id(c.name.trim())} ${body}` : body)

function newConstraintText(c: DesignConstraint, colName: (key: string) => string, autoincrement: boolean, refTable: string, check: string): string {
  const cols = c.columns.map((k) => id(colName(k))).join(', ')
  if (c.kind === 'p') return named(c, `PRIMARY KEY (${cols}${autoincrement ? ' AUTOINCREMENT' : ''})`)
  if (c.kind === 'u') return named(c, `UNIQUE (${cols})`)
  if (c.kind === 'c') return named(c, `CHECK (${check.trim()})`)
  return named(c, `FOREIGN KEY (${cols}) ${referenceText(c, refTable, c.refColumns)}`)
}

function createIndex(i: DesignIndex, schema: string, table: string, colName: (key: string) => string): PlannedStatement {
  const where = i.where.trim() ? ` WHERE ${i.where.trim()}` : ''
  return {
    sql: `CREATE ${i.unique ? 'UNIQUE ' : ''}INDEX ${id(schema)}.${id(i.name.trim())} ON ${id(table)} (${i.columns.map((k) => id(colName(k))).join(', ')})${where}`,
    op: 'create-index',
    indexName: i.name.trim()
  }
}

/** the list of a CREATE TABLE, one item per line, comments where they were */
export function listText(entries: Entry[]): string {
  const withBreak = (c: string): string => (c.startsWith('--') ? c + '\n  ' : c + ' ')
  return entries
    .map((e, i) => {
      const lead = e.lead.map((c) => `  ${c}\n`).join('')
      const tail = e.tail.length ? ' ' + e.tail.map(withBreak).join('').trimEnd() : ''
      return `${lead}  ${e.text}${i < entries.length - 1 ? ',' : ''}${tail}`
    })
    .join('\n')
}

const plainEntry = (text: string): Entry => ({ lead: [], text, tail: [] })

/** adds or takes off AUTOINCREMENT in a primary key as written */
export function withAutoincrement(text: string, ofTable: boolean, on: boolean): string {
  const t = sqliteTokens(text)
  const word = t.find((x) => x.type === 'word' && x.text.toUpperCase() === 'AUTOINCREMENT')
  if (word) return on ? text : text.slice(0, word.start).trimEnd() + text.slice(word.end)
  if (!on) return text
  if (!ofTable) return `${text} AUTOINCREMENT`
  const close = t.find((x) => x.text === ')' && x.type === 'punct')!
  return `${text.slice(0, close.start)} AUTOINCREMENT${text.slice(close.start)}`
}

export const STRICT_TYPES = new Set(['INT', 'INTEGER', 'REAL', 'TEXT', 'BLOB', 'ANY'])

/**
 * After the new table is made: copy the rows, drop the old table, take its
 * name. Indexes and triggers went with the old one and are the caller's.
 */
export function copyAndSwap(p: { schema: string; table: string; temp: string; into: string[]; from: string[]; carryCounter: boolean }): PlannedStatement[] {
  const step = (sql: string): PlannedStatement => ({ sql, op: 'rebuild-step', changes: 0 })
  const temp = `${id(p.schema)}.${id(p.temp)}`
  const table = `${id(p.schema)}.${id(p.table)}`
  const seq = `${id(p.schema)}.sqlite_sequence`
  const text = (name: string): string => `'${name.replace(/'/g, "''")}'`
  const out: PlannedStatement[] = []
  // OR ABORT: a key's own ON CONFLICT REPLACE or IGNORE would quietly lose rows here
  if (p.into.length) out.push({ ...step(`INSERT OR ABORT INTO ${temp} (${p.into.join(', ')})\nSELECT ${p.from.join(', ')} FROM ${table}`), op: 'rebuild-copy' })
  if (p.carryCounter) {
    // the counter goes on where it was, past the numbers of deleted rows
    out.push(step(`DELETE FROM ${seq} WHERE name = ${text(p.temp)}`))
    out.push(step(`INSERT INTO ${seq} (name, seq) SELECT ${text(p.temp)}, seq FROM ${seq} WHERE name = ${text(p.table)}`))
  }
  out.push(step(`DROP TABLE ${table}`))
  // on: views may name the table that isn't there for a moment
  out.push(step('PRAGMA legacy_alter_table = ON'))
  out.push(step(`ALTER TABLE ${temp} RENAME TO ${id(p.table)}`))
  out.push(step('PRAGMA legacy_alter_table = OFF'))
  return out
}

/** renames in an order that never collides; a circle (a↔b) goes through a temporary name */
function orderRenames(items: Array<{ key: string; from: string; to: string }>, taken: Map<string, string>): Array<{ from: string; to: string }> {
  const out: Array<{ from: string; to: string }> = []
  const holder = new Map([...taken].map(([name, key]) => [foldName(name), key]))
  const pending = items.map((r) => ({ ...r }))
  for (let n = 1; pending.length; ) {
    const i = pending.findIndex((r) => !holder.has(foldName(r.to)) || holder.get(foldName(r.to)) === r.key)
    const r = pending[Math.max(i, 0)]
    let to = r.to
    if (i < 0) {
      do to = `odg_tmp_${n++}`
      while (holder.has(to))
    } else pending.splice(i, 1)
    holder.delete(foldName(r.from))
    holder.set(foldName(to), r.key)
    out.push({ from: r.from, to })
    r.from = to
  }
  return out
}

function validate(d: TableDesign, table: ParsedSqliteTable | null): string[] {
  const errors: string[] = []
  const name = d.name.trim()
  if (!name) errors.push('The table needs a name.')
  else if (/^sqlite_/i.test(name)) errors.push('Names that start with "sqlite_" are reserved for SQLite.')
  const live = d.columns.filter((c) => !c.dropped)
  if (live.length === 0) errors.push(table ? 'A table needs at least one column.' : 'Add at least one column.')
  else if (live.every((c) => c.generatedExpr)) errors.push('A table needs at least one column that is not generated.')
  const seen = new Set<string>()
  for (const c of live) {
    const n = c.name.trim()
    if (!n) errors.push('Every column needs a name.')
    else if (seen.has(foldName(n))) errors.push(`Two columns are named "${n}" (SQLite ignores upper and lower case).`)
    seen.add(foldName(n))
    if (table?.strict && !STRICT_TYPES.has(c.type.trim().toUpperCase())) {
      errors.push(`Column "${n}": this table is STRICT, so its types are ${[...STRICT_TYPES].join(', ')}.`)
    }
  }
  const byKey = new Map(live.map((c) => [c.key, c]))
  const pks = d.constraints.filter((c) => !c.dropped && c.kind === 'p')
  if (pks.length > 1) errors.push('A table can have only one primary key.')
  if (table?.withoutRowid && pks.length === 0) errors.push('This table is WITHOUT ROWID: it needs a primary key.')
  for (const c of live.filter((x) => x.identity)) {
    const alone = pks[0]?.columns.length === 1 && pks[0].columns[0] === c.key
    if (!alone || normalizeSqliteType(c.type) !== 'INTEGER' || table?.withoutRowid) {
      errors.push(`AUTOINCREMENT on "${c.name}" needs type INTEGER and "${c.name}" alone as the primary key.`)
    }
  }
  for (const c of d.constraints) {
    if (c.dropped || c.originalName) continue
    const label = c.name.trim() ? `"${c.name.trim()}"` : `A new ${KIND_WORDS[c.kind as ConstraintKind]}`
    if (c.kind === 'c') {
      if (!c.check.trim()) errors.push(`${label} needs a CHECK expression.`)
      continue
    }
    if (c.columns.length === 0) errors.push(`${label} needs at least one column.`)
    if (c.columns.some((k) => !byKey.has(k))) errors.push(`${label} uses a column that is being dropped.`)
    if (c.kind !== 'f') continue
    if (!c.refTable.trim()) errors.push(`${label} needs a referenced table.`)
    else if (c.refSchema && !same(c.refSchema, d.schema)) errors.push(`${label} can only refer to a table in ${d.schema}: SQLite has no foreign keys between files.`)
    else if (c.refColumns.length !== c.columns.length) errors.push(`${label} needs as many referenced columns as columns (${c.columns.length}).`)
  }
  const indexNames = new Set<string>()
  for (const i of d.indexes) {
    if (i.dropped) continue
    const n = i.name.trim()
    if (!n) errors.push('Every index needs a name.')
    else if (indexNames.has(foldName(n))) errors.push(`Two indexes are named "${n}".`)
    indexNames.add(foldName(n))
    if (i.originalName) continue
    if (i.columns.length === 0) errors.push(`Index "${n}" needs at least one column.`)
    if (i.columns.some((k) => !byKey.has(k))) errors.push(`Index "${n}" uses a column that is being dropped.`)
  }
  // SQLite keeps running with these two, only not the way anyone meant
  for (const gone of d.columns.filter((c) => c.dropped)) {
    for (const c of live) {
      if (c.generatedExpr && columnsIn(c.generatedExpr, [gone.name]).length) errors.push(`"${gone.name}" can't be dropped: the generated column "${c.name}" uses it.`)
    }
  }
  return [...new Set(errors)]
}

/** the columns after UPDATE OF in a trigger */
function updateOf(sql: string): string[] {
  const t = sqliteTokens(sql).filter((x) => x.type !== 'comment')
  const at = t.findIndex((x, i) => x.text.toUpperCase() === 'UPDATE' && t[i + 1]?.text.toUpperCase() === 'OF')
  const begin = t.findIndex((x) => x.type === 'word' && x.text.toUpperCase() === 'BEGIN')
  if (at < 0 || (begin >= 0 && at > begin)) return []
  const end = t.findIndex((x, i) => i > at && x.type === 'word' && x.text.toUpperCase() === 'ON')
  return t.slice(at + 2, end).map((x) => sqliteNameOf(x)).filter((n): n is string => n !== null)
}

/** The statements that turn `original` (null: a new table) into `draft`. */
export function planSqliteDesign(original: TableDesign | null, draftIn: TableDesign): DesignPlan {
  const { design: draft, cascaded } = withCascadedDrops(draftIn)
  const p = original?.sqlite ? parseSqliteTable(original.sqlite.create) : null
  const errors = validate(draft, p)
  const warnings: string[] = []
  const statements: PlannedStatement[] = []
  const finalName = draft.name.trim()
  const finalCol = (key: string): string => draft.columns.find((c) => c.key === key)?.name.trim() ?? key
  const schema = draft.schema
  const live = draft.columns.filter((c) => !c.dropped)
  const newCons = draft.constraints.filter((c) => !c.dropped && !c.originalName)
  const newIdx = draft.indexes.filter((i) => !i.dropped && !i.originalName)

  if (!original || !p) {
    const auto = (c: DesignConstraint): boolean => c.kind === 'p' && c.columns.length === 1 && !!draft.columns.find((x) => x.key === c.columns[0])?.identity
    const lines = [
      ...live.map((c) => newColumnText(c, c.name.trim())),
      ...newCons.map((c) => newConstraintText(c, finalCol, auto(c), c.refTable, c.check))
    ]
    if (lines.length) statements.push({ sql: `CREATE TABLE ${id(schema)}.${id(finalName)} (\n${listText(lines.map(plainEntry))}\n)`, op: 'create-table' })
    for (const i of newIdx) statements.push(createIndex(i, schema, finalName, finalCol))
    return { statements, after: [], warnings, errors }
  }

  const extras = original.sqlite!
  const oldName = original.originalName ?? original.name
  const table = `${id(schema)}.${id(oldName)}`
  const parsedOf = new Map(p.columns.map((c, i) => ['a' + (i + 1), c]))
  const origCols = new Map(original.columns.map((c) => [c.key, c]))
  const located = constraintsOf(p)
  const consAt = new Map(located.map((l, i) => ['c:' + (i + 1), l]))
  const rows = original.estimatedRows
  const many = rows >= 1 ? ` (about ${Math.round(rows).toLocaleString('en-US')} rows)` : ''

  const kept = live.filter((c) => origCols.has(c.key))
  const added = live.filter((c) => !origCols.has(c.key))
  const dropped = draft.columns.filter((c) => c.dropped && origCols.has(c.key))
  const droppedCons = draft.constraints.filter((c) => c.dropped && c.originalName)
  const keptIdx = draft.indexes.filter((i) => !i.dropped && i.originalName)
  const droppedIdx = draft.indexes.filter((i) => i.dropped && i.originalName)
  const retyped = kept.filter((c) => normalizeSqliteType(c.type) !== normalizeSqliteType(origCols.get(c.key)!.type))
  const changed = kept.filter((c) => {
    const o = origCols.get(c.key)!
    return retyped.includes(c) || c.nullable !== o.nullable || c.defaultExpr.trim() !== o.defaultExpr.trim() || c.identity !== o.identity
  })

  for (const t of extras.triggers) {
    const gone = updateOf(t.sql).filter((n) => dropped.some((c) => same(origCols.get(c.key)!.name, n)))
    if (gone.length) errors.push(`"${gone[0]}" can't be dropped: the trigger ${t.name} runs when it changes. Drop the trigger first.`)
  }
  if (cascaded.length) warnings.push(`Dropped with their columns: ${cascaded.join(', ')}.`)

  // what ALTER TABLE can do itself
  const inlineOnly = (l: Located | undefined, key: string): boolean =>
    !!l?.inline && l.columns.length <= 1 && l.inline === parsedOf.get(key) && (l.clause.kind === 'c' || l.clause.kind === 'f')
  const dropsInPlace = (c: DesignColumn): boolean =>
    original.constraints.filter((x) => x.columns.includes(c.key)).every((x) => inlineOnly(consAt.get(x.key), c.key))
  /** a new column's own foreign key can come with it */
  const ownKey = (c: DesignColumn): DesignConstraint | undefined => newCons.find((x) => x.kind === 'f' && x.columns.length === 1 && x.columns[0] === c.key)
  const addsInPlace = (c: DesignColumn): boolean => {
    const def = c.defaultExpr.trim()
    if (def && (!isConstant(def) || ownKey(c))) return false
    return c.nullable || (!!def && def.toUpperCase() !== 'NULL')
  }
  const consInPlace = new Set(added.map(ownKey).filter(Boolean))
  const order = live.map((c) => c.key)
  const moved = [...kept].sort((a, b) => Number(a.key.slice(1)) - Number(b.key.slice(1))).some((c, i) => order[i] !== c.key)
  const why: string[] = []
  if (changed.length) why.push('a column’s definition changes')
  if (moved) why.push('columns are reordered')
  if (droppedCons.some((c) => !dropped.some((x) => inlineOnly(consAt.get(c.key), x.key)))) why.push('a key or check goes away')
  if (newCons.some((c) => !consInPlace.has(c))) why.push('a key or check is added')
  if (dropped.some((c) => !dropsInPlace(c)) && !why.length) why.push('a dropped column is part of a key')
  if (added.some((c) => !addsInPlace(c))) why.push('a new column needs a value SQLite can’t fill in place')
  const rebuild = why.length > 0

  for (const i of droppedIdx) statements.push({ sql: `DROP INDEX ${id(schema)}.${id(i.originalName!)}`, op: 'drop-index' })

  /** columns under the names they have right after the rebuild */
  const interim = new Map(kept.map((c) => [c.key, origCols.get(c.key)!.name]))
  if (rebuild) {
    const takenNow = new Set([...interim.values()].map(foldName))
    let n = 0
    for (const c of added) {
      const name = c.name.trim()
      interim.set(c.key, takenNow.has(foldName(name)) ? `odg_new_${++n}` : name)
    }
    statements.push(...rebuildSteps())
  } else {
    // SQLite has no ALTER INDEX: a renamed index is made again
    const renamed = keptIdx.filter((i) => i.name.trim() !== i.originalName)
    for (const i of renamed) statements.push({ sql: `DROP INDEX ${id(schema)}.${id(i.originalName!)}`, op: 'rename-index', changes: 0 })
    for (const i of renamed) statements.push({ sql: again(i.definition, 'INDEX', schema, i.name.trim()), op: 'rename-index' })
    for (const c of dropped) statements.push({ sql: `ALTER TABLE ${table} DROP COLUMN ${id(origCols.get(c.key)!.name)}`, op: 'drop-column' })
  }

  const renames = [...interim].filter(([key, name]) => finalCol(key) !== name).map(([key, from]) => ({ key, from, to: finalCol(key) }))
  if (errors.length === 0) {
    for (const r of orderRenames(renames, new Map([...interim].map(([key, name]) => [name, key]))))
      statements.push({ sql: `ALTER TABLE ${table} RENAME COLUMN ${id(r.from)} TO ${id(r.to)}`, op: 'rename-column' })
  }
  if (!rebuild) {
    for (const c of added) {
      const fk = ownKey(c)
      let text = newColumnText(c, c.name.trim())
      if (fk) {
        const self = same(fk.refTable, finalName) || same(fk.refTable, oldName)
        const now = (name: string): string => (self ? (kept.find((k) => same(origCols.get(k.key)!.name, name))?.name.trim() ?? name) : name)
        text += ' ' + named(fk, referenceText(fk, self ? oldName : fk.refTable.trim(), fk.refColumns.map(now)))
      }
      statements.push({ sql: `ALTER TABLE ${table} ADD COLUMN ${text}`, op: 'add-column', changes: fk ? 2 : 1 })
    }
  }
  for (const i of newIdx) statements.push(createIndex(i, schema, oldName, finalCol))
  if (finalName && finalName !== oldName) {
    // T and t are one name to SQLite: go through another
    if (same(finalName, oldName)) statements.push({ sql: `ALTER TABLE ${table} RENAME TO ${id(extras.tempName)}`, op: 'rename-table', changes: 0 })
    statements.push({ sql: `ALTER TABLE ${same(finalName, oldName) ? `${id(schema)}.${id(extras.tempName)}` : table} RENAME TO ${id(finalName)}`, op: 'rename-table' })
  }
  return { statements, after: [], warnings, errors, rebuild }

  function rebuildSteps(): PlannedStatement[] {
    const toOld = new Map([...interim].filter(([key, name]) => foldName(finalCol(key)) !== foldName(name)).map(([key, name]) => [foldName(finalCol(key)), name]))
    const nowName = (key: string): string => interim.get(key) ?? finalCol(key)
    const goneClauses = new Set(droppedCons.map((c) => consAt.get(c.key)?.clause))
    const identity = (key: string): boolean => !!live.find((c) => c.key === key)?.identity
    const pk = draft.constraints.find((c) => !c.dropped && c.kind === 'p')
    const auto = pk?.columns.length === 1 && identity(pk.columns[0])

    const columnEntry = (c: DesignColumn): Entry => {
      const from = parsedOf.get(c.key)
      if (!from) return plainEntry(newColumnText(c, nowName(c.key)))
      if (!changed.includes(c) && !from.clauses.some((x) => goneClauses.has(x))) return from.entry
      const o = origCols.get(c.key)!
      const parts = [from.nameText]
      if (c.type.trim()) parts.push(c.type.trim())
      if (o.nullable && !c.nullable) parts.push('NOT NULL')
      const def = c.defaultExpr.trim()
      const sameDefault = def === o.defaultExpr.trim()
      if (def && !o.defaultExpr) parts.push(`DEFAULT ${defaultText(def)}`)
      for (const x of from.clauses) {
        if (goneClauses.has(x) || (x.kind === 'null' && !c.nullable) || (x.kind === 'notnull' && c.nullable)) continue
        if (x.kind === 'default' && !sameDefault) {
          if (def) parts.push(`DEFAULT ${defaultText(def)}`)
        } else if (x.kind === 'p') parts.push(withAutoincrement(x.text, false, !!c.identity))
        else parts.push(x.text)
      }
      return { ...from.entry, text: parts.join(' ') }
    }
    const refTable = (c: DesignConstraint): string => (same(c.refTable.trim(), finalName) ? oldName : c.refTable.trim())
    const entries = [
      ...live.map(columnEntry),
      ...p!.constraints
        .filter((c) => !goneClauses.has(c))
        .map((c) => (c.kind === 'p' ? { ...c.entry, text: withAutoincrement(c.entry.text, true, auto) } : c.entry)),
      ...newCons.map((c) => plainEntry(newConstraintText(c, nowName, c.kind === 'p' && auto, refTable(c), mapNames(c.check, toOld))))
    ]

    const temp = `${id(schema)}.${id(extras.tempName)}`
    // the new INTEGER PRIMARY KEY is the rowid itself
    const pkClause = pk && consAt.get(pk.key)?.clause
    const alias = pk?.columns.length === 1 && !(pkClause?.descending ?? false) ? live.find((c) => c.key === pk.columns[0] && normalizeSqliteType(c.type) === 'INTEGER') : undefined
    const names = new Set([...original!.columns.map((c) => foldName(c.name)), ...live.map((c) => foldName(nowName(c.key)))])
    const rowid = ['rowid', '_rowid_', 'oid'].find((n) => !names.has(n))
    const copied = kept.filter((c) => !c.generatedExpr)
    const into = copied.map((c) => id(nowName(c.key)))
    const from = copied.map((c) => (c.using.trim() && retyped.includes(c) ? mapNames(c.using.trim(), toOld) : id(nowName(c.key))))
    if (!p!.withoutRowid && !(alias && origCols.has(alias.key))) {
      if (rowid) {
        into.unshift(rowid)
        from.unshift(rowid)
      } else warnings.push('The rows get new rowid numbers: the columns take all three names a rowid can be read by.')
    }

    const reasons = [
      ...dropped.map((c) => `drops column "${origCols.get(c.key)!.name}" and its data`),
      ...retyped.map((c) => `changes the type of "${c.name}"`),
      ...droppedCons.map((c) => `drops the constraint ${c.originalName}`)
    ]
    const step = (sql: string): PlannedStatement => ({ sql, op: 'rebuild-step', changes: 0 })
    const steps: PlannedStatement[] = [
      {
        sql: `CREATE TABLE ${temp} (\n${listText(entries)}\n)${p!.options ? ' ' + p!.options : ''}`,
        op: 'rebuild-create',
        changes: Math.max(1, changed.length + Number(moved) + dropped.length + added.length + droppedCons.length + newCons.length),
        ...(reasons.length ? { reasons } : {}),
        ...(dropped.length ? { dropsData: true } : {})
      }
    ]
    steps.push(...copyAndSwap({ schema, table: oldName, temp: extras.tempName, into, from, carryCounter: auto && original!.columns.some((c) => c.identity) }))
    for (const i of keptIdx) {
      const name = i.name.trim()
      const asIs = name === i.originalName
      steps.push({ ...step(again(i.definition, 'INDEX', schema, asIs ? undefined : name)), changes: asIs ? 0 : 1 })
    }
    for (const t of extras.triggers) steps.push(step(again(t.sql, 'TRIGGER', schema)))

    warnings.unshift(
      `SQLite can't do this in place (${why.join(', ')}): the table is rebuilt. Every row${many} is copied, which takes about as much free disk space as the table, and other programs can't write to the file meanwhile. Foreign keys are off while it runs and checked before it is saved.`
    )
    if (extras.tempTriggers.length) errors.push(`The temporary trigger ${extras.tempTriggers[0]} would be lost when the table is rebuilt. Drop it first.`)
    if (extras.analyzed) warnings.push('The statistics ANALYZE stored about this table go away: run ANALYZE again afterwards.')
    for (const c of retyped) {
      const o = origCols.get(c.key)!
      // TEXT to VARCHAR(80) changes no value: SQLite treats both alike
      if (!c.using.trim() && !p!.strict && sqliteAffinity(c.type) === sqliteAffinity(o.type)) continue
      warnings.push(
        c.using.trim()
          ? `"${c.name}" gets the values of ${c.using.trim()}.`
          : p!.strict
            ? `Values of "${c.name}" that don't fit ${c.type.trim()} stop the change.`
            : `Values of "${c.name}" that fit ${c.type.trim() || 'no type'} are converted; the others stay as they are.${sqliteAffinity(o.type) === 'text' && sqliteAffinity(c.type) !== 'none' ? " Text like '007' becomes the number 7." : ''}`
      )
    }
    const wasAlias = original!.columns.find((c) => normalizeSqliteType(c.type) === 'INTEGER' && original!.constraints.some((x) => x.kind === 'p' && x.columns.length === 1 && x.columns[0] === c.key))
    if (wasAlias && !p!.withoutRowid && alias?.key !== wasAlias.key && kept.some((c) => c.key === wasAlias.key)) {
      warnings.push(`"${finalCol(wasAlias.key)}" no longer numbers new rows by itself: only an INTEGER primary key does.`)
    }
    if (rows !== 0) {
      for (const c of kept) if (!c.nullable && origCols.get(c.key)!.nullable) warnings.push(`NOT NULL on "${c.name}": a row without a value stops the change.`)
      for (const c of added) if (!c.nullable && !c.defaultExpr.trim() && alias?.key !== c.key) warnings.push(`"${c.name}" is NOT NULL without a default: adding it fails if the table has rows.`)
      if (alias && alias.key !== wasAlias?.key && origCols.get(alias.key)?.nullable) warnings.push(`Rows without a value in "${alias.name}" get a new number: it becomes the INTEGER primary key.`)
      if (newCons.length) warnings.push('Rows that break a new key or check stop the change.')
    }
    return steps
  }
}

/** with its semicolon, which a comment at the end must not swallow */
export const ended = (sql: string): string => (sqliteTokens(sql).at(-1)?.text.startsWith('--') ? `${sql}\n;` : `${sql};`)

/** The whole change as one script, for "Open in editor". */
export function sqlitePlanAsScript(plan: Pick<DesignPlan, 'statements' | 'rebuild'>, inTransaction = false): string {
  const body = plan.statements.map((s) => ended(s.sql)).join('\n\n')
  if (inTransaction) return `-- joins your open transaction\n\n${body}\n`
  if (!plan.rebuild) return `BEGIN IMMEDIATE;\n\n${body}\n\nCOMMIT;\n`
  return `-- If a statement fails, stop, run ROLLBACK and the last line: the ones between would drop the
-- old table without its rows copied. In the sqlite3 shell, run .bail on first.

-- With foreign keys on, DROP TABLE would delete rows that refer to this table.
-- This only works outside a transaction.
PRAGMA foreign_keys = OFF;

BEGIN IMMEDIATE;

${body}

-- Lists rows whose foreign key points nowhere. It does not stop the script:
-- if this change caused any, run ROLLBACK instead of COMMIT.
PRAGMA foreign_key_check;

COMMIT;

PRAGMA foreign_keys = ON;
`
}
