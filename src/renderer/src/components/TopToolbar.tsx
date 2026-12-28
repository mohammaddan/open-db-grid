import { useMemo } from 'react'
import { Database, HelpCircle, Layers, Play, Square, Wand2, ListPlus, Save as SaveIcon, GitBranch, Check, X, Settings } from 'lucide-react'
import { useEditorStore, currentDatabaseOf } from '@renderer/state/editor'
import { useUiStore } from '@renderer/state/ui'
import { useConnectionsStore } from '@renderer/state/connections'
import { useSettingsStore } from '@renderer/state/settings'
import { splitSqlStatements } from '@shared/sql/splitter'
import { managesOwnTransaction } from '@shared/sql/scriptTransaction'
import { formatActiveEditor, actions, useShortcutKeys } from '@renderer/lib/shortcuts'
import { supports, useEngine } from '@renderer/lib/engine'
import { dialectOfEngine } from '@shared/sql/dialect'

export function TopToolbar(): JSX.Element {
  const keys = useShortcutKeys()
  const activeTab = useEditorStore((s) => s.tabs.find((t) => t.id === s.activeId))
  const txnState = useEditorStore((s) => s.txnState)
  const openPalette = useUiStore((s) => s.openPalette)
  const openConnectionDialog = useUiStore((s) => s.openConnectionDialog)
  const requestPrompt = useUiStore((s) => s.requestPrompt)
  const pushToast = useUiStore((s) => s.pushToast)
  const connections = useConnectionsStore((s) => s.connections)

  const selectedConnId = useConnectionsStore((s) => s.selectedId)
  const tabConnId = activeTab?.connectionId ?? selectedConnId
  const isRunning = Boolean(activeTab?.running)
  const isBrowse = activeTab?.kind === 'browse'
  const isTxnOpen = tabConnId ? txnState[tabConnId] === 'open' : false
  const engine = useEngine(tabConnId)
  const canOneTxn = engine !== null && supports(tabConnId, 'scriptTransaction')
  // re-evaluated when the engine changes
  const canExplain = engine !== null && supports(tabConnId, 'explain')

  const defaultOneTxn = useSettingsStore((s) => s.settings.editor.oneTransaction)
  const oneTxn = activeTab?.oneTransaction ?? defaultOneTxn
  const tabSql = activeTab?.kind === 'browse' ? '' : (activeTab?.sql ?? '')
  // the script begins or commits itself: the toggle does not apply
  const ownTxn = useMemo(
    () => canOneTxn && oneTxn && managesOwnTransaction(splitSqlStatements(tabSql, dialectOfEngine(engine)).map((s) => s.text), dialectOfEngine(engine)),
    [oneTxn, tabSql, canOneTxn, engine]
  )

  const runExecute = () => void actions.execute.run()
  const runAll = () => void actions.executeAll.run()
  const runFormat = () => formatActiveEditor()
  const runCancel = () => {
    if (activeTab?.id) {
      void useEditorStore.getState().cancelRun(activeTab.id)
    }
  }

  const saveQuery = (): void => {
    const tab = useEditorStore.getState().tabs.find((t) => t.id === useEditorStore.getState().activeId)
    if (!tab || !tab.sql.trim()) {
      pushToast('info', 'Query tab is empty.')
      return
    }
    requestPrompt({
      title: 'Save Query',
      message: 'Enter a descriptive name for this query:',
      placeholder: 'e.g. Active Users by Region',
      confirmLabel: 'Save Query',
      onConfirm: async (name) => {
        await window.api.saved.save({ name, sql: tab.sql, connectionId: tab.connectionId ?? undefined })
        pushToast('success', `Saved query "${name}".`)
      }
    })
  }

  return (
    <div className="toolbar">
      <button
        className="btn"
        title={keys.title('New Query', 'newQuery')}
        onClick={() => useEditorStore.getState().newQueryTab(tabConnId, '')}
      >
        <ListPlus size={14} /> <span className="btn-label">New Query</span>
      </button>
      <button
        className="btn"
        title={keys.title('New Connection', 'newConnection')}
        onClick={() => openConnectionDialog(null)}
      >
        <Database size={14} /> <span className="btn-label">New Connection</span>
      </button>

      <div className="sep" />

      <button
        className="btn primary cyber-btn"
        title={keys.title('Execute current statement', 'execute')}
        onClick={runExecute}
        disabled={!tabConnId || isRunning}
      >
        <Play size={13} fill="currentColor" /> Execute {keys.label('execute') && <span className="kbd-badge">{keys.label('execute', true)}</span>}
      </button>

      <button
        className={'btn ' + (isRunning ? 'danger' : '')}
        title="Stop running query"
        onClick={runCancel}
        disabled={!isRunning}
      >
        <Square size={13} fill="currentColor" /> Stop
      </button>

      <button
        className="btn"
        title={keys.title('Execute entire script', 'executeAll')}
        onClick={runAll}
        disabled={!tabConnId || isRunning}
      >
        <Play size={13} /> Run All
      </button>

      {!isBrowse && activeTab && canOneTxn && (
        <button
          className={'btn txn-toggle' + (oneTxn ? ' on' : '') + (oneTxn && ownTxn ? ' idle' : '')}
          aria-pressed={oneTxn}
          title={
            oneTxn && ownTxn
              ? 'One transaction is on, but this script begins or commits transactions itself, so it runs as written.'
              : oneTxn
                ? 'Run All runs this script as one transaction: everything is committed, or nothing if a statement fails. Mark blocks with a "-- @block" line to undo only the failed block.' +
                  (engine === 'mysql' ? ' MySQL commits CREATE, ALTER, DROP and TRUNCATE at once, so a script with those is refused.' : '') +
                  ' Click to run statements one by one.'
                : 'Run All runs statements one by one; each is kept even if a later one fails. Click to run the script as one transaction.'
          }
          onClick={() => useEditorStore.getState().setOneTransaction(activeTab.id, !oneTxn)}
          disabled={isRunning}
        >
          <Layers size={13} /> One txn
        </button>
      )}

      {canExplain && (
        <button
          className="btn"
          title={keys.title('EXPLAIN selected statement', 'explain')}
          onClick={() => void actions.explain.run()}
          disabled={!tabConnId || isRunning || isBrowse}
        >
          <HelpCircle size={13} /> <span className="btn-label">Explain</span>
        </button>
      )}

      <button className="btn" title={keys.title('Format SQL', 'format')} onClick={runFormat} disabled={isBrowse}>
        <Wand2 size={13} /> <span className="btn-label">Format</span>
      </button>

      <div className="sep" />

      {/* Connection Selector */}
      <select
        className="toolbar-select"
        style={{ flex: '0 1 200px', minWidth: 90 }}
        value={tabConnId ?? ''}
        onChange={(e) => {
          const id = e.target.value || null
          const active = useEditorStore.getState().activeId
          if (active) {
            useEditorStore.setState((s) => ({
              tabs: s.tabs.map((t) =>
                t.id === active
                  ? { ...t, connectionId: id, database: currentDatabaseOf(id) }
                  : t
              )
            }))
          }
        }}
      >
        <option value="">No connection</option>
        {connections.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
            {c.accessMode === 'read-only' ? ' (read-only)' : ''}
          </option>
        ))}
      </select>

      {/* Transaction Controls */}
      {isTxnOpen ? (
        <div className="txn-chip active" title="Active open transaction">
          <span className="dot" />
          <span>In Txn</span>
          <button
            className="btn icon-only"
            style={{ width: 22, height: 20, color: 'var(--success)' }}
            title={keys.title('Commit Transaction', 'commit')}
            onClick={() => { if (tabConnId) void useEditorStore.getState().commitTxn(tabConnId) }}
          >
            <Check size={13} />
          </button>
          <button
            className="btn icon-only"
            style={{ width: 22, height: 20, color: 'var(--danger)' }}
            title={keys.title('Rollback Transaction', 'rollback')}
            onClick={() => { if (tabConnId) void useEditorStore.getState().rollbackTxn(tabConnId) }}
          >
            <X size={13} />
          </button>
        </div>
      ) : (
        <button
          className="btn"
          title={keys.title('Begin Transaction', 'begin')}
          disabled={!tabConnId}
          onClick={() => { if (tabConnId) void useEditorStore.getState().beginTxn(tabConnId) }}
        >
          <GitBranch size={13} /> <span className="btn-label">Begin Txn</span>
        </button>
      )}

      <button className="btn" title="Save query" onClick={saveQuery}>
        <SaveIcon size={13} /> <span className="btn-label">Save</span>
      </button>

      <div className="spacer" />

      {connections.length > 0 && (
        <button className="btn" title={keys.title('Command palette', 'palette')} onClick={openPalette}>
          Palette {keys.label('palette') && <span className="kbd-badge">{keys.label('palette')}</span>}
        </button>
      )}
      <button
        className="btn icon-only settings-gear"
        title={keys.title('Settings', 'settings')}
        aria-label="Settings"
        onClick={() => useUiStore.getState().openSettings()}
      >
        <Settings size={14} />
      </button>
    </div>
  )
}