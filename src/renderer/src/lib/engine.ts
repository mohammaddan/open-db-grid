// Which engine a connection runs, and what the app offers for it.

import type { DatabaseEngine } from '@shared/models/connection'
import { dialectOfEngine, type SqlDialect } from '@shared/sql/dialect'
import { dialectForEngine, type SqlDialectId } from '@shared/sql/formatter'
import { useConnectionsStore } from '@renderer/state/connections'

/** features some engines don't have yet (MySQL: one-transaction runs; SQLite: the designer, diff, EXPLAIN ANALYZE) */
export type EngineFeature = 'designer' | 'import' | 'diff' | 'explain' | 'explainAnalyze' | 'scriptTransaction'

const FEATURE_NAMES: Record<EngineFeature, string> = {
  designer: 'The table designer',
  import: 'File import',
  diff: 'Schema diff',
  explain: 'Query plans',
  explainAnalyze: 'Explain Analyze',
  scriptTransaction: '"One transaction"'
}

const UNSUPPORTED: Record<DatabaseEngine, ReadonlySet<EngineFeature>> = {
  postgresql: new Set(),
  mysql: new Set(['scriptTransaction']),
  sqlite: new Set(['designer', 'diff', 'explainAnalyze'])
}

export const ENGINE_LABELS: Record<DatabaseEngine, string> = { postgresql: 'PostgreSQL', mysql: 'MySQL', sqlite: 'SQLite' }

export function engineOf(connectionId: string | null | undefined): DatabaseEngine {
  if (!connectionId) return 'postgresql'
  return useConnectionsStore.getState().connections.find((c) => c.id === connectionId)?.driver ?? 'postgresql'
}

/** how SQL for this connection is split, classified and quoted */
export function dialectOf(connectionId: string | null | undefined): SqlDialect {
  return dialectOfEngine(engineOf(connectionId))
}

/** the formatter's dialect for this connection */
export function formatDialectOf(connectionId: string | null | undefined): SqlDialectId {
  return dialectForEngine(engineOf(connectionId))
}

export function supports(connectionId: string | null | undefined, feature: EngineFeature): boolean {
  return !UNSUPPORTED[engineOf(connectionId)].has(feature)
}

/** why a feature is missing here, or null when it isn't */
export function unsupportedReason(connectionId: string | null | undefined, feature: EngineFeature): string | null {
  if (supports(connectionId, feature)) return null
  return `${FEATURE_NAMES[feature]} is not available for ${ENGINE_LABELS[engineOf(connectionId)]} connections yet.`
}

/** React: the engine of a connection, updating when connections change */
export function useEngine(connectionId: string | null | undefined): DatabaseEngine {
  return useConnectionsStore((s) => (connectionId ? s.connections.find((c) => c.id === connectionId)?.driver : undefined) ?? 'postgresql')
}
