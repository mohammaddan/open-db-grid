// Lazy database explorer. Nodes load asynchronously per level; refresh at
// every level; double-click a table/view to open a Browse Data tab.

import { useShortcutKeys } from '@renderer/lib/shortcuts'
import { useEffect, useState } from 'react'
import {
  RefreshCw,
  ChevronDown,
  ChevronRight,
  Loader2,
  Database,
  Layers,
  Table,
  Eye,
  Boxes,
  Code2,
  Hash,
  Shapes,
  Puzzle,
  List,
  Key,
  Link2,
  Shield,
  Zap,
  FolderTree,
  Search,
  X
} from 'lucide-react'
import type { ExplorerNode, TableSearchResult } from '@shared/models/explorer'
import { useExplorerStore } from '@renderer/state/explorer'
import { engineOf, supports } from '@renderer/lib/engine'
import { useConnectionsStore } from '@renderer/state/connections'
import { useEditorStore } from '@renderer/state/editor'
import { useUiStore } from '@renderer/state/ui'
import { useContextMenu, ContextMenuView, type ContextMenuItem } from './ContextMenu'

const ICONS: Record<string, JSX.Element> = {
  connection: <Database size={12} />,
  databases: <Database size={12} />,
  database: <Database size={12} />,
  schemas: <Layers size={12} />,
  schema: <Layers size={12} />,
  tables: <Table size={12} />,
  table: <Table size={12} />,
  views: <Eye size={12} />,
  view: <Eye size={12} />,
  matviews: <Boxes size={12} />,
  matview: <Boxes size={12} />,
  functions: <Code2 size={12} />,
  function: <Code2 size={12} />,
  procedures: <Code2 size={12} />,
  procedure: <Code2 size={12} />,
  sequences: <Hash size={12} />,
  sequence: <Hash size={12} />,
  types: <Shapes size={12} />,
  type: <Shapes size={12} />,
  extensions: <Puzzle size={12} />,
  extension: <Puzzle size={12} />,
  columns: <List size={12} />,
  column: <List size={12} />,
  index: <Zap size={12} />,
  indexes: <Zap size={12} />,
  'foreign-keys': <Link2 size={12} />,
  'foreign-key': <Key size={12} />,
  constraints: <Shield size={12} />,
  constraint: <Shield size={12} />,
  triggers: <Zap size={12} />,
  trigger: <Zap size={12} />,
  catalog: <FolderTree size={12} />
}

