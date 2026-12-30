// DatabaseDriver abstraction.
//
// UI and application services depend ONLY on these interfaces. A new engine
// (MySQL, SQLite, MSSQL, …) implements `DriverFactory` + `DriverSession`
// without touching the renderer or the query/explorer services.
//
// Driver sessions own a real connection (pool) to the target database. Query
// cursor sessions are long-lived resource handles created by execute() that
// must be closed by the consumer (the query service handles TTL + cleanup).

import type { FilterCondition } from '@shared/sql/filters'
import type { DbConnection, ConnectionTestResult, OpenConnectionInfo, DatabaseEngine } from '@shared/models/connection'
import type {
  ExecuteResult,
  QueryPage,
  QueryErrorInfo,
  CancelResult,
  ExplainResult,
  ExportRequest,
  ExportResult,
  RelationForeignKey
} from '@shared/models/result'
import type {
  BrowseOptions,
  ExplorerNode,
  ExploreSource,
  SafeEditPlan,
  RowChanges,
  SaveEditsResult,
  TableColumnMeta,
  TableStructureInfo,
  TableSearchResult,
  BrowseTarget
} from '@shared/models/explorer'
import type { TransactionStatus } from '@shared/models/transactions'

export interface DriverConnectOptions {
  connection: DbConnection
  /** resolves the saved password for the connection (never returned to renderer) */
  secretProvider: () => Promise<string | null>
}

export interface DriverSession {
  readonly connectionId: string
  readonly engine: DatabaseEngine
  readonly readOnly: boolean
  readonly production: boolean

  /** connectivity + server info probe */
  probe(): Promise<{ ok: boolean; serverVersion?: string; latencyMs?: number; error?: QueryErrorInfo }>

  /**
   * Executes a single statement.
   * - SELECT → opens a long-lived cursor session and returns the first page.
   * - DML/DDL/utility → runs on a pooled client and returns row counts.
   * Read-only connections reject modifying statements BEFORE execution and the
   * engine additionally enforces `default_transaction_read_only`.
   */
  execute(sql: string, opts?: { pageSize?: number; sessionKey?: string }): Promise<ExecuteResult>

  /**
   * Runs a script as one transaction on a connection of its own (a savepoint
   * inside the user's open transaction). A failure undoes the script; with
   * blocks, only the failed block, and the transaction stays open for the
   * user to commit or roll back. `record` sees each statement's outcome.
   */
  executeScriptTransaction(
    statements: string[],
    opts: {
      pageSize?: number
      sessionKey?: string
      blocks?: number[]
      record?: (sql: string, result?: ExecuteResult, error?: QueryErrorInfo) => Promise<void>
    }
  ): Promise<ExecuteResult>

  /** Fetches a page from an open cursor session. */
  fetchPage(sessionId: string, pageSize?: number, pageNumber?: number): Promise<QueryPage>

  /** Cancels an in-flight execution (driver-specific: CancelRequest for PostgreSQL). */
  cancel(sessionId: string): Promise<CancelResult>

  /** Releases a cursor session and its dedicated connection. */
  closeSession(sessionId: string): Promise<void>

  /**
   * Total rows of a result whose first page came back before it was counted.
   * Resolves when the background count ends; undefined if it timed out.
   */
  totalRows(sessionId: string): Promise<number | undefined>

  /** Streams a CSV/JSON file into a table with COPY, all or nothing. */
  importFile(
    importId: string,
    input: import('./postgresImport').CopyFileInput,
    mode: 'append' | 'replace',
    onProgress: (rows: number, bytesRead: number, merging?: number) => void
  ): Promise<import('@shared/models/importData').ImportResult>

  /** The keys an import can match existing rows by, the primary key first. */
  importKeys(schema: string, table: string): Promise<import('@shared/models/importData').ImportKey[]>

  /** Stops a running import (the table is left unchanged). */
  cancelImport(importId: string): Promise<void>

  /** Table designer: the table as an editable model; null when it does not exist. */
  tableDesign(schema: string, table: string): Promise<import('@shared/design/tableDesign').LoadedTableDesign | null>
  /** Runs a reviewed table-designer plan, all or nothing. */
  applyTableDesign(
    req: import('@shared/design/tableDesign').ApplyDesignRequest
  ): Promise<import('@shared/design/tableDesign').ApplyDesignResult>
  cancelTableDesign(applyId: string): Promise<void>
  /** Schema diff: everything it compares in one schema, as committed. */
  schemaSnapshot(schema: string): Promise<import('@shared/diff/snapshot').SchemaSnapshot>

  /** Runs EXPLAIN (optionally ANALYZE) and returns the plan text lines. */
  explain(sql: string, analyze: boolean): Promise<ExplainResult>

  /** Streams a cursor session to a file (no full materialization). */
  exportResult(req: ExportRequest, hooks?: import('./postgresExport').ExportHooks): Promise<ExportResult>

  /** Reads several tables as of one moment, outside the user's transaction (refused while one is open). */
  readTables: import('./exportTables').ReadTables

  /** Persists pending result-grid edits as parameterized UPDATEs. */
  saveEdits(plan: SafeEditPlan, changes: RowChanges): Promise<SaveEditsResult>

  // metadata (lazy-loaded and cached inside the driver)
  explore(source: ExploreSource, forceRefresh?: boolean): Promise<ExplorerNode[]>
  tableColumns(schema: string, table: string): Promise<TableColumnMeta[]>
  /** The columns of a table named in a query: without a schema, the one the session would read. Empty when there is none. */
  columnsInQuery(schema: string | undefined, table: string): Promise<TableColumnMeta[]>
  tableStructure(schema: string, table: string): Promise<TableStructureInfo>
  /** `loose`: the letters in their order are enough, so walletshipm finds walletorder_shipment; closer matches first */
  searchTables(query: string, loose?: boolean): Promise<TableSearchResult[]>
  /** outgoing foreign keys of the given tables, for linking query results */
  foreignKeysForTables(tableOids: number[]): Promise<RelationForeignKey[]>
  planForSelect(sql: string, resultColumnNames: string[]): Promise<SafeEditPlan>
  browse(
    target: BrowseTarget,
    pageSize?: number,
    pageNumber?: number,
    filters?: FilterCondition[],
    options?: BrowseOptions
  ): Promise<ExecuteResult>

  // transactions
  txnStatus(): Promise<TransactionStatus>
  begin(): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>

  /** closes pool + tunnel; also invalidates all cursor sessions */
  dispose(): Promise<void>
}

export interface DriverFactory {
  readonly engine: DatabaseEngine
  test(options: DriverConnectOptions): Promise<ConnectionTestResult>
  connect(options: DriverConnectOptions): Promise<DriverSession>
}

export interface DatabaseDriverRegistry {
  forEngine(engine: DatabaseEngine): DriverFactory
}