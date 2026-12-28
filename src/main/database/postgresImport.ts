// Streams a CSV/JSON file into a table with COPY FROM STDIN.
// file → UTF-8 decode → record reader → COPY text rows → COPY stream, chained
// with pipeline() so backpressure holds and nothing is buffered whole.
// Postgres reports errors by the record number it received; we keep each
// record's file line so the message points at the file.

import { createReadStream } from 'node:fs'
import { Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { PoolClient } from 'pg'
import { from as copyFrom } from 'pg-copy-streams'
import {
  ImportParseError,
  createReader,
  encodeCopyRow,
  quoteIdent,
  type CsvOptions,
  type ImportFormat,
  type RecordReader
} from '@shared/import/parse'
import type { NewTable } from '@shared/import/newTable'
import type { ImportMatch } from '@shared/models/importData'
import type { Staging } from './importMerge'
import { DatabaseError, toQueryErrorInfo } from './errors'

export interface CopyFileInput {
  filePath: string
  totalBytes: number
  format: ImportFormat
  csv: CsvOptions
  schema: string
  table: string
  sourceColumns: string[]
  mapping: Array<string | null>
  /** make this table first, in the same transaction where the engine can */
  create?: NewTable
  /** update or skip rows that exist */
  match?: ImportMatch
}

export interface CopyFileHooks {
  signal: AbortSignal
  onProgress: (rows: number, bytesRead: number) => void
}

const PROGRESS_INTERVAL_MS = 250

/** decodes, parses and re-encodes the file as COPY text rows */
class FileToCopyRows extends Transform {
  private readonly decoder = new TextDecoder('utf-8', { fatal: true })
  private readonly reader: RecordReader
  private firstChunk = true
  private headerPending: boolean
  private bytes = 0
  /** file line of every record sent (index = Postgres' line - 1) */
  lines: number[] = []
  private lastProgress = 0
  private readonly pairs: Array<{ index: number; key: string }>

  constructor(
    private readonly input: CopyFileInput,
    private readonly onProgress: (rows: number, bytes: number) => void,
    private readonly staged = false
  ) {
    super({ readableObjectMode: false, writableObjectMode: false, readableHighWaterMark: 1 << 16 })
    this.reader = createReader(input.format, input.csv)
    this.headerPending = input.format === 'csv' && input.csv.header
    this.pairs = input.mapping
      .map((column, index) => ({ column, index, key: input.sourceColumns[index] }))
      .filter((p): p is { column: string; index: number; key: string } => p.column !== null)
  }

  get recordsSent(): number {
    return this.lines.length
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    try {
      this.bytes += chunk.length
      let text = this.decode(chunk, true)
      if (this.firstChunk && text.length > 0) {
        this.firstChunk = false
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      }
      this.emitRecords(this.reader.push(text))
      const now = Date.now()
      if (now - this.lastProgress >= PROGRESS_INTERVAL_MS) {
        this.lastProgress = now
        this.onProgress(this.recordsSent, this.bytes)
      }
      cb()
    } catch (err) {
      cb(err as Error)
    }
  }

  override _flush(cb: TransformCallback): void {
    try {
      const rest = this.decode(new Uint8Array(0), false)
      const recs = rest ? this.reader.push(rest) : []
      this.emitRecords([...recs, ...this.reader.end()])
      this.onProgress(this.recordsSent, this.bytes)
      cb()
    } catch (err) {
      cb(err as Error)
    }
  }

  private decode(chunk: Uint8Array, stream: boolean): string {
    try {
      return this.decoder.decode(chunk, { stream })
    } catch {
      throw new ImportParseError(
        `The file is not UTF-8 text (bad bytes near byte ${this.bytes.toLocaleString()}). Save it as UTF-8 and try again.`,
        0
      )
    }
  }

  private emitRecords(records: ReturnType<RecordReader['push']>): void {
    if (records.length === 0) return
    let out = ''
    for (const rec of records) {
      if (this.headerPending) {
        this.headerPending = false
        continue
      }
      const values: Array<string | null> = this.staged ? [String(rec.line), ''] : []
      if (Array.isArray(rec.values)) {
        const fields = rec.values
        if (fields.length !== this.input.sourceColumns.length) {
          throw new ImportParseError(
            `Line ${rec.line} has ${fields.length} value${fields.length === 1 ? '' : 's'}; ` +
              `the file's columns are ${this.input.sourceColumns.length}.`,
            rec.line
          )
        }
        for (const p of this.pairs) {
          const v = fields[p.index]
          values.push(v === null && !this.input.csv.emptyIsNull ? '' : v)
        }
      } else {
        const obj = rec.values
        if (this.staged) values[1] = this.pairs.map((p) => (obj[p.key] === undefined ? '1' : '0')).join('')
        for (const p of this.pairs) values.push(obj[p.key] ?? null)
      }
      this.lines.push(rec.line)
      out += encodeCopyRow(values)
    }
    if (out) this.push(out)
  }
}

/** COPYs the file into the table on `client` (inside the caller's transaction) */
export async function copyFileIntoTable(
  client: PoolClient,
  input: CopyFileInput,
  hooks: CopyFileHooks,
  /** load it here instead of into the table */
  staging?: Staging
): Promise<number> {
  const columns = input.mapping.filter((c): c is string => c !== null)
  if (columns.length === 0) throw new DatabaseError({ message: 'Choose at least one column to import.' })
  const into = staging?.ref ?? `${quoteIdent(input.schema)}.${quoteIdent(input.table)}`
  const names = staging ? [staging.line, staging.mask, ...columns] : columns
  const sql = `COPY ${into} (${names.map(quoteIdent).join(', ')}) FROM STDIN`

  const rows = new FileToCopyRows(input, hooks.onProgress, staging !== undefined)
  const copy = client.query(copyFrom(sql))
  try {
    await pipeline(createReadStream(input.filePath, { highWaterMark: 1 << 18 }), rows, copy, {
      signal: hooks.signal
    })
  } catch (err) {
    throw describeImportError(err, rows.lines, input.format, hooks.signal.aborted)
  }
  return Number(copy.rowCount ?? rows.recordsSent)
}

/** turns parse and COPY errors into a message that names the file line and column */
export function describeImportError(
  err: unknown,
  lines: number[],
  format: ImportFormat,
  aborted: boolean
): DatabaseError {
  if (aborted || (err as { name?: string })?.name === 'AbortError') {
    return new DatabaseError({ message: 'Import cancelled. No rows were added.', code: 'ODG_IMPORT_CANCELLED' })
  }
  if (err instanceof ImportParseError) {
    return new DatabaseError({ message: err.message, code: 'ODG_IMPORT_PARSE' })
  }
  if (err instanceof DatabaseError) return err
  const info = toQueryErrorInfo(err)
  if (info.sqlState === '57014') {
    return new DatabaseError({ message: 'Import cancelled. No rows were added.', code: 'ODG_IMPORT_CANCELLED' })
  }
  // node-pg puts the COPY context in `where`: COPY t, line 12, column amount: "x"
  const where = (err as { where?: string })?.where ?? info.context ?? ''
  const m = /line (\d+)(?:, column ([^:]+))?/.exec(where)
  let prefix = ''
  if (m) {
    const record = Number(m[1])
    const fileLine = lines[record - 1]
    const unit = format === 'json' ? 'Row' : 'Line'
    prefix = fileLine !== undefined ? `${unit} ${fileLine}` : `Record ${record}`
    if (m[2]) prefix += `, column "${m[2].trim()}"`
    prefix += ': '
  }
  return new DatabaseError({ ...info, message: prefix + info.message, context: where || info.context })
}
