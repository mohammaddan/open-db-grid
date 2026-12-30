// Registers all IPC handlers. Each handler validates its payload against the
// shared contract types, calls the appropriate service, and never leaks secrets.

import type { FilterCondition } from '@shared/sql/filters'
import { app, ipcMain, dialog, BrowserWindow, shell } from 'electron'
import { IPC } from '@shared/ipc/channels'
import type { ConnectionSaveRequest, ConnectionTestRequest } from '@shared/models/connection'
import type { ExecuteRequest, ExplainRequest, ExportTablesRequest,
  ExportRequest } from '@shared/models/result'
import type { ExplorerChildrenRequest, BrowseOptions } from '@shared/models/explorer'
import type { ConnectionService } from './services/ConnectionService'
import type { QueryService } from './services/QueryService'
import type { ExplorerService } from './services/ExplorerService'
import type { TransactionService } from './services/TransactionService'
import type { HistoryService, SavedQueriesService } from './services/HistoryService'
import type { SettingsService } from './services/SettingsService'
import type { UpdateService } from './services/UpdateService'
import type { ImportService } from './services/ImportService'
import type { BrowseTarget } from '@shared/models/explorer'
import type { ImportScanRequest, ImportPreviewRequest, ImportRequest } from '@shared/models/importData'
import { isReleaseUrl } from '@shared/models/updates'
import { toQueryErrorInfo } from './database/errors'
import { createSqliteFile } from './services/sqliteFiles'
import type { IpcEnvelope } from '@shared/ipc/contract'
import type { AppSettings, SettingsPatch } from '@shared/models/settings'
import type { HistoryEntry, SavedQuery } from '@shared/models/history'
import type { SafeEditPlan, RowChanges } from '@shared/models/explorer'
import type { ApplyDesignRequest } from '@shared/design/tableDesign'
import type { ConnectionGroup } from '@shared/models/connection'

export interface AppServices {
  connections: ConnectionService
  queries: QueryService
  explorer: ExplorerService
  transactions: TransactionService
  history: HistoryService
  saved: SavedQueriesService
  settings: SettingsService
  updates: UpdateService
  imports: ImportService
}

