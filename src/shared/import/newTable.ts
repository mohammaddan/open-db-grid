// A new table for a file: which type each column can have without changing a
// value, names every engine takes, and the CREATE TABLE. The dialog shows the
// statement and main runs the one built here from the same description.

import { qualifiedName, quoteIdentIn, type SqlDialect } from '@shared/sql/dialect'
import { ImportParseError, type CsvOptions, type SourceRecord } from './parse'

export const COLUMN_KINDS = ['integer', 'decimal', 'double', 'boolean', 'date', 'datetime', 'datetimetz', 'json', 'text'] as const
export type ColumnKind = (typeof COLUMN_KINDS)[number]

/** a value a type can't hold as it is written in the file */
export interface Misfit {
  line: number
  /** shortened for display */
  value: string
  /** how many values came before it */
  after: number
}

/** what the whole file says about one of its columns */
export interface ColumnScan {
  /** the header or JSON key */
  source: string
  /** values that are not NULL */
  values: number
  nulls: number
  /** in UTF-16 units: never less than characters */
  maxLength: number
  /** per kind, the first value it can't hold */
  misfits: Partial<Record<ColumnKind, Misfit>>
  /** of the numbers: digits before and after the point */
  intDigits: number
  scale: number
  /** digits of a second */
  fraction: number
  /** which spellings of true and false occur */
  words: boolean
  t: boolean
  f: boolean
  /** whole numbers, each larger than the one before: they can't repeat */
  ascending: boolean
}

export interface FileScan {
  columns: ColumnScan[]
  rowCount: number
  /** the first rows, aligned with columns */
  rows: Array<Array<string | null>>
}

const PREVIEW_ROWS = 50
const INTEGER = /^(?:0|-?[1-9]\d{0,17})$/
const DECIMAL = /^-?(?:0|[1-9]\d*)\.\d+$/
const EXPONENT = /^-?\d(?:\.\d+)?[eE][+-]?\d{1,3}$/
const DIGITS = /^-?(\d+)(?:\.(\d+))?$/
const DATE = /^(\d{4})-(\d\d)-(\d\d)$/
const DATETIME = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,6}))?)?(Z|[+-]\d\d(?::?\d\d)?)?$/

const bit = Object.fromEntries(COLUMN_KINDS.map((k, i) => [k, 1 << i])) as Record<ColumnKind, number>
/** everything but text, which holds any value */
const ALL = (1 << COLUMN_KINDS.length) - 1 - bit.text

/** the number a computer stores for it prints as the same digits again */
function exactDouble(v: string): boolean {
  const n = Number(v)
  if (!Number.isFinite(n)) return false
  const digits = v.replace(/[eE].*$/, '').replace(/\D/g, '').replace(/^0+/, '')
  if (n === 0) return digits === ''
  if (Math.abs(n) < 1e-300 || Math.abs(n) > 1e300) return false
  if (digits.length <= 15) return true
  const plain = (s: string): string => s.toLowerCase().replace(/e([+-]?)0*(\d)/, (_, sign: string, d: string) => `e${sign === '-' ? '-' : '+'}${d}`)
  return plain(String(n)) === plain(v)
}

function realDate(y: string, m: string, d: string): boolean {
  const month = Number(m)
  const day = Number(d)
  // MySQL's dates start in the year 1000
  if (Number(y) < 1000 || month < 1 || month > 12 || day < 1) return false
  return day <= new Date(Date.UTC(Number(y), month, 0)).getUTCDate()
}

/** JSON that comes back the same: no digits lost, nothing a jsonb column refuses */
function safeJson(v: string): boolean {
  const c = v[0]
  if ((c !== '{' && c !== '[') || /\d{16}|\\u(?:0000|[dD][89a-fA-F])/.test(v)) return false
  try {
    JSON.parse(v)
    return true
  } catch {
    return false
  }
}

const shorten = (v: string): string => (v.length > 40 ? v.slice(0, 40) + '…' : v)

