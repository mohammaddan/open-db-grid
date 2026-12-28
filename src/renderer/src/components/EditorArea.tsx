// Central workspace: tab strip (multiple SQL tabs) + active tab pane with
// the CodeMirror editor and the result grid in a resizable vertical split.
// Features horizontal wheel scrolling, auto-scroll to active tab, scroll buttons,
// new tab shortcut (+), and a quick tab switcher dropdown.

import { useRef, useEffect, useState, useMemo } from 'react'
import { X, Circle, ChevronLeft, ChevronRight, Plus, ChevronDown, ListFilter, WrapText, Table, Layers, SquareTerminal, Loader2 } from 'lucide-react'
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import { useEditorStore, tabInScope, pendingChangeCount, type EditorTab } from '@renderer/state/editor'
import { useConnectionsStore } from '@renderer/state/connections'
import { useExplorerStore } from '@renderer/state/explorer'
import { closeTabSafe, useShortcutKeys } from '@renderer/lib/shortcuts'
import { SqlEditor } from './SqlEditor'
import { ResultTable } from './ResultTable'
import { PlanView } from './PlanView'
import { sqlitePlanLines } from '@shared/plan/sqlitePlan'
import { parsePlanJson, planFromResultRows, type PlanDoc } from '@shared/plan/plan'
import type { ExecuteResult } from '@shared/models/result'
import { TableStructureView } from './TableStructureView'
import { FilterBar } from './FilterBar'
import { colorOf, connectionEnvironment, databaseLabel, type DbConnection } from '@shared/models/connection'
import { useEnvironment } from '@renderer/lib/environment'
import { useSettingsStore } from '@renderer/state/settings'
import { PANEL_IDS } from '@renderer/lib/storageKeys'

