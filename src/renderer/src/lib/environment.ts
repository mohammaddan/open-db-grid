// Which environment the window shows: the connection of the active tab, or the
// selected connection when no tab is open (the same one the title bar names).

import { connectionEnvironment, type ConnectionEnvironment, type DbConnection } from '@shared/models/connection'
import { useConnectionsStore } from '@renderer/state/connections'
import { useEditorStore } from '@renderer/state/editor'
import { useSettingsStore } from '@renderer/state/settings'

export function useActiveConnection(): DbConnection | undefined {
  const tabConnId = useEditorStore((s) => s.tabs.find((t) => t.id === s.activeId)?.connectionId)
  const selectedId = useConnectionsStore((s) => s.selectedId)
  const connId = tabConnId ?? selectedId
  return useConnectionsStore((s) => (connId ? s.connections.find((c) => c.id === connId) : undefined))
}

/** the environment of a connection, under the current settings */
export function useEnvironment(conn: DbConnection | undefined): ConnectionEnvironment {
  const tags = useSettingsStore((s) => s.settings.appearance.tintFromTags)
  return connectionEnvironment(conn, { tags })
}

/** one line saying why a connection counts as production */
export function productionTitle(conn: DbConnection, env: ConnectionEnvironment): string {
  if (env?.kind !== 'production') return ''
  return env.byTag
    ? `${conn.name} is tagged production. Tick "Production" in the connection to also confirm risky statements.`
    : `${conn.name} is marked as production: risky statements ask first.`
}
