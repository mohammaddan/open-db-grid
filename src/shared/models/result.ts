// Query execution + result models. A SELECT result is paged: the first page
// comes back with the initial execute, subsequent pages via fetchPage.

export type ResultKind = 'SELECT' | 'DML' | 'DDL' | 'UTILITY' | 'EXPLAIN' | 'UNKNOWN'

import type { BrowseSort, OrderValues } from '../sql/keyset'

export interface QueryColumn {
  name: string
  /** Postgres format_type() display (e.g. `character varying(255)`). */
  dataType: string
  nullable: boolean
  /** pg_attribute.atttypid — allows renderer type-aware editing. */
  typeOid?: number
  /** OID of the table this column comes from (0/undefined for expressions) */
  tableOid?: number
  /** attnum of the source column in that table */
  columnAttnum?: number
}

export interface ResultRow {
  /** stable id used by the grid and the pending-edit model */
  __rowId: number
  [key: string]: unknown
}

export interface QueryPage {
  columns: QueryColumn[]
  rows: ResultRow[]
  hasMore: boolean
  /** total rows fetched so far */
  fetched: number
  /** total number of rows matching the query, if determined */
  totalRows?: number
  /** totalRows is the planner's estimate, not an exact count */
  totalRowsEstimated?: boolean
}

export interface ExecuteRequest {
  connectionId: string
  sql: string
  /** cap for the initial page size */
  pageSize?: number
  /**
   * Caller-chosen id for this execution attempt, so a hung FIRST page can be
   * cancelled (the driver reuses it as the cursor session / run key).
   */
  sessionKey?: string
  /**
   * Scripts: the already-split statements, run in order. Sent as an array so
   * the main process never re-splits joined text (a trailing line comment
   * would swallow the joining semicolon).
   */
  statements?: string[]
  /** scripts: run all statements as one transaction (a savepoint inside an open one) */
  transaction?: boolean
  /** with `transaction`: indexes of the statements that start a block (see blockStarts) */
  blocks?: number[]
}

/** what a script run as one transaction left behind */
export interface ScriptTransactionOutcome {
  /** own: BEGIN … COMMIT; savepoint: inside the user's open transaction */
  scope: 'own' | 'savepoint'
  /**
   * partial: a block failed and was undone; the ones before it are kept, not committed.
   * ended: the transaction ended before the script did, and changes may be saved.
   * all-undone: the server undid the user's whole open transaction, not only the script.
   */
  state: 'committed' | 'rolled-back' | 'partial' | 'ended' | 'all-undone'
  blocks?: number
  /** blocks that finished before the failure */
  blocksDone?: number
  /** what the server could not undo (MySQL: changes to MyISAM tables) */
  notUndone?: string
}

export interface ExplainRequest {
  connectionId: string
  sql: string
  analyze: boolean
}

/** A foreign key of the browsed table, resolved to the table it references. */
export interface ForeignKeyRef {
  name: string
  /** referencing columns in this table, in key order */
  columns: string[]
  refSchema: string
  refTable: string
  /** referenced columns, aligned with `columns` */
  refColumns: string[]
}

/** A foreign key of some table, keyed by that table's OID and column attnums;
 *  used to link query-result columns back to referenced tables. */
export interface RelationForeignKey extends ForeignKeyRef {
  tableOid: number
  /** attnums of `columns`, aligned */
  columnAttnums: number[]
}

export interface ExecuteResult {
  kind: ResultKind
  sql: string
  durationMs: number
  /** SELECT results */
  sessionId?: string
  columns?: QueryColumn[]
  page?: QueryPage
  /** DML */
  rowsAffected?: number
  /** Total number of rows matching the query, if determined */
  totalRows?: number
  /** totalRows is the planner's estimate, not an exact count */
  totalRowsEstimated?: boolean
  /** DDL / utility informational result */
  message?: string
  /** scripts: 0-based index of the statement whose rows are shown */
  resultStatementIndex?: number
  /** returned by script execution: results of each statement */
  statements?: ScriptStatementResult
  warning?: string
  /** scripts run as one transaction */
  transaction?: ScriptTransactionOutcome
  /** EXPLAIN from the Explain actions: the JSON plan behind the text rows */
  planJson?: string
  /** table browse only: outgoing foreign keys of the browsed table */
  foreignKeys?: ForeignKeyRef[]
  /** table browse only: how the page was ordered and found */
  paging?: BrowsePaging
}

