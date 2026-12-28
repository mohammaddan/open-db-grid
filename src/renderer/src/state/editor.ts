import { create } from 'zustand'
import { formatPlanText, parsePlan } from '@shared/plan/plan'
import type {
  ExecuteResult,
  QueryErrorInfo,
  QueryPage,
  ExportFormat,
  ForeignKeyRef,
  RelationForeignKey
} from '@shared/models/result'
import type {
  SafeEditPlan,
  PendingEdit,
  PendingInsert,
  PendingDelete,
  RowChanges,
  SaveEditsResult,
  BrowseTarget
} from '@shared/models/explorer'
import { splitSqlStatements, statementsForSelection, type SplitStatement } from '@shared/sql/splitter'
import { assessStatements } from '@shared/sql/safety'
import { classifyStatement } from '@shared/sql/classifier'
import { locateError } from '@shared/sql/errorLocation'
import { blockStarts, managesOwnTransaction } from '@shared/sql/scriptTransaction'
import { buildBrowseSql, type FilterCondition } from '@shared/sql/filters'
import { qualifiedName } from '@shared/sql/dialect'
import { dialectOf, supports, unsupportedReason } from '@renderer/lib/engine'
import type { BrowseSort, PageBounds } from '@shared/sql/keyset'
import type { BrowseOptions } from '@shared/models/explorer'
import { useUiStore } from './ui'
import { defaultPageSize, useSettingsStore } from './settings'
import { STORAGE_KEYS } from '@renderer/lib/storageKeys'
import { useConnectionsStore } from './connections'
import { extractApiError } from '@renderer/lib/api'

export type EditorTabKind = 'query' | 'browse'

export interface RunningExport {
  id: string
  format: ExportFormat
  to: 'file' | 'clipboard'
  /** written so far */
  rows: number
  total?: number
  estimated?: boolean
  stopping?: boolean
}

export interface EditorTab {
  id: string
  kind: EditorTabKind
  title: string
  connectionId: string | null
  /** database the tab belongs to; tabs are scoped per connection + database.
   *  undefined only for tabs persisted before scoping existed. */
  database?: string | null
  sql: string
  dirty: boolean
  running: boolean
  /** session key for the in-flight execution attempt (used by cancelRun) */
  runningKey?: string
  /** pending edits are being written to the database */
  saving?: boolean
  /** an export of this result is being written */
  exporting?: RunningExport
  result: ExecuteResult | null
  error: QueryErrorInfo | null
  plan: SafeEditPlan | null
  hasMore: boolean
  /** pending cell edits of existing rows */
  pending: PendingEdit[]
  /** new rows added in the grid, not yet saved */
  inserts?: PendingInsert[]
  /** existing rows marked for deletion, not yet saved */
  deletes?: PendingDelete[]
  /** row whose statement made the last save fail (highlighted in the grid) */
  saveErrorRow?: number
  browseTarget: BrowseTarget | null
  pageNumber: number
  /** unset until the tab first shows results: it then follows Settings → Results */
  pageSize?: number
  viewMode?: 'data' | 'structure'
  /** Run All as one transaction; unset follows Settings → Editor */
  oneTransaction?: boolean
  /** table tabs: sorted on the server by this column (the key breaks ties) */
  browseSort?: BrowseSort | null
  /** draft filter rows edited in the browse filter bar */
  filters: FilterCondition[]
  /** filters the current browse result was loaded with (used for paging) */
  appliedFilters: FilterCondition[]
}

/** cleared pending state: cell edits, new rows, deletions */
export const NO_PENDING = {
  pending: [] as PendingEdit[],
  inserts: [] as PendingInsert[],
  deletes: [] as PendingDelete[],
  saveErrorRow: undefined as number | undefined
}

/** number of unsaved grid changes on a tab */
export function pendingChangeCount(tab: EditorTab): number {
  return tab.pending.length + (tab.inserts?.length ?? 0) + (tab.deletes?.length ?? 0)
}

/** "1 insert, 3 deletes, 2 updates" */
export function describeChanges(c: {
  inserts: unknown[]
  deletes: unknown[]
  updates: Array<{ rowKey: number }>
}): string {
  const updatedRows = new Set(c.updates.map((u) => u.rowKey)).size
  const part = (n: number, word: string): string => (n > 0 ? `${n} ${word}${n === 1 ? '' : 's'}` : '')
  return (
    [part(c.inserts.length, 'insert'), part(updatedRows, 'update'), part(c.deletes.length, 'delete')]
      .filter(Boolean)
      .join(', ') || 'no changes'
  )
}

let newRowCounter = 0
/** ids for rows saved from the grid; positive, far above any cursor position */
let savedRowCounter = 1e12

export type RunMode = 'current' | 'selection' | 'all'

export interface EditorSelectionHandle {
  getSelection: () => { from: number; to: number; selected: string }
  /** replace the whole document through the formatter */
  replaceAll: (transform: (sql: string) => string) => void
  /** format the current selection (falls back to whole doc) */
  formatSelection: () => void
}

export const editorHandles = new Map<string, EditorSelectionHandle>()

let tabCounter = 0

interface EditorState {
  tabs: EditorTab[]
  activeId: string | null
  activeTabByConnection: Record<string, string | null>
  switchConnection: (connectionId: string | null, database?: string | null) => void
  txnState: Record<string, 'none' | 'open'>

  newQueryTab: (connectionId?: string | null, sql?: string) => string
  /** open (or focus) a table tab; `filters` replaces its filters when given */
  openBrowse: (
    connectionId: string,
    target: BrowseTarget,
    filters?: FilterCondition[]
  ) => Promise<void>
  openStructure: (connectionId: string, target: BrowseTarget) => Promise<void>
  setViewMode: (tabId: string, mode: 'data' | 'structure') => void
  setOneTransaction: (tabId: string, on: boolean) => void
  goToPage: (tabId: string, pageNumber: number, pageSize?: number, opts?: { toEnd?: boolean }) => Promise<void>
  /** table tabs: sort on the server by one column, or back to key order */
  setBrowseSort: (tabId: string, sort: BrowseSort | null) => Promise<void>
  changePageSize: (tabId: string, pageSize: number) => Promise<void>
  closeTab: (id: string) => void
  activate: (id: string) => void
  setSql: (id: string, sql: string, dirty?: boolean) => void
  run: (tabId: string, mode: RunMode) => Promise<void>
  cancelRun: (tabId: string) => Promise<void>
  loadMore: (tabId: string) => Promise<void>
  /** confirmed: the user already agreed to analyze a data change inside their transaction */
  explain: (tabId: string, analyze: boolean, confirmed?: boolean) => Promise<void>
  /** opens a pasted EXPLAIN output (text or JSON) in a new tab; returns an error message */
  openPlanTab: (text: string) => string | null
  /** scope: for table tabs, the page shown or every row */
  exportResult: (tabId: string, format: ExportFormat, scope?: 'page' | 'all', to?: 'file' | 'clipboard') => Promise<void>
  cancelExport: (tabId: string) => Promise<void>
  applyEdit: (
    tabId: string,
    rowKey: number,
    column: string,
    oldValue: unknown,
    newValue: unknown,
    pkValues: Array<{ column: string; value: unknown }>
  ) => void
  discardEdits: (tabId: string) => void
  /** add an empty new row; returns its temporary (negative) row key */
  addRow: (tabId: string) => number
  deleteRows: (tabId: string, rowKeys: number[]) => void
  restoreRows: (tabId: string, rowKeys: number[]) => void
  saveEdits: (tabId: string) => Promise<void>
  refreshTxnState: (connectionId: string) => Promise<void>
  beginTxn: (connectionId: string) => Promise<void>
  commitTxn: (connectionId: string) => Promise<void>
  rollbackTxn: (connectionId: string) => Promise<void>
  setTxnState: (connectionId: string, state: 'none' | 'open') => void
  removeConnectionTabs: (connectionId: string) => void
  /** called after a connection was re-pointed from oldDb to newDb */
  onDatabaseSwitched: (connectionId: string, oldDb: string, newDb: string) => void
  reloadBrowse: (tabId: string) => Promise<void>
  /**
   * The table designer changed a table: its tabs follow a rename, drop filters
   * on columns that may be gone, and reload.
   */
  afterTableChanged: (connectionId: string, schema: string, from: string, to: string, columnsChanged: boolean) => void
  /** lets table tabs that never loaded try once more (the connection was opened or edited) */
  retryFailedLoads: (connectionId: string) => void
  setFilters: (tabId: string, filters: FilterCondition[]) => void
  applyFilters: (tabId: string, filters?: FilterCondition[]) => Promise<void>
  openQueryForTab: (tabId: string) => void
}

