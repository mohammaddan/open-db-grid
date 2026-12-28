// Streams a CSV/JSON file into a MySQL table as batched multi-row INSERTs.
// MySQL has no COPY over the protocol, and LOAD DATA LOCAL stays off (a
// server could ask for any file), so: file → UTF-8 decode → record reader →
// INSERT … VALUES (…), (…) of up to BATCH_ROWS rows / BATCH_BYTES of SQL.
// Values go in as literals (mysql2 would fill a ? found inside one); each
// batch keeps its rows' file lines so an error names the line.

import { createReadStream } from 'node:fs'
import { ImportParseError, createReader, type RecordReader } from '@shared/import/parse'
import { quoteIdentIn, quoteLiteralIn } from '@shared/sql/dialect'
import type { TableColumnMeta } from '@shared/models/explorer'
import type { CopyFileInput } from './postgresImport'
import type { Staging } from './importMerge'
import { DatabaseError } from './errors'

const BATCH_ROWS = 1000
const BATCH_BYTES = 2 * 1024 * 1024
const PROGRESS_INTERVAL_MS = 250

export interface InsertFileHooks {
  /** runs one statement; rejects with the mysql2 error */
  run: (sql: string) => Promise<{ affectedRows: number }>
  cancelled: () => boolean
  onProgress: (rows: number, bytesRead: number) => void
  /** whether the import's transaction is still open on the server */
  inTransaction: () => Promise<boolean>
}

type Convert = (v: string) => string

/** a value of the file as a MySQL literal for this column type */
export function literalFor(columnType: string): Convert {
  const t = columnType.toLowerCase()
  if (/^(tinyint\(1\)|bool|boolean)(\s|$)/.test(t)) {
    return (v) => {
      const s = v.trim().toLowerCase()
      if (/^(true|t|yes|y)$/.test(s)) return '1'
      if (/^(false|f|no|n)$/.test(s)) return '0'
      return quoteLiteralIn('mysql', v)
    }
  }
  if (/^bit\b/.test(t)) {
    // the grid shows BIT as a number; a quoted '1' would be the byte 0x31
    return (v) => {
      const s = v.trim()
      if (/^\d+$/.test(s)) return s
      if (/^b'[01]*'$/i.test(s)) return s
      return quoteLiteralIn('mysql', v)
    }
  }
  if (/^(binary|varbinary|tinyblob|blob|mediumblob|longblob)\b/.test(t)) {
    // 0x… as the grid and exports show binary values
    return (v) => (/^0x([0-9a-f]{2})*$/i.test(v.trim()) ? `X'${v.trim().slice(2)}'` : quoteLiteralIn('mysql', v))
  }
  return (v) => quoteLiteralIn('mysql', v)
}

/** "… at row 3" in a multi-row INSERT counts from 1 within that statement */
const AT_ROW = / at row (\d+)$/