export interface ScriptStatementResult {
  index: number
  sql: string
  durationMs: number
  rowsAffected?: number
  hasResult: boolean
  error?: QueryErrorInfo
}

/** Rows affected + duration, returned for DML */
export interface DmlResult {
  rowsAffected: number
  durationMs: number
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export interface QueryErrorInfo {
  /** human-readable primary message */
  message: string
  severity?: string
  /** PostgreSQL SQLSTATE, e.g. 42501, 23505, 57014 */
  sqlState?: string
  /** 1-based character position in the statement, if PG provided one */
  position?: number
  detail?: string
  hint?: string
  context?: string
  /** node-postgres fallback errors (timeouts etc.) carry a code */
  code?: string
  /** scripts: 0-based index of the statement that failed */
  statementIndex?: number
  /** scripts run as one transaction: what happened to the rest */
  transaction?: ScriptTransactionOutcome
}

// ---------------------------------------------------------------------------
// Cancellation
// ---------------------------------------------------------------------------

export interface CancelResult {
  canceled: boolean
  message?: string
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/** how CSV and TSV exports write NULL */
export type ExportNull = 'empty' | 'word'

export type ExportFormat = 'csv' | 'tsv' | 'json'

export interface ExportRequest {
  connectionId: string
  sessionId: string
  format: ExportFormat
  /** not used for the clipboard */
  filePath: string
  /** a file (default), or the clipboard */
  to?: 'file' | 'clipboard'
  /** caller-chosen id: progress events and Stop refer to it */
  exportId?: string
  /** a table tab's result: the page it shows (default), or every row with its filters and sort */
  scope?: 'page' | 'all'
  /** null = all rows decoded from streamed pages */
  options?: {
    includeHeader?: boolean
    /** CSV and TSV: an empty cell (default) or the word NULL */
    nullAs?: ExportNull
  }
}

export interface ExportResult {
  rows: number
  bytes: number
  durationMs: number
  /** read in the user's open transaction: uncommitted changes are in the file */
  inTransaction?: boolean
  /** rows of the result that are not in the file (too many to hold in a transaction) */
  missingRows?: number
}

export interface ExportProgress {
  exportId: string
  rows: number
}

/** several tables of one schema, a file each, all as of the same moment */
export interface ExportTablesRequest {
  exportId: string
  connectionId: string
  schema: string
  tables: string[]
  format: ExportFormat
  folder: string
  /** files the user agreed to replace; any other one in the way is reported, and nothing is written */
  replace?: string[]
  options?: ExportRequest['options']
}

export interface ExportTablesProgress {
  exportId: string
  table: string
  rows: number
  state: 'reading' | 'saved' | 'failed'
}

export interface ExportTablesResult {
  /** not empty: nothing was exported, these files are there already */
  conflicts: string[]
  saved: Array<{ table: string; file: string; rows: number; bytes: number }>
  failed: Array<{ table: string; message: string }>
  /** Stop, or the reason below, came before their turn (or in the middle of it) */
  notRun: string[]
  stopped: boolean
  /** why the rest was not tried */
  reason?: string
  /** tables whose storage engine has no snapshots, so they may be newer than the others */
  notSameMoment: string[]
  durationMs: number
}

export interface ExplainResult {
  /** the plan as text lines */
  rows: string[]
  /** EXPLAIN (FORMAT JSON) output the text was made from */
  json?: string
  analyzed?: boolean
  durationMs: number
}
/** how a table tab's page was ordered and found */
export interface BrowsePaging {
  /** the key the order ends with; empty when the table has none (pages use OFFSET) */
  key: string[]
  sort?: BrowseSort
  /** start, right after / before a known page, OFFSET, or read back from the end */
  how: 'start' | 'after' | 'before' | 'offset' | 'end'
  /** order values of the page's first and last rows */
  first?: OrderValues
  last?: OrderValues
}