interface PersistedTab {
  id: string
  kind: EditorTabKind
  title: string
  connectionId: string | null
  database?: string | null
  sql: string
  dirty: boolean
  browseTarget: BrowseTarget | null
  pageNumber?: number
  pageSize?: number
  oneTransaction?: boolean
  browseSort?: BrowseSort | null
  viewMode?: 'data' | 'structure'
  filters?: FilterCondition[]
  appliedFilters?: FilterCondition[]
}

const STORAGE_KEY = STORAGE_KEYS.editorSessions

function loadPersistedState(): {
  tabs: EditorTab[]
  activeId: string | null
  activeTabByConnection: Record<string, string | null>
} {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { tabs: [], activeId: null, activeTabByConnection: {} }
    const parsed = JSON.parse(raw) as {
      tabs?: PersistedTab[]
      activeId?: string | null
      activeTabByConnection?: Record<string, string | null>
    }
    const tabs: EditorTab[] = (parsed.tabs ?? []).map((t) => ({
      id: t.id,
      kind: t.kind ?? 'query',
      title: t.title ?? 'Query',
      connectionId: t.connectionId ?? null,
      database: t.database,
      sql: t.sql ?? '',
      dirty: Boolean(t.dirty),
      running: false,
      result: null,
      error: null,
      plan: null,
      hasMore: false,
      ...NO_PENDING,
      browseTarget: t.browseTarget ?? null,
      pageNumber: t.pageNumber ?? 1,
      pageSize: t.pageSize,
      oneTransaction: typeof t.oneTransaction === 'boolean' ? t.oneTransaction : undefined,
      browseSort: validSort(t.browseSort),
      viewMode: t.viewMode ?? 'data',
      filters: t.filters ?? [],
      appliedFilters: t.appliedFilters ?? []
    }))
    const activeTabByConnection = parsed.activeTabByConnection ?? {}
    const activeId = parsed.activeId ?? null
    return { tabs, activeId, activeTabByConnection }
  } catch {
    return { tabs: [], activeId: null, activeTabByConnection: {} }
  }
}

function savePersistedState(
  tabs: EditorTab[],
  activeId: string | null,
  activeTabByConnection: Record<string, string | null>
): void {
  try {
    const persisted = {
      tabs: tabs.map((t) => ({
        id: t.id,
        kind: t.kind,
        title: t.title,
        connectionId: t.connectionId,
        database: t.database,
        sql: t.sql,
        dirty: t.dirty,
        browseTarget: t.browseTarget,
        pageNumber: t.pageNumber,
        pageSize: t.pageSize,
        oneTransaction: t.oneTransaction,
        browseSort: t.browseSort ?? undefined,
        viewMode: t.viewMode,
        filters: t.filters,
        appliedFilters: t.appliedFilters
      })),
      activeId,
      activeTabByConnection
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(persisted))
  } catch {
    // quota or serialization fallback
  }
}

/** the database a connection currently points at */
export function currentDatabaseOf(connectionId: string | null): string | null {
  if (!connectionId) return null
  const conn = useConnectionsStore.getState().connections.find((c) => c.id === connectionId)
  return conn?.config.database ?? null
}

/** key for remembering the active tab of a connection + database scope */
export function scopeKey(connectionId: string | null, database: string | null): string {
  return connectionId ? `${connectionId}::${database ?? ''}` : '__none__'
}

/** whether a tab belongs to the given connection + database scope. Tabs saved
 *  before scoping (database undefined) follow whatever database is current. */
export function tabInScope(
  t: EditorTab,
  connectionId: string | null,
  database: string | null
): boolean {
  if (!connectionId) return !t.connectionId
  if (t.connectionId !== connectionId) return false
  return (t.database ?? database) === database
}

function tabScopeKey(t: EditorTab): string {
  return scopeKey(t.connectionId, t.database ?? currentDatabaseOf(t.connectionId))
}

function newId(): string {
  return `${Date.now().toString(36)}-${(tabCounter++).toString(36)}`
}

const initialPersisted = loadPersistedState()

