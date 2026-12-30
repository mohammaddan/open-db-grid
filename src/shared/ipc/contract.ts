import type { FilterCondition } from '../sql/filters'
import type { IpcChannel } from './channels'
import type { DbConnection, ConnectionGroup, ConnectionSaveRequest, ConnectionTestRequest, ConnectionTestResult, OpenConnectionInfo } from '../models/connection'
import type { AppSettings, SettingsPatch } from '../models/settings'
import type { UpdateState } from '../models/updates'
import type { ImportKey, FileScan, ImportScanRequest, ImportFile, ImportPreview, ImportPreviewRequest, ImportProgress, ImportRequest, ImportResult } from '../models/importData'
import type { ExecuteRequest, ExecuteResult, ExplainRequest, ExplainResult, QueryPage, QueryErrorInfo, CancelResult, ExportRequest, ExportResult, ExportProgress, ExportTablesProgress, ExportTablesRequest, ExportTablesResult, RelationForeignKey } from '../models/result'
import type {
  ExplorerNode,
  ExplorerChildrenRequest,
  BrowseTarget,
  BrowseOptions,
  SafeEditPlan,
  RowChanges,
  SaveEditsResult,
  TableStructureInfo,
  TableSearchResult,
  TableColumnMeta
} from '../models/explorer'
import type { TransactionStatus, BeginTransactionResult } from '../models/transactions'
import type { SchemaSnapshot } from '../diff/snapshot'
import type { ApplyDesignRequest, ApplyDesignResult, LoadedTableDesign } from '../design/tableDesign'
import type { HistoryEntry, SavedQuery } from '../models/history'

export { IPC } from './channels'

/** What every main-process handler resolves with (unwrapped by the preload). */
export type IpcEnvelope<T> = { ok: true; value: T } | { ok: false; error: QueryErrorInfo }
export type { IpcChannel } from './channels'
export type {
  DbConnection,
  ConnectionGroup,
  ConnectionSaveRequest,
  ConnectionTestRequest,
  ConnectionTestResult,
  OpenConnectionInfo,
  AppSettings,
  ExecuteRequest,
  ExecuteResult,
  ExplainRequest,
  ExplainResult,
  QueryPage,
  QueryErrorInfo,
  CancelResult,
  ExportRequest,
  ExportResult,
  ExplorerNode,
  ExplorerChildrenRequest,
  BrowseTarget,
  SafeEditPlan,
  RowChanges,
  SaveEditsResult,
  TableStructureInfo,
  TableSearchResult,
  TransactionStatus,
  BeginTransactionResult,
  HistoryEntry,
  SavedQuery
}

