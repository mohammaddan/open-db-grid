import { create } from 'zustand'
import { STORAGE_KEYS } from '@renderer/lib/storageKeys'
import type {
  DbConnection,
  ConnectionGroup,
  ConnectionTestResult,
  OpenConnectionInfo
} from '@shared/models/connection'
import { useUiStore } from './ui'
import { extractApiError } from '@renderer/lib/api'

import { useExplorerStore } from './explorer'
import { useEditorStore } from './editor'

interface ConnectionsState {
  connections: DbConnection[]
  groups: ConnectionGroup[]
  openInfo: Record<string, OpenConnectionInfo>
  /** connections with a connect() in flight */
  connecting: Record<string, boolean>
  selectedId: string | null
  filter: string
  expandedGroups: Set<string>

  init: () => Promise<void>
  refreshOpen: () => Promise<void>
  saveConnection: (
    conn: DbConnection,
    password?: string
  ) => Promise<DbConnection | null>
  testConnection: (conn: DbConnection, password?: string) => Promise<ConnectionTestResult>
  removeConnection: (id: string) => Promise<void>
  duplicateConnection: (id: string) => Promise<void>
  connect: (id: string) => Promise<boolean>
  /** point a connection at another database on the same server and reconnect */
  switchDatabase: (id: string, database: string) => Promise<boolean>
  disconnect: (id: string) => Promise<void>
  select: (id: string | null) => void
  setFilter: (f: string) => void
  setExpanded: (groupId: string, expanded: boolean) => void
  addGroup: (name: string, parentId: string | null) => Promise<void>
  renameGroup: (id: string, name: string) => Promise<void>
  deleteGroup: (id: string) => Promise<void>
  moveGroup: (id: string, newParentId: string | null, order: number) => Promise<void>
  moveConnection: (connectionId: string, groupId: string | null, order?: number) => Promise<void>
  renameConnection: (id: string, name: string) => Promise<void>
}

/** what failed to load while the connection could not be opened gets one more try */
function retryAfterOpen(id: string): void {
  useEditorStore.getState().retryFailedLoads(id)
  const explorer = useExplorerStore.getState()
  // loads the tree only when it is still missing
  if (explorer.activeConnectionId === id) explorer.setActiveConnection(id)
}