export const useEditorStore = create<EditorState>((set, get) => ({
  tabs: initialPersisted.tabs,
  activeId: initialPersisted.activeId,
  activeTabByConnection: initialPersisted.activeTabByConnection,
  txnState: {},

  removeConnectionTabs(connectionId) {
    const next = get().tabs.filter((t) => t.connectionId !== connectionId)
    const nextActiveMap = { ...get().activeTabByConnection }
    for (const key of Object.keys(nextActiveMap)) {
      if (key === connectionId || key.startsWith(connectionId + '::')) delete nextActiveMap[key]
    }
    set({
      tabs: next,
      activeTabByConnection: nextActiveMap,
      activeId:
        get().activeId && next.some((t) => t.id === get().activeId)
          ? get().activeId
          : next[0]?.id ?? null
    })
  },

  retryFailedLoads(connectionId) {
    const failed = (t: EditorTab): boolean =>
      t.connectionId === connectionId && t.kind === 'browse' && !t.result && !t.running && t.error !== null
    if (!get().tabs.some(failed)) return
    set((s) => ({ tabs: s.tabs.map((t) => (failed(t) ? { ...t, error: null } : t)) }))
  },

  afterTableChanged(connectionId, schema, from, to, columnsChanged) {
    const ids: string[] = []
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.connectionId !== connectionId || t.browseTarget?.schema !== schema || t.browseTarget.table !== from) return t
        ids.push(t.id)
        const browseTarget = { ...t.browseTarget, table: to }
        return {
          ...t,
          browseTarget,
          title: t.title === from ? to : t.title,
          sql: from === to ? t.sql : `SELECT * FROM ${qualifiedName(dialectOf(connectionId), schema, to)}`,
          ...(columnsChanged ? { filters: [], appliedFilters: [], browseSort: null } : {})
        }
      })
    }))
    for (const id of ids) void get().reloadBrowse(id)
  },

  async reloadBrowse(tabId) {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab || !tab.connectionId || !tab.browseTarget || tab.running) return
    const size = tab.pageSize ?? defaultPageSize()
    const pageNum = tab.pageNumber ?? 1
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, running: true, error: null } : t))
    }))
    try {
      const result = await window.api.explorer.browse(
        tab.connectionId,
        tab.browseTarget,
        size,
        pageNum,
        tab.appliedFilters,
        browseOptions(tab, size)
      )
      rememberPage(tab, size, pageNum, result)
      // rows show at once; the old plan stays usable while a reload refreshes it
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId
            ? { ...t, running: false, result, ...NO_PENDING, hasMore: result.page?.hasMore ?? false }
            : t
        )
      }))
      loadPlanInBackground(tabId, tab.connectionId, tab.sql, result)
    } catch (err) {
      // positions here aren't relative to the editor text
      const info = { ...extractApiError(err), position: undefined }
      set((s) => ({
        tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, running: false, error: info } : t))
      }))
    }
  },

  setFilters(tabId, filters) {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, filters } : t))
    }))
  },

  async setBrowseSort(tabId, sort) {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab || tab.kind !== 'browse' || !tab.browseTarget || tab.running) return
    if (tab.pending.length > 0) {
      useUiStore.getState().pushToast('error', 'Save or discard pending edits before sorting.')
      return
    }
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, browseSort: sort, pageNumber: 1 } : t))
    }))
    await get().reloadBrowse(tabId)
  },

  async applyFilters(tabId, filtersArg) {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab || tab.kind !== 'browse' || !tab.browseTarget || tab.running) return
    if (tab.pending.length > 0) {
      useUiStore.getState().pushToast('error', 'Save or discard pending edits before filtering.')
      return
    }
    const filters = filtersArg ?? tab.filters
    const sql = buildBrowseSql(tab.browseTarget.schema, tab.browseTarget.table, filters, dialectOf(tab.connectionId))
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId ? { ...t, filters, appliedFilters: filters, sql, pageNumber: 1 } : t
      )
    }))
    await get().reloadBrowse(tabId)
  },

  openQueryForTab(tabId) {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab || !tab.browseTarget) return
    const sql =
      buildBrowseSql(tab.browseTarget.schema, tab.browseTarget.table, tab.appliedFilters, dialectOf(tab.connectionId)) +
      `\nLIMIT ${tab.pageSize ?? defaultPageSize()};`
    const id = get().newQueryTab(tab.connectionId, sql)
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, title: tab.title + ' · SQL' } : t))
    }))
  },

  onDatabaseSwitched(connectionId, oldDb, newDb) {
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.connectionId !== connectionId) return t
        // pin legacy tabs to the database they were opened against
        const database = t.database ?? oldDb
        if (database !== oldDb) return { ...t, database }
        // the old pool (and its cursors) is gone: browse tabs reload when
        // revisited, query results stay visible but can no longer page
        if (t.kind === 'browse') return { ...t, database, result: null, plan: null, running: false, hasMore: false }
        const result = t.result ? { ...t.result, sessionId: undefined } : null
        return { ...t, database, result, running: false, runningKey: undefined, hasMore: false }
      })
    }))
    if (useConnectionsStore.getState().selectedId === connectionId) {
      get().switchConnection(connectionId, newDb)
    }
  },

  switchConnection(connectionId, databaseArg) {
    const database = databaseArg !== undefined ? databaseArg : currentDatabaseOf(connectionId)
    const connKey = scopeKey(connectionId, database)
    const connTabs = get().tabs.filter((t) => tabInScope(t, connectionId, database))
    const rememberedId = get().activeTabByConnection[connKey]
    const nextActive = connTabs.find((t) => t.id === rememberedId)?.id ?? connTabs[0]?.id ?? null
    set((s) => ({
      activeId: nextActive,
      activeTabByConnection: { ...s.activeTabByConnection, [connKey]: nextActive }
    }))
  },

  newQueryTab(connectionId = null, sql = '') {
    const connId =
      connectionId !== undefined && connectionId !== null
        ? connectionId
        : useConnectionsStore.getState().selectedId
    const id = newId()
    const conn = connId
      ? useConnectionsStore.getState().connections.find((c) => c.id === connId)
      : undefined
    const database = conn?.config.database ?? null
    const connTabs = get().tabs.filter(
      (t) => tabInScope(t, connId, database) && t.kind === 'query'
    )
    const title = conn ? `Query ${connTabs.length + 1}` : 'Query'
    const tab: EditorTab = {
      id,
      kind: 'query',
      title,
      connectionId: connId,
      database,
      sql,
      dirty: false,
      running: false,
      result: null,
      error: null,
      plan: null,
      hasMore: false,
      ...NO_PENDING,
      browseTarget: null,
      pageNumber: 1,
      viewMode: 'data',
      filters: [],
      appliedFilters: []
    }
    const connKey = scopeKey(connId, database)
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeId: id,
      activeTabByConnection: { ...s.activeTabByConnection, [connKey]: id }
    }))
    return id
  },

  async openBrowse(connectionId, target, filters) {
    const database = currentDatabaseOf(connectionId)
    const existing = get().tabs.find(
      (t) =>
        tabInScope(t, connectionId, database) &&
        t.kind === 'browse' &&
        t.browseTarget?.schema === target.schema &&
        t.browseTarget?.table === target.table
    )
    if (existing) {
      set((s) => ({
        tabs: s.tabs.map((t) => (t.id === existing.id ? { ...t, viewMode: 'data' } : t))
      }))
      get().activate(existing.id)
      if (filters) await get().applyFilters(existing.id, filters)
      return
    }

    const id = newId()
    const tab: EditorTab = {
      id,
      kind: 'browse',
      title: target.table,
      connectionId,
      database,
      sql: buildBrowseSql(target.schema, target.table, filters, dialectOf(connectionId)),
      dirty: false,
      running: true,
      result: null,
      error: null,
      plan: null,
      hasMore: false,
      ...NO_PENDING,
      browseTarget: target,
      pageNumber: 1,
      pageSize: defaultPageSize(),
      viewMode: 'data',
      filters: filters ?? [],
      appliedFilters: filters ?? []
    }
    const connKey = scopeKey(connectionId, database)
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeId: id,
      activeTabByConnection: { ...s.activeTabByConnection, [connKey]: id }
    }))
    try {
      const result = await window.api.explorer.browse(connectionId, target, defaultPageSize(), 1, filters, browseOptions(tab, defaultPageSize()))
      rememberPage(tab, defaultPageSize(), 1, result)
      // show the rows now; editing switches on when the plan arrives
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === id ? { ...t, running: false, result, hasMore: result.page?.hasMore ?? false } : t
        )
      }))
      loadPlanInBackground(id, connectionId, tab.sql, result)
    } catch (err) {
      // positions here aren't relative to the editor text
      const info = { ...extractApiError(err), position: undefined }
      set((s) => ({
        tabs: s.tabs.map((t) => (t.id === id ? { ...t, running: false, error: info } : t))
      }))
    }
  },

  async openStructure(connectionId, target) {
    const database = currentDatabaseOf(connectionId)
    const existing = get().tabs.find(
      (t) =>
        tabInScope(t, connectionId, database) &&
        t.kind === 'browse' &&
        t.browseTarget?.schema === target.schema &&
        t.browseTarget?.table === target.table
    )
    if (existing) {
      set((s) => ({
        tabs: s.tabs.map((t) => (t.id === existing.id ? { ...t, viewMode: 'structure' } : t))
      }))
      get().activate(existing.id)
      return
    }

    const id = newId()
    const tab: EditorTab = {
      id,
      kind: 'browse',
      title: target.table,
      connectionId,
      database,
      sql: `SELECT * FROM "${target.schema.replace(/"/g, '""')}"."${target.table.replace(/"/g, '""')}"`,
      dirty: false,
      running: false,
      result: null,
      error: null,
      plan: null,
      hasMore: false,
      ...NO_PENDING,
      browseTarget: target,
      pageNumber: 1,
      pageSize: defaultPageSize(),
      viewMode: 'structure',
      filters: [],
      appliedFilters: []
    }
    const connKey = scopeKey(connectionId, database)
    set((s) => ({
      tabs: [...s.tabs, tab],
      activeId: id,
      activeTabByConnection: { ...s.activeTabByConnection, [connKey]: id }
    }))
  },

  setOneTransaction(tabId, on) {
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, oneTransaction: on } : t)) }))
  },

  setViewMode(tabId, mode) {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, viewMode: mode } : t))
    }))
  },

  async goToPage(tabId, pageNumber, newPageSize, opts) {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab || !tab.connectionId || tab.running) return
    const size = newPageSize ?? tab.pageSize ?? defaultPageSize()
    const pageNum = Math.max(1, pageNumber)
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId ? { ...t, running: true, error: null, pageNumber: pageNum, pageSize: size } : t
      )
    }))
    try {
      if (tab.kind === 'browse' && tab.browseTarget) {
        const result = await window.api.explorer.browse(
          tab.connectionId,
          tab.browseTarget,
          size,
          pageNum,
          tab.appliedFilters,
          { ...browseOptions(tab, size), toEnd: opts?.toEnd }
        )
        rememberPage(tab, size, pageNum, result)
        // same table on every page: the edit plan carries over
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  running: false,
                  result,
                  pageNumber: pageNum,
                  pageSize: size,
                  hasMore: result.page?.hasMore ?? false
                }
              : t
          )
        }))
        if (!tab.plan) loadPlanInBackground(tabId, tab.connectionId, tab.sql, result)
      } else if (tab.result?.sessionId) {
        const page = await window.api.query.page(tab.connectionId, tab.result.sessionId, size, pageNum)
        set((s) => ({
          tabs: s.tabs.map((t) => {
            if (t.id !== tabId || !t.result) return t
            const result = {
              ...t.result,
              page: {
                ...page,
                totalRows: page.totalRows ?? t.result.totalRows ?? t.result.page?.totalRows
              },
              totalRows: page.totalRows ?? t.result.totalRows ?? t.result.page?.totalRows
            }
            return {
              ...t,
              running: false,
              result,
              pageNumber: pageNum,
              pageSize: size,
              hasMore: page.hasMore
            }
          })
        }))
      } else {
        set((s) => ({
          tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, running: false } : t))
        }))
      }
    } catch (err) {
      // positions here aren't relative to the editor text
      const info = { ...extractApiError(err), position: undefined }
      set((s) => ({
        tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, running: false, error: info } : t))
      }))
    }
  },

  async changePageSize(tabId, newPageSize) {
    await get().goToPage(tabId, 1, newPageSize)
  },

  closeTab(id) {
    pageBounds.delete(id)
    const tabs = get().tabs
    const idx = tabs.findIndex((t) => t.id === id)
    if (idx < 0) return
    const tab = tabs[idx]
    if (tab.result?.sessionId && tab.connectionId) {
      void window.api.query.close(tab.connectionId, tab.result.sessionId)
    }
    const next = tabs.filter((t) => t.id !== id)
    const tabDb = tab.database ?? currentDatabaseOf(tab.connectionId)
    const connKey = scopeKey(tab.connectionId, tabDb)
    const connTabs = next.filter((t) => tabInScope(t, tab.connectionId, tabDb))
    const currentConnActive = get().activeTabByConnection[connKey]
    let nextConnActive = currentConnActive
    if (currentConnActive === id) {
      const closedTabIdxInConn = tabs
        .filter((t) => tabInScope(t, tab.connectionId, tabDb))
        .findIndex((t) => t.id === id)
      nextConnActive = connTabs[Math.min(closedTabIdxInConn, connTabs.length - 1)]?.id ?? null
    }
    let activeId = get().activeId
    if (activeId === id) {
      activeId = nextConnActive
    }
    set((s) => ({
      tabs: next,
      activeId,
      activeTabByConnection: { ...s.activeTabByConnection, [connKey]: nextConnActive }
    }))
  },

  activate(id) {
    const tab = get().tabs.find((t) => t.id === id)
    const connKey = tab ? tabScopeKey(tab) : '__none__'
    set((s) => ({
      activeId: id,
      activeTabByConnection: { ...s.activeTabByConnection, [connKey]: id }
    }))
  },

  setSql(id, sql, dirty = true) {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === id ? { ...t, sql, dirty } : t))
    }))
  },
