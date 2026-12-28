// Streams a CSV/JSON file into a SQLite table: file → UTF-8 decode → record
// reader → batches of bound rows that the SQLite process inserts one by one.
// It stops at the first row that fails, so an error always names its line.

import { createReadStream } from 'node:fs'
import { ImportParseError, createReader, type RecordReader, type SourceRecord } from '@shared/import/parse'
import { quoteIdentIn } from '@shared/sql/dialect'
import { isPlainNumber, sqliteAffinity } from '@shared/sql/sqliteTokens'
import type { TableColumnMeta } from '@shared/models/explorer'
import type { CopyFileInput } from './postgresImport'
import type { Staging } from './importMerge'
import { DatabaseError } from './errors'
import { SqliteError } from './SqliteProcess'

const BATCH_ROWS = 1000
const BATCH_BYTES = 2 * 1024 * 1024
const PROGRESS_INTERVAL_MS = 250

export interface SqliteImportHooks {
  /** inserts some of these rows and says how many it got through; a SqliteError names the failed row */
  insert: (sql: string, rows: unknown[][]) => Promise<{ done: number; changes: number }>
  /** throws once the user asked to stop */
  check: () => void
  onProgress: (rows: number, bytesRead: number) => void
}

/** the row of the file that SQLite refused */
export class SqliteRowError extends Error {
  constructor(
    readonly error: SqliteError,
    /** "Line 12" (CSV, JSON Lines) or "Row 12" (JSON array) */
    readonly where: string,
    /** the table's columns with the values that were refused */
    readonly values: Map<string, unknown>
  ) {
    super(error.message)
  }
}

type Convert = (v: string) => unknown

