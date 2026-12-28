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

/** a primary or unique key that says which row of the table a row of the file is */
export interface ImportKey {
  name: string
  columns: string[]
  primary: boolean
  /** SQLite: how the key compares each column */
  collations?: string[]
}

/** with mode "append": rows whose key is in the table already */
export interface ImportMatch {
  key: string[]
  existing: 'update' | 'skip'
  /** a NULL in the file leaves the old value */
  keepWhenNull: boolean
}

export interface ImportMerged {
  added: number
  updated: number
  /** in the table already with the same values */
  unchanged: number
  /** in the table already and left alone, as asked */
  skipped: number
}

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
  /** update or skip the rows that exist, instead of failing on them */
  match?: ImportMatch
  /** make the target first; it goes again when the import fails or is stopped */
  create?: NewTable
}

export interface ImportProgress {
  importId: string
  rows: number
  bytesRead: number
  totalBytes: number
  /** the file is read and its rows go into the table: 0–100 */
  merging?: number
}

export interface ImportResult {
  rows: number
  durationMs: number
  /** what happened to the file's rows when they were matched with the table's */
  merged?: ImportMerged
  /** rows removed first in "replace" mode */
  deletedRows?: number
  /** sequences moved up past imported ids */
  sequencesAdjusted: string[]
  /** values that were stored, but not as the column's type says (SQLite) */
  warnings?: string[]
  /** ran inside the user's open transaction (not committed yet) */
  inTransaction: boolean
}