async cancelRun(tabId) {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab?.connectionId || !tab.running) return
    const sessionId = tab.runningKey ?? tab.result?.sessionId
    if (!sessionId) return
    const res = await window.api.query.cancel(tab.connectionId, sessionId)
    useUiStore.getState().pushToast('info', res.message ?? 'Cancellation requested.')
    // stopping SQLite ends its process, and an open transaction with it
    void get().refreshTxnState(tab.connectionId)
  },

  async loadMore(tabId) {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab?.connectionId || !tab.result?.sessionId || !tab.hasMore) return
    if (tab.kind === 'browse') return // table tabs move by page, not by appending
    const { maxLoadedRows } = useSettingsStore.getState().settings.results
    const loaded = tab.result.page?.rows.length ?? 0
    const room = maxLoadedRows - loaded
    if (room <= 0) {
      useUiStore.getState().pushToast(
        'info',
        `Reached the ${maxLoadedRows.toLocaleString()}-row limit set in Settings → Results. Export the result to get every row.`
      )
      return
    }
    try {
      const page = await window.api.query.page(
        tab.connectionId,
        tab.result.sessionId,
        Math.min(tab.pageSize ?? defaultPageSize(), room)
      )
      appendPage(get, tabId, page)
    } catch (err) {
      // positions here aren't relative to the editor text
      const info = { ...extractApiError(err), position: undefined }
      useUiStore.getState().pushToast('error', info.message)
      set((s) => ({
        tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, error: info } : t))
      }))
    }
  },

  openPlanTab(text) {
    let doc
    try {
      doc = parsePlan(text)
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
    const isJson = /^\s*[[{]/.test(text)
    const lines = isJson ? formatPlanText(doc) : text.split(/\r?\n/).filter((l) => l.trim() !== '')
    const id = get().newQueryTab(null, '-- Query plan pasted from the clipboard\n')
    const cols = [{ name: 'QUERY PLAN', dataType: 'text', nullable: true }]
    const result: ExecuteResult = {
      kind: 'EXPLAIN',
      sql: '',
      durationMs: 0,
      planJson: isJson ? text : undefined,
      columns: cols,
      page: {
        columns: cols,
        rows: lines.map((line, i) => ({ __rowId: i + 1, 'QUERY PLAN': line })),
        hasMore: false,
        fetched: lines.length
      },
      rowsAffected: 0
    }
    set((s) => ({ tabs: s.tabs.map((t) => (t.id === id ? { ...t, title: 'Pasted plan', result } : t)) }))
    return null
  },

  async explain(tabId, analyze, confirmed = false) {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab?.connectionId) return
    const why = unsupportedReason(tab.connectionId, analyze ? 'explainAnalyze' : 'explain')
    if (why) {
      useUiStore.getState().pushToast('info', why)
      return
    }
    if (tab.kind === 'browse') {
      useUiStore.getState().pushToast('info', 'Open the SQL Query page to EXPLAIN a statement.')
      return
    }
    const handle = editorHandles.get(tabId)
    const sel = handle ? handle.getSelection() : { from: 0, to: 0, selected: '' }
    const dialect = dialectOf(tab.connectionId)
    const stmts = statementsForSelection(tab.sql, sel.from, sel.to, dialect)
    if (stmts.length === 0) return
    const changesData = ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(classifyStatement(stmts[0].text, dialect).kind)
    if (analyze && changesData && !confirmed && get().txnState[tab.connectionId] === 'open') {
      useUiStore.getState().requestConfirm({
        title: 'Explain Analyze runs this statement',
        message:
          'Your transaction is open, so the statement runs on a savepoint inside it and is rolled back to that savepoint afterwards. Your earlier work in the transaction is kept.',
        detail:
          dialect === 'mysql'
            ? 'Triggers still fire and AUTO_INCREMENT counters still advance.'
            : 'Triggers still fire and sequences still advance.',
        confirmLabel: 'Run Explain Analyze',
        onConfirm: () => void get().explain(tabId, analyze, true)
      })
      return
    }
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, running: true, error: null } : t))
    }))
    try {
      const plan = await window.api.query.explain({
        connectionId: tab.connectionId,
        sql: stmts[0].text,
        analyze
      })
      const cols = [{ name: 'QUERY PLAN', dataType: 'text', nullable: true }]
      const result: ExecuteResult = {
        kind: 'EXPLAIN',
        sql: stmts[0].text,
        durationMs: plan.durationMs,
        planJson: plan.json,
        columns: cols,
        page: {
          columns: cols,
          rows: plan.rows.map((line, i) => ({ __rowId: i + 1, 'QUERY PLAN': line })),
          hasMore: false,
          fetched: plan.rows.length
        },
        rowsAffected: 0
      }
      const p = await fetchPlan(tab.connectionId, stmts[0].text, result).catch(() => null)
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tabId
            ? { ...t, running: false, result, plan: p, hasMore: false, error: null, ...NO_PENDING }
            : t
        )
      }))
    } catch (err) {
      const info = locateError(extractApiError(err), tab.sql, [stmts[0]])
      set((s) => ({
        tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, running: false, error: info } : t))
      }))
    }
  },

  async exportResult(tabId, format, scope, to = 'file') {
    const tab = get().tabs.find((t) => t.id === tabId)
    const sessionId = tab?.result?.sessionId
    if (!tab?.connectionId || !sessionId || tab.exporting) return
    // what the user saw when they chose: the tab may move on meanwhile
    const table = tab.kind === 'browse' ? tab.browseTarget?.table : undefined
    const filtered = tab.appliedFilters.some((f) => f.enabled)
    const unsaved = pendingChangeCount(tab)
    const whole = scope !== 'page'
    const total = whole ? (tab.result?.totalRows ?? tab.result?.page?.totalRows) : tab.result?.page?.rows.length
    const estimated = whole && Boolean(tab.result?.totalRowsEstimated ?? tab.result?.page?.totalRowsEstimated)
    const conn = useConnectionsStore.getState().connections.find((c) => c.id === tab.connectionId)
    const name = (table ?? conn?.name ?? 'export').replace(/[\\/:*?"<>|\s]+/g, '_') + '-' + Date.now() + '.' + format
    const filePath = to === 'file' ? await window.api.dialog.chooseExportFile(name) : ''
    if (filePath === null) return
    // the save dialog doesn't keep the buttons from starting another one
    if (get().tabs.find((t) => t.id === tabId)?.exporting) return
    const exportId = crypto.randomUUID()
    const setExporting = (change: (e: RunningExport | undefined) => RunningExport | undefined): void =>
      set((s) => ({ tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, exporting: change(t.exporting) } : t)) }))
    setExporting(() => ({ id: exportId, format, to, rows: 0, total, estimated }))
    const off = window.api.query.onExportProgress((p) => {
      if (p.exportId === exportId) setExporting((e) => e && { ...e, rows: p.rows })
    })
    const toast = useUiStore.getState().pushToast
    try {
      const res = await window.api.query.exportResult({
        connectionId: tab.connectionId,
        sessionId,
        format,
        filePath,
        to,
        exportId,
        scope: table === undefined ? undefined : (scope ?? 'page'),
        options: { nullAs: useSettingsStore.getState().settings.results.exportNull }
      })
      const rows = res.rows.toLocaleString() + (res.rows === 1 ? ' row' : ' rows')
      const what =
        table === undefined
          ? rows
          : scope !== 'all'
            ? `this page of ${table}: ${rows}`
            : filtered
              ? `the rows of ${table} matching the filters: ${rows}`
              : `all of ${table}: ${rows}`
      const notes = [
        res.inTransaction ? 'Uncommitted changes of your open transaction are included.' : '',
        unsaved ? 'Unsaved changes in the grid are not included.' : ''
      ].filter(Boolean)
      if (res.missingRows) {
        toast(
          'error',
          `${to === 'file' ? 'The file' : 'The copy on the clipboard'} is incomplete: it has the first ${rows}, ${res.missingRows.toLocaleString()} are missing. ` +
            'Inside a transaction a query result is held in memory up to that size. Run the query again after Commit or Rollback, or export from a table tab.'
        )
      } else toast('success', [
        to === 'file' ? `Exported ${what} (${format.toUpperCase()}).` : `Copied to the clipboard (${format.toUpperCase()}): ${what}.`,
        ...notes
      ].join(' '))
    } catch (err) {
      const e = extractApiError(err)
      toast(e.code === 'ODG_EXPORT_CANCELLED' ? 'info' : 'error', e.message)
    } finally {
      off()
      setExporting((e) => (e?.id === exportId ? undefined : e))
    }
  },

  async cancelExport(tabId) {
    const running = get().tabs.find((t) => t.id === tabId)?.exporting
    if (!running || running.stopping) return
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId && t.exporting ? { ...t, exporting: { ...t.exporting, stopping: true } } : t))
    }))
    await window.api.query.cancelExport(running.id).catch(() => undefined)
  },

  async run(tabId, mode) {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab || !tab.connectionId) {
      useUiStore.getState().pushToast('error', 'Select a connection for this tab first.')
      return
    }
    // table tabs have no SQL editor: "execute" re-applies the filter bar
    if (tab.kind === 'browse' && tab.browseTarget) {
      await get().applyFilters(tabId)
      return
    }
    const conn = useConnectionsStore.getState().connections.find((c) => c.id === tab.connectionId)
    if (!conn) return

    const sql = tab.sql
    const handle = editorHandles.get(tabId)
    const sel = handle ? handle.getSelection() : { from: 0, to: 0, selected: '' }

    // MySQL: backticks, # comments, DELIMITER blocks
    const dialect = dialectOf(tab.connectionId)
    let statements: ReturnType<typeof splitSqlStatements> = []
    if (mode === 'all') {
      statements = splitSqlStatements(sql, dialect)
    } else {
      statements = statementsForSelection(sql, sel.from, sel.to, dialect)
    }
    if (statements.length === 0) {
      useUiStore.getState().pushToast('info', 'Nothing to execute.')
      return
    }

    const readOnly =
      (useConnectionsStore.getState().openInfo[tab.connectionId]?.readOnly ?? false) ||
      conn.accessMode === 'read-only'
    const settings = useSettingsStore.getState().settings
    const verdict = assessStatements(
      statements.map((x) => x.text),
      { dialect, readOnly, production: conn.production, protection: settings.protection }
    )
    // the statements are captured now: confirming runs exactly these, even if
    // the editor text or selection changes while the dialog is open
    const connectionId = tab.connectionId
    // Run All of more than one statement: one transaction when the tab says so
    const texts = statements.map((x) => x.text)
    const txn =
      statements.length > 1 && supports(connectionId, 'scriptTransaction') && runsAsOneTransaction(tab) && !managesOwnTransaction(texts, dialect)
        ? { blocks: blockStarts(sql, statements) }
        : undefined
    const go = (): Promise<void> => runStatements(tabId, connectionId, sql, statements, txn)
    if (verdict.action === 'block') {
      useUiStore
        .getState()
        .pushToast('error', `Blocked statement ${verdict.statement.index + 1}: ${verdict.reason}`)
      return
    }
    if (verdict.action === 'confirm') {
      const n = verdict.flagged.length
      useUiStore.getState().requestConfirm({
        title: conn.production
          ? `Run on production — ${conn.name}?`
          : `${n === 1 ? verdict.flagged[0].kind : n + ' statements'} — potentially destructive`,
        message:
          n === 1
            ? statements.length > 1
              ? 'This script contains a statement that needs a second look.'
              : 'This statement needs a second look.'
            : `This script contains ${n} statements that need a second look.`,
        detail: verdict.flagged
          .map((f) => {
            const preview = f.text.replace(/\s+/g, ' ')
            const label = statements.length > 1 ? `#${f.index + 1} ` : ''
            return `${label}${f.reason}\n   ${preview.length > 140 ? preview.slice(0, 140) + '…' : preview}`
          })
          .join('\n\n'),
        confirmLabel: 'Run anyway',
        danger: true,
        onConfirm: () => void go()
      })
      return
    }
    await go()
  },