export function ExplorerPanel(): JSX.Element {
  const keys = useShortcutKeys()
  const connections = useConnectionsStore((s) => s.connections)
  const openInfo = useConnectionsStore((s) => s.openInfo)
  const selectedId = useConnectionsStore((s) => s.selectedId)
  const switchDatabase = useConnectionsStore((s) => s.switchDatabase)

  const activeConnectionId = useExplorerStore((s) => s.activeConnectionId)
  const setActiveConnection = useExplorerStore((s) => s.setActiveConnection)
  const refresh = useExplorerStore((s) => s.refresh)
  const rootChildren = useExplorerStore((s) =>
    activeConnectionId ? s.childrenByKey[activeConnectionId + ':'] : undefined
  )
  const failedError = useExplorerStore((s) =>
    activeConnectionId ? s.failedKeys[activeConnectionId + ':'] : undefined
  )
  const loadingKey = useExplorerStore((s) => s.loadingKey)
  const { menu, open, close } = useContextMenu()

  const [databases, setDatabases] = useState<string[]>([])
  const [loadingDbs, setLoadingDbs] = useState(false)
  const [switchingDb, setSwitchingDb] = useState(false)
  const [tableFilter, setTableFilter] = useState('')
  const [filteredTables, setFilteredTables] = useState<TableSearchResult[]>([])
  const [searchingTables, setSearchingTables] = useState(false)

  const openBrowse = useEditorStore((s) => s.openBrowse)
  const openStructure = useEditorStore((s) => s.openStructure)

  const currentConn = connections.find((c) => c.id === activeConnectionId)
  const currentDb = currentConn?.config.database ?? ''

  // Filter tables by name effect
  useEffect(() => {
    const q = tableFilter.trim()
    if (!q || !activeConnectionId) {
      setFilteredTables([])
      setSearchingTables(false)
      return
    }

    setSearchingTables(true)
    const timer = setTimeout(async () => {
      try {
        const results = await window.api.explorer.searchTables(activeConnectionId, q)
        setFilteredTables(results)
      } catch {
        setFilteredTables([])
      } finally {
        setSearchingTables(false)
      }
    }, 150)

    return () => clearTimeout(timer)
  }, [tableFilter, activeConnectionId])

  // Auto-select initial connection if none selected
  useEffect(() => {
    if (!activeConnectionId && connections.length > 0) {
      const firstOpen = Object.keys(openInfo)[0]
      const chosen = firstOpen || selectedId || connections[0].id
      setActiveConnection(chosen)
    }
  }, [activeConnectionId, connections, openInfo, selectedId, setActiveConnection])

  // Sync with sidebar selection
  useEffect(() => {
    if (selectedId && selectedId !== activeConnectionId) {
      setActiveConnection(selectedId)
    }
  }, [selectedId, activeConnectionId, setActiveConnection])

  // Fetch databases for the active connection
  const fetchDatabases = async (connId: string, force = false) => {
    setLoadingDbs(true)
    try {
      const nodes = await window.api.explorer.children({
        connectionId: connId,
        parentKey: 'databases',
        forceRefresh: force
      })
      const names = nodes.filter((n) => n.kind === 'database').map((n) => n.name)
      if (names.length > 0) {
        setDatabases(names)
      }
    } catch {
      const curr = connections.find((c) => c.id === connId)?.config.database
      if (curr) setDatabases([curr])
    } finally {
      setLoadingDbs(false)
    }
  }

  useEffect(() => {
    if (activeConnectionId) {
      void fetchDatabases(activeConnectionId)
    } else {
      setDatabases([])
    }
  }, [activeConnectionId])

  // Switch database on change and refresh schemas, tables, etc.
  const handleSwitchDb = async (newDb: string) => {
    if (!activeConnectionId || !newDb || !currentConn || newDb === currentDb || switchingDb) return
    setSwitchingDb(true)
    try {
      // tabs are scoped per connection + database; the store swaps them
      await switchDatabase(currentConn.id, newDb)
    } finally {
      setSwitchingDb(false)
    }
  }

  const handleRefresh = async () => {
    if (!activeConnectionId) return
    void fetchDatabases(activeConnectionId, true)
    void refresh(activeConnectionId)
  }

  const displayDbs = databases.includes(currentDb)
    ? databases
    : [currentDb, ...databases].filter(Boolean)

  return (
    <div className="panel explorer-panel">
      <div className="panel-header">
        <span className="panel-title">Explorer</span>
        <select
          className="explorer-conn-select"
          value={activeConnectionId ?? ''}
          onChange={(e) => setActiveConnection(e.target.value || null)}
        >
          <option value="">No connection</option>
          {connections.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
              {openInfo[c.id] ? ' ●' : ''}
            </option>
          ))}
        </select>
        <button
          className="btn icon-only"
          title={keys.title('Refresh metadata', 'refreshExplorer')}
          disabled={!activeConnectionId || switchingDb}
          onClick={handleRefresh}
        >
          {loadingKey === activeConnectionId + ':' || loadingDbs || switchingDb ? (
            <Loader2 size={12} className="spin" />
          ) : (
            <RefreshCw size={12} />
          )}
        </button>
      </div>

      {/* Database dropdown bar: reconnects to another PostgreSQL database
          (MySQL lists every database in the tree instead, SQLite is one file) */}
      {activeConnectionId && engineOf(activeConnectionId) === 'postgresql' && (
        <div className="explorer-db-bar">
          <Database size={12} className="db-icon" />
          <span className="db-label">Database:</span>
          <select
            className="explorer-db-select"
            value={currentDb}
            disabled={switchingDb || displayDbs.length === 0}
            onChange={(e) => void handleSwitchDb(e.target.value)}
          >
            {displayDbs.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
          {switchingDb && <Loader2 size={11} className="spin db-switching-spinner" />}
        </div>
      )}

      {/* Table Filter Search Bar */}
      {activeConnectionId && (
        <div className="explorer-filter-bar">
          <div className="explorer-filter-input-wrap">
            <Search size={11} className="explorer-filter-icon" />
            <input
              className="explorer-filter-input"
              placeholder="Filter tables by name…"
              value={tableFilter}
              onChange={(e) => setTableFilter(e.target.value)}
            />
            {tableFilter && (
              <button
                className="filter-clear-btn"
                onClick={() => setTableFilter('')}
                title="Clear table filter"
              >
                <X size={10} />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="tree">
        {!activeConnectionId && (
          <div className="tree-empty">
            {connections.length === 0 ? 'No connections available.' : 'Select a connection above.'}
          </div>
        )}
        {activeConnectionId && failedError && (
          <div className="tree-empty" style={{ flexDirection: 'column', gap: 8, padding: '16px 10px', color: 'var(--danger)' }}>
            <span style={{ textAlign: 'center', fontSize: 11.5 }}>{failedError}</span>
            <button className="btn" onClick={handleRefresh}>
              <RefreshCw size={12} /> Retry
            </button>
          </div>
        )}

        {/* Filtered Tables View */}
        {activeConnectionId && !failedError && tableFilter.trim() !== '' && (
          <div className="filtered-tables-list">
            <div className="filtered-tables-header">
              <span>Matching Tables</span>
              <span className="badge">{filteredTables.length}</span>
            </div>
            {searchingTables ? (
              <div className="tree-empty">
                <Loader2 size={12} className="spin" /> Searching tables…
              </div>
            ) : filteredTables.length === 0 ? (
              <div className="tree-empty">No tables match &quot;{tableFilter}&quot;</div>
            ) : (
              filteredTables.map((t) => (
                <div
                  key={`${t.schema}:${t.name}`}
                  className="filtered-table-row"
                  title={t.comment ? `${t.schema}.${t.name} — ${t.comment}` : `${t.schema}.${t.name}`}
                  onDoubleClick={() => void openBrowse(activeConnectionId, { schema: t.schema, table: t.name })}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    open(e, [
                      {
                        label: 'Browse Data',
                        action: () => void openBrowse(activeConnectionId, { schema: t.schema, table: t.name })
                      },
                      {
                        label: 'View Structure',
                        action: () => void openStructure(activeConnectionId, { schema: t.schema, table: t.name })
                      },
                      ...(canDesign(activeConnectionId) && (!t.kind || t.kind === 'table')
                        ? [
                            {
                              label: 'Edit Table…',
                              action: () =>
                                useUiStore.getState().openDesigner({ connectionId: activeConnectionId, schema: t.schema, table: t.name })
                            }
                          ]
                        : []),
                      ...(canImport(activeConnectionId) && (!t.kind || t.kind === 'table')
                        ? [
                            {
                              label: 'Import Data…',
                              action: () =>
                                useUiStore.getState().openImport({
                                  connectionId: activeConnectionId,
                                  target: { schema: t.schema, table: t.name }
                                })
                            }
                          ]
                        : []),
                      {
                        label: 'Copy Name',
                        action: () => void navigator.clipboard.writeText(t.name)
                      }
                    ])
                  }}
                >
                  <Table size={12} className="filtered-table-icon" />
                  <span className="filtered-table-name">{t.name}</span>
                  <span className="schema-pill">{t.schema}</span>
                </div>
              ))
            )}
          </div>
        )}

        {/* Standard Tree View (when not filtering by table name) */}
        {activeConnectionId &&
          !failedError &&
          tableFilter.trim() === '' &&
          (rootChildren ?? [])
            .filter((node) => node.kind !== 'databases' && node.key !== 'databases')
            .map((node) => (
              <ExplorerNodeRow key={node.key} node={node} depth={0} onMenu={open} />
            ))}
        {activeConnectionId && !failedError && tableFilter.trim() === '' && rootChildren === undefined && (
          <div className="tree-empty">
            <Loader2 size={12} className="spin" /> loading metadata…
          </div>
        )}
      </div>
      {menu && <ContextMenuView menu={menu} onClose={close} />}
    </div>
  )
}

function ExplorerNodeRow(props: {
  node: ExplorerNode
  depth: number
  onMenu: (e: React.MouseEvent, items: ContextMenuItem[]) => void
}): JSX.Element {
  const { node, depth } = props
  const connId = useExplorerStore((s) => s.activeConnectionId) ?? ''
  const expanded = useExplorerStore((s) => s.isExpanded(connId, node.key))
  const toggle = useExplorerStore((s) => s.toggle)
  const loadChildren = useExplorerStore((s) => s.loadChildren)
  const openBrowse = useEditorStore((s) => s.openBrowse)
  const openStructure = useEditorStore((s) => s.openStructure)
  const children = useExplorerStore((s) => s.childrenByKey[connId + ':' + node.key])
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuItem[] } | null>(null)

  const browseable = ['table', 'view', 'matview'].includes(node.kind)

  function resolveTarget(): { schema: string; table: string } {
    if (node.meta?.schema && node.meta?.table) {
      return { schema: String(node.meta.schema), table: String(node.meta.table) }
    }
    const parts = node.key.split(':')
    return { schema: parts[1] ?? 'public', table: parts[2] ?? node.name }
  }

  function buildMenu(): ContextMenuItem[] {
    const target = resolveTarget()
    // a schema, or its Tables folder, offers a new table
    const newTableSchema =
      node.kind === 'schema' ? node.name : node.key.startsWith('tables:') ? node.key.slice('tables:'.length) : null
    return [
      ...(browseable
        ? [
            {
              label: 'Browse Data',
              action: () => {
                void openBrowse(connId, target)
              }
            },
            {
              label: 'View Structure',
              action: () => {
                void openStructure(connId, target)
              }
            },
            ...(node.kind === 'table' && canDesign(connId)
              ? [
                  {
                    label: 'Edit Table…',
                    action: () => useUiStore.getState().openDesigner({ connectionId: connId, ...target })
                  }
                ]
              : []),
            ...(node.kind === 'table' && canImport(connId)
              ? [
                  {
                    label: 'Import Data…',
                    action: () => useUiStore.getState().openImport({ connectionId: connId, target })
                  }
                ]
              : [])
          ]
        : []),
      ...(newTableSchema && canDesign(connId)
        ? [
            {
              label: 'New Table…',
              action: () => useUiStore.getState().openDesigner({ connectionId: connId, schema: newTableSchema })
            }
          ]
        : []),
      ...(newTableSchema && canImport(connId)
        ? [
            {
              label: 'New Table from File…',
              action: () => useUiStore.getState().openTableFromFile({ connectionId: connId, schema: newTableSchema })
            }
          ]
        : []),
      // reading is all these do: offered on read-only connections too
      ...(newTableSchema
        ? [
            {
              label: 'Export Tables…',
              action: () => useUiStore.getState().openExportTables({ connectionId: connId, schema: newTableSchema })
            }
          ]
        : []),
      ...(node.kind === 'schema' && supports(connId, 'diff')
        ? [
            {
              label: 'Compare with…',
              action: () => useUiStore.getState().openDiff({ connectionId: connId, schema: node.name })
            }
          ]
        : []),
      {
        label: 'Refresh',
        separatorBefore: browseable,
        action: () => void loadChildren(connId, node.key, true)
      },
      { label: 'Copy Name', action: () => void navigator.clipboard.writeText(node.name) }
    ]
  }

  return (
    <>
      <div
        className={'tree-row' + (expanded ? ' expanded' : '')}
        style={{ paddingLeft: 6 + depth * 13 }}
        onClick={() => node.hasChildren && connId && void toggle(connId, node)}
        onDoubleClick={() => {
          if (browseable && connId) {
            void openBrowse(connId, resolveTarget())
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setMenu({ x: e.clientX, y: e.clientY, items: buildMenu() })
        }}
      >
        <span className="chevron">
          {node.hasChildren ?
            children === undefined && expanded ? (
              <Loader2 size={11} className="spin" />
            ) : expanded ? (
              <ChevronDown size={11} />
            ) : (
              <ChevronRight size={11} />
            ) : null}
        </span>
        <span className="icon">{ICONS[node.kind] ?? <FolderTree size={12} />}</span>
        <span className="label" title={node.comment ?? node.name}>
          {node.name}
        </span>
        {typeof node.count === 'number' && <span className="badge">{node.count}</span>}
      </div>
      {expanded &&
        (children ?? []).map((child) => (
          <ExplorerNodeRow key={child.key} node={child} depth={depth + 1} onMenu={props.onMenu} />
        ))}
      {menu && <ContextMenuView menu={menu} onClose={() => setMenu(null)} />}
    </>
  )
}

/** import and the designer are offered on writable connections whose engine has them */
function writable(connectionId: string | null, feature: 'import' | 'designer'): boolean {
  if (!connectionId) return false
  const conn = useConnectionsStore.getState().connections.find((c) => c.id === connectionId)
  return Boolean(conn) && conn?.accessMode !== 'read-only' && supports(connectionId, feature)
}
const canImport = (connectionId: string | null): boolean => writable(connectionId, 'import')
const canDesign = (connectionId: string | null): boolean => writable(connectionId, 'designer')
