// Many tables, one file each, all read at the same moment. The driver opens
// the snapshot and hands out one table after the other (readTables); names,
// files, progress and what happened to each table are the same for every engine.

import { lstat, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { exportFileNames } from '@shared/export/fileNames'
import type { ExportTablesProgress, ExportTablesRequest, ExportTablesResult } from '@shared/models/result'
import { DatabaseError, toQueryErrorInfo } from './errors'
import { streamExport, type CursorPageProvider } from './postgresExport'

export interface TableReadRequest {
  schema: string
  tables: string[]
  /** values as the server's text (CSV, TSV) instead of parsed (JSON) */
  text: boolean
  signal?: AbortSignal
}

export interface TableReader {
  /** tables whose storage engine has no snapshots: read as they are when their turn comes */
  loose: string[]
  /** the connection can't read any more tables */
  readonly broken: boolean
  /** one table, in the same order as the export of its tab; an error leaves the others readable */
  read<T>(table: string, use: (pages: CursorPageProvider) => Promise<T>): Promise<T>
}

export type ReadTables = (req: TableReadRequest, use: (reader: TableReader) => Promise<void>) => Promise<void>

export const refusedInOpenTransaction = (): DatabaseError =>
  new DatabaseError({
    message: 'A transaction is open on this connection. Commit it or roll it back first, then export the tables.',
    code: 'ODG_EXPORT_TXN'
  })

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return false
      throw new DatabaseError({ message: `Could not look into the folder: ${err.message}`, code: 'ODG_EXPORT_FILE' })
    }
  )

async function filesInTheWay(folder: string, files: string[]): Promise<string[]> {
  const dir = await stat(folder).catch(() => null)
  if (!dir?.isDirectory()) throw new DatabaseError({ message: "That folder doesn't exist. Choose another one.", code: 'ODG_EXPORT_FILE' })
  const there: string[] = []
  for (const file of files) {
    const path = join(folder, file)
    if (!(await exists(path))) continue
    const s = await stat(path).catch(() => null)
    if (s && !s.isFile()) {
      throw new DatabaseError({
        message: `${file} can't be written: ${s.isDirectory() ? 'there is a folder with that name' : 'that name is not an ordinary file'}. Choose another folder.`,
        code: 'ODG_EXPORT_FILE'
      })
    }
    there.push(file)
  }
  return there
}

export async function exportTables(
  readTables: ReadTables,
  req: ExportTablesRequest,
  hooks: { signal?: AbortSignal; onProgress?: (p: Omit<ExportTablesProgress, 'exportId'>) => void } = {}
): Promise<ExportTablesResult> {
  const startedAt = Date.now()
  const tables = [...new Set(req.tables)]
  const files = exportFileNames(tables, req.format)
  const result: ExportTablesResult = { conflicts: [], saved: [], failed: [], notRun: [], notSameMoment: [], stopped: false, durationMs: 0 }
  const there = await filesInTheWay(req.folder, files)
  const agreed = new Set(req.replace ?? [])
  result.conflicts = there.filter((f) => !agreed.has(f))
  // nothing is written before the user agreed to every file that goes
  if (result.conflicts.length) return result
  const replacing = new Set(there)

  let next = 0
  const stopped = (): boolean => Boolean(hooks.signal?.aborted)
  try {
    await readTables({ schema: req.schema, tables, text: req.format !== 'json', signal: hooks.signal }, async (reader) => {
      result.notSameMoment = tables.filter((t) => reader.loose.includes(t))
      for (; next < tables.length && !stopped(); next++) {
        const table = tables[next]
        const file = files[next]
        const path = join(req.folder, file)
        hooks.onProgress?.({ table, rows: 0, state: 'reading' })
        try {
          const res = await reader.read(table, async (pages) => {
            if (!replacing.has(file) && (await exists(path))) {
              throw new DatabaseError({ message: `A file named ${file} appeared in the folder meanwhile. It was left alone.` })
            }
            return streamExport(
              pages,
              { connectionId: req.connectionId, sessionId: '', format: req.format, filePath: path, options: req.options },
              { signal: hooks.signal, onProgress: (rows) => hooks.onProgress?.({ table, rows, state: 'reading' }) }
            )
          })
          result.saved.push({ table, file, rows: res.rows, bytes: res.bytes })
          hooks.onProgress?.({ table, rows: res.rows, state: 'saved' })
        } catch (err) {
          if (stopped()) return
          const info = toQueryErrorInfo(err)
          const message = info.message.replace(/ No file was saved\.$/, '')
          result.failed.push({ table, message })
          hooks.onProgress?.({ table, rows: 0, state: 'failed' })
          // a full disk or a lost connection fails every table after this one too
          if (info.code === 'ODG_EXPORT_FILE' || reader.broken) {
            result.reason = message
            next++
            return
          }
        }
      }
    })
  } catch (err) {
    // before the first table: nothing happened, say why. Later: keep what is known
    if (!stopped()) {
      if (!result.saved.length && !result.failed.length) throw err
      if (next < tables.length) result.reason ??= toQueryErrorInfo(err).message
    }
  }
  result.notRun = tables.slice(next)
  result.stopped = stopped() && result.notRun.length > 0
  result.durationMs = Date.now() - startedAt
  return result
}