applyEdit(tabId, rowKey, column, oldValue, newValue, pkValues) {
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId) return t
        if (rowKey < 0) {
          // a new row: the value goes into its INSERT
          const inserts = (t.inserts ?? []).map((ins) =>
            ins.rowKey === rowKey ? { ...ins, values: { ...ins.values, [column]: newValue } } : ins
          )
          return { ...t, inserts, saveErrorRow: undefined }
        }
        const pending = t.pending.filter((p) => !(p.rowKey === rowKey && p.column === column))
        pending.push({ rowKey, column, oldValue, newValue, pkValues })
        let result = t.result ? { ...t.result } : null
        if (result?.page) {
          result.page.rows = result.page.rows.map((r) =>
            r.__rowId === rowKey ? { ...r, [column]: newValue } : r
          )
        }
        return { ...t, pending, result }
      })
    }))
  },

  discardEdits(tabId) {
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId) return t
        const result = t.result ? { ...t.result } : null
        if (result?.page) {
          result.page.rows = result.page.rows.map((r) => {
            const edits = t.pending.filter((p) => p.rowKey === r.__rowId)
            let row = { ...r }
            for (const e of edits) row[e.column] = e.oldValue
            return row
          })
        }
        return { ...t, ...NO_PENDING, result }
      })
    }))
  },

  addRow(tabId) {
    const rowKey = -++newRowCounter
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId ? { ...t, inserts: [...(t.inserts ?? []), { rowKey, values: {} }] } : t
      )
    }))
    return rowKey
  },

  deleteRows(tabId, rowKeys) {
    const keys = new Set(rowKeys)
    set((s) => ({
      tabs: s.tabs.map((t) => {
        if (t.id !== tabId || !t.plan?.editable) return t
        // a new row that was never saved simply disappears
        const inserts = (t.inserts ?? []).filter((ins) => !keys.has(ins.rowKey))
        const deletes = [...(t.deletes ?? [])]
        const already = new Set(deletes.map((d) => d.rowKey))
        const rows = t.result?.page?.rows ?? []
        const pkColumns = t.plan.pkColumns
        // pending cell edits of a deleted row are dropped and their old
        // values restored, so "Restore" brings back the row as it was
        const dropped = t.pending.filter((p) => keys.has(p.rowKey))
        const restored = rows.map((r) => {
          const edits = dropped.filter((p) => p.rowKey === r.__rowId)
          if (edits.length === 0) return r
          const row = { ...r }
          for (const e of edits) row[e.column] = e.oldValue
          return row
        })
        for (const r of restored) {
          if (!keys.has(r.__rowId) || already.has(r.__rowId)) continue
          deletes.push({
            rowKey: r.__rowId,
            pkValues: pkColumns.map((pk) => ({ column: pk, value: r[pk] }))
          })
        }
        const result =
          t.result?.page && dropped.length > 0
            ? { ...t.result, page: { ...t.result.page, rows: restored } }
            : t.result
        return {
          ...t,
          result,
          inserts,
          deletes,
          pending: t.pending.filter((p) => !keys.has(p.rowKey)),
          saveErrorRow: undefined
        }
      })
    }))
  },

  restoreRows(tabId, rowKeys) {
    const keys = new Set(rowKeys)
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.id === tabId
          ? { ...t, deletes: (t.deletes ?? []).filter((d) => !keys.has(d.rowKey)) }
          : t
      )
    }))
  },

  async saveEdits(tabId) {
    const tab = get().tabs.find((t) => t.id === tabId)
    if (!tab?.connectionId || pendingChangeCount(tab) === 0) return
    const plan = tab.plan
    if (!plan?.editable) {
      useUiStore.getState().pushToast(
        'error',
        'Result is not editable: ' + (plan?.reason ?? 'unknown reason.')
      )
      return
    }
    if (tab.saving) return
    const connectionId = tab.connectionId
    const conn = useConnectionsStore.getState().connections.find((c) => c.id === connectionId)
    const readOnly =
      (useConnectionsStore.getState().openInfo[connectionId]?.readOnly ?? false) ||
      conn?.accessMode === 'read-only'
    if (readOnly) {
      useUiStore
        .getState()
        .pushToast('error', 'This connection is read-only: data changes are not allowed.')
      return
    }

    // captured now: the grid is locked while saving, so nothing changes under us
    const changes: RowChanges = {
      updates: tab.pending,
      inserts: tab.inserts ?? [],
      deletes: tab.deletes ?? []
    }
    const summary = describeChanges(changes)
    const target = `${plan.schema}.${plan.table}`

    const setSaving = (saving: boolean): void =>
      set((s) => ({ tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, saving } : t)) }))
    const go = async (): Promise<void> => {
      setSaving(true)
      try {
        const res = await window.api.query.saveEdits(connectionId, plan, changes)
        if (res.firstError) {
          // the batch was rolled back: keep everything pending so it can be fixed
          set((s) => ({
            tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, saveErrorRow: res.failedRowKey } : t))
          }))
          useUiStore
            .getState()
            .pushToast('error', 'Nothing was saved: ' + res.firstError.message)
          return
        }
        set((s) => ({
          tabs: s.tabs.map((t) => (t.id === tabId ? applySaved(t, changes, res) : t))
        }))
        const parts = [
          res.inserted > 0 ? `${res.inserted} inserted` : '',
          res.updated > 0 ? `${res.updated} updated` : '',
          res.deleted > 0 ? `${res.deleted} deleted` : ''
        ].filter(Boolean)
        const skipped =
          res.skipped > 0 ? ` ${res.skipped} row(s) no longer matched and were skipped.` : ''
        useUiStore
          .getState()
          .pushToast(
            res.skipped > 0 ? 'info' : 'success',
            (parts.length > 0 ? 'Saved: ' + parts.join(', ') + '.' : 'Nothing changed.') + skipped
          )
      } catch (err) {
        useUiStore.getState().pushToast('error', extractApiError(err).message)
      } finally {
        setSaving(false)
        void get().refreshTxnState(connectionId)
      }
    }

    const settings = useSettingsStore.getState().settings
    const needsConfirm =
      conn?.production === true ||
      (settings.protection.confirmDangerous && changes.deletes.length > 0)
    if (needsConfirm) {
      useUiStore.getState().requestConfirm({
        title: conn?.production
          ? `Save to production: ${conn.name}?`
          : `Delete ${changes.deletes.length} row${changes.deletes.length === 1 ? '' : 's'}?`,
        message: `${summary} on ${target}, saved in one transaction.`,
        confirmLabel: 'Save changes',
        danger: true,
        onConfirm: () => void go()
      })
      return
    }
    await go()
  },

  async refreshTxnState(connectionId) {
    try {
      const status = await window.api.txn.status(connectionId)
      set((s) => ({ txnState: { ...s.txnState, [connectionId]: status.state } }))
    } catch {
      set((s) => ({ txnState: { ...s.txnState, [connectionId]: 'none' } }))
    }
  },

  async beginTxn(connectionId) {
    const res = await window.api.txn.begin(connectionId)
    if (!res.ok) {
      useUiStore.getState().pushToast('error', res.error?.message ?? 'Could not begin transaction.')
      return
    }
    set((s) => ({ txnState: { ...s.txnState, [connectionId]: 'open' } }))
    useUiStore.getState().pushToast('success', 'Transaction started.')
  },

  async commitTxn(connectionId) {
    const res = await window.api.txn.commit(connectionId)
    set((s) => ({ txnState: { ...s.txnState, [connectionId]: 'none' } }))
    if (!res.ok) {
      useUiStore.getState().pushToast('error', res.error?.message ?? 'Commit failed.')
      // SQLite keeps the transaction when the file is locked: it can be tried again
      void get().refreshTxnState(connectionId)
    } else useUiStore.getState().pushToast('success', 'Transaction committed.')
  },

  async rollbackTxn(connectionId) {
    const res = await window.api.txn.rollback(connectionId)
    set((s) => ({ txnState: { ...s.txnState, [connectionId]: 'none' } }))
    if (!res.ok) {
      useUiStore.getState().pushToast('error', res.error?.message ?? 'Rollback failed.')
      // SQLite keeps the transaction when the file is locked: it can be tried again
      void get().refreshTxnState(connectionId)
    } else useUiStore.getState().pushToast('success', 'Transaction rolled back.')
  },

  setTxnState(connectionId, state) {
    set((s) => ({ txnState: { ...s.txnState, [connectionId]: state } }))
  }
}))

