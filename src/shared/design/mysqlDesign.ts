// Table designer for MySQL: reads SHOW CREATE TABLE into the shared model and
// writes the SQL that turns the loaded table into the draft.
//
// Two things differ from PostgreSQL. MySQL can't roll back a table change, but
// one ALTER TABLE is all or nothing: so every change goes into a single ALTER,
// and the few that can't are later statements the user is told about. And
// MODIFY COLUMN resets whatever it does not repeat, so a column's definition is
// taken word for word from the server (information_schema loses some of it: a
// binary default, the escapes of an expression).

import { quoteIdentIn } from '@shared/sql/dialect'
import { FK_ACTIONS } from './tableDesign'
import type {
  DesignColumn,
  DesignConstraint,
  DesignIndex,
  DesignPlan,
  FkAction,
  PlannedStatement,
  TableDesign
} from './tableDesign'

const id = (name: string): string => quoteIdentIn('mysql', name)

/** COMMENT takes a plain string only (no hex literal); the designer applies with backslash escapes on */
const text = (value: string): string => "'" + value.replace(/\\/g, '\\\\').replace(/'/g, "''") + "'"

// ---------------------------------------------------------------------------
// Reading SHOW CREATE TABLE
// ---------------------------------------------------------------------------

interface Token {
  kind: 'ident' | 'string' | 'word' | 'punct'
  /** as written, quotes included */
  raw: string
  start: number
  end: number
}

/** end of the quoted text starting at i (after the closing quote) */
function quotedEnd(s: string, i: number): number {
  const q = s[i]
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === '\\' && q !== '`') j++
    else if (s[j] === q) {
      if (s[j + 1] === q) j++
      else return j + 1
    }
  }
  return s.length
}

/** takes the wrappers off version comments: "/*!80023 INVISIBLE *\/" is just INVISIBLE */
function unwrapVersionComments(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; ) {
    if (s[i] === '`' || s[i] === "'" || s[i] === '"') {
      const end = quotedEnd(s, i)
      out += s.slice(i, end)
      i = end
    } else if (s.startsWith('/*!', i)) {
      i += 3
      while (/\d/.test(s[i] ?? '')) i++
    } else if (s.startsWith('*/', i)) i += 2
    else out += s[i++]
  }
  return out
}

function tokenize(s: string): Token[] {
  const out: Token[] = []
  for (let i = 0; i < s.length; ) {
    if (/\s/.test(s[i])) {
      i++
      continue
    }
    const start = i
    let kind: Token['kind'] = 'punct'
    if (s[i] === '`') {
      kind = 'ident'
      i = quotedEnd(s, i)
    } else if (s[i] === "'" || s[i] === '"') {
      kind = 'string'
      i = quotedEnd(s, i)
    } else if (/[\w$\u0080-\uffff]/.test(s[i])) {
      kind = 'word'
      while (i < s.length && /[\w$\u0080-\uffff]/.test(s[i])) i++
    } else i++
    out.push({ kind, raw: s.slice(start, i), start, end: i })
  }
  return out
}

const identName = (raw: string): string => raw.slice(1, -1).replace(/``/g, '`')

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', '0': '\0', Z: '\x1a' }

/** the value of a string literal as SHOW CREATE TABLE writes it */
function stringValue(raw: string): string {
  let out = ''
  for (let i = 1; i < raw.length - 1; i++) {
    if (raw[i] === '\\') {
      i++
      out += ESCAPES[raw[i]] ?? raw[i]
    } else {
      out += raw[i]
      if (raw[i] === raw[0]) i++
    }
  }
  return out
}

/** reads tokens one after another, with the text between two of them */
class Cursor {
  at = 0
  readonly tokens: Token[]
  constructor(readonly sql: string) {
    this.tokens = tokenize(sql)
  }
  get done(): boolean {
    return this.at >= this.tokens.length
  }
  peek(offset = 0): Token | undefined {
    return this.tokens[this.at + offset]
  }
  /** the next tokens are these words */
  is(...words: string[]): boolean {
    return words.every((w, i) => this.peek(i)?.kind !== 'ident' && this.peek(i)?.raw.toUpperCase() === w)
  }
  accept(...words: string[]): boolean {
    if (!this.is(...words)) return false
    this.at += words.length
    return true
  }
  next(): Token | undefined {
    return this.tokens[this.at++]
  }
  /** a (…) group, if one starts here: its text without the parentheses */
  group(): string | null {
    if (this.peek()?.raw !== '(') return null
    const start = this.peek()!.end
    let depth = 0
    for (; this.at < this.tokens.length; this.at++) {
      const raw = this.tokens[this.at].raw
      if (raw === '(') depth++
      else if (raw === ')' && --depth === 0) {
        const end = this.tokens[this.at++].start
        return this.sql.slice(start, end)
      }
    }
    return this.sql.slice(start)
  }
  /** everything left, as written */
  rest(): string {
    const from = this.peek()?.start
    this.at = this.tokens.length
    return from === undefined ? '' : this.sql.slice(from).trim()
  }
}

