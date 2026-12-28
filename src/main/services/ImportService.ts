// File → table import: the open dialog hands out a token per picked file, so
// the renderer never sends paths; preview reads only the start of the file;
// run streams it into the table through the connection's driver.

import { randomUUID } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { basename } from 'node:path'
import {
  ImportParseError,
  createReader,
  detectDelimiter,
  detectFormat,
  detectHeader,
  type CsvOptions,
  type SourceRecord
} from '@shared/import/parse'
import type {
  ImportFile,
  ImportPreview,
  ImportPreviewRequest,
  ImportProgress,
  FileScan,
  ImportKey,
  ImportRequest,
  ImportResult,
  ImportScanRequest
} from '@shared/models/importData'
import type { BrowseTarget } from '@shared/models/explorer'
import { FileScanner } from '@shared/import/newTable'
import { DatabaseError } from '@main/database/errors'
import type { ConnectionService } from './ConnectionService'

const PREVIEW_BYTES = 512 * 1024
const PREVIEW_ROWS = 50
const PROGRESS_INTERVAL_MS = 250

interface PickedFile {
  path: string
  size: number
  /** size and time of change when the whole file was last read for its types */
  scanned?: string
}

const stateOf = (s: { size: number; mtimeMs: number }): string => `${s.size}:${s.mtimeMs}`

export class ImportService {
  private files = new Map<string, PickedFile>()
  /** import id → connection, for cancel */
  private running = new Map<string, string>()
  private scans = new Map<string, { stopped: boolean }>()

  constructor(
    private readonly connections: ConnectionService,
    private readonly onProgress: (p: ImportProgress) => void
  ) {}

  /** registers a file chosen in the open dialog */
  async register(path: string): Promise<ImportFile> {
    const info = await stat(path)
    if (!info.isFile()) throw new DatabaseError({ message: 'Choose a file, not a folder.' })
    const token = randomUUID()
    this.files.set(token, { path, size: info.size })
    return { token, fileName: basename(path), sizeBytes: info.size }
  }

  private file(token: string): PickedFile {
    const f = this.files.get(token)
    if (!f) throw new DatabaseError({ message: 'Pick the file again — this import has expired.' })
    return f
  }