useEditorStore.subscribe((state) => {
  savePersistedState(state.tabs, state.activeId, state.activeTabByConnection)
})

// -- helpers --------------------------------------------------------------

/** fetch a result's edit plan without holding up the rows; dropped if the
 *  tab has moved on to another result meanwhile */
function loadPlanInBackground(
  tabId: string,
  connectionId: string,
  sql: string,
  result: ExecuteResult
): void {
  void fetchPlan(connectionId, sql, result)
    .catch(() => null)
    .then((plan) => {
      useEditorStore.setState((s) => ({
        tabs: s.tabs.map((t) => (t.id === tabId && t.result === result ? { ...t, plan } : t))
      }))
    })
}

/** merge a successful save into the tab: drop deleted rows, turn new rows
 *  into the rows the server stored, clear everything pending */
function applySaved(t: EditorTab, changes: RowChanges, res: SaveEditsResult): EditorTab {
  const page = t.result?.page
  if (!t.result || !page) return { ...t, ...NO_PENDING }
  const deleted = new Set(changes.deletes.map((d) => d.rowKey))
  // cursor rows are numbered by position, so a later "load more" would reuse
  // max+1: saved rows take ids from a range no cursor reaches
  const added = res.insertedRows.map((ir) => ({ ...ir.row, __rowId: ++savedRowCounter }))
  const rows = [...page.rows.filter((r) => !deleted.has(r.__rowId)), ...added]
  const delta = res.inserted - res.deleted
  const adjust = (n: number | undefined): number | undefined =>
    n === undefined ? undefined : Math.max(0, n + delta)
  return {
    ...t,
    ...NO_PENDING,
    result: {
      ...t.result,
      totalRows: adjust(t.result.totalRows),
      page: {
        ...page,
        rows,
        fetched: Math.max(0, page.fetched + delta),
        totalRows: adjust(page.totalRows)
      }
    }
  }
}

