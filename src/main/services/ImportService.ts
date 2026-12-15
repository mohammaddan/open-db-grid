// File → table import: the open dialog hands out a token per picked file, so
// the renderer never sends paths; preview reads only the start of the file;
// run streams it into the table through the connection's driver.

import { randomUUID } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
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
  ImportRequest,
  ImportResult
} from '@shared/models/importData'
import { DatabaseError } from '@main/database/errors'
import type { ConnectionService } from './ConnectionService'

const PREVIEW_BYTES = 512 * 1024
const PREVIEW_ROWS = 50

export class ImportService {
  private files = new Map<string, { path: string; size: number }>()
  /** import id → connection, for cancel */
  private running = new Map<string, string>()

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

  private file(token: string): { path: string; size: number } {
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

  async run(req: ImportRequest): Promise<ImportResult> {
    const file = this.file(req.token)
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
          mapping: req.mapping
        },
        req.mode,
        (rows, bytesRead) => this.onProgress({ importId: req.importId, rows, bytesRead, totalBytes: file.size })
      )
    } finally {
      this.running.delete(req.importId)
    }
  }

  async cancel(importId: string): Promise<void> {
    const connectionId = this.running.get(importId)
    if (!connectionId || !this.connections.isOpen(connectionId)) return
    await this.connections.getSession(connectionId).cancelImport(importId)
  }
}