export function EditorArea(): JSX.Element {
  const keys = useShortcutKeys()
  const tintFromTags = useSettingsStore((s) => s.settings.appearance.tintFromTags)
  /** a connection's dot: its production tint when it counts as production */
  const envOf = (conn: DbConnection) => connectionEnvironment(conn, { tags: tintFromTags })
  const dotOf = (conn: DbConnection): string => {
    const env = envOf(conn)
    return env?.kind === 'production' ? env.color : colorOf(conn.color).value
  }
  const allTabs = useEditorStore((s) => s.tabs)
  const activeId = useEditorStore((s) => s.activeId)
  const activate = useEditorStore((s) => s.activate)
  const switchConnection = useEditorStore((s) => s.switchConnection)
  const newQueryTab = useEditorStore((s) => s.newQueryTab)
  const selectedConnId = useConnectionsStore((s) => s.selectedId)
  const connections = useConnectionsStore((s) => s.connections)

  const tabStripRef = useRef<HTMLDivElement | null>(null)
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [multiRow, setMultiRow] = useState(false)
  const dropdownRef = useRef<HTMLDivElement | null>(null)

  const currentConn = useMemo(() => {
    return connections.find((c) => c.id === selectedConnId)
  }, [connections, selectedConnId])
  const currentDb = currentConn?.config.database ?? null
  const dbLabel = currentDb && databaseLabel(currentConn?.driver, currentDb)

  // Switch session tab context when the connection or its database changes
  useEffect(() => {
    switchConnection(selectedConnId, currentDb)
  }, [selectedConnId, currentDb, switchConnection])

  // Tabs belong to a connection + database session
  const visibleTabs = useMemo(() => {
    if (selectedConnId) {
      return allTabs.filter((t) => tabInScope(t, selectedConnId, currentDb))
    }
    const noConnTabs = allTabs.filter((t) => !t.connectionId)
    return noConnTabs.length > 0 ? noConnTabs : allTabs
  }, [allTabs, selectedConnId, currentDb])

  const active = useMemo(() => {
    if (visibleTabs.length === 0) return null
    return visibleTabs.find((t) => t.id === activeId) ?? visibleTabs[0]
  }, [visibleTabs, activeId])

  // Auto-activate valid tab when activeId doesn't match
  useEffect(() => {
    if (active && active.id !== activeId) {
      activate(active.id)
    }
  }, [active, activeId, activate])

  // Auto-scroll active tab into view
  useEffect(() => {
    if (!tabStripRef.current || !active?.id || multiRow) return
    const activeEl = tabStripRef.current.querySelector<HTMLElement>(`[data-tab-id="${active.id}"]`)
    if (activeEl) {
      activeEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' })
    }
  }, [active?.id, visibleTabs.length, multiRow])

  // Native non-passive wheel listener for horizontal tab scrolling
  useEffect(() => {
    const el = tabStripRef.current
    if (!el) return
    const handleWheel = (e: WheelEvent) => {
      if (multiRow) return
      if (e.deltaY !== 0 || e.deltaX !== 0) {
        e.preventDefault()
        const delta = e.deltaX !== 0 ? e.deltaX : e.deltaY
        el.scrollLeft += delta * 1.5
      }
    }
    el.addEventListener('wheel', handleWheel, { passive: false })
    return () => el.removeEventListener('wheel', handleWheel)
  }, [multiRow])

  // Close tab list dropdown when clicking outside
  useEffect(() => {
    if (!dropdownOpen) return
    const onClickOutside = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setDropdownOpen(false)
      }
    }
    window.addEventListener('mousedown', onClickOutside)
    return () => window.removeEventListener('mousedown', onClickOutside)
  }, [dropdownOpen])

  const scrollTabs = (offset: number) => {
    if (tabStripRef.current) {
      tabStripRef.current.scrollBy({ left: offset, behavior: 'smooth' })
    }
  }

  // Tabs open in other connection + database sessions for the dropdown
  const otherSessions = useMemo(() => {
    const groups: Array<{ conn: (typeof connections)[number]; database: string; tabs: EditorTab[] }> = []
    for (const c of connections) {
      const byDb = new Map<string, EditorTab[]>()
      for (const t of allTabs) {
        if (t.connectionId !== c.id) continue
        const db = t.database ?? c.config.database
        if (c.id === selectedConnId && db === currentDb) continue
        byDb.set(db, [...(byDb.get(db) ?? []), t])
      }
      for (const [database, tabs] of byDb) groups.push({ conn: c, database, tabs })
    }
    return groups
  }, [connections, allTabs, selectedConnId, currentDb])

  const openOtherSessionTab = async (connId: string, database: string, tabId: string) => {
    setDropdownOpen(false)
    const conns = useConnectionsStore.getState()
    const conn = conns.connections.find((c) => c.id === connId)
    if (!conn) return
    if (conn.config.database !== database) {
      const ok = await conns.switchDatabase(connId, database)
      if (!ok) return
    }
    conns.select(connId)
    useExplorerStore.getState().setActiveConnection(connId)
    activate(tabId)
  }

  if (visibleTabs.length === 0 || !active) {
    return (
      <div className="editor-area">
        <div className="tab-strip-wrapper">
          {currentConn && (
            <div className="tab-connection-badge" title={`Active connection: ${currentConn.name}`}>
              <span className="dot" style={{ backgroundColor: dotOf(currentConn) }} />
              <span className="conn-name">{currentConn.name}</span>
            {dbLabel && <span className="conn-db" title={currentDb ?? undefined}>{dbLabel}</span>}
            </div>
          )}
          <button
            className="tab-nav-btn"
            title={keys.title('New Query Tab', 'newQuery')}
            onClick={() => newQueryTab(selectedConnId, '')}
          >
            <Plus size={13} />
          </button>
        </div>
        <div className="editor-empty">
          <p>
            No query tabs open for{' '}
            {currentConn ? `"${currentConn.name}" · ${dbLabel ?? ''}` : 'this connection'}.
          </p>
          <button className="btn primary cyber-btn" onClick={() => newQueryTab(selectedConnId, '')}>
            <Plus size={13} style={{ marginRight: 6 }} /> {keys.title('New Query', 'newQuery')}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="editor-area">
      <div className="tab-strip-wrapper">
        {currentConn && (
          <div className="tab-connection-badge" title={`Active connection: ${currentConn.name}`}>
            <span className="dot" style={{ backgroundColor: dotOf(currentConn) }} />
            <span className="conn-name">{currentConn.name}</span>
            {dbLabel && <span className="conn-db" title={currentDb ?? undefined}>{dbLabel}</span>}
          </div>
        )}

        {!multiRow && (
          <button
            className="tab-nav-btn"
            title="Scroll tabs left"
            onClick={() => scrollTabs(-240)}
          >
            <ChevronLeft size={13} />
          </button>
        )}

        <div
          ref={tabStripRef}
          className={'tab-strip editor-tabbar' + (multiRow ? ' multi-row' : '')}
        >
          {visibleTabs.map((t) => (
            <TabChip
              key={t.id}
              tab={t}
              active={t.id === active.id}
              onActivate={() => activate(t.id)}
              onClose={() => closeTabSafe(t.id)}
            />
          ))}
        </div>

        {!multiRow && (
          <button
            className="tab-nav-btn"
            title="Scroll tabs right"
            onClick={() => scrollTabs(240)}
          >
            <ChevronRight size={13} />
          </button>
        )}

        {/* Toggle multi-row wrapping vs single-row scrolling */}
        <button
          className={'tab-nav-btn' + (multiRow ? ' active' : '')}
          title={multiRow ? 'Switch to single-row scrollable tabs' : 'Wrap tabs into multiple rows'}
          onClick={() => setMultiRow((v) => !v)}
        >
          <WrapText size={13} />
        </button>

        <button
          className="tab-nav-btn"
          title={keys.title('New Query Tab', 'newQuery')}
          onClick={() => newQueryTab(selectedConnId, '')}
        >
          <Plus size={13} />
        </button>

        {/* Tab switcher dropdown with sessions grouped by connection */}
        <div className="tab-dropdown-container" ref={dropdownRef}>
          <button
            className={'tab-nav-btn' + (dropdownOpen ? ' active' : '')}
            title={`Tabs in this session (${visibleTabs.length})`}
            onClick={() => setDropdownOpen((v) => !v)}
          >
            <ChevronDown size={13} />
          </button>

          {dropdownOpen && (
            <div className="tab-dropdown-menu">
              <div className="tab-dropdown-header">
                <ListFilter size={12} />
                <span>
                  {currentConn ? `${currentConn.name} · ${dbLabel ?? ''}` : 'Current Session'} (
                  {visibleTabs.length})
                </span>
              </div>
              <div className="tab-dropdown-list">
                {visibleTabs.map((t) => (
                  <div
                    key={t.id}
                    className={'tab-dropdown-item' + (t.id === active.id ? ' active' : '')}
                    onClick={() => {
                      activate(t.id)
                      setDropdownOpen(false)
                    }}
                  >
                    <span className="tab-title">{t.title}</span>
                    {t.dirty && <Circle size={6} fill="currentColor" className="dirty-dot" />}
                    <button
                      className="close"
                      onClick={(e) => {
                        e.stopPropagation()
                        closeTabSafe(t.id)
                      }}
                      title="Close tab"
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}

                {/* Other Connection Sessions */}
                {otherSessions.map((grp) => (
                  <div key={grp.conn.id + '::' + grp.database}>
                    <div className="tab-dropdown-group-header">
                      <span className="dot" style={{ backgroundColor: dotOf(grp.conn), width: 6, height: 6, borderRadius: '50%' }} />
                      <span>
                        {grp.conn.name} · {databaseLabel(grp.conn.driver, grp.database)} ({grp.tabs.length})
                      </span>
                      {envOf(grp.conn)?.kind === 'production' && (
                        <span className="env-label prod" style={{ background: dotOf(grp.conn) }}>
                          PROD
                        </span>
                      )}
                    </div>
                    {grp.tabs.map((t) => (
                      <div
                        key={t.id}
                        className="tab-dropdown-item"
                        onClick={() => void openOtherSessionTab(grp.conn.id, grp.database, t.id)}
                      >
                        <span className="tab-title">{t.title}</span>
                        {t.dirty && <Circle size={6} fill="currentColor" className="dirty-dot" />}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      <TabPane key={active.id} tab={active} />
    </div>
  )
}

function TabChip(props: {
  tab: EditorTab
  active: boolean
  onActivate: () => void
  onClose: () => void
}): JSX.Element {
  const { tab, active } = props
  const keys = useShortcutKeys()
  const conn = useConnectionsStore((s) =>
    tab.connectionId ? s.connections.find((c) => c.id === tab.connectionId) : undefined
  )
  const open = useConnectionsStore((s) =>
    tab.connectionId ? s.openInfo[tab.connectionId] : undefined
  )
  const color = conn ? colorOf(conn.color) : null
  const env = useEnvironment(conn)
  const prod = env?.kind === 'production' ? env : null

  return (
    <div
      data-tab-id={tab.id}
      className={'tab-chip editor-tab' + (active ? ' active' : '') + (prod ? ' prod' : '')}
      onClick={props.onActivate}
      onAuxClick={(e) => {
        if (e.button === 1) props.onClose()
      }}
      title={
        conn
          ? conn.name + (prod ? ' (production)' : '') + (conn.accessMode === 'read-only' ? ' (read-only)' : '')
          : 'No connection'
      }
      style={
        prod
          ? ({ '--env-color': prod.color, borderTopColor: prod.color } as React.CSSProperties)
          : color && active
            ? { borderTopColor: color.value }
            : undefined
      }
    >
      {color && <span className="dot" style={{ background: color.value }} />}
      <span className="tab-title">{tab.title}</span>
      {(tab.dirty || pendingChangeCount(tab) > 0) && <Circle size={7} className="dirty-dot" fill="currentColor" />}
      {tab.running && <Loader2 size={11} className="spin tab-running" aria-label="Running" />}
      {open?.readOnly && <span className="ro-mini">RO</span>}
      <button
        className="tab-close close"
        onClick={(e) => {
          e.stopPropagation()
          props.onClose()
        }}
        title={keys.title('Close tab', 'closeTab')}
      >
        <X size={11} />
      </button>
    </div>
  )
}

function TabPane({ tab }: { tab: EditorTab }): JSX.Element {
  const fontSize = useSettingsStore((s) => s.settings.editor.fontSize)
  const tabSize = useSettingsStore((s) => s.settings.editor.tabSize)
  const setSql = useEditorStore((s) => s.setSql)
  const loadMore = useEditorStore((s) => s.loadMore)
  const applyEdit = useEditorStore((s) => s.applyEdit)
  const saveEdits = useEditorStore((s) => s.saveEdits)
  const discardEdits = useEditorStore((s) => s.discardEdits)
  const exportResult = useEditorStore((s) => s.exportResult)
  const reloadBrowse = useEditorStore((s) => s.reloadBrowse)
  const setViewMode = useEditorStore((s) => s.setViewMode)
  const openQueryForTab = useEditorStore((s) => s.openQueryForTab)

  // Load restored browse tabs once. Never again after an error: that would retry
  // in a loop and open connections until the server refuses (see retryFailedLoads).
  useEffect(() => {
    if (tab.kind === 'browse' && !tab.result && !tab.error && !tab.running && tab.connectionId && tab.browseTarget) {
      void reloadBrowse(tab.id)
    }
  }, [tab.id, tab.kind, tab.result, tab.error, tab.running, tab.connectionId, tab.browseTarget, reloadBrowse])

  const readOnly = useConnectionsStore(
    (s) => (tab.connectionId ? s.openInfo[tab.connectionId]?.readOnly : false) ?? false
  )
  const conn = useConnectionsStore((s) =>
    tab.connectionId ? s.connections.find((c) => c.id === tab.connectionId) : undefined
  )

  const isStructureView = tab.viewMode === 'structure' && tab.connectionId && tab.browseTarget

  return (
    <div className="tab-pane">
      {conn?.accessMode === 'read-only' && (
        <div className="readonly-banner">
          READ ONLY — {conn.name}. Data and schema modifications are disabled.
        </div>
      )}

      {tab.browseTarget && (
        <div className="tab-view-mode-bar">
          <div className="mode-segmented-control">
            <button
              className={'mode-btn' + (!isStructureView ? ' active' : '')}
              onClick={() => setViewMode(tab.id, 'data')}
            >
              <Table size={12} />
              <span>Data Grid</span>
            </button>
            <button
              className={'mode-btn' + (isStructureView ? ' active' : '')}
              onClick={() => setViewMode(tab.id, 'structure')}
            >
              <Layers size={12} />
              <span>Structure & Indexes</span>
            </button>
          </div>
          <button
            className="mode-btn mode-query-btn"
            onClick={() => openQueryForTab(tab.id)}
            title="Open a SQL query page for this table (uses the current filters)"
          >
            <SquareTerminal size={12} />
            <span>SQL Query</span>
          </button>
        </div>
      )}

      {isStructureView ? (
        <TableStructureView
          tabId={tab.id}
          connectionId={tab.connectionId!}
          target={tab.browseTarget!}
          onBackToData={() => setViewMode(tab.id, 'data')}
        />
      ) : tab.kind === 'browse' ? (
        <div className="browse-data-view">
          <FilterBar tab={tab} />
          <div className="pane-result">
            <ResultTable
              tab={tab}
              readOnly={readOnly}
              onLoadMore={() => void loadMore(tab.id)}
              onApplyEdit={(rk, col, oldV, newV, pk) => applyEdit(tab.id, rk, col, oldV, newV, pk)}
              onSaveEdits={() => void saveEdits(tab.id)}
              onDiscardEdits={() => discardEdits(tab.id)}
              onExport={(fmt, scope, to) => void exportResult(tab.id, fmt, scope, to)}
            />
          </div>
        </div>
      ) : (
        <PanelGroup direction="vertical" autoSaveId={PANEL_IDS.editorSplit}>
          <Panel defaultSize={45} minSize={20}>
            <div className="pane-editor">
              <SqlEditor
                tabId={tab.id}
                doc={tab.sql}
                connectionId={tab.connectionId}
                fontSize={fontSize}
                tabSize={tabSize}
                readOnly={false}
                errorPosition={tab.error?.position}
                onChange={(doc) => setSql(tab.id, doc, true)}
              />
            </div>
          </Panel>
          <PanelResizeHandle className="resize-h" />
          <Panel defaultSize={55} minSize={20}>
            <div className="pane-result">
              <PlanOrResult tab={tab}>
                <ResultTable
                  tab={tab}
                  readOnly={readOnly}
                  onLoadMore={() => void loadMore(tab.id)}
                  onApplyEdit={(rk, col, oldV, newV, pk) => applyEdit(tab.id, rk, col, oldV, newV, pk)}
                  onSaveEdits={() => void saveEdits(tab.id)}
                  onDiscardEdits={() => discardEdits(tab.id)}
                  onExport={(fmt, scope, to) => void exportResult(tab.id, fmt, scope, to)}
                />
              </PlanOrResult>
            </div>
          </Panel>
        </PanelGroup>
      )}
    </div>
  )
}

/** an EXPLAIN result as a plan, if it is one */
function planOf(result: ExecuteResult | null): PlanDoc | null {
  if (!result) return null
  if (result.planJson) {
    try {
      return parsePlanJson(result.planJson)
    } catch {
      return null
    }
  }
  const cols = result.columns ?? result.page?.columns
  // PostgreSQL names the column QUERY PLAN; MySQL's EXPLAIN FORMAT=TREE / ANALYZE, EXPLAIN
  const name = cols?.length === 1 ? cols[0].name : null
  // SQLite's EXPLAIN QUERY PLAN, typed into the editor
  if (result.page && !result.page.hasMore && cols?.map((c) => c.name).join() === 'id,parent,notused,detail') {
    return planFromResultRows(
      sqlitePlanLines(result.page.rows.map((r) => ({ id: Number(r.id), parent: Number(r.parent), detail: String(r.detail) })))
    )
  }
  if (!result.page || (name !== 'QUERY PLAN' && name !== 'EXPLAIN')) return null
  // only part of a long plan is loaded: a tree of it would be wrong
  if (result.page.hasMore) return null
  const lines = result.page.rows.map((r) => {
    const v = r[name]
    return typeof v === 'string' ? v : JSON.stringify(v)
  })
  return planFromResultRows(lines)
}

/** plans show as a tree, with a switch to the plain rows */
function PlanOrResult({ tab, children }: { tab: EditorTab; children: JSX.Element }): JSX.Element {
  const doc = useMemo(() => planOf(tab.result), [tab.result])
  const [view, setView] = useState<'tree' | 'text'>('tree')
  // a new plan opens as a tree
  useEffect(() => setView('tree'), [doc])
  if (!doc || tab.running || tab.error) return children
  return (
    <div className="plan-pane">
      <div className="plan-switch">
        <span className="result-status ok">Plan</span>
        <div className="plan-switch-buttons" role="tablist">
          <button type="button" className={'mode-btn' + (view === 'tree' ? ' active' : '')} onClick={() => setView('tree')}>
            Tree
          </button>
          <button type="button" className={'mode-btn' + (view === 'text' ? ' active' : '')} onClick={() => setView('text')}>
            Text
          </button>
        </div>
      </div>
      <div className="plan-pane-body">{view === 'tree' ? <PlanView doc={doc} /> : children}</div>
    </div>
  )
}