async function fetchPlan(
  connectionId: string,
  sql: string,
  result: ExecuteResult
): Promise<SafeEditPlan | null> {
  if (!result.page || connectionId === '' || connectionId === null) return null
  const columns = result.page.columns.map((c) => c.name)
  try {
    return await window.api.explorer.plan(connectionId, sql, columns)
  } catch {
    return null
  }
}

/**
 * Link query-result columns to foreign keys: each column carries the OID and
 * attnum of the table column it came from, so FKs whose every key column is
 * present in the result become links (keyed by result column name).
 */
async function fetchResultForeignKeys(
  connectionId: string,
  result: ExecuteResult
): Promise<ForeignKeyRef[]> {
  const cols = result.page?.columns ?? result.columns ?? []
  const oids = [...new Set(cols.map((c) => c.tableOid).filter((o): o is number => !!o))]
  if (oids.length === 0) return []
  let fks: RelationForeignKey[] = []
  try {
    fks = await window.api.explorer.foreignKeys(connectionId, oids)
  } catch {
    return []
  }
  const out: ForeignKeyRef[] = []
  for (const fk of fks) {
    const keys = fk.columnAttnums.map(
      (att) => cols.find((c) => c.tableOid === fk.tableOid && c.columnAttnum === att)?.name
    )
    if (keys.some((k) => !k)) continue
    out.push({
      name: fk.name,
      columns: keys as string[],
      refSchema: fk.refSchema,
      refTable: fk.refTable,
      refColumns: fk.refColumns
    })
  }
  return out
}

/**
 * Executes already-assessed statements in a query tab. Kept separate from
 * run() so a confirmation dialog runs exactly what was checked.
 */