/** a value of the file as SQLite is given it; the column's own type does the rest */
export function sqliteConverter(dataType: string): Convert {
  const affinity = sqliteAffinity(dataType)
  if (/^\s*BOOL/i.test(dataType)) {
    return (v) => {
      const s = v.trim().toLowerCase()
      if (/^(true|t|yes|y)$/.test(s)) return 1n
      if (/^(false|f|no|n)$/.test(s)) return 0n
      return v
    }
  }
  if (affinity === 'integer') {
    // SQLite has no booleans: 1 and 0 stand for them, not the word
    return (v) => (/^\s*true\s*$/i.test(v) ? 1n : /^\s*false\s*$/i.test(v) ? 0n : v)
  }
  // as the grid and exports show them
  if (affinity === 'real') return (v) => (v === 'Inf' ? Infinity : v === '-Inf' ? -Infinity : v)
  if (/BLOB/i.test(dataType)) {
    return (v) => (/^0x(?:[0-9a-f]{2})*$/i.test(v) ? Uint8Array.from(Buffer.from(v.slice(2), 'hex')) : v)
  }
  if (affinity === 'none') {
    // no type to convert to: 42 becomes a number, 007 stays the text it is
    return (v) => (!isPlainNumber(v) ? v : /^-?\d+$/.test(v) ? BigInt(v) : Number(v))
  }
  return (v) => v
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i

/**
 * What a number column will not hold as given. SQLite takes any value into any
 * column, so this is no error, but it should not pass unnoticed.
 */
export function numberProblem(dataType: string, v: unknown): 'text' | 'rounded' | null {
  if (typeof v !== 'string') return null
  const affinity = sqliteAffinity(dataType)
  // DATE, DATETIME… are "numeric" to SQLite and hold text all the time
  if (affinity !== 'integer' && affinity !== 'real' && !/^\s*(?:NUM|DEC)/i.test(dataType)) return null
  const s = v.trim()
  if (!NUMBER.test(s)) return 'text'
  if (affinity !== 'real' && /^[+-]?\d{19,}$/.test(s)) {
    const n = BigInt(s.replace('+', ''))
    if (BigInt.asIntN(64, n) !== n) return 'rounded'
  }
  return null
}

export async function importIntoSqlite(
  input: CopyFileInput,
  columns: TableColumnMeta[],
  hooks: SqliteImportHooks,
  /** load it here instead of into the table */
  staging?: Staging
): Promise<{ rows: number; warnings: string[] }> {
  const byName = new Map(columns.map((c) => [c.name, c]))
  const pairs = input.mapping
    .map((column, index) => ({ column, index, key: input.sourceColumns[index] }))
    .filter((p): p is { column: string; index: number; key: string } => p.column !== null)
    .map((p) => {
      const dataType = byName.get(p.column)?.dataType ?? ''
      return { ...p, dataType, convert: sqliteConverter(dataType), text: { n: 0, line: 0 }, rounded: { n: 0, line: 0 } }
    })
  if (pairs.length === 0) throw new DatabaseError({ message: 'Choose at least one column to import.' })
  const q = (name: string): string => quoteIdentIn('sqlite', name)
  const sql =
    `INSERT INTO ${staging?.ref ?? `${q(input.schema)}.${q(input.table)}`} ` +
    `(${[...(staging ? [staging.line, staging.mask] : []), ...pairs.map((p) => p.column)].map(q).join(', ')}) ` +
    `VALUES (${[...(staging ? ['?', '?'] : []), ...pairs.map(() => '?')].join(', ')})`
  const unit = input.format === 'json' ? 'Row' : 'Line'

  const reader: RecordReader = createReader(input.format, input.csv)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let headerPending = input.format === 'csv' && input.csv.header
  let firstChunk = true
  let bytes = 0
  let inserted = 0
  let lastProgress = 0
  let rows: unknown[][] = []
  let lines: number[] = []
  let size = 0

  const decode = (chunk: Uint8Array, stream: boolean): string => {
    try {
      return decoder.decode(chunk, { stream })
    } catch {
      throw new ImportParseError(
        `The file is not UTF-8 text (bad bytes near byte ${bytes.toLocaleString()}). Save it as UTF-8 and try again.`,
        0
      )
    }
  }

  const rowOf = (rec: SourceRecord): unknown[] => {
    const fields = rec.values
    if (Array.isArray(fields) && fields.length !== input.sourceColumns.length) {
      throw new ImportParseError(
        `Line ${rec.line} has ${fields.length} value${fields.length === 1 ? '' : 's'}; the file's columns are ${input.sourceColumns.length}.`,
        rec.line
      )
    }
    const extra = staging
      ? [BigInt(rec.line), Array.isArray(fields) ? '' : pairs.map((p) => (fields[p.key] === undefined ? '1' : '0')).join('')]
      : []
    const values = pairs.map((p) => {
      const v = Array.isArray(fields) ? (fields[p.index] ?? (input.csv.emptyIsNull ? null : '')) : (fields[p.key] ?? null)
      if (v === null) return null
      size += v.length + 8
      const out = p.convert(v)
      const problem = numberProblem(p.dataType, out)
      if (problem && p[problem].n++ === 0) p[problem].line = rec.line
      return out
    })
    return [...extra, ...values]
  }

  const flush = async (): Promise<void> => {
    const batch = rows
    const batchLines = lines
    rows = []
    lines = []
    size = 0
    // slow triggers can make a batch long: the worker returns after a moment, so Stop is heard
    for (let at = 0; at < batch.length; ) {
      hooks.check()
      try {
        const r = await hooks.insert(sql, at === 0 ? batch : batch.slice(at))
        at += r.done
        inserted += r.changes
      } catch (err) {
        if (!(err instanceof SqliteError) || err.row === undefined) throw err
        const i = at + err.row
        throw new SqliteRowError(err, `${unit} ${batchLines[i]}`, new Map(pairs.map((p, c) => [p.column, batch[i][c + (staging ? 2 : 0)]])))
      }
    }
  }

  const emit = async (records: SourceRecord[]): Promise<void> => {
    for (const rec of records) {
      if (headerPending) {
        headerPending = false
        continue
      }
      rows.push(rowOf(rec))
      lines.push(rec.line)
      if (rows.length >= BATCH_ROWS || size >= BATCH_BYTES) await flush()
    }
    const now = Date.now()
    if (now - lastProgress >= PROGRESS_INTERVAL_MS) {
      lastProgress = now
      hooks.onProgress(inserted, bytes)
    }
  }

  const file = createReadStream(input.filePath, { highWaterMark: 1 << 18 })
  try {
    for await (const chunk of file as AsyncIterable<Buffer>) {
      hooks.check()
      bytes += chunk.length
      let text = decode(chunk, true)
      if (firstChunk && text.length > 0) {
        firstChunk = false
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      }
      await emit(reader.push(text))
    }
    const rest = decode(new Uint8Array(0), false)
    await emit([...(rest ? reader.push(rest) : []), ...reader.end()])
    await flush()
  } finally {
    file.destroy()
  }
  hooks.onProgress(inserted, bytes)

  const warnings: string[] = []
  for (const p of pairs) {
    const values = (n: number): string => `${n.toLocaleString('en-US')} value${n === 1 ? '' : 's'}`
    if (p.text.n) {
      warnings.push(`${p.column} (${p.dataType}): ${values(p.text.n)} stored as text, not a number. First at ${unit.toLowerCase()} ${p.text.line}.`)
    }
    if (p.rounded.n) {
      warnings.push(`${p.column} (${p.dataType}): ${values(p.rounded.n)} too large for SQLite's integers, stored rounded. First at ${unit.toLowerCase()} ${p.rounded.line}.`)
    }
  }
  return { rows: inserted, warnings }
}