export function registerIpc(services: AppServices): void {
  const { connections, queries, explorer, transactions, history, saved, settings, updates, imports } = services

  const handle = <TArgs extends unknown[], TResult>(
    channel: string,
    fn: (...args: TArgs) => Promise<TResult>
  ): void => {
    // Errors travel as data: Electron only forwards a rejected handler's
    // message, which would drop sqlState/position/hint/statementIndex.
    // The preload unwraps this envelope and rejects with the full info.
    ipcMain.handle(channel, async (_event, ...args: TArgs): Promise<IpcEnvelope<TResult>> => {
      try {
        return { ok: true, value: await fn(...args) }
      } catch (err) {
        return { ok: false, error: toQueryErrorInfo(err) }
      }
    })
  }

  // -- app -----------------------------------------------------------------
  handle(IPC.appInfo, async () => ({
    version: app.getVersion(),
    platform: process.platform,
    electron: process.versions.electron ?? '',
    savesPasswords: connections.savesPasswords
  }))

  // -- import ---------------------------------------------------------------
  handle(IPC.importPickFile, async () => {
    const res = await dialog.showOpenDialog({
      title: 'Import data',
      properties: ['openFile'],
      filters: [
        { name: 'Data files', extensions: ['csv', 'tsv', 'txt', 'json', 'jsonl', 'ndjson'] },
        { name: 'All files', extensions: ['*'] }
      ]
    })
    if (res.canceled || res.filePaths.length === 0) return null
    return imports.register(res.filePaths[0])
  })
  handle(IPC.importPreview, async (req: ImportPreviewRequest) => imports.preview(req))
  handle(IPC.importScan, async (req: ImportScanRequest) => imports.scan(req))
  handle(IPC.importKeys, async (connectionId: string, target: BrowseTarget) => imports.keys(connectionId, target))
  handle(IPC.importRun, async (req: ImportRequest) => imports.run(req))
  handle(IPC.importCancel, async (importId: string) => imports.cancel(importId))

  // -- updates ---------------------------------------------------------------
  handle(IPC.updatesState, async () => updates.getState())
  handle(IPC.updatesCheck, async () => updates.check(true))
  handle(IPC.updatesInstall, async () => updates.install())
  handle(IPC.updatesOpenRelease, async (url: string) => {
    // the renderer may only open this app's own release pages
    if (typeof url !== 'string' || !isReleaseUrl(url)) throw new Error('Not a release page of this app.')
    await shell.openExternal(url)
  })

  // -- connections ----------------------------------------------------------
  handle(IPC.connectionsList, async () => connections.list())
  handle(IPC.connectionsSave, async (req: ConnectionSaveRequest) => connections.save(req))
  handle(IPC.connectionsDelete, async (id: string) => connections.remove(id))
  handle(IPC.connectionsDuplicate, async (id: string) => connections.duplicate(id))
  handle(IPC.connectionsTest, async (req: ConnectionTestRequest) => connections.test(req))
  handle(IPC.connectionsConnect, async (id: string) => connections.connect(id))
  handle(IPC.connectionsDisconnect, async (id: string) => connections.disconnect(id))
  handle(IPC.connectionsListOpen, async () => connections.listOpen())
  handle(IPC.connectionsTouch, async (id: string) => connections.touch(id))
  handle(IPC.connectionsDbInfo, async (id: string) => {
    const conn = connections.get(id)
    return { serverVersion: undefined, database: conn?.config.database ?? '' }
  })

  // -- groups --------------------------------------------------------------
  handle(IPC.groupsList, async (): Promise<ConnectionGroup[]> => connections.listGroups())
  handle(IPC.groupsSave, async (g: ConnectionGroup) => connections.saveGroup(g))
  handle(IPC.groupsDelete, async (id: string) => connections.removeGroup(id))
  handle(IPC.groupsMove, async (groupId: string, newParentId: string | null, order: number) =>
    connections.moveGroup(groupId, newParentId, order)
  )

  // -- queries --------------------------------------------------------------
  handle(IPC.queryExecute, async (req: ExecuteRequest) => queries.execute(req))
  handle(IPC.queryExecuteScript, async (req: ExecuteRequest) => queries.executeScript(req))
  handle(IPC.queryExplain, async (req: ExplainRequest) => queries.explain(req))
  handle(
    IPC.queryPage,
    async (connectionId: string, sessionId: string, pageSize?: number, pageNumber?: number) =>
      queries.page(connectionId, sessionId, pageSize, pageNumber)
  )
  handle(IPC.queryCancel, async (connectionId: string, sessionId: string) =>
    queries.cancel(connectionId, sessionId)
  )
  handle(IPC.queryTotal, async (connectionId: string, sessionId: string) =>
    queries.totalRows(connectionId, sessionId)
  )
  handle(IPC.queryClose, async (connectionId: string, sessionId: string) =>
    queries.close(connectionId, sessionId)
  )
  handle(IPC.queryExport, async (req: ExportRequest) => queries.exportResult(req))
  handle(IPC.queryExportCancel, async (exportId: string) => queries.cancelExport(exportId))
  handle(IPC.queryExportTables, async (req: ExportTablesRequest) => queries.exportTables(req))
  handle(
    IPC.querySaveEdits,
    async (connectionId: string, plan: SafeEditPlan, changes: RowChanges) =>
      queries.saveEdits(connectionId, plan, changes)
  )

  // -- explorer ------------------------------------------------------------
  handle(IPC.explorerChildren, async (req: ExplorerChildrenRequest) => explorer.children(req))
  handle(IPC.explorerPlan, async (connectionId: string, sql: string, columns: string[]) =>
    explorer.plan(connectionId, sql, columns)
  )
  handle(
    IPC.explorerBrowse,
    async (
      connectionId: string,
      target: { schema: string; table: string },
      pageSize?: number,
      pageNumber?: number,
      filters?: FilterCondition[],
      options?: BrowseOptions
    ) => explorer.browse(connectionId, target, pageSize, pageNumber, filters, options)
  )
  handle(
    IPC.explorerStructure,
    async (connectionId: string, target: { schema: string; table: string }) =>
      explorer.structure(connectionId, target)
  )
  handle(IPC.explorerSearchTables, async (connectionId: string, query: string, loose?: boolean) =>
    explorer.searchTables(connectionId, query, loose)
  )
  handle(IPC.explorerColumns, async (connectionId: string, target: { schema?: string; table: string }) =>
    explorer.columns(connectionId, target)
  )
  handle(IPC.explorerForeignKeys, async (connectionId: string, tableOids: number[]) =>
    explorer.foreignKeys(connectionId, tableOids)
  )
  handle(IPC.designLoad, async (connectionId: string, target: { schema: string; table: string }) =>
    explorer.design(connectionId, target)
  )
  handle(IPC.designApply, async (req: ApplyDesignRequest) => explorer.applyDesign(req))
  handle(IPC.designCancel, async (applyId: string) => explorer.cancelDesign(applyId))
  handle(IPC.diffSnapshot, async (connectionId: string, schema: string) => explorer.schemaSnapshot(connectionId, schema))

  // -- transactions --------------------------------------------------------
  handle(IPC.txnStatus, async (connectionId: string) => transactions.status(connectionId))
  handle(IPC.txnBegin, async (connectionId: string) => transactions.begin(connectionId))
  handle(IPC.txnCommit, async (connectionId: string) => transactions.commit(connectionId))
  handle(IPC.txnRollback, async (connectionId: string) => transactions.rollback(connectionId))

  // -- history + saved -----------------------------------------------------
  handle(IPC.historyList, async (connectionId?: string): Promise<HistoryEntry[]> =>
    connectionId ? history.list(connectionId) : history.list()
  )
  handle(IPC.historyDelete, async (id: string) => history.remove(id))
  handle(IPC.historyClear, async (connectionId?: string) => history.clear(connectionId))
  handle(IPC.savedList, async (): Promise<SavedQuery[]> => saved.list())
  handle(IPC.savedSave, async (q: Pick<SavedQuery, 'name' | 'sql' | 'connectionId'>) =>
    saved.save(q)
  )
  handle(IPC.savedDelete, async (id: string) => saved.remove(id))

  // -- settings ------------------------------------------------------------
  handle(IPC.settingsGet, async (): Promise<AppSettings> => settings.get())
  handle(IPC.settingsSet, async (patch: SettingsPatch): Promise<AppSettings> =>
    settings.set(patch)
  )

  // -- dialogs -------------------------------------------------------------
  handle(IPC.dialogExportFile, async (defaultName: string): Promise<string | null> => {
    const res = await dialog.showSaveDialog({
      title: 'Export Results',
      defaultPath: defaultName,
      filters: [
        { name: 'CSV', extensions: ['csv'] },
        { name: 'TSV', extensions: ['tsv'] },
        { name: 'JSON', extensions: ['json'] }
      ]
    })
    return res.canceled ? null : res.filePath
  })

  handle(IPC.dialogExportFolder, async (): Promise<string | null> => {
    const res = await dialog.showOpenDialog({
      title: 'Export tables into a folder',
      buttonLabel: 'Choose folder',
      properties: ['openDirectory', 'createDirectory']
    })
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0]
  })

  handle(IPC.dialogOpenSqlite, async (): Promise<string | null> => {
    const res = await dialog.showOpenDialog({
      title: 'Open SQLite Database',
      properties: ['openFile', 'showHiddenFiles'],
      filters: [
        { name: 'SQLite databases', extensions: ['db', 'sqlite', 'sqlite3', 'db3', 's3db'] },
        { name: 'All files', extensions: ['*'] }
      ]
    })
    return res.canceled ? null : (res.filePaths[0] ?? null)
  })
  handle(IPC.dialogCreateSqlite, async (): Promise<string | null> => {
    const res = await dialog.showSaveDialog({
      title: 'New SQLite Database',
      defaultPath: 'database.db',
      filters: [
        { name: 'SQLite databases', extensions: ['db', 'sqlite', 'sqlite3'] },
        { name: 'All files', extensions: ['*'] }
      ]
    })
    return res.canceled || !res.filePath ? null : createSqliteFile(res.filePath)
  })

  // -- window controls -----------------------------------------------------
  ipcMain.handle(IPC.windowMinimize, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.minimize()
  })
  ipcMain.handle(IPC.windowMaximize, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win) {
      if (win.isMaximized()) {
        win.unmaximize()
      } else {
        win.maximize()
      }
      return win.isMaximized()
    }
    return false
  })
  ipcMain.handle(IPC.windowClose, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    win?.close()
  })
  ipcMain.handle(IPC.windowIsMaximized, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return win?.isMaximized() ?? false
  })
}