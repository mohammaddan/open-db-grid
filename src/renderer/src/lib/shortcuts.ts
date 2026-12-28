// Keyboard shortcuts: the actions behind them (shared with the command
// palette) and the key listener. Which keys run what comes from Settings
// (defaults plus the user's changes), see @shared/keys/shortcuts.

import { dialectOf, formatDialectOf, unsupportedReason } from '@renderer/lib/engine'
import { useEditorStore, editorHandles, runsAsOneTransaction } from '@renderer/state/editor'
import { useUiStore } from '@renderer/state/ui'
import { useExplorerStore } from '@renderer/state/explorer'
import { useSettingsStore } from '@renderer/state/settings'
import { formatSql } from '@shared/sql/formatter'
import { readText as readClipboard } from '@renderer/lib/clipboard'
import { useSyncExternalStore } from 'react'
import {
  comboFromEvent,
  displayCombo,
  editorKeepsKey,
  resolveShortcuts,
  shortcutIndex,
  type ActionId,
  type ShortcutOverrides
} from '@shared/keys/shortcuts'

export type { ActionId }

// -- helpers ---------------------------------------------------------------

function activeTabId(): string | null {
  return useEditorStore.getState().activeId
}

function requireConnection(): boolean {
  const id = activeTabId()
  const tab = useEditorStore.getState().tabs.find((t) => t.id === id)
  if (!tab?.connectionId) {
    useUiStore.getState().pushToast('error', 'Select a connection for the current tab first.')
    return false
  }
  return true
}
import { useConnectionsStore } from '@renderer/state/connections'

function useConnectionsSelection(): string | null {
  return useConnectionsStore.getState().selectedId
}

/** MySQL has no "public": the connection's own database, if it names one */
function defaultSchema(connectionId: string): string | undefined {
  const dialect = dialectOf(connectionId)
  if (dialect === 'mysql') return useConnectionsStore.getState().connections.find((c) => c.id === connectionId)?.config.database || undefined
  return dialect === 'sqlite' ? 'main' : 'public'
}

