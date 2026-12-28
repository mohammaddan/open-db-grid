// Streaming result export. Reads pages from an open cursor session and writes
// CSV / TSV / JSON to disk: never more than one page in memory, and the file
// appears only when it is complete (exportFile.ts). The clipboard is the other
// place it can go (exportClipboard.ts).

import type { QueryColumn, ExportRequest, ExportResult } from '@shared/models/result'
import { DatabaseError } from './errors'
import { openWholeFile, type WholeFile } from './exportFile'

export interface CursorPageProvider {
  /** the columns when the pages don't bring them */
  columns: QueryColumn[]
  /** `columns`: as read now, which may differ from when the result was first shown */
  fetchNextPage(maxRows: number): Promise<{ rows: Record<string, unknown>[]; hasMore: boolean; columns?: QueryColumn[] }>
}

export interface ExportHooks {
  /** Stop was pressed */
  signal?: AbortSignal
  onProgress?: (rows: number) => void
  /** where the text goes instead of a file: the clipboard */
  openFile?: (target: string) => Promise<WholeFile>
}

const PAGE_ROWS = 1000
const PROGRESS_INTERVAL_MS = 250

export const exportStopped = (): DatabaseError =>
  new DatabaseError({ message: 'Export stopped. No file was saved.', code: 'ODG_EXPORT_CANCELLED' })

export async function streamExport(
  provider: CursorPageProvider,
  request: ExportRequest,
  hooks: ExportHooks = {}
): Promise<ExportResult> {
  const startedAt = Date.now()
  const json = request.format === 'json'
  const encode = encoderFor(request)
  const checkStop = (): void => {
    if (hooks.signal?.aborted) throw exportStopped()
  }
  checkStop()
  const file = await (hooks.openFile ?? openWholeFile)(request.filePath)
  let rows = 0
  let bytes = 0
  let shownAt = 0
  const write = async (text: string): Promise<void> => {
    if (!text) return
    await file.write(text)
    bytes += Buffer.byteLength(text)
  }
  try {
    let columns: QueryColumn[] | undefined
    for (let more = true; more; ) {
      checkStop()
      const page = await provider.fetchNextPage(PAGE_ROWS)
      checkStop()
      let text = ''
      if (!columns) {
        columns = page.columns ?? provider.columns
        text = json ? '[\n' : encode.header(columns)
      }
      for (const row of page.rows) {
        text += json && rows > 0 ? ',\n' + encode.row(row, columns, false) : encode.row(row, columns, rows === 0)
        rows++
      }
      await write(text)
      more = page.hasMore
      if (Date.now() - shownAt >= PROGRESS_INTERVAL_MS) {
        shownAt = Date.now()
        hooks.onProgress?.(rows)
      }
    }
    if (json) await write('\n]\n')
    await file.finish(checkStop)
  } catch (err) {
    await file.discard()
    throw err
  }
  return { rows, bytes, durationMs: Date.now() - startedAt }
}

/** CSV and TSV are written so that the app's own import, and PostgreSQL's COPY … CSV, read them back */
export function encoderFor({ format, options }: Pick<ExportRequest, 'format' | 'options'>) {
  if (format === 'json') {
    return {
      header: (_cols: QueryColumn[]): string => '',
      row: (row: Record<string, unknown>, _cols: QueryColumn[], _first: boolean): string =>
        JSON.stringify(row, (k, v) => (k === '__rowId' ? undefined : v))
    }
  }
  const sep = format === 'csv' ? ',' : '\t'
  const nullText = options?.nullAs === 'word' ? 'NULL' : ''

  return {
    header(cols: QueryColumn[]): string {
      return cols
        .map((c, i) => (i > 0 ? sep : '') + quote(c.name, sep))
        .join('') + '\n'
    },
    row(row: Record<string, unknown>, cols: QueryColumn[], _first: boolean): string {
      const parts = cols.map((c, i) => {
        const value = row[c.name]
        if (value === null || value === undefined) return nullText
        return quote(formatValue(value), sep)
      })
      return parts.join(sep) + '\n'
    }
  }
}

/** empty text is "", since an empty cell means NULL; the text NULL is quoted, to differ from the word */
function quote(value: string, sep: string): string {
  return value === '' || value === 'NULL' || value.includes(sep) || /["\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

function formatValue(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}