/** Typed surface exposed on window.api by the preload script. */
export interface RendererApi {
  app: {
    info: () => Promise<{ version: string; platform: string; electron: string; savesPasswords: boolean }>
  }
  connections: {
    list: () => Promise<DbConnection[]>
    save: (req: ConnectionSaveRequest) => Promise<DbConnection>
    remove: (id: string) => Promise<void>
    duplicate: (id: string) => Promise<DbConnection>
    test: (req: ConnectionTestRequest) => Promise<ConnectionTestResult>
    connect: (id: string) => Promise<OpenConnectionInfo>
    disconnect: (id: string) => Promise<void>
    listOpen: () => Promise<OpenConnectionInfo[]>
    touch: (id: string) => Promise<void>
    dbInfo: (id: string) => Promise<{ serverVersion?: string; database: string }>
  }
  groups: {
    list: () => Promise<ConnectionGroup[]>
    save: (g: ConnectionGroup) => Promise<ConnectionGroup>
    remove: (id: string) => Promise<void>
    move: (groupId: string, newParentId: string | null, order: number) => Promise<void>
  }
  query: {
    execute: (req: ExecuteRequest) => Promise<ExecuteResult>
    executeScript: (req: ExecuteRequest) => Promise<ExecuteResult>
    explain: (req: ExplainRequest) => Promise<ExplainResult>
    page: (connectionId: string, sessionId: string, pageSize?: number, pageNumber?: number) => Promise<QueryPage>
    cancel: (connectionId: string, sessionId: string) => Promise<CancelResult>
    close: (connectionId: string, sessionId: string) => Promise<void>
    /** waits for the background count of a result (undefined when it timed out) */
    totalRows: (connectionId: string, sessionId: string) => Promise<number | undefined>
    exportResult: (req: ExportRequest) => Promise<ExportResult>
    cancelExport: (exportId: string) => Promise<void>
    onExportProgress: (callback: (p: ExportProgress) => void) => () => void
    /** a file per table; stopped with cancelExport */
    exportTables: (req: ExportTablesRequest) => Promise<ExportTablesResult>
    onExportTablesProgress: (callback: (p: ExportTablesProgress) => void) => () => void
    saveEdits: (
      connectionId: string,
      plan: SafeEditPlan,
      changes: RowChanges
    ) => Promise<SaveEditsResult>
  }
  explorer: {
    children: (req: ExplorerChildrenRequest) => Promise<ExplorerNode[]>
    plan: (connectionId: string, sql: string, resultColumnNames: string[]) => Promise<SafeEditPlan>
    browse: (
      connectionId: string,
      target: BrowseTarget,
      pageSize?: number,
      pageNumber?: number,
      filters?: FilterCondition[],
      options?: BrowseOptions
    ) => Promise<ExecuteResult>
    structure: (connectionId: string, target: BrowseTarget) => Promise<TableStructureInfo>
    /** loose: the letters in their order are enough */
    searchTables: (connectionId: string, query: string, loose?: boolean) => Promise<TableSearchResult[]>
    /** columns of a table as a query would find it; empty when there is none (editor suggestions) */
    columns: (connectionId: string, target: { schema?: string; table: string }) => Promise<TableColumnMeta[]>
    foreignKeys: (connectionId: string, tableOids: number[]) => Promise<RelationForeignKey[]>
  }
  diff: {
    /** everything the schema diff compares, as committed */
    snapshot: (connectionId: string, schema: string) => Promise<SchemaSnapshot>
  }
  design: {
    /** null when the table does not exist */
    load: (connectionId: string, target: BrowseTarget) => Promise<LoadedTableDesign | null>
    apply: (req: ApplyDesignRequest) => Promise<ApplyDesignResult>
    cancel: (applyId: string) => Promise<void>
  }
  txn: {
    status: (connectionId: string) => Promise<TransactionStatus>
    begin: (connectionId: string) => Promise<BeginTransactionResult>
    commit: (connectionId: string) => Promise<BeginTransactionResult>
    rollback: (connectionId: string) => Promise<BeginTransactionResult>
  }
  history: {
    list: (connectionId?: string) => Promise<HistoryEntry[]>
    remove: (id: string) => Promise<void>
    clear: (connectionId?: string) => Promise<void>
  }
  saved: {
    list: () => Promise<SavedQuery[]>
    save: (q: Pick<SavedQuery, 'name' | 'sql' | 'connectionId'>) => Promise<SavedQuery>
    remove: (id: string) => Promise<void>
  }
  settings: {
    get: () => Promise<AppSettings>
    set: (patch: SettingsPatch) => Promise<AppSettings>
  }
  import: {
    /** open dialog; null when cancelled */
    pickFile: () => Promise<ImportFile | null>
    preview: (req: ImportPreviewRequest) => Promise<ImportPreview>
    /** the whole file; stopped with cancel(scanId) */
    scan: (req: ImportScanRequest) => Promise<FileScan>
    /** the keys existing rows can be matched by */
    keys: (connectionId: string, target: BrowseTarget) => Promise<ImportKey[]>
    run: (req: ImportRequest) => Promise<ImportResult>
    cancel: (importId: string) => Promise<void>
    onProgress: (callback: (p: ImportProgress) => void) => () => void
  }
  updates: {
    state: () => Promise<UpdateState>
    /** manual check: runs even when automatic checks are off */
    check: () => Promise<UpdateState>
    /** AppImage: saves app data, installs the downloaded update and restarts */
    install: () => Promise<{ ok: boolean; error?: string }>
    /** opens a release page of this app's repository in the browser */
    openRelease: (url: string) => Promise<void>
    onChange: (callback: (state: UpdateState) => void) => () => void
  }
  dialog: {
    /** opens a save dialog; returns chosen path or null */
    chooseExportFile: (defaultName: string) => Promise<string | null>
    /** the folder for an export of several tables; null when cancelled */
    chooseExportFolder: () => Promise<string | null>
    /** picks an existing SQLite file; null when cancelled */
    openSqliteFile: () => Promise<string | null>
    /** creates an empty SQLite file where the user says; never replaces one */
    createSqliteFile: () => Promise<string | null>
  }
  window: {
    minimize: () => Promise<void>
    maximize: () => Promise<boolean>
    close: () => Promise<void>
    isMaximized: () => Promise<boolean>
    onMaximizedChange: (callback: (isMaximized: boolean) => void) => () => void
  }
}

export function toError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}