export const actions: Record<ActionId, { title: string; run: () => void }> = {
  execute: {
    title: 'Execute Query',
    run: () => {
      if (!requireConnection()) return
      const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())
      if (tab) void useEditorStore.getState().run(tab.id, 'current')
    }
  },
  executeAll: {
    title: 'Execute Entire Script',
    run: () => {
      if (!requireConnection()) return
      const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())
      if (tab) void useEditorStore.getState().run(tab.id, 'all')
    }
  },
  executeSelection: {
    title: 'Execute Selected SQL',
    run: () => {
      if (!requireConnection()) return
      const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())
      if (tab) void useEditorStore.getState().run(tab.id, 'selection')
    }
  },
  format: {
    title: 'Format SQL',
    run: () => formatActiveEditor()
  },
  newQuery: {
    title: 'New Query',
    run: () => {
      const sel = useConnectionsSelection()
      useEditorStore.getState().newQueryTab(sel, '')
    }
  },
  closeTab: {
    title: 'Close Tab',
    run: () => {
      const id = activeTabId()
      if (id) closeTabSafe(id)
    }
  },
  openPlan: {
    title: 'Open Query Plan from Clipboard',
    run: () => {
      void readClipboard().then((text) => {
        const error = text ? useEditorStore.getState().openPlanTab(text) : 'The clipboard is empty.'
        if (error) {
          useUiStore
            .getState()
            .pushToast('error', `No plan on the clipboard. Copy EXPLAIN output (text or JSON) first. ${error}`)
        }
      })
    }
  },
  toggleOneTransaction: {
    title: 'Toggle One Transaction for Run All',
    run: () => {
      const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())
      if (!tab || tab.kind === 'browse') {
        useUiStore.getState().pushToast('info', 'Open a query tab first.')
        return
      }
      const why = unsupportedReason(tab.connectionId, 'scriptTransaction')
      if (why) {
        useUiStore.getState().pushToast('info', why)
        return
      }
      const on = !runsAsOneTransaction(tab)
      useEditorStore.getState().setOneTransaction(tab.id, on)
      useUiStore.getState().pushToast('info', on ? 'Run All now runs this script as one transaction.' : 'Run All now runs statements one by one.')
    }
  },
  importData: {
    title: 'Import Data into Table…',
    run: () => {
      const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())
      if (tab?.kind === 'browse' && tab.connectionId && tab.browseTarget) {
        useUiStore.getState().openImport({ connectionId: tab.connectionId, target: tab.browseTarget })
      } else {
        useUiStore
          .getState()
          .pushToast('info', 'Open a table tab first, or right-click a table in the explorer → Import Data…')
      }
    }
  },
  editTable: {
    title: 'Edit Table…',
    run: () => {
      const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())
      if (tab?.kind === 'browse' && tab.connectionId && tab.browseTarget) {
        useUiStore.getState().openDesigner({ connectionId: tab.connectionId, ...tab.browseTarget })
      } else {
        useUiStore.getState().pushToast('info', 'Open a table tab first, or right-click a table in the explorer → Edit Table…')
      }
    }
  },
  newTable: {
    title: 'New Table…',
    run: () => {
      const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())
      const connectionId = tab?.connectionId ?? useExplorerStore.getState().activeConnectionId
      if (!connectionId) {
        useUiStore.getState().pushToast('info', 'Open a connection first.')
        return
      }
      const schema = tab?.browseTarget?.schema ?? defaultSchema(connectionId)
      if (!schema) {
        useUiStore.getState().pushToast('info', 'Right-click a database in the explorer → New Table…')
        return
      }
      useUiStore.getState().openDesigner({ connectionId, schema })
    }
  },
  tableFromFile: {
    title: 'New Table from File…',
    run: () => {
      const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())
      const connectionId = tab?.connectionId ?? useExplorerStore.getState().activeConnectionId
      const toast = useUiStore.getState().pushToast
      if (!connectionId) return toast('info', 'Open a connection first.')
      if (useConnectionsStore.getState().connections.find((c) => c.id === connectionId)?.accessMode === 'read-only') {
        return toast('info', 'This connection is read-only.')
      }
      const schema = tab?.browseTarget?.schema ?? defaultSchema(connectionId)
      if (!schema) return toast('info', 'Right-click a database in the explorer → New Table from File…')
      useUiStore.getState().openTableFromFile({ connectionId, schema })
    }
  },
  exportTables: {
    title: 'Export Tables…',
    run: () => {
      const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())
      const connectionId = tab?.connectionId ?? useExplorerStore.getState().activeConnectionId
      if (!connectionId) {
        useUiStore.getState().pushToast('info', 'Open a connection first.')
        return
      }
      const schema = tab?.browseTarget?.schema ?? defaultSchema(connectionId)
      if (!schema) {
        useUiStore.getState().pushToast('info', 'Right-click a database in the explorer → Export Tables…')
        return
      }
      useUiStore.getState().openExportTables({ connectionId, schema })
    }
  },
  compareSchemas: {
    title: 'Compare Schemas…',
    run: () => {
      const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())
      const connectionId = tab?.connectionId ?? useExplorerStore.getState().activeConnectionId
      useUiStore.getState().openDiff({ connectionId, schema: tab?.browseTarget?.schema ?? '' })
    }
  },
  settings: {
    title: 'Open Settings',
    run: () => useUiStore.getState().openSettings()
  },
  palette: {
    title: 'Command Palette',
    run: () => useUiStore.getState().togglePalette()
  },
  searchConnections: {
    title: 'Search Connections',
    run: () => document.getElementById('conn-search')?.focus()
  },
  newConnection: {
    title: 'New Connection',
    run: () => useUiStore.getState().openConnectionDialog(null)
  },
  refreshExplorer: {
    title: 'Refresh Database',
    run: () => {
      const connId = useExplorerStore.getState().activeConnectionId
      if (connId) void useExplorerStore.getState().refresh(connId, '')
    }
  },
  history: {
    title: 'Open Query History',
    run: () => useUiStore.getState().toggleHistory()
  },
  begin: {
    title: 'Begin Transaction',
    run: () => {
      const connId = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())?.connectionId
      if (connId) void useEditorStore.getState().beginTxn(connId)
    }
  },
  commit: {
    title: 'Commit Transaction',
    run: () => {
      const connId = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())?.connectionId
      if (connId) void useEditorStore.getState().commitTxn(connId)
    }
  },
  rollback: {
    title: 'Rollback Transaction',
    run: () => {
      const connId = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())?.connectionId
      if (connId) void useEditorStore.getState().rollbackTxn(connId)
    }
  },
  explain: {
    title: 'EXPLAIN Selected Statement',
    run: () => {
      if (!requireConnection()) return
      const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())
      if (tab) void useEditorStore.getState().explain(tab.id, false)
    }
  },
  explainAnalyze: {
    title: 'EXPLAIN ANALYZE Selected Statement',
    run: () => {
      if (!requireConnection()) return
      const tab = useEditorStore.getState().tabs.find((t) => t.id === activeTabId())
      if (tab) void useEditorStore.getState().explain(tab.id, true)
    }
  }
}

function formatActiveEditor(): void {
  const id = activeTabId()
  const handle = id ? editorHandles.get(id) : undefined
  if (!handle) return
  const settings = useSettingsStore.getState().settings
  const connectionId = useEditorStore.getState().tabs.find((t) => t.id === id)?.connectionId
  handle.replaceAll((sql) => formatSql({ sql, dialect: formatDialectOf(connectionId), settings: settings.formatting }))
}
export { formatActiveEditor }

