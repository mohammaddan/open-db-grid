// Table and column suggestions for the SQL editor. Columns come from the
// database when the query names a table, whether or not the explorer has
// opened it; everything else is what the explorer has loaded.

import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import { engineOf } from './engine'
import { useConnectionsStore } from '@renderer/state/connections'
import { useExplorerStore } from '@renderer/state/explorer'
import { completionScope, nameForSql, startsKeyword, tableNamed, type ScopeTable } from '@shared/sql/completionScope'
import type { SqlDialect } from '@shared/sql/dialect'
import type { ExplorerNode } from '@shared/models/explorer'

/** short, so that a column added a moment ago shows up */
const KEEP_MS = 15_000
const MAX_TABLES = 12
/** outside FROM and the like, shorter words mean columns and keywords */
const SEARCH_FROM_LETTERS = 3

const cache = new Map<string, { at: number; value: Promise<Completion[]> }>()

/** one request per key at a time; what fails is an empty list, never a message while typing */
function remember(connectionId: string, key: string, load: () => Promise<Completion[]>): Promise<Completion[]> {
  const database = useConnectionsStore.getState().connections.find((c) => c.id === connectionId)?.config.database
  const full = JSON.stringify([connectionId, database, key])
  const now = Date.now()
  const known = cache.get(full)
  if (known && now - known.at < KEEP_MS) return known.value
  for (const [k, v] of cache) if (now - v.at >= KEEP_MS) cache.delete(k)
  const value = load().catch(() => [])
  cache.set(full, { at: now, value })
  return value
}

const written = (name: string, dialect: SqlDialect): Pick<Completion, 'label' | 'apply'> => {
  const apply = nameForSql(name, dialect)
  return apply === name ? { label: name } : { label: name, apply }
}

function columnsOf(connectionId: string, table: Pick<ScopeTable, 'schema' | 'table'>, dialect: SqlDialect): Promise<Completion[]> {
  return remember(connectionId, JSON.stringify(['columns', table.schema ?? null, table.table]), async () =>
    (await window.api.explorer.columns(connectionId, { schema: table.schema, table: table.table })).map((c) => ({
      ...written(c.name, dialect),
      type: 'property',
      detail: c.dataType
    }))
  )
}

function tablesOf(connectionId: string, schema: string, dialect: SqlDialect): Promise<Completion[]> {
  return remember(connectionId, JSON.stringify(['tables', schema]), async () => {
    const lists = await Promise.all(
      ['tables:', 'views:', 'matviews:'].map((kind) => window.api.explorer.children({ connectionId, parentKey: kind + schema }).catch(() => [] as ExplorerNode[]))
    )
    return lists.flat().map((n) => ({ ...written(n.name, dialect), type: 'class', detail: schema }))
  })
}

/** tables of any schema whose name has these letters in this order; those outside the default schema are written with theirs */
function searchTables(connectionId: string, text: string, dialect: SqlDialect): Promise<Completion[]> {
  const database = useConnectionsStore.getState().connections.find((c) => c.id === connectionId)?.config.database
  const usual = dialect === 'postgresql' ? 'public' : dialect === 'sqlite' ? 'main' : database
  return remember(connectionId, JSON.stringify(['search', text.toLowerCase()]), async () =>
    (await window.api.explorer.searchTables(connectionId, text, true)).map((t) => ({
      ...written(t.name, dialect),
      ...(t.schema === usual ? { boost: 1 } : { apply: `${nameForSql(t.schema, dialect)}.${nameForSql(t.name, dialect)}` }),
      type: 'class',
      detail: t.schema
    }))
  )
}