async function runStatements(
  tabId: string,
  connectionId: string,
  sql: string,
  statements: SplitStatement[],
  txn?: { blocks: number[] }
): Promise<void> {
  const { getState, setState } = useEditorStore
  const update = (patch: Partial<EditorTab>): void =>
    setState((s) => ({ tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, ...patch } : t)) }))

  const prevTab = getState().tabs.find((t) => t.id === tabId)
  // a second Ctrl+Enter while the first run is in flight is ignored
  if (!prevTab || prevTab.running) return
  // release any previous cursor session before re-running
  if (prevTab.result?.sessionId && prevTab.connectionId) {
    void window.api.query.close(prevTab.connectionId, prevTab.result.sessionId)
  }

  // caller-chosen session key so a hung FIRST page is cancellable
  const runningKey = crypto.randomUUID()
  update({ running: true, runningKey, error: null, ...NO_PENDING, plan: null })

  try {
    // the tab keeps the size it first ran with; until then it follows Settings
    const pageSize = prevTab.pageSize ?? defaultPageSize()
    update({ pageSize })
    const req = {
      connectionId,
      sql: statements.map((x) => x.text).join(';\n'),
      pageSize,
      sessionKey: runningKey
    }
    const result =
      statements.length > 1
        ? await window.api.query.executeScript({ ...req, statements: statements.map((x) => x.text), transaction: !!txn, blocks: txn?.blocks })
        : await window.api.query.execute({ ...req, sql: statements[0].text })

    // rows show at once; the edit plan, FK links and total follow
    update({
      running: false,
      runningKey: undefined,
      result,
      plan: null,
      pageNumber: 1,
      hasMore: result.page?.hasMore ?? false,
      error: null,
      ...NO_PENDING
    })
    if (result.page) {
      // the edit plan must come from the statement that produced these rows
      const source = statements[result.resultStatementIndex ?? 0]
      completeResultInBackground(tabId, connectionId, source?.text ?? null, result)
    }
  } catch (err) {
    update({
      running: false,
      runningKey: undefined,
      error: locateError(extractApiError(err), sql, statements)
    })
  } finally {
    // BEGIN/COMMIT/ROLLBACK in the editor change the transaction badge
    void getState().refreshTxnState(connectionId)
  }
}

/** the tab still shows this run's result (load more replaces the object, not the session) */
function showsResult(t: EditorTab, result: ExecuteResult): boolean {
  return t.result === result || (result.sessionId !== undefined && t.result?.sessionId === result.sessionId)
}

/**
 * After a query's rows are on screen: load its edit plan and FK links, then
 * wait for the background row count. Each lands only if the tab still shows
 * that result.
 */
function completeResultInBackground(
  tabId: string,
  connectionId: string,
  sourceSql: string | null,
  result: ExecuteResult
): void {
  const patch = (fn: (t: EditorTab) => Partial<EditorTab>): void =>
    useEditorStore.setState((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId && showsResult(t, result) ? { ...t, ...fn(t) } : t))
    }))

  void (async () => {
    const plan = sourceSql ? await fetchPlan(connectionId, sourceSql, result).catch(() => null) : null
    const fks = await fetchResultForeignKeys(connectionId, result).catch(() => [])
    patch((t) => ({
      plan,
      result: fks.length > 0 && t.result ? { ...t.result, foreignKeys: fks } : t.result
    }))
  })()

  if (result.sessionId && result.page?.hasMore && result.totalRows === undefined) {
    void window.api.query
      .totalRows(connectionId, result.sessionId)
      .catch(() => undefined)
      .then((total) => {
        if (total === undefined) return
        patch((t) =>
          t.result
            ? {
                result: {
                  ...t.result,
                  totalRows: total,
                  page: t.result.page ? { ...t.result.page, totalRows: total } : t.result.page
                }
              }
            : {}
        )
      })
  }
}

function appendPage(
  getState: () => EditorState,
  tabId: string,
  page: QueryPage
): void {
  const state = getState()
  const set = useEditorStore.setState
  const tabs = state.tabs.map((t) => {
    if (t.id !== tabId || !t.result) return t
    const result = { ...t.result }
    if (result.page) {
      const combined = [...result.page.rows, ...page.rows]
      result.page = {
        columns: page.columns,
        rows: combined,
        hasMore: page.hasMore,
        fetched: result.page.fetched + page.rows.length,
        totalRows: page.totalRows ?? result.page.totalRows ?? result.totalRows
      }
      result.totalRows = page.totalRows ?? result.totalRows ?? result.page.totalRows
      result.durationMs = (result.durationMs ?? 0) + (page.fetched > 0 ? 0 : 0)
    }
    return { ...t, result, hasMore: page.hasMore }
  })
  set({ tabs })
}
/** Run All on this tab wraps the script in one transaction */
export function runsAsOneTransaction(tab: Pick<EditorTab, 'oneTransaction'>): boolean {
  return tab.oneTransaction ?? useSettingsStore.getState().settings.editor.oneTransaction
}

// ---------------------------------------------------------------------------
// Keyset paging: where each page of a table tab starts and ends
// ---------------------------------------------------------------------------

/** per tab: the bounds of the pages it has seen, for one filter/sort/size */
const pageBounds = new Map<string, { ctx: string; bounds: PageBounds }>()

const boundsContext = (tab: Pick<EditorTab, 'browseTarget' | 'appliedFilters' | 'browseSort'>, size: number): string =>
  JSON.stringify([tab.browseTarget, tab.appliedFilters, tab.browseSort ?? null, size])

function boundsOf(tab: EditorTab, size: number): PageBounds {
  const ctx = boundsContext(tab, size)
  let entry = pageBounds.get(tab.id)
  // another filter, sort or page size: the pages are different ones
  if (!entry || entry.ctx !== ctx) {
    entry = { ctx, bounds: { after: {}, first: {} } }
    pageBounds.set(tab.id, entry)
  }
  return entry.bounds
}

function browseOptions(tab: EditorTab, size: number): BrowseOptions {
  return { sort: tab.browseSort ?? null, bounds: boundsOf(tab, size) }
}

function rememberPage(tab: EditorTab, size: number, page: number, result: ExecuteResult): void {
  const p = result.paging
  // the sort column is gone (renamed or dropped): the tab goes back to key order
  if (p && tab.browseSort && !p.sort) {
    useEditorStore.setState((s) => ({
      tabs: s.tabs.map((t) => (t.id === tab.id ? { ...t, browseSort: null } : t))
    }))
    pageBounds.delete(tab.id)
    return
  }
  if (!p?.key.length) return
  const bounds = boundsOf(tab, size)
  if (p.first) bounds.first[page] = p.first
  if (p.last && result.page?.hasMore !== false) bounds.after[page + 1] = p.last
  // a long walk keeps the pages near where the tab is
  const keep = (rec: Record<number, unknown>): void => {
    const pages = Object.keys(rec).map(Number)
    if (pages.length <= 400) return
    for (const k of pages.sort((a, b) => Math.abs(a - page) - Math.abs(b - page)).slice(400)) delete rec[k]
  }
  keep(bounds.after)
  keep(bounds.first)
}

function validSort(v: unknown): BrowseSort | undefined {
  if (!v || typeof v !== 'object') return undefined
  const o = v as Record<string, unknown>
  return typeof o.column === 'string' && (o.direction === 'asc' || o.direction === 'desc')
    ? { column: o.column, direction: o.direction }
    : undefined
}