  async preview(req: ImportPreviewRequest): Promise<ImportPreview> {
    const file = this.file(req.token)
    const handle = await open(file.path, 'r')
    let bytes: Buffer
    try {
      const buf = Buffer.alloc(Math.min(PREVIEW_BYTES, file.size))
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
      bytes = buf.subarray(0, bytesRead)
    } finally {
      await handle.close()
    }
    const whole = bytes.length >= file.size
    let text: string
    try {
      // stream: true tolerates a character cut at the end of the sample
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: !whole })
    } catch {
      throw new DatabaseError({ message: 'The file is not UTF-8 text. Save it as UTF-8 and try again.' })
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)

    const fileName = basename(file.path)
    const format = req.format ?? detectFormat(fileName, text)
    const detected = !req.csv
    let csv: CsvOptions = req.csv ?? { delimiter: detectDelimiter(text, fileName), header: true, emptyIsNull: true }

    let records: SourceRecord[] = []
    let warning: string | undefined
    try {
      const reader = createReader(format, csv)
      records = reader.push(text)
      if (whole) records.push(...reader.end())
    } catch (err) {
      if (!(err instanceof ImportParseError)) throw err
      warning = err.message
    }

    if (format !== 'csv') {
      const keys: string[] = []
      const seen = new Set<string>()
      const sample = records.slice(0, PREVIEW_ROWS)
      for (const r of sample) {
        for (const k of Object.keys(r.values as Record<string, unknown>)) {
          if (!seen.has(k)) {
            seen.add(k)
            keys.push(k)
          }
        }
      }
      return {
        format,
        csv,
        columns: keys,
        rows: sample.map((r) => keys.map((k) => (r.values as Record<string, string | null>)[k] ?? null)),
        truncated: !whole || records.length > PREVIEW_ROWS,
        warning
      }
    }

    const fields = records.map((r) => r.values as Array<string | null>)
    if (detected && fields.length > 0) csv = { ...csv, header: detectHeader(fields[0], fields[1]) }
    const width = Math.max(0, ...fields.map((f) => f.length))
    const columns = csv.header && fields.length > 0
      ? fields[0].map((v, i) => (v ?? '').trim() || `column ${i + 1}`)
      : Array.from({ length: width }, (_, i) => `column ${i + 1}`)
    const data = (csv.header ? fields.slice(1) : fields).slice(0, PREVIEW_ROWS)
    const ragged = data.findIndex((f) => f.length !== columns.length)
    if (!warning && ragged >= 0) {
      const rec = records[ragged + (csv.header ? 1 : 0)]
      warning = `Line ${rec.line} has ${data[ragged].length} values; the file's columns are ${columns.length}. Check the delimiter.`
    }
    return {
      format,
      csv,
      columns,
      rows: data.map((f) => columns.map((_, i) => (f[i] === null ? (csv.emptyIsNull ? null : '') : (f[i] ?? null)))),
      truncated: !whole || data.length < (csv.header ? fields.length - 1 : fields.length),
      warning
    }
  }

  /** what every value of the file allows its column to be */
  async scan(req: ImportScanRequest): Promise<FileScan> {
    const file = this.file(req.token)
    const job = { stopped: false }
    this.scans.set(req.scanId, job)
    const before = await stat(file.path).catch((err: unknown) => {
      this.scans.delete(req.scanId)
      throw err
    })
    file.size = before.size
    const scanner = new FileScanner(req.csv)
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const stream = createReadStream(file.path, { highWaterMark: 1 << 18 })
    let bytes = 0
    let shownAt = Date.now()
    const decode = (chunk: Uint8Array, more: boolean): string => {
      try {
        return decoder.decode(chunk, { stream: more })
      } catch {
        throw new DatabaseError({
          message: `The file is not UTF-8 text (bad bytes near byte ${bytes.toLocaleString()}). Save it as UTF-8 and try again.`
        })
      }
    }
    try {
      const reader = createReader(req.format, req.csv)
      const take = (records: SourceRecord[]): void => {
        for (const r of records) scanner.add(r)
      }
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        if (job.stopped) throw new DatabaseError({ message: 'Stopped reading the file.', code: 'ODG_IMPORT_CANCELLED' })
        bytes += chunk.length
        take(reader.push(decode(chunk, true)))
        if (Date.now() - shownAt >= PROGRESS_INTERVAL_MS) {
          shownAt = Date.now()
          this.onProgress({ importId: req.scanId, rows: scanner.rowCount, bytesRead: bytes, totalBytes: file.size })
        }
      }
      take(reader.push(decode(new Uint8Array(0), false)))
      take(reader.end())
      const found = scanner.result()
      file.scanned = stateOf(before)
      return found
    } catch (err) {
      if (err instanceof ImportParseError) throw new DatabaseError({ message: err.message, code: 'ODG_IMPORT_PARSE' })
      throw err
    } finally {
      stream.destroy()
      this.scans.delete(req.scanId)
    }
  }

  async run(req: ImportRequest): Promise<ImportResult> {
    const file = this.file(req.token)
    // the types, and the columns of a JSON file, come from what was read then
    if (req.create && file.scanned !== stateOf(await stat(file.path))) {
      throw new DatabaseError({ message: 'The file has changed since it was read. Choose it again.', code: 'ODG_IMPORT_CHANGED' })
    }
    const session = await this.connections.ensureSession(req.connectionId)
    this.running.set(req.importId, req.connectionId)
    try {
      return await session.importFile(
        req.importId,
        {
          filePath: file.path,
          totalBytes: file.size,
          format: req.format,
          csv: req.csv,
          schema: req.target.schema,
          table: req.target.table,
          sourceColumns: req.sourceColumns,
          mapping: req.mapping,
          create: req.create,
          match: req.match
        },
        req.mode,
        (rows, bytesRead, merging) => this.onProgress({ importId: req.importId, rows, bytesRead, totalBytes: file.size, merging })
      )
    } finally {
      this.running.delete(req.importId)
    }
  }

  async keys(connectionId: string, target: BrowseTarget): Promise<ImportKey[]> {
    return (await this.connections.ensureSession(connectionId)).importKeys(target.schema, target.table)
  }

  async cancel(importId: string): Promise<void> {
    const scan = this.scans.get(importId)
    if (scan) scan.stopped = true
    const connectionId = this.running.get(importId)
    if (!connectionId || !this.connections.isOpen(connectionId)) return
    await this.connections.getSession(connectionId).cancelImport(importId)
  }
}