export const useConnectionsStore = create<ConnectionsState>((set, get) => ({
  connections: [],
  groups: [],
  openInfo: {},
  connecting: {},
  selectedId: null,
  filter: '',
  expandedGroups: new Set<string>(),

  async init() {
    try {
      const [connections, groups, open] = await Promise.all([
        window.api.connections.list(),
        window.api.groups.list(),
        window.api.connections.listOpen()
      ])
      const savedSelectedId = localStorage.getItem(STORAGE_KEYS.lastSelectedConnection)
      const initialSelectedId =
        savedSelectedId && connections.some((c) => c.id === savedSelectedId)
          ? savedSelectedId
          : connections[0]?.id ?? null

      set({
        connections,
        groups,
        openInfo: Object.fromEntries(open.map((o) => [o.connectionId, o])),
        selectedId: initialSelectedId
      })
      if (initialSelectedId) {
        useExplorerStore.getState().setActiveConnection(initialSelectedId)
        useEditorStore.getState().switchConnection(initialSelectedId)
      }
    } catch {
      useUiStore.getState().pushToast('error', 'Failed to load connections.')
    }
  },

  /** Re-syncs which connections are open — picks up auto-opens that happened
   * in the main process (explorer/execute ensureSession) without user connect. */
  async refreshOpen() {
    try {
      const open = await window.api.connections.listOpen()
      const before = get().openInfo
      set({ openInfo: Object.fromEntries(open.map((o) => [o.connectionId, o])) })
      for (const o of open) if (!before[o.connectionId]) retryAfterOpen(o.connectionId)
    } catch {
      /* non-fatal: badge state only */
    }
  },

  async saveConnection(conn, password) {
    try {
      const saved = await window.api.connections.save({
        connection: conn,
        password: password ?? undefined
      })
      const list = get().connections.filter((c) => c.id !== saved.id)
      set({ connections: [...list, saved] })
      if (password) {
        retryAfterOpen(saved.id)
        const { savesPasswords } = await window.api.app.info()
        if (!savesPasswords) {
          useUiStore
            .getState()
            .pushToast('error', 'No system keyring was found: this password is forgotten when the app closes.')
        }
      }
      return saved
    } catch (err) {
      useUiStore.getState().pushToast('error', extractApiError(err).message)
      return null
    }
  },

  async testConnection(conn, password) {
    return window.api.connections.test({ check: conn, password: password ?? undefined })
  },

  async removeConnection(id) {
    await window.api.connections.remove(id)
    if (get().selectedId === id) {
      localStorage.removeItem(STORAGE_KEYS.lastSelectedConnection)
    }
    set((s) => ({
      connections: s.connections.filter((c) => c.id !== id),
      openInfo: { ...s.openInfo },
      selectedId: s.selectedId === id ? null : s.selectedId
    }))
    delete get().openInfo[id]
    set({ openInfo: { ...get().openInfo } })
    useEditorStore.getState().removeConnectionTabs(id)
  },

  async duplicateConnection(id) {
    const copy = await window.api.connections.duplicate(id)
    set((s) => ({ connections: [...s.connections, copy] }))
  },

  async connect(id) {
    const setConnecting = (on: boolean): void =>
      set((s) => {
        const connecting = { ...s.connecting }
        if (on) connecting[id] = true
        else delete connecting[id]
        return { connecting }
      })
    setConnecting(true)
    try {
      const info = await window.api.connections.connect(id)
      set((s) => ({
        openInfo: { ...s.openInfo, [id]: info },
        selectedId: id
      }))
      retryAfterOpen(id)
      return true
    } catch (err) {
      useUiStore.getState().pushToast('error', extractApiError(err).message)
      return false
    } finally {
      setConnecting(false)
    }
  },

  async switchDatabase(id, database) {
    const conn = get().connections.find((c) => c.id === id)
    if (!conn || !database || conn.config.database === database) return Boolean(conn)
    const editor = useEditorStore.getState()
    const dirty = editor.tabs.some(
      (t) => t.connectionId === id && (t.database ?? conn.config.database) === conn.config.database && t.pending.length > 0
    )
    if (dirty) {
      useUiStore
        .getState()
        .pushToast('error', 'Save or discard pending edits before switching database.')
      return false
    }
    try {
      // release the old database's pool before re-pointing the connection
      await window.api.connections.disconnect(id).catch(() => undefined)
      const saved = await get().saveConnection({ ...conn, config: { ...conn.config, database } })
      if (!saved) throw new Error('Failed to update connection database.')
      useEditorStore.getState().onDatabaseSwitched(id, conn.config.database, database)
      await get().connect(id)
      useExplorerStore.getState().clearCache(id)
      await useExplorerStore.getState().refresh(id)
      useUiStore.getState().pushToast('success', `Switched to database "${database}"`)
      return true
    } catch (err) {
      useUiStore
        .getState()
        .pushToast('error', `Failed to switch database: ${extractApiError(err).message}`)
      return false
    }
  },

  async disconnect(id) {
    await window.api.connections.disconnect(id)
    const info = { ...get().openInfo }
    delete info[id]
    set({ openInfo: info })
  },

  select(id) {
    if (id) {
      localStorage.setItem(STORAGE_KEYS.lastSelectedConnection, id)
    } else {
      localStorage.removeItem(STORAGE_KEYS.lastSelectedConnection)
    }
    set({ selectedId: id })
  },

  setFilter(f) {
    set({ filter: f })
  },

  setExpanded(groupId, expanded) {
    const next = new Set(get().expandedGroups)
    if (expanded) next.add(groupId)
    else next.delete(groupId)
    set({ expandedGroups: next })
  },

  async addGroup(name, parentId) {
    const id = crypto.randomUUID()
    const group: ConnectionGroup = { id, name, parentId, collapsed: false, order: get().groups.length }
    await window.api.groups.save(group)
    set((s) => ({ groups: [...s.groups, group] }))
  },

  async renameGroup(id, name) {
    const group = get().groups.find((g) => g.id === id)
    if (!group) return
    const updated = { ...group, name }
    await window.api.groups.save(updated)
    set((s) => ({ groups: s.groups.map((g) => (g.id === id ? updated : g)) }))
  },

  async deleteGroup(id) {
    await window.api.groups.remove(id)
    set((s) => ({ groups: s.groups.filter((g) => g.id !== id) }))
  },

  async moveGroup(id, newParentId, order) {
    await window.api.groups.move(id, newParentId, order)
    set((s) => ({
      groups: s.groups.map((g) => (g.id === id ? { ...g, parentId: newParentId, order } : g))
    }))
  },

  async moveConnection(connectionId, groupId, order) {
    const conn = get().connections.find((c) => c.id === connectionId)
    if (!conn) return
    // persist via save (keeps secretId)
    await get().saveConnection({ ...conn, groupId, order: order ?? conn.order ?? 0 })
  },

  async renameConnection(id, name) {
    const conn = get().connections.find((c) => c.id === id)
    if (!conn) return
    await get().saveConnection({ ...conn, name })
  }
}))