// Single source of truth for IPC channel names + request signatures.

export const IPC = {
  appInfo: 'app:info',
  // connections ------------------------------------------------------------
  connectionsList: 'connections:list',
  connectionsSave: 'connections:save',
  connectionsDelete: 'connections:delete',
  connectionsDuplicate: 'connections:duplicate',
  connectionsTest: 'connections:test',
  connectionsConnect: 'connections:connect',
  connectionsDisconnect: 'connections:disconnect',
  connectionsListOpen: 'connections:list-open',
  connectionsTouch: 'connections:touch',
  connectionsDbInfo: 'connections:db-info',
  // groups -----------------------------------------------------------------
  groupsList: 'groups:list',
  groupsSave: 'groups:save',
  groupsDelete: 'groups:delete',
  groupsMove: 'groups:move',
  // query execution --------------------------------------------------------
  queryExecute: 'query:execute',
  queryExecuteScript: 'query:execute-script',
  queryExplain: 'query:explain',
  queryPage: 'query:page',
  queryCancel: 'query:cancel',
  queryClose: 'query:close',
  queryTotal: 'query:total',
  queryExport: 'query:export',
  queryExportCancel: 'query:export-cancel',
  /** main → renderer */
  exportProgress: 'query:export-progress',
  queryExportTables: 'query:export-tables',
  /** main → renderer */
  exportTablesProgress: 'query:export-tables-progress',
  querySaveEdits: 'query:save-edits',
  // explorer ---------------------------------------------------------------
  explorerChildren: 'explorer:children',
  explorerPlan: 'explorer:plan',
  explorerBrowse: 'explorer:browse',
  explorerStructure: 'explorer:structure',
  explorerSearchTables: 'explorer:search-tables',
  explorerColumns: 'explorer:columns',
  explorerForeignKeys: 'explorer:foreign-keys',
  designLoad: 'design:load',
  designApply: 'design:apply',
  designCancel: 'design:cancel',
  diffSnapshot: 'diff:snapshot',
  // transactions -----------------------------------------------------------
  txnStatus: 'txn:status',
  txnBegin: 'txn:begin',
  txnCommit: 'txn:commit',
  txnRollback: 'txn:rollback',
  // history + saved queries ------------------------------------------------
  historyList: 'history:list',
  historyDelete: 'history:delete',
  historyClear: 'history:clear',
  savedList: 'saved:list',
  savedSave: 'saved:save',
  savedDelete: 'saved:delete',
  // settings + ui ----------------------------------------------------------
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  dialogExportFile: 'dialog:export-file',
  dialogExportFolder: 'dialog:export-folder',
  dialogOpenSqlite: 'dialog:open-sqlite',
  dialogCreateSqlite: 'dialog:create-sqlite',
  // import -----------------------------------------------------------------
  importPickFile: 'import:pick-file',
  importPreview: 'import:preview',
  importScan: 'import:scan',
  importKeys: 'import:keys',
  importRun: 'import:run',
  importCancel: 'import:cancel',
  /** main → renderer push of ImportProgress */
  importProgress: 'import:progress',
  // updates ----------------------------------------------------------------
  updatesState: 'updates:state',
  updatesCheck: 'updates:check',
  updatesInstall: 'updates:install',
  updatesOpenRelease: 'updates:open-release',
  /** main → renderer push of UpdateState */
  updatesChanged: 'updates:changed',
  // window controls --------------------------------------------------------
  windowMinimize: 'window:minimize',
  windowMaximize: 'window:maximize',
  windowClose: 'window:close',
  windowIsMaximized: 'window:is-maximized'
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]