/** INSERTs the file into the table on the current connection; returns rows added */
export async function insertFileIntoTable(
  input: CopyFileInput,
  columns: TableColumnMeta[],
  hooks: InsertFileHooks,
  /** load it here instead of into the table */
  staging?: Staging
): Promise<number> {
  const byName = new Map(columns.map((c) => [c.name, c]))
  const pairs = input.mapping
    .map((column, index) => ({ column, index, key: input.sourceColumns[index] }))
    .filter((p): p is { column: string; index: number; key: string } => p.column !== null)
  if (pairs.length === 0) throw new DatabaseError({ message: 'Choose at least one column to import.' })
  const convert = pairs.map((p) => literalFor(byName.get(p.column)?.dataType ?? 'text'))
  const head =
    `INSERT INTO ${staging?.ref ?? `${quoteIdentIn('mysql', input.schema)}.${quoteIdentIn('mysql', input.table)}`} ` +
    `(${[...(staging ? [staging.line, staging.mask] : []), ...pairs.map((p) => p.column)].map((c) => quoteIdentIn('mysql', c)).join(', ')}) VALUES\n`

  const reader: RecordReader = createReader(input.format, input.csv)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let headerPending = input.format === 'csv' && input.csv.header
  let firstChunk = true
  let bytes = 0
  let inserted = 0
  let lastProgress = 0
  let tuples: string[] = []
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

  const tupleOf = (rec: ReturnType<RecordReader['push']>[number]): string => {
    const values: string[] = staging ? [String(rec.line), "''"] : []
    if (Array.isArray(rec.values)) {
      const fields = rec.values
      if (fields.length !== input.sourceColumns.length) {
        throw new ImportParseError(
          `Line ${rec.line} has ${fields.length} value${fields.length === 1 ? '' : 's'}; ` +
            `the file's columns are ${input.sourceColumns.length}.`,
          rec.line
        )
      }
      pairs.forEach((p, i) => {
        const v = fields[p.index]
        values.push(v === null ? (input.csv.emptyIsNull ? 'NULL' : "''") : convert[i](v))
      })
    } else {
      const obj = rec.values
      if (staging) values[1] = `'${pairs.map((p) => (obj[p.key] === undefined ? '1' : '0')).join('')}'`
      pairs.forEach((p, i) => {
        const v = obj[p.key]
        // a key the object doesn't have: the column's default, as if not listed
        values.push(v === undefined && !staging ? 'DEFAULT' : v === undefined ? 'NULL' : v === null ? 'NULL' : convert[i](v))
      })
    }
    return `(${values.join(', ')})`
  }

  const flush = async (): Promise<void> => {
    if (tuples.length === 0) return
    if (hooks.cancelled()) throw new ImportCancelled()
    const batch = tuples
    const batchLines = lines
    tuples = []
    lines = []
    size = 0
    try {
      inserted += (await hooks.run(head + batch.join(',\n'))).affectedRows
    } catch (err) {
      if (hooks.cancelled()) throw new ImportCancelled()
      throw await locate(err, batch, batchLines)
    }
  }

  /** the file line an INSERT error belongs to */
  const locate = async (err: unknown, batch: string[], batchLines: number[]): Promise<unknown> => {
    const e = err as { message?: string; errno?: number }
    if (typeof e?.errno !== 'number') return err
    const unit = input.format === 'json' ? 'Row' : 'Line'
    const m = AT_ROW.exec(e.message ?? '')
    if (m) {
      const line = batchLines[Number(m[1]) - 1]
      if (line !== undefined) return withLine(err, `${unit} ${line}`, (e.message ?? '').replace(AT_ROW, ''))
    }
    // no row named (NULL into NOT NULL, a duplicate key, a foreign key…): the
    // failed statement was undone, so find the row one at a time; the whole
    // import is rolled back right after. Not when the server ended the
    // transaction (a deadlock rolls it all back): each retry would commit.
    if (!(await hooks.inTransaction())) return err
    for (let i = 0; i < batch.length; i++) {
      if (hooks.cancelled()) return new ImportCancelled()
      try {
        await hooks.run(head + batch[i])
      } catch (one) {
        const o = one as { message?: string; errno?: number }
        if (typeof o?.errno !== 'number') return one
        return withLine(one, `${unit} ${batchLines[i]}`, (o.message ?? '').replace(AT_ROW, ''))
      }
    }
    return err
  }

  const emit = async (records: ReturnType<RecordReader['push']>): Promise<void> => {
    for (const rec of records) {
      if (headerPending) {
        headerPending = false
        continue
      }
      const t = tupleOf(rec)
      tuples.push(t)
      lines.push(rec.line)
      size += t.length + 2
      if (tuples.length >= BATCH_ROWS || size >= BATCH_BYTES) await flush()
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
      if (hooks.cancelled()) throw new ImportCancelled()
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
  return inserted
}

export class ImportCancelled extends Error {
  constructor() {
    super('Import cancelled. No rows were added.')
  }
}

/** the server's error, with the file line kept apart for the message */
function withLine(err: unknown, where: string, message: string): ImportRowError {
  const e = err as { errno?: number; sqlState?: string; code?: string }
  return Object.assign(new Error(message), { errno: e.errno, sqlState: e.sqlState, code: e.code, sqlMessage: message, where })
}

export type ImportRowError = Error & { errno?: number; sqlState?: string; code?: string; sqlMessage: string; where: string }
