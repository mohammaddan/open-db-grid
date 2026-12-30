import type { FilterCondition } from '@shared/sql/filters'
import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '@shared/ipc/channels'
import type { RendererApi, IpcEnvelope } from '@shared/ipc/contract'
import type {
  ConnectionSaveRequest,
  ConnectionTestRequest
} from '@shared/models/connection'
import type { ExecuteRequest, ExplainRequest, ExportTablesProgress, ExportTablesRequest, ExportProgress, ExportRequest } from '@shared/models/result'
import type { ExplorerChildrenRequest, BrowseTarget, BrowseOptions } from '@shared/models/explorer'
import type { SafeEditPlan, RowChanges } from '@shared/models/explorer'
import type { ApplyDesignRequest } from '@shared/design/tableDesign'
import type { AppSettings, SettingsPatch } from '@shared/models/settings'
import type { UpdateState } from '@shared/models/updates'
import type { ImportScanRequest, ImportPreviewRequest, ImportProgress, ImportRequest } from '@shared/models/importData'
import type { SavedQuery } from '@shared/models/history'

/**
 * Invokes a main-process handler and unwraps its IpcEnvelope, rejecting with
 * the full QueryErrorInfo (a plain object survives the context bridge).
 */
async function call(channel: string, ...args: unknown[]): Promise<any> {
  const res = (await ipcRenderer.invoke(channel, ...args)) as IpcEnvelope<unknown>
  if (!res.ok) throw res.error
  return res.value
}