/** splits at the commas outside parentheses and quotes */
function splitList(s: string): string[] {
  const out: string[] = []
  let depth = 0
  let from = 0
  for (const t of tokenize(s)) {
    if (t.kind !== 'punct') continue
    if (t.raw === '(') depth++
    else if (t.raw === ')') depth--
    else if (t.raw === ',' && depth === 0) {
      out.push(s.slice(from, t.start).trim())
      from = t.end
    }
  }
  out.push(s.slice(from).trim())
  return out.filter(Boolean)
}

/** the `quoted` names an expression uses, in lower case (column names ignore case) */
function namesIn(expr: string): Set<string> {
  return new Set(tokenize(expr).filter((t) => t.kind === 'ident').map((t) => identName(t.raw).toLowerCase()))
}

const NUMERIC_TYPE = /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|dec|fixed|float|double|real)\b/i
const STRING_TYPE = /^(char|varchar|tinytext|text|mediumtext|longtext|enum|set)\b/i
const LONG_TYPE = /^(tiny|medium|long)?(text|blob)\b/i
const GEOMETRY_TYPE = /^(geometry|point|linestring|polygon|multi\w+|geometrycollection|geomcollection)\b/i

function parseColumn(c: Cursor, position: number): DesignColumn {
  const name = identName(c.next()!.raw)
  const start = c.peek()?.start ?? 0
  c.next()
  c.group()
  while (c.accept('UNSIGNED') || c.accept('ZEROFILL')) continue
  const type = c.sql.slice(start, c.tokens[c.at - 1].end)
  const col: DesignColumn = {
    key: 'a' + position,
    name,
    type,
    nullable: true,
    defaultExpr: '',
    comment: '',
    identity: '',
    generatedExpr: '',
    collation: '',
    inherited: false,
    dropped: false,
    using: ''
  }
  const charset: string[] = []
  const extra: string[] = []
  let onUpdate = ''
  let nullDefault = false
  while (!c.done) {
    if (c.accept('CHARACTER', 'SET')) charset.push(`CHARACTER SET ${c.next()?.raw}`)
    else if (c.accept('COLLATE')) charset.push(`COLLATE ${c.next()?.raw}`)
    else if (c.accept('NOT', 'NULL')) col.nullable = false
    else if (c.accept('NULL')) col.nullable = true
    else if (c.accept('DEFAULT')) {
      const from = c.peek()!
      if (c.group() === null) {
        const first = c.next()!
        // b'101', _utf8mb4'…': the prefix and its string are one value
        if (first.kind === 'word' && c.peek()?.kind === 'string' && c.peek()!.start === first.end) c.next()
        else if (first.raw === '-' || first.raw === '+') c.next()
        else c.group()
      }
      const value = c.sql.slice(from.start, c.tokens[c.at - 1].end)
      if (value.toUpperCase() === 'NULL') nullDefault = true
      else {
        // numbers come back quoted ('5'): show them as numbers
        const plain = from.kind === 'string' && NUMERIC_TYPE.test(type) ? stringValue(value) : ''
        col.defaultExpr = /^-?\d+(\.\d+)?$/.test(plain) ? plain : value
      }
    } else if (c.accept('ON', 'UPDATE')) {
      const from = c.next()!
      c.group()
      onUpdate = `ON UPDATE ${c.sql.slice(from.start, c.tokens[c.at - 1].end)}`
    } else if (c.accept('AUTO_INCREMENT')) col.identity = 'd'
    else if (c.accept('COMMENT')) col.comment = stringValue(c.next()!.raw)
    else if (c.accept('GENERATED', 'ALWAYS', 'AS')) {
      col.generatedExpr = c.group() ?? ''
      col.virtual = !c.accept('STORED')
      if (col.virtual) c.accept('VIRTUAL')
    } else extra.push(c.next()!.raw)
  }
  // ON UPDATE is edited together with the default
  if (onUpdate) col.defaultExpr = [col.defaultExpr || (nullDefault ? 'NULL' : ''), onUpdate].filter(Boolean).join(' ')
  col.collation = charset.join(' ')
  col.extra = extra.join(' ')
  return col
}

const FK_CODES = Object.fromEntries(Object.entries(FK_ACTIONS).map(([k, v]) => [v, k])) as Record<string, FkAction>

/** the last line of SHOW CREATE TABLE counts up with every insert: that is not a change of the table */
function withoutCounter(sql: string): string {
  return sql.replace(/(\n\) ENGINE=\w+) AUTO_INCREMENT=\d+/, '$1')
}

/** The table as SHOW CREATE TABLE prints it (default quoting), in the designer's model. */
export function parseCreateTable(schema: string, table: string, createSql: string): TableDesign {
  const c = new Cursor(unwrapVersionComments(createSql))
  while (!c.done && c.peek()!.raw !== '(') c.next()
  const entries = splitList(c.group() ?? '')
  const design: TableDesign = {
    schema,
    originalName: table,
    name: table,
    comment: '',
    estimatedRows: 0,
    columns: [],
    constraints: [],
    indexes: [],
    source: withoutCounter(createSql)
  }
  const keyed = entries.map((e) => new Cursor(e))
  for (const e of keyed) if (e.peek()?.kind === 'ident') design.columns.push(parseColumn(e, design.columns.length + 1))
  const keyOf = new Map(design.columns.map((x) => [x.name.toLowerCase(), x.key]))
  const keysOf = (names: Iterable<string>): string[] => [...names].map((n) => keyOf.get(n.toLowerCase())).filter((k): k is string => !!k)
  const constraint = (name: string, kind: DesignConstraint['kind'], p: Partial<DesignConstraint>): void => {
    design.constraints.push({
      key: 'c:' + name,
      originalName: name,
      name,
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
      dropped: false,
      ...p
    })
  }

  for (const e of keyed) {
    if (e.done) continue
    if (e.accept('PRIMARY', 'KEY')) {
      const parts = e.group() ?? ''
      const rest = e.rest()
      constraint('PRIMARY', 'p', { columns: keysOf(namesIn(parts)), definition: `PRIMARY KEY (${parts})${rest ? ' ' + rest : ''}` })
      continue
    }
    if (e.accept('CONSTRAINT')) {
      const name = identName(e.next()!.raw)
      if (e.accept('CHECK')) {
        const expr = e.group() ?? ''
        const rest = e.rest()
        constraint(name, 'c', { columns: keysOf(namesIn(expr)), definition: `CHECK (${expr})${rest ? ' ' + rest : ''}` })
      } else if (e.accept('FOREIGN', 'KEY')) {
        const definition = 'FOREIGN KEY ' + e.sql.slice(e.peek()?.start ?? 0)
        const columns = keysOf(namesIn(e.group() ?? ''))
        e.accept('REFERENCES')
        let refTable = identName(e.next()?.raw ?? '``')
        let refSchema = schema
        if (e.accept('.')) {
          refSchema = refTable
          refTable = identName(e.next()?.raw ?? '``')
        }
        const refColumns = splitList(e.group() ?? '').map(identName)
        const actions = { DELETE: 'a' as FkAction, UPDATE: 'a' as FkAction }
        while (e.accept('ON')) {
          const event = e.next()?.raw.toUpperCase() as 'DELETE' | 'UPDATE'
          let action = e.next()?.raw.toUpperCase() ?? ''
          if (action === 'SET' || action === 'NO') action += ' ' + e.next()?.raw.toUpperCase()
          actions[event] = FK_CODES[action] ?? 'a'
        }
        constraint(name, 'f', { columns, refSchema, refTable, refColumns, onDelete: actions.DELETE, onUpdate: actions.UPDATE, definition })
      }
      continue
    }
    const unique = e.accept('UNIQUE')
    const method = e.accept('FULLTEXT') ? 'fulltext' : e.accept('SPATIAL') ? 'spatial' : ''
    if (!e.accept('KEY') && !e.accept('INDEX')) continue
    const name = identName(e.next()!.raw)
    const parts = e.group() ?? ''
    const rest = e.rest()
    const expression = splitList(parts).some((p) => p.startsWith('('))
    design.indexes.push({
      key: 'i:' + name,
      originalName: name,
      name,
      columns: keysOf(namesIn(parts)),
      unique,
      method: method || (/\bUSING HASH\b/i.test(rest) ? 'hash' : 'btree'),
      where: '',
      concurrently: false,
      definition: `${unique ? 'UNIQUE ' : ''}${method ? method.toUpperCase() + ' ' : ''}(${parts})${rest ? ' ' + rest : ''}`,
      expression,
      dropped: false
    })
  }
  return design
}