export function closeTabSafe(id: string): void {
  const tab = useEditorStore.getState().tabs.find((t) => t.id === id)
  if (!tab) return
  const dirty = tab.dirty || tab.pending.length > 0 || tab.running
  if (dirty) {
    useUiStore.getState().requestConfirm({
      title: 'Close tab?',
      message: '"' + tab.title + '" has unsaved SQL or pending changes.',
      confirmLabel: 'Close anyway',
      danger: true,
      onConfirm: () => useEditorStore.getState().closeTab(id)
    })
    return
  }
  useEditorStore.getState().closeTab(id)
}

// -- bindings -------------------------------------------------------------------

let cache: { overrides: ShortcutOverrides; bindings: Record<ActionId, string[]>; index: Map<string, ActionId> } | null = null

function bindingsFor(overrides: ShortcutOverrides): NonNullable<typeof cache> {
  if (!cache || cache.overrides !== overrides) {
    const bindings = resolveShortcuts(overrides)
    cache = { overrides, bindings, index: shortcutIndex(bindings) }
  }
  return cache
}

const currentOverrides = (): ShortcutOverrides => useSettingsStore.getState().settings.shortcuts ?? {}

/** the keys in effect for every action */
export function currentShortcuts(): Record<ActionId, string[]> {
  return bindingsFor(currentOverrides()).bindings
}

/** the first key of an action, as shown in hints ('' when it has none) */
export function shortcutLabel(id: ActionId, compact = false): string {
  const first = currentShortcuts()[id][0]
  return first ? displayCombo(first, compact) : ''
}

/** "Format SQL (Ctrl+Shift+F)" — the key part only when there is one */
export function titleWithKey(text: string, id: ActionId): string {
  const key = shortcutLabel(id)
  return key ? `${text} (${key})` : text
}

const subscribe = (cb: () => void): (() => void) => useSettingsStore.subscribe(cb)

/** re-renders when shortcuts change */
export function useShortcutLabel(id: ActionId, compact = false): string {
  const overrides = useSyncExternalStore(subscribe, currentOverrides)
  const first = bindingsFor(overrides).bindings[id][0]
  return first ? displayCombo(first, compact) : ''
}

/** while Settings records a new key, shortcuts must not fire */
let suspended = false
export function suspendShortcuts(on: boolean): void {
  suspended = on
}

const isMac = (): boolean => navigator.platform.toUpperCase().includes('MAC')

const inSqlEditor = (e: KeyboardEvent): boolean =>
  e.target instanceof Element && e.target.closest('.cm-editor') !== null

/** runs the action bound to this key press; true when one ran */
function dispatch(e: KeyboardEvent): boolean {
  if (suspended || e.defaultPrevented && !inSqlEditor(e)) return false
  const combo = comboFromEvent(e, isMac())
  if (!combo) return false
  const { index, overrides } = bindingsFor(currentOverrides())
  const id = index.get(combo)
  if (!id) return false
  // the SQL editor keeps its own text keys (find, comment…) unless the user gave one away
  if (inSqlEditor(e) && editorKeepsKey(combo, overrides)) return false
  e.preventDefault()
  e.stopPropagation()
  actions[id].run()
  return true
}

export function setupShortcuts(): Array<() => void> {
  // in the SQL editor shortcuts go first, before the editor's own keys
  const onCapture = (e: KeyboardEvent): void => {
    if (inSqlEditor(e)) dispatch(e)
  }
  // elsewhere they come last: inputs such as the grid's cell editors keep their keys
  const onBubble = (e: KeyboardEvent): void => {
    if (!inSqlEditor(e) && dispatch(e)) return
    if (e.key === 'Escape' && !suspended) {
      const ui = useUiStore.getState()
      if (ui.paletteOpen) ui.closePalette()
      else if (ui.historyOpen) ui.closeHistory()
      else if (ui.savedOpen) ui.closeSaved()
      else if (ui.confirm) ui.dismissConfirm()
      else if (ui.settingsOpen) ui.closeSettings()
      else if (ui.importDialog) ui.closeImport()
      else if (ui.designDialog) ui.closeDesigner()
      else if (ui.diffDialog) ui.closeDiff()
      else if (ui.exportDialog) ui.closeExportTables()
      else if (ui.tableFromFile) ui.closeTableFromFile()
    }
  }
  window.addEventListener('keydown', onCapture, true)
  window.addEventListener('keydown', onBubble)
  return [
    () => window.removeEventListener('keydown', onCapture, true),
    () => window.removeEventListener('keydown', onBubble)
  ]
}

/** for hints in the UI: re-renders when keys change in Settings */
export function useShortcutKeys(): {
  /** "Format SQL (Ctrl+Shift+F)", or just the text when the action has no key */
  title: (text: string, id: ActionId) => string
  /** the first key, '' when none; compact shows Enter as ↵ */
  label: (id: ActionId, compact?: boolean) => string
} {
  const overrides = useSyncExternalStore(subscribe, currentOverrides)
  const { bindings } = bindingsFor(overrides)
  const label = (id: ActionId, compact = false): string => (bindings[id][0] ? displayCombo(bindings[id][0], compact) : '')
  return { label, title: (text, id) => (label(id) ? `${text} (${label(id)})` : text) }
}