class ColumnState {
  readonly scan: ColumnScan
  private missed = 0
  private last: bigint | null = null
  /** rows in which the column had a value or NULL */
  constructor(source: string) {
    this.scan = {
      source, values: 0, nulls: 0, maxLength: 0, misfits: {}, intDigits: 0, scale: 0, fraction: 0, words: false, t: false, f: false, ascending: true
    }
  }

  add(v: string | null, line: number): void {
    const s = this.scan
    if (v === null) {
      s.nulls++
      return
    }
    if (v.length > s.maxLength) s.maxLength = v.length
    const number = v.length <= 1200 ? DIGITS.exec(v) : null
    if (number) {
      if (number[1].length > s.intDigits) s.intDigits = number[1].length
      if (number[2] && number[2].length > s.scale) s.scale = number[2].length
    }
    if (this.missed !== ALL) {
      const out = ALL & ~this.fits(v) & ~this.missed
      if (out) {
        const misfit: Misfit = { line, value: shorten(v), after: s.values }
        for (const k of COLUMN_KINDS) if (out & bit[k]) s.misfits[k] = misfit
        this.missed |= out
        if (out & bit.integer) s.ascending = false
      }
    }
    if (s.ascending) {
      const n = BigInt(v)
      if (this.last !== null && n <= this.last) s.ascending = false
      this.last = n
    }
    s.values++
  }

  private fits(v: string): number {
    if (INTEGER.test(v)) return bit.integer | bit.decimal | (exactDouble(v) ? bit.double : 0)
    if (DECIMAL.test(v)) return bit.decimal | (exactDouble(v) ? bit.double : 0)
    if (EXPONENT.test(v)) return exactDouble(v) ? bit.double : 0
    const s = this.scan
    if (/^(?:true|false)$/i.test(v)) {
      s.words = true
      return bit.boolean
    }
    if (v === 't' || v === 'f') {
      s[v] = true
      return bit.boolean
    }
    const d = DATE.exec(v)
    if (d) return realDate(d[1], d[2], d[3]) ? bit.date : 0
    const t = DATETIME.exec(v)
    if (t) {
      if (!realDate(t[1], t[2], t[3]) || Number(t[4]) > 23 || Number(t[5]) > 59 || Number(t[6] ?? 0) > 59) return 0
      if (t[8] && t[8] !== 'Z' && Number(t[8].slice(1, 3)) > 14) return 0
      s.fraction = Math.max(s.fraction, t[7]?.length ?? 0)
      return t[8] ? bit.datetimetz : bit.datetime
    }
    return safeJson(v) ? bit.json : 0
  }
}

/** takes the records of a file one after the other */
export class FileScanner {
  private columns: ColumnState[] | null = null
  private readonly byKey = new Map<string, ColumnState>()
  private readonly sample: SourceRecord[] = []
  rowCount = 0

  constructor(private readonly csv: CsvOptions) {}

  add(rec: SourceRecord): void {
    const values = rec.values
    if (!Array.isArray(values)) {
      let found = 0
      for (const key of Object.keys(values)) {
        let col = this.byKey.get(key)
        if (!col) {
          col = new ColumnState(key)
          // the rows before had no such key
          col.scan.nulls = this.rowCount
          this.byKey.set(key, col)
        } else found++
        col.add(values[key], rec.line)
      }
      if (found < this.byKey.size) for (const [key, col] of this.byKey) if (!Object.hasOwn(values, key)) col.scan.nulls++
    } else {
      if (!this.columns) {
        this.columns = values.map((v, i) => new ColumnState((this.csv.header ? (v ?? '').trim() : '') || `column ${i + 1}`))
        if (this.csv.header) return
      }
      if (values.length !== this.columns.length) {
        throw new ImportParseError(
          `Line ${rec.line} has ${values.length} value${values.length === 1 ? '' : 's'}; the file's columns are ${this.columns.length}. Check the delimiter.`,
          rec.line
        )
      }
      for (let i = 0; i < values.length; i++) this.columns[i].add(values[i] ?? (this.csv.emptyIsNull ? null : ''), rec.line)
    }
    this.rowCount++
    if (this.sample.length < PREVIEW_ROWS) this.sample.push(rec)
  }