/** what the explorer has loaded of this connection */
function explorerNames(connectionId: string, dialect: SqlDialect, withColumns: boolean): Completion[] {
  const { childrenByKey } = useExplorerStore.getState()
  const loaded = (key: string): ExplorerNode[] => childrenByKey[connectionId + ':' + key] ?? []
  const options: Completion[] = []
  for (const { name: schema } of loaded('schemas')) {
    for (const t of [...loaded('tables:' + schema), ...loaded('views:' + schema)]) {
      options.push({ ...written(t.name, dialect), type: 'class', detail: schema + '.' + t.name, boost: 1 })
      if (!withColumns) continue
      for (const c of loaded('table-columns:' + schema + ':' + t.name)) {
        options.push({ ...written(c.name, dialect), type: 'property', detail: t.name })
      }
    }
  }
  return options
}

export function schemaCompletions(getConnId: () => string | null) {
  return async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    const connectionId = getConnId()
    if (!connectionId) return null
    const dialect = engineOf(connectionId)
    const scope = completionScope(ctx.state.doc.toString(), ctx.pos, dialect)
    if (!scope || (scope.path.length === 0 && scope.from === ctx.pos && !ctx.explicit)) return null

    if (scope.path.length === 0 && scope.position === 'table') {
      const text = ctx.state.sliceDoc(scope.from, ctx.pos)
      const ctes = scope.tables.filter((t) => t.derived && t.name === t.table && t.table !== text)
      const options = [
        ...ctes.map((t): Completion => ({ ...written(t.table, dialect), type: 'variable', detail: 'subquery', boost: 2 })),
        ...(await searchTables(connectionId, text, dialect))
      ]
      // no validFor: the search is limited, so a longer word asks again
      return options.length === 0 ? null : { from: scope.from, options }
    }
    if (scope.path.length === 0 && scope.position === 'alias') {
      // the word itself comes first, so that Enter keeps the alias instead of a keyword that starts like it
      const text = ctx.state.sliceDoc(scope.from, ctx.pos)
      return startsKeyword(text) || !text ? null : { from: scope.from, options: [{ label: text, type: 'variable', detail: 'alias', boost: 99 }] }
    }

    const options = scope.path.length > 0 ? await afterDot() : await plainNames()
    if (options.length === 0) return null
    // after a dot the list is complete; plain words search again as they grow
    return { from: scope.from, options, ...(scope.path.length > 0 ? { validFor: /^[\w$\u0080-\uffff]*$/ } : {}) }

    async function afterDot(): Promise<Completion[]> {
      const path = scope!.path
      const last = path[path.length - 1]
      if (path.length > 1) return columnsOf(connectionId!, { schema: path[path.length - 2], table: last }, dialect)
      const known = tableNamed(scope!, last)
      if (known) return known.derived ? [] : columnsOf(connectionId!, known, dialect)
      // no table of the query: one that isn't in it yet, or a schema
      const [columns, tables] = await Promise.all([
        columnsOf(connectionId!, { table: last }, dialect),
        tablesOf(connectionId!, last, dialect)
      ])
      return [...columns, ...tables]
    }

    async function plainNames(): Promise<Completion[]> {
      const tables = scope!.tables.filter((t) => !t.derived).slice(0, MAX_TABLES)
      const text = ctx.state.sliceDoc(scope!.from, ctx.pos)
      const [found, ...lists] = await Promise.all([
        text.length < SEARCH_FROM_LETTERS ? [] : searchTables(connectionId!, text, dialect),
        ...tables.map((t) => columnsOf(connectionId!, t, dialect))
      ])
      const columns = lists.flatMap((list, i) => list.map((c) => ({ ...c, detail: `${tables[i].name} · ${c.detail}`, boost: 2 })))
      const aliases = scope!.tables
        .filter((t) => t.name !== t.table || t.derived)
        .map((t): Completion => ({ ...written(t.name, dialect), type: 'variable', detail: t.derived ? 'subquery' : t.table, boost: 1 }))
      const names = new Set(found.map((t) => t.label))
      const explorer = explorerNames(connectionId!, dialect, columns.length === 0).filter((o) => o.type !== 'class' || !names.has(o.label))
      return [...columns, ...aliases, ...found, ...explorer]
    }
  }
}