/** What follows the column list: storage options (no row counter, no comment) and partitioning. */
export function parseTableTail(createSql: string): { options: Record<string, string>; partitionBy: string } {
  const c = new Cursor(unwrapVersionComments(createSql))
  while (!c.done && c.peek()!.raw !== '(') c.next()
  c.group()
  const options: Record<string, string> = {}
  while (!c.done) {
    if (c.is('PARTITION', 'BY')) return { options, partitionBy: c.rest() }
    c.accept('DEFAULT')
    let name = c.next()!.raw.toUpperCase()
    while (!c.done && c.peek()!.kind === 'word' && !c.is('PARTITION', 'BY') && c.peek(1)?.raw === '=') name += ' ' + c.next()!.raw.toUpperCase()
    c.accept('=')
    const group = c.group()
    const value = group !== null ? `(${group})` : (c.next()?.raw ?? '')
    if (name !== 'AUTO_INCREMENT' && name !== 'COMMENT') options[name] = value
  }
  return { options, partitionBy: '' }
}

// ---------------------------------------------------------------------------
// Writing the change
// ---------------------------------------------------------------------------

/** a type in one spelling, so INT(11) and int(11) are not a change; quoted ENUM values keep their case */
export function normalizeType(type: string): string {
  let out = ''
  for (const t of tokenize(type)) {
    const raw = t.kind === 'string' ? t.raw : t.raw.toLowerCase()
    if (out && !/[(,]$/.test(out) && !/^[(),]$/.test(raw)) out += ' '
    out += raw
  }
  return out.replace(/^integer\b/, 'int').replace(/^(bool|boolean)$/, 'tinyint(1)')
}

/** everything after the column's name */
export function mysqlColumnDef(c: DesignColumn): string {
  const type = c.type.trim()
  const parts = [type]
  // the character set stays with the column unless the new type names one or has none
  if (c.collation && STRING_TYPE.test(type) && !/\b(character\s+set|charset|collate)\b/i.test(type)) parts.push(c.collation)
  if (c.generatedExpr) parts.push(`GENERATED ALWAYS AS (${c.generatedExpr}) ${c.virtual ? 'VIRTUAL' : 'STORED'}`)
  if (!c.nullable) parts.push('NOT NULL')
  // older settings make a bare TIMESTAMP NOT NULL
  else if (/^timestamp\b/i.test(type)) parts.push('NULL')
  if (!c.generatedExpr) {
    if (c.identity) parts.push('AUTO_INCREMENT')
    else {
      const def = c.defaultExpr.trim()
      if (def) parts.push(/^on\s+update\b/i.test(def) ? def : `DEFAULT ${def}`)
    }
  }
  const extra = c.extra && !GEOMETRY_TYPE.test(type) ? c.extra.replace(/\bSRID \d+/i, '').trim() : c.extra
  if (extra) parts.push(extra)
  if (c.comment) parts.push(`COMMENT ${text(c.comment)}`)
  return parts.join(' ')
}

/**
 * What goes away with a dropped column: foreign keys, checks and expression
 * indexes that use it, and keys left without any column. MySQL itself takes the
 * column out of a longer index and keeps the rest (`shrunk`).
 */
export function withMysqlCascades(draft: TableDesign): { design: TableDesign; cascaded: string[]; shrunk: DesignIndex[] } {
  const gone = new Set(draft.columns.filter((c) => c.dropped).map((c) => c.key))
  const cascaded: string[] = []
  const shrunk: DesignIndex[] = []
  if (gone.size === 0) return { design: draft, cascaded, shrunk }
  const uses = (x: { columns: string[] }): boolean => x.columns.some((k) => gone.has(k))
  const all = (x: { columns: string[] }): boolean => x.columns.every((k) => gone.has(k))
  const constraints = draft.constraints.map((c) => {
    if (c.dropped || !c.originalName || !uses(c) || (c.kind === 'p' && !all(c))) return c
    cascaded.push(c.kind === 'p' ? 'the primary key' : c.originalName)
    return { ...c, dropped: true }
  })
  const indexes = draft.indexes.map((i) => {
    if (i.dropped || !i.originalName || !uses(i)) return i
    if (!i.expression && !all(i)) {
      shrunk.push(i)
      return i
    }
    cascaded.push(i.originalName)
    return { ...i, dropped: true }
  })
  return { design: { ...draft, constraints, indexes }, cascaded, shrunk }
}

function validateMysql(d: TableDesign, original: TableDesign | null, shrunk: DesignIndex[]): string[] {
  const errors: string[] = []
  const live = d.columns.filter((c) => !c.dropped)
  const liveKeys = new Set(live.map((c) => c.key))
  const cons = d.constraints.filter((c) => !c.dropped)
  const idx = d.indexes.filter((i) => !i.dropped)
  if (!d.name.trim()) errors.push('The table needs a name.')
  if (live.length === 0) errors.push(original ? 'A table needs at least one column.' : 'Add at least one column.')
  const seen = new Set<string>()
  for (const c of live) {
    const name = c.name.trim().toLowerCase()
    if (!name) errors.push('Every column needs a name.')
    else if (seen.has(name)) errors.push(`Two columns are named "${c.name}" (MySQL ignores case).`)
    seen.add(name)
    if (!c.type.trim()) errors.push(name ? `Column "${c.name}" needs a type.` : 'Every column needs a type.')
  }

  const pks = cons.filter((c) => c.kind === 'p')
  if (pks.length > 1) errors.push('A table can have only one primary key.')
  const label = (c: DesignConstraint): string => (c.kind === 'p' ? 'The primary key' : c.name ? `"${c.name}"` : 'A new constraint')
  const needsPrefix = (key: string): boolean => LONG_TYPE.test(live.find((c) => c.key === key)?.type.trim() ?? '')
  for (const c of cons) {
    // from the schema diff: SQL as the server printed it
    if (!c.originalName && c.definition) continue
    if (c.originalName) {
      if (c.kind === 'p' && c.columns.some((k) => !liveKeys.has(k)))
        errors.push('The primary key uses a dropped column: drop the key too, and add a new one if the table needs it.')
      continue
    }
    if (c.kind === 'c') {
      if (!c.check.trim()) errors.push(`${label(c)} needs a CHECK expression.`)
      continue
    }
    if (c.columns.length === 0) errors.push(`${label(c)} needs at least one column.`)
    if (c.columns.some((k) => !liveKeys.has(k))) errors.push(`${label(c)} uses a column that is being dropped.`)
    if (c.kind === 'p' && c.columns.some(needsPrefix)) errors.push('A TEXT or BLOB column cannot be in the primary key.')
    if (c.kind === 'f') {
      if (!c.refTable.trim()) errors.push(`${label(c)} needs a referenced table.`)
      else if (c.refColumns.length !== c.columns.length)
        errors.push(`${label(c)} needs as many referenced columns as columns (${c.columns.length}).`)
      if (c.onDelete === 'd' || c.onUpdate === 'd') errors.push(`${label(c)}: MySQL has no SET DEFAULT for foreign keys.`)
    }
  }

  const names = new Set<string>()
  for (const i of idx) {
    const lower = i.name.trim().toLowerCase()
    if (lower && names.has(lower)) errors.push(`Two indexes are named "${i.name}".`)
    if (lower) names.add(lower)
    if (i.originalName) {
      if (!lower) errors.push(`Index "${i.originalName}" needs a name.`)
      continue
    }
    if (i.definition) continue
    const name = i.name ? `Index "${i.name}"` : 'A new index'
    if (i.columns.length === 0) errors.push(`${name} needs at least one column.`)
    if (i.columns.some((k) => !liveKeys.has(k))) errors.push(`${name} uses a column that is being dropped.`)
    for (const k of i.columns) {
      if (i.method === 'btree' && needsPrefix(k) && !i.prefixes?.[k])
        errors.push(`${name}: "${live.find((c) => c.key === k)?.name}" is TEXT or BLOB, so it needs a length (how many characters to index).`)
    }
  }
  for (const i of shrunk) {
    if (i.unique)
      errors.push(`Unique index "${i.originalName}" uses a dropped column: without it the remaining columns would have to be unique. Drop the index too, and add a new one if needed.`)
  }

  // AUTO_INCREMENT: one column, first in some key
  const auto = live.filter((c) => c.identity)
  if (auto.length > 1) errors.push('Only one column can be AUTO_INCREMENT.')
  const leads = (key: string): boolean =>
    pks.some((c) => c.columns[0] === key) || idx.some((i) => i.method === 'btree' && i.columns.find((k) => liveKeys.has(k)) === key)
  if (auto.length === 1 && !leads(auto[0].key))
    errors.push(`"${auto[0].name || 'The AUTO_INCREMENT column'}" is AUTO_INCREMENT, so it must be the first column of the primary key or of an index.`)

  if (!original) return [...new Set(errors)]

  // MySQL refuses to rename or drop a column that an expression uses
  for (const c of d.columns) {
    const o = original.columns.find((x) => x.key === c.key)
    if (!o || (!c.dropped && c.name === o.name)) continue
    const verb = c.dropped ? 'dropped' : 'renamed'
    const lower = o.name.toLowerCase()
    for (const other of original.columns) {
      if (other.key === o.key || !liveKeys.has(other.key)) continue
      if (other.generatedExpr && namesIn(other.generatedExpr).has(lower))
        errors.push(`"${o.name}" cannot be ${verb}: the generated column "${other.name}" is computed from it.`)
      else if (namesIn(other.defaultExpr).has(lower))
        errors.push(`"${o.name}" cannot be ${verb}: the default of "${other.name}" uses it.`)
    }
    if (c.dropped) continue // checks and expression indexes go with it
    for (const k of cons)
      if (k.originalName && k.kind === 'c' && k.columns.includes(c.key))
        errors.push(`"${o.name}" cannot be renamed while the check "${k.originalName}" uses it: drop the check, and add it again with the new name.`)
    for (const i of idx)
      if (i.originalName && i.expression && i.columns.includes(c.key))
        errors.push(`"${o.name}" cannot be renamed while the index "${i.originalName}" computes from it: drop that index first.`)
  }

  // a foreign key needs an index that starts with its columns
  const covers = (columns: string[], fk: string[]): boolean => fk.every((k, n) => columns[n] === k)
  const usable = (i: DesignIndex): boolean => !i.expression && (i.method === 'btree' || i.method === 'hash')
  for (const f of cons.filter((c) => c.kind === 'f' && c.originalName)) {
    const lost = d.indexes.filter((i) => i.dropped && i.originalName && usable(i) && covers(i.columns, f.columns))
    if (lost.length === 0) continue
    const kept =
      pks.some((p) => covers(p.columns, f.columns)) ||
      idx.some((i) => usable(i) && covers(i.columns.filter((k) => liveKeys.has(k)), f.columns))
    if (!kept) errors.push(`Index "${lost[0].originalName}" is needed by the foreign key "${f.originalName}": drop the key too, or add another index on its columns.`)
  }
  return [...new Set(errors)]
}

/** The statements that turn `original` (null: a new table) into `draft`. */
export function planMysqlDesign(original: TableDesign | null, draftIn: TableDesign): DesignPlan {
  const { design: draft, cascaded, shrunk } = withMysqlCascades(draftIn)
  const errors = validateMysql(draft, original, shrunk)
  const warnings: string[] = []
  const schema = id(draft.schema)
  const colName = (key: string): string => draft.columns.find((c) => c.key === key)?.name.trim() ?? key
  const cols = (keys: string[]): string => keys.map((k) => id(colName(k))).join(', ')
  const finalTable = `${schema}.${id(draft.name.trim())}`

  const constraintSql = (c: DesignConstraint): string => {
    if (c.kind === 'p') return c.definition || `PRIMARY KEY (${cols(c.columns)})`
    const name = c.name.trim() ? `CONSTRAINT ${id(c.name.trim())} ` : ''
    if (c.definition) return name + c.definition
    if (c.kind === 'c') return `${name}CHECK (${c.check.trim()})`
    let s = `${name}FOREIGN KEY (${cols(c.columns)}) REFERENCES ${id(c.refSchema.trim() || draft.schema)}.${id(c.refTable.trim())} (${c.refColumns.map(id).join(', ')})`
    if (c.onDelete !== 'a') s += ` ON DELETE ${FK_ACTIONS[c.onDelete]}`
    if (c.onUpdate !== 'a') s += ` ON UPDATE ${FK_ACTIONS[c.onUpdate]}`
    return s
  }
  const indexSql = (i: DesignIndex): string => {
    if (i.definition) {
      const [, word, rest] = /^(UNIQUE |FULLTEXT |SPATIAL )?([\s\S]*)$/.exec(i.definition)!
      return `${word ?? ''}INDEX ${id(i.name.trim())} ${rest}`
    }
    const kind = i.method === 'fulltext' ? 'FULLTEXT ' : i.method === 'spatial' ? 'SPATIAL ' : i.unique ? 'UNIQUE ' : ''
    const parts = i.columns.map((k) => {
      const length = i.method === 'btree' ? i.prefixes?.[k] : undefined
      return id(colName(k)) + (length ? `(${Math.round(length)})` : '')
    })
    return `${kind}INDEX ${i.name.trim() ? id(i.name.trim()) + ' ' : ''}(${parts.join(', ')})`
  }

  if (!original) {
    const lines = [
      ...draft.columns.filter((c) => !c.dropped).map((c) => `${id(c.name.trim())} ${mysqlColumnDef(c)}`),
      ...draft.constraints.filter((c) => !c.dropped && c.kind === 'p').map(constraintSql),
      ...draft.indexes.filter((i) => !i.dropped).map(indexSql),
      ...draft.constraints.filter((c) => !c.dropped && c.kind !== 'p').map(constraintSql)
    ]
    const comment = draft.comment.trim() ? ` COMMENT = ${text(draft.comment)}` : ''
    return {
      statements: [{ sql: `CREATE TABLE ${finalTable} (\n  ${lines.join(',\n  ')}\n)${comment}`, op: 'create-table' }],
      after: [],
      warnings,
      errors
    }
  }

  const clauses: string[] = []
  const reasons: string[] = []
  const later: PlannedStatement[] = []
  const origCols = new Map(original.columns.map((c) => [c.key, c]))
  const rows = original.estimatedRows
  const many = rows >= 1 ? ` (about ${Math.round(rows).toLocaleString('en-US')} rows)` : ''
  const hasRows = rows !== 0

  if (cascaded.length) warnings.push(`Dropped with their columns: ${cascaded.join(', ')}.`)
  for (const i of shrunk) {
    if (!i.unique) {
      const left = i.columns.filter((k) => draft.columns.some((c) => c.key === k && !c.dropped))
      warnings.push(`Index "${i.originalName}" loses the dropped column and keeps ${left.map((k) => `"${colName(k)}"`).join(', ')}.`)
    }
  }

  // what goes: foreign keys first, they hold on to indexes and columns
  const droppedCons = draft.constraints.filter((c) => c.dropped && c.originalName)
  const droppedFks = droppedCons.filter((c) => c.kind === 'f')
  for (const c of droppedFks) {
    clauses.push(`DROP FOREIGN KEY ${id(c.originalName!)}`)
    reasons.push(`drops the foreign key "${c.originalName}"`)
  }
  for (const c of droppedCons.filter((x) => x.kind === 'c')) {
    clauses.push(`DROP CHECK ${id(c.originalName!)}`)
    reasons.push(`drops the check "${c.originalName}"`)
  }
  if (droppedCons.some((c) => c.kind === 'p')) {
    clauses.push('DROP PRIMARY KEY')
    reasons.push('drops the primary key')
  }
  for (const i of draft.indexes.filter((x) => x.dropped && x.originalName)) {
    clauses.push(`DROP INDEX ${id(i.originalName!)}`)
    reasons.push(`drops the index "${i.originalName}"`)
  }
  for (const c of draft.columns) {
    const o = origCols.get(c.key)
    if (!c.dropped || !o) continue
    clauses.push(`DROP COLUMN ${id(o.name)}`)
    reasons.push(`drops the column "${o.name}" and its data`)
  }

  // columns: names on the left are the ones before this ALTER, so swaps just work
  for (const c of draft.columns) {
    const o = origCols.get(c.key)
    if (c.dropped) continue
    const name = c.name.trim()
    if (!o) {
      clauses.push(`ADD COLUMN ${id(name)} ${mysqlColumnDef(c)}`)
      if (!c.nullable && !c.identity && !c.defaultExpr.trim() && hasRows)
        warnings.push(`"${name}" is NOT NULL without a default: existing rows get MySQL's empty value for the type (0 or ''), and a date column fails.`)
      if (c.identity) warnings.push(`Adding "${name}" numbers every existing row and rewrites the table${many}, blocking writes meanwhile.`)
      continue
    }
    const typeChanged = normalizeType(c.type) !== normalizeType(o.type)
    const before = mysqlColumnDef(o)
    const def = mysqlColumnDef(typeChanged ? c : { ...c, type: o.type })
    if (def === before) {
      if (name !== o.name) clauses.push(`RENAME COLUMN ${id(o.name)} TO ${id(name)}`)
      continue
    }
    clauses.push(name !== o.name ? `CHANGE COLUMN ${id(o.name)} ${id(name)} ${def}` : `MODIFY COLUMN ${id(name)} ${def}`)
    if (typeChanged) {
      reasons.push(`changes the type of "${name}" from ${o.type} to ${c.type.trim()}`)
      warnings.push(
        `Changing the type of "${name}" can rewrite the table${many} and block writes. A value that does not fit stops the whole change, but decimals can be rounded without an error.`
      )
    }
    if (o.nullable && !c.nullable && hasRows) warnings.push(`NOT NULL on "${name}" fails if a row has no value there.`)
    if (!o.identity && c.identity && hasRows) warnings.push(`"${name}" becomes AUTO_INCREMENT: rows holding 0 or NULL there get new numbers.`)
  }

  // keys and indexes
  for (const i of draft.indexes) {
    if (i.dropped || !i.originalName || !i.name.trim() || i.name.trim() === i.originalName) continue
    clauses.push(`RENAME INDEX ${id(i.originalName)} TO ${id(i.name.trim())}`)
  }
  const added = draft.constraints.filter((c) => !c.dropped && !c.originalName)
  for (const c of added.filter((x) => x.kind === 'p')) {
    clauses.push(`ADD ${constraintSql(c)}`)
    if (hasRows) warnings.push(`A new primary key rewrites the table${many}, blocking writes meanwhile.`)
  }
  let fulltext = 0
  for (const i of draft.indexes) {
    if (i.dropped || i.originalName) continue
    const sql = `ADD ${indexSql(i)}`
    // InnoDB builds one FULLTEXT index per ALTER
    if (i.method === 'fulltext' && fulltext++ > 0) later.push({ sql: `ALTER TABLE ${finalTable} ${sql}`, op: 'create-index' })
    else clauses.push(sql)
    if (hasRows && (i.method === 'fulltext' || i.method === 'spatial'))
      warnings.push(`Building ${i.method.toUpperCase()} index "${i.name || 'new index'}" blocks writes to the table${many} until it is done.`)
  }
  for (const c of added.filter((x) => x.kind === 'c')) {
    clauses.push(`ADD ${constraintSql(c)}`)
    if (hasRows) warnings.push(`Check "${c.name || 'new'}" reads every existing row${many}, blocking writes, and fails if one breaks it.`)
  }
  const freed = new Set(droppedFks.map((c) => c.originalName!.toLowerCase()))
  for (const c of added.filter((x) => x.kind === 'f')) {
    const sql = `ADD ${constraintSql(c)}`
    // MySQL frees a dropped foreign key's name only after the ALTER
    if (freed.has(c.name.trim().toLowerCase())) later.push({ sql: `ALTER TABLE ${finalTable} ${sql}`, op: 'add-foreign-key' })
    else clauses.push(sql)
    if (hasRows) warnings.push(`Foreign key "${c.name || 'new'}" checks every existing row${many}, blocking writes meanwhile.`)
  }

  if (draft.comment !== original.comment) clauses.push(`COMMENT = ${text(draft.comment)}`)
  const oldName = original.originalName ?? original.name
  if (draft.name.trim() && draft.name.trim() !== oldName) clauses.push(`RENAME TO ${finalTable}`)

  const statements: PlannedStatement[] = []
  if (clauses.length) {
    const table = `${schema}.${id(oldName)}`
    statements.push({
      sql: `ALTER TABLE ${table}${clauses.length === 1 ? ' ' : '\n  '}${clauses.join(',\n  ')}`,
      op: 'alter-table',
      changes: clauses.length,
      ...(reasons.length ? { reasons } : {})
    })
  }
  statements.push(...later)
  if (statements.length > 1)
    warnings.push(
      `MySQL needs ${statements.length} statements for this and cannot undo a finished one: if a later statement fails, the changes before it stay.`
    )
  return { statements, after: [], warnings, errors }
}

/** The change as a script for the editor. MySQL commits each statement, so there is no BEGIN/COMMIT. */
export function mysqlPlanAsScript(plan: DesignPlan): string {
  return `-- MySQL commits each statement by itself: this cannot be rolled back.\n-- The designer applies it in strict mode; without it (see SELECT @@sql_mode) MySQL\n-- cuts values that do not fit a new type.\n\n${plan.statements.map((s) => s.sql + ';').join('\n\n')}\n`
}