  result(): FileScan {
    const columns = (this.columns ?? [...this.byKey.values()]).map((c) => c.scan)
    if (columns.length === 0) throw new ImportParseError('The file has no columns: there is nothing to make a table from.', 1)
    const rows = this.sample.map(({ values }) =>
      columns.map((c, i) => (Array.isArray(values) ? (values[i] ?? (this.csv.emptyIsNull ? null : '')) : (values[c.source] ?? null)))
    )
    return { columns, rowCount: this.rowCount, rows }
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** the kinds an engine has a type for */
export function kindsOf(dialect: SqlDialect): ColumnKind[] {
  if (dialect === 'postgresql') return [...COLUMN_KINDS]
  // MySQL turns an offset into the session's own time, and SQLite has no JSON type
  const without: ColumnKind[] = dialect === 'mysql' ? ['datetimetz'] : ['datetimetz', 'json', 'double']
  return COLUMN_KINDS.filter((k) => !without.includes(k))
}

/** the first value this column's type would refuse or change; null when all fit */
export function misfitFor(c: ColumnScan, kind: ColumnKind, dialect: SqlDialect): Misfit | null {
  const own = c.misfits[kind]
  // SQLite's REAL is a double
  const other = dialect === 'sqlite' && kind === 'decimal' ? c.misfits.double : undefined
  if (own && other) return own.after <= other.after ? own : other
  return own ?? other ?? null
}

const decimalFits = (c: Pick<ColumnScan, 'intDigits' | 'scale'>, dialect: SqlDialect): boolean =>
  dialect === 'mysql' ? c.scale <= 30 && c.intDigits + c.scale <= 65 : dialect === 'postgresql' ? c.intDigits + c.scale <= 1000 : true

/** offered, never suggested: databases reorder a JSON value's keys and drop repeated ones */
const suggested = (kind: ColumnKind): boolean => kind !== 'json' && kind !== 'text'

/** the narrowest type that holds every value unchanged */
export function suggestKind(c: ColumnScan, dialect: SqlDialect): ColumnKind {
  if (c.values === 0) return 'text'
  for (const kind of kindsOf(dialect).filter(suggested)) {
    if (misfitFor(c, kind, dialect)) continue
    if (kind === 'decimal' && !decimalFits(c, dialect)) continue
    // a column of only "f" may well say something else
    if (kind === 'boolean' && !(c.words ? !c.t && !c.f : c.t && c.f)) continue
    return kind
  }
  return 'text'
}

/** for a text column: the value that kept it from being what the ones before it were */
export function whyText(c: ColumnScan, dialect: SqlDialect): Misfit | null {
  let best: Misfit | null = null
  for (const kind of kindsOf(dialect).filter(suggested)) {
    const m = misfitFor(c, kind, dialect)
    if (m && m.after > (best?.after ?? 0)) best = m
  }
  return best
}

/** a key the rows of the file prove: whole numbers that only go up, in a column named like one */
export function suggestKey(columns: ColumnScan[]): number | null {
  const able = columns.map((c, i) => ({ c, i })).filter(({ c }) => c.values > 0 && c.nulls === 0 && c.ascending)
  const named = (re: RegExp): number | undefined => able.find(({ c }) => re.test(c.source.trim()))?.i
  return named(/^id$/i) ?? (able[0]?.i === 0 ? named(/(?:_id|Id|ID)$/) : undefined) ?? null
}

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

export interface NewTableColumn {
  name: string
  kind: ColumnKind
  key: boolean
  /** from the scan: they size the types */
  maxLength: number
  intDigits: number
  scale: number
  fraction: number
}

export interface NewTable {
  columns: NewTableColumn[]
}

/** what InnoDB takes for a key, in characters of utf8mb4 */
const MYSQL_KEY_CHARS = 768

export function columnType(c: NewTableColumn, dialect: SqlDialect, table: NewTable): string {
  if (dialect === 'postgresql') {
    return {
      integer: 'bigint', decimal: 'numeric', double: 'double precision', boolean: 'boolean', date: 'date',
      datetime: 'timestamp', datetimetz: 'timestamptz', json: 'jsonb', text: 'text'
    }[c.kind]
  }
  if (dialect === 'sqlite') {
    return {
      integer: 'INTEGER', decimal: 'REAL', double: 'REAL', boolean: 'BOOLEAN', date: 'DATE',
      datetime: 'DATETIME', datetimetz: 'TEXT', json: 'TEXT', text: 'TEXT'
    }[c.kind]
  }
  switch (c.kind) {
    case 'integer':
      return 'BIGINT'
    case 'decimal': {
      const scale = Math.min(c.scale, 30)
      return `DECIMAL(${Math.min(65, Math.max(c.intDigits, 12) + scale)}, ${scale})`
    }
    case 'double':
      return 'DOUBLE'
    case 'boolean':
      return 'BOOLEAN'
    case 'date':
      return 'DATE'
    case 'datetime':
      return c.fraction ? `DATETIME(${c.fraction})` : 'DATETIME'
    case 'json':
      return 'JSON'
    default: {
      const texts = table.columns.filter((x) => x.kind === 'text' || x.kind === 'datetimetz')
      if (c.key) {
        const keys = texts.filter((x) => x.key)
        const roomy = keys.reduce((n, k) => n + Math.max(255, k.maxLength), 0) <= MYSQL_KEY_CHARS
        return `VARCHAR(${roomy ? Math.max(255, c.maxLength) : Math.max(1, c.maxLength)})`
      }
      // a row holds 64 KB of VARCHARs; TEXT is stored beside it
      if (c.maxLength <= 255 && texts.length <= 20) return 'VARCHAR(255)'
      // up to 3 bytes for each UTF-16 unit
      const bytes = c.maxLength * 3
      return bytes <= 65_535 ? 'TEXT' : bytes <= 16_777_215 ? 'MEDIUMTEXT' : 'LONGTEXT'
    }
  }
}

export function createTableSql(dialect: SqlDialect, schema: string, name: string, table: NewTable): string {
  const q = (n: string): string => quoteIdentIn(dialect, n)
  const keys = table.columns.filter((c) => c.key)
  // SQLite: only this spelling makes the key the rowid itself
  const inline = dialect === 'sqlite' && keys.length === 1 && keys[0].kind === 'integer'
  const lines = table.columns.map(
    (c) => `${q(c.name)} ${columnType(c, dialect, table)}${c.key ? (inline ? ' PRIMARY KEY' : ' NOT NULL') : ''}`
  )
  if (keys.length && !inline) lines.push(`PRIMARY KEY (${keys.map((c) => q(c.name)).join(', ')})`)
  return (
    `CREATE TABLE ${qualifiedName(dialect, schema, name)} (\n  ${lines.join(',\n  ')}\n)` +
    (dialect === 'mysql' ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4' : '')
  )
}

const MAX_COLUMNS: Record<SqlDialect, number> = { postgresql: 1600, mysql: 1017, sqlite: 2000 }

/** why this table can't be created; empty when it can */
export function newTableErrors(dialect: SqlDialect, name: string, table: NewTable): string[] {
  const errors: string[] = []
  const problem = (n: string): string | null =>
    !n.trim()
      ? 'needs a name'
      : n.includes('\u0000')
        ? 'has a character no name may have'
        : tooLong(n, dialect)
          ? `has a name that is too long (at most ${dialect === 'mysql' ? '64 characters' : '63 bytes'})`
          : dialect === 'mysql' && n !== n.trimEnd()
            ? 'has a name that ends with a space'
            : null
  const ofTable = problem(name)
  if (ofTable) errors.push(`The table ${ofTable}.`)
  else if (dialect === 'sqlite' && /^sqlite_/i.test(name)) errors.push('Names that start with sqlite_ are reserved for SQLite.')
  if (table.columns.length === 0) errors.push('Choose at least one column.')
  if (table.columns.length > MAX_COLUMNS[dialect]) errors.push(`The table has ${table.columns.length} columns; at most ${MAX_COLUMNS[dialect]} are possible.`)
  const seen = new Set<string>()
  table.columns.forEach((c, i) => {
    const p = problem(c.name)
    if (p) errors.push(`Column ${c.name.trim() ? `"${c.name}"` : i + 1} ${p}.`)
    const same = dialect === 'postgresql' ? c.name : c.name.toLowerCase()
    if (c.name.trim() && seen.has(same)) errors.push(`Two columns are named "${c.name}".`)
    seen.add(same)
    if (!kindsOf(dialect).includes(c.kind)) errors.push(`"${c.name}" has a type this database doesn't offer.`)
    if (c.kind === 'decimal' && !decimalFits(c, dialect)) errors.push(`The numbers in "${c.name}" have too many digits for a decimal column.`)
    if (c.key && c.kind === 'json') errors.push(`"${c.name}" holds JSON, which can't be a primary key.`)
  })
  if (dialect === 'mysql' && table.columns.reduce((n, c) => n + (c.key && c.kind === 'text' ? c.maxLength : 0), 0) > MYSQL_KEY_CHARS) {
    errors.push(`The text in the primary key is too long: MySQL takes ${MYSQL_KEY_CHARS} characters.`)
  }
  return errors
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

const encoder = new TextEncoder()
function tooLong(name: string, dialect: SqlDialect): boolean {
  if (dialect === 'mysql') return [...name].length > 64
  // PostgreSQL cuts a longer one without an error
  return dialect === 'postgresql' && encoder.encode(name).length > 63
}

/** short enough for the engine, with room for what is put behind it */
function fit(name: string, dialect: SqlDialect, suffix = ''): string {
  let chars = [...name]
  while (tooLong(chars.join('') + suffix, dialect)) chars = chars.slice(0, -1)
  return chars.join('').trimEnd() + suffix
}

/** a different name for every column, as close to the file's as the engine allows */
export function columnNames(sources: string[], dialect: SqlDialect): string[] {
  const clean = sources.map((s, i) => fit(s.replace(/\u0000/g, '').replace(/\s+/g, ' ').trim(), dialect) || `column ${i + 1}`)
  const taken = new Set<string>()
  const out: string[] = []
  const rest: number[] = []
  // names that need no change keep theirs
  clean.forEach((n, i) => {
    if (n === sources[i] && !taken.has(n.toLowerCase())) {
      taken.add(n.toLowerCase())
      out[i] = n
    } else rest.push(i)
  })
  for (const i of rest) {
    let n = clean[i]
    for (let k = 2; taken.has(n.toLowerCase()); k++) n = fit(clean[i], dialect, `_${k}`)
    taken.add(n.toLowerCase())
    out[i] = n
  }
  return out
}

/** a name for the table from the file's, that none of `existing` has */
export function tableNameFor(fileName: string, dialect: SqlDialect, existing: string[]): string {
  let base = fileName
    .replace(/\.[^.]*$/, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_]+/gu, '_')
    .replace(/^_+|_+$/g, '')
  if (!base) base = 'new_table'
  if (/^\d/.test(base) || (dialect === 'sqlite' && base.startsWith('sqlite_'))) base = `t_${base}`
  const taken = new Set(existing.map((n) => n.toLowerCase()))
  let name = fit(base, dialect)
  for (let k = 2; taken.has(name.toLowerCase()); k++) name = fit(base, dialect, `_${k}`)
  return name
}
