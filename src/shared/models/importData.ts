// Data import (file → table) shared between main and renderer.

import type { CsvOptions, ImportFormat } from '@shared/import/parse'
import type { FileScan, NewTable } from '@shared/import/newTable'
import type { BrowseTarget } from './explorer'

export type { CsvOptions, ImportFormat, FileScan, NewTable }

/** a file the user picked; main keeps the path, the renderer only holds the token */
export interface ImportFile {
  token: string
  fileName: string
  sizeBytes: number
}

export interface ImportPreviewRequest {
  token: string
  /** omit to detect format and CSV options */
  format?: ImportFormat
  csv?: CsvOptions
}

export interface ImportPreview {
  format: ImportFormat
  csv: CsvOptions
  /** header names (CSV with header, JSON keys) or "column 1"… */
  columns: string[]
  /** first rows, aligned with columns; null = NULL */
  rows: Array<Array<string | null>>
  /** the preview did not reach the end of the file */
  truncated: boolean
  /** problem found while reading the preview (shown, import still allowed to try) */
  warning?: string
}

/** reads the whole file to find out what its columns hold; progress and Stop use scanId like an import's */
export interface ImportScanRequest {
  scanId: string
  token: string
  format: ImportFormat
  csv: CsvOptions
}

export type ImportMode = 'append' | 'replace'

export interface ImportRequest {
  /** caller-chosen id: progress events and cancel refer to it */
  importId: string
  connectionId: string
  token: string
  format: ImportFormat
  csv: CsvOptions
  target: BrowseTarget
  /** the preview's columns, in file order */
  sourceColumns: string[]
  /** per source column: table column to fill, or null to skip */
  mapping: Array<string | null>
  mode: ImportMode
  /** make the target first; it goes again when the import fails or is stopped */
  create?: NewTable
}

export interface ImportProgress {
  importId: string
  rows: number
  bytesRead: number
  totalBytes: number
}

export interface ImportResult {
  rows: number
  durationMs: number
  /** rows removed first in "replace" mode */
  deletedRows?: number
  /** sequences moved up past imported ids */
  sequencesAdjusted: string[]
  /** values that were stored, but not as the column's type says (SQLite) */
  warnings?: string[]
  /** ran inside the user's open transaction (not committed yet) */
  inTransaction: boolean
}