const api: RendererApi = {
  app: {
    info: () => call(IPC.appInfo)
  },
  connections: {
    list: () => call(IPC.connectionsList),
    save: (req: ConnectionSaveRequest) => call(IPC.connectionsSave, req),
    remove: (id: string) => call(IPC.connectionsDelete, id),
    duplicate: (id: string) => call(IPC.connectionsDuplicate, id),
    test: (req: ConnectionTestRequest) => call(IPC.connectionsTest, req),
    connect: (id: string) => call(IPC.connectionsConnect, id),
    disconnect: (id: string) => call(IPC.connectionsDisconnect, id),
    listOpen: () => call(IPC.connectionsListOpen),
    touch: (id: string) => call(IPC.connectionsTouch, id),
    dbInfo: (id: string) => call(IPC.connectionsDbInfo, id)
  },
  groups: {
    list: () => call(IPC.groupsList),
    save: (g) => call(IPC.groupsSave, g),
    remove: (id: string) => call(IPC.groupsDelete, id),
    move: (groupId: string, newParentId: string | null, order: number) =>
      call(IPC.groupsMove, groupId, newParentId, order)
  },
  query: {
    execute: (req: ExecuteRequest) => call(IPC.queryExecute, req),
    executeScript: (req: ExecuteRequest) => call(IPC.queryExecuteScript, req),
    explain: (req: ExplainRequest) => call(IPC.queryExplain, req),
    page: (connectionId: string, sessionId: string, pageSize?: number, pageNumber?: number) =>
      call(IPC.queryPage, connectionId, sessionId, pageSize, pageNumber),
    cancel: (connectionId: string, sessionId: string) =>
      call(IPC.queryCancel, connectionId, sessionId),
    close: (connectionId: string, sessionId: string) =>
      call(IPC.queryClose, connectionId, sessionId),
    totalRows: (connectionId: string, sessionId: string) =>
      call(IPC.queryTotal, connectionId, sessionId),
    exportResult: (req: ExportRequest) => call(IPC.queryExport, req),
    cancelExport: (exportId: string) => call(IPC.queryExportCancel, exportId),
    onExportProgress: (callback: (p: ExportProgress) => void) => {
      const handler = (_: unknown, p: ExportProgress): void => callback(p)
      ipcRenderer.on(IPC.exportProgress, handler)
      return () => {
        ipcRenderer.removeListener(IPC.exportProgress, handler)
      }
    },
    exportTables: (req: ExportTablesRequest) => call(IPC.queryExportTables, req),
    onExportTablesProgress: (callback: (p: ExportTablesProgress) => void) => {
      const handler = (_: unknown, p: ExportTablesProgress): void => callback(p)
      ipcRenderer.on(IPC.exportTablesProgress, handler)
      return () => {
        ipcRenderer.removeListener(IPC.exportTablesProgress, handler)
      }
    },
    saveEdits: (connectionId: string, plan: SafeEditPlan, changes: RowChanges) =>
      call(IPC.querySaveEdits, connectionId, plan, changes)
  },
  explorer: {
    children: (req: ExplorerChildrenRequest) => call(IPC.explorerChildren, req),
    plan: (connectionId: string, sql: string, columns: string[]) =>
      call(IPC.explorerPlan, connectionId, sql, columns),
    browse: (
      connectionId: string,
      target: BrowseTarget,
      pageSize?: number,
      pageNumber?: number,
      filters?: FilterCondition[],
      options?: BrowseOptions
    ) => call(IPC.explorerBrowse, connectionId, target, pageSize, pageNumber, filters, options),
    structure: (connectionId: string, target: BrowseTarget) =>
      call(IPC.explorerStructure, connectionId, target),
    searchTables: (connectionId: string, query: string, loose?: boolean) =>
      call(IPC.explorerSearchTables, connectionId, query, loose),
    columns: (connectionId: string, target: { schema?: string; table: string }) => call(IPC.explorerColumns, connectionId, target),
    foreignKeys: (connectionId: string, tableOids: number[]) =>
      call(IPC.explorerForeignKeys, connectionId, tableOids)
  },
  diff: {
    snapshot: (connectionId: string, schema: string) => call(IPC.diffSnapshot, connectionId, schema)
  },
  design: {
    load: (connectionId: string, target: BrowseTarget) => call(IPC.designLoad, connectionId, target),
    apply: (req: ApplyDesignRequest) => call(IPC.designApply, req),
    cancel: (applyId: string) => call(IPC.designCancel, applyId)
  },
  txn: {
    status: (connectionId: string) => call(IPC.txnStatus, connectionId),
    begin: (connectionId: string) => call(IPC.txnBegin, connectionId),
    commit: (connectionId: string) => call(IPC.txnCommit, connectionId),
    rollback: (connectionId: string) => call(IPC.txnRollback, connectionId)
  },
  history: {
    list: (connectionId?: string) => call(IPC.historyList, connectionId),
    remove: (id: string) => call(IPC.historyDelete, id),
    clear: (connectionId?: string) => call(IPC.historyClear, connectionId)
  },
  saved: {
    list: () => call(IPC.savedList),
    save: (q: Pick<SavedQuery, 'name' | 'sql' | 'connectionId'>) =>
      call(IPC.savedSave, q),
    remove: (id: string) => call(IPC.savedDelete, id)
  },
  settings: {
    get: () => call(IPC.settingsGet),
    set: (patch: SettingsPatch) => call(IPC.settingsSet, patch)
  },
  import: {
    pickFile: () => call(IPC.importPickFile),
    preview: (req: ImportPreviewRequest) => call(IPC.importPreview, req),
    scan: (req: ImportScanRequest) => call(IPC.importScan, req),
    keys: (connectionId: string, target: BrowseTarget) => call(IPC.importKeys, connectionId, target),
    run: (req: ImportRequest) => call(IPC.importRun, req),
    cancel: (importId: string) => call(IPC.importCancel, importId),
    onProgress: (callback: (p: ImportProgress) => void) => {
      const handler = (_: unknown, p: ImportProgress): void => callback(p)
      ipcRenderer.on(IPC.importProgress, handler)
      return () => {
        ipcRenderer.removeListener(IPC.importProgress, handler)
      }
    }
  },
  updates: {
    state: () => call(IPC.updatesState),
    check: () => call(IPC.updatesCheck),
    install: () => call(IPC.updatesInstall),
    openRelease: (url: string) => call(IPC.updatesOpenRelease, url),
    onChange: (callback: (state: UpdateState) => void) => {
      const handler = (_: unknown, state: UpdateState): void => callback(state)
      ipcRenderer.on(IPC.updatesChanged, handler)
      return () => {
        ipcRenderer.removeListener(IPC.updatesChanged, handler)
      }
    }
  },
  dialog: {
    chooseExportFile: (defaultName: string) =>
      call(IPC.dialogExportFile, defaultName),
    chooseExportFolder: () => call(IPC.dialogExportFolder),
    openSqliteFile: () => call(IPC.dialogOpenSqlite),
    createSqliteFile: () => call(IPC.dialogCreateSqlite)
  },
  window: {
    minimize: () => ipcRenderer.invoke(IPC.windowMinimize),
    maximize: () => ipcRenderer.invoke(IPC.windowMaximize),
    close: () => ipcRenderer.invoke(IPC.windowClose),
    isMaximized: () => ipcRenderer.invoke(IPC.windowIsMaximized),
    onMaximizedChange: (callback: (isMaximized: boolean) => void) => {
      const handler = (_: unknown, val: boolean) => callback(val)
      ipcRenderer.on('window:maximized-change', handler)
      return () => {
        ipcRenderer.removeListener('window:maximized-change', handler)
      }
    }
  }
}

contextBridge.exposeInMainWorld('api', api)