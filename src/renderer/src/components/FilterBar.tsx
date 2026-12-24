// Filter builder shown above the data grid of a table browse tab. Each row is
// `column · comparison · value`, joined to the previous row with AND/OR.
// Filters run server-side (WHERE clause), so paging and row counts reflect them.

import { useEngine } from '@renderer/lib/engine'
import { dialectOfEngine } from '@shared/sql/dialect'
import { useMemo, useRef } from 'react'
import { Plus, X, Filter, Play, Eraser } from 'lucide-react'
import type { EditorTab } from '@renderer/state/editor'
import { useEditorStore } from '@renderer/state/editor'
import type { QueryColumn } from '@shared/models/result'
import {
  FILTER_OPERATORS,
  buildWhereClause,
  isActiveCondition,
  operatorNeedsValue,
  type FilterCondition,
  type FilterOperator
} from '@shared/sql/filters'

let filterCounter = 0
function newFilterId(): string {
  return `f-${Date.now().toString(36)}-${(filterCounter++).toString(36)}`
}

function sameFilters(a: FilterCondition[], b: FilterCondition[]): boolean {
  return buildWhereClause(a) === buildWhereClause(b)
}

export function FilterBar({ tab }: { tab: EditorTab }): JSX.Element {
  const setFilters = useEditorStore((s) => s.setFilters)
  const applyFilters = useEditorStore((s) => s.applyFilters)

  // Remember the last known column list so the dropdown survives a failed query.
  const lastColumns = useRef<QueryColumn[]>([])
  const resultColumns = tab.result?.page?.columns ?? tab.result?.columns
  if (resultColumns && resultColumns.length > 0) lastColumns.current = resultColumns
  const columns = lastColumns.current

  const filters = tab.filters ?? []
  const applied = tab.appliedFilters ?? []
  const dirty = !sameFilters(filters, applied)
  const appliedCount = applied.filter(isActiveCondition).length
  const engine = useEngine(tab.connectionId)
  const preview = useMemo(() => buildWhereClause(filters, dialectOfEngine(engine)), [filters, engine])

  const update = (id: string, patch: Partial<FilterCondition>): void => {
    setFilters(
      tab.id,
      filters.map((f) => (f.id === id ? { ...f, ...patch } : f))
    )
  }

  const addFilter = (): void => {
    const prev = filters[filters.length - 1]
    setFilters(tab.id, [
      ...filters,
      {
        id: newFilterId(),
        connector: prev?.connector ?? 'AND',
        column: columns[0]?.name ?? '',
        operator: '=',
        value: '',
        enabled: true
      }
    ])
  }

  const removeFilter = (id: string): void => {
    const next = filters.filter((f) => f.id !== id)
    setFilters(tab.id, next)
    if (next.length === 0 && applied.length > 0) void applyFilters(tab.id, [])
  }

  const clearAll = (): void => {
    void applyFilters(tab.id, [])
  }

  const apply = (): void => {
    void applyFilters(tab.id)
  }

  return (
    <div className="filter-bar">
      {filters.length > 0 && (
        <div className="filter-rows">
          {filters.map((f, i) => {
            const needsValue = operatorNeedsValue(f.operator)
            const opInfo = FILTER_OPERATORS.find((o) => o.op === f.operator)
            const colType = columns.find((c) => c.name === f.column)?.dataType
            return (
              <div key={f.id} className={'filter-row' + (f.enabled ? '' : ' disabled')}>
                <input
                  type="checkbox"
                  className="filter-enable"
                  checked={f.enabled}
                  title={f.enabled ? 'Disable this filter' : 'Enable this filter'}
                  onChange={(e) => update(f.id, { enabled: e.target.checked })}
                />
                {i === 0 ? (
                  <span className="filter-where">WHERE</span>
                ) : (
                  <select
                    className="filter-connector"
                    value={f.connector}
                    onChange={(e) => update(f.id, { connector: e.target.value as 'AND' | 'OR' })}
                  >
                    <option value="AND">AND</option>
                    <option value="OR">OR</option>
                  </select>
                )}
                <select
                  className="filter-column"
                  value={f.column}
                  onChange={(e) => update(f.id, { column: e.target.value })}
                >
                  {!columns.some((c) => c.name === f.column) && (
                    <option value={f.column}>{f.column || '— column —'}</option>
                  )}
                  {columns.map((c) => (
                    <option key={c.name} value={c.name}>
                      {c.name}
                    </option>
                  ))}
                </select>
                <select
                  className="filter-operator"
                  value={f.operator}
                  onChange={(e) => update(f.id, { operator: e.target.value as FilterOperator })}
                >
                  {FILTER_OPERATORS.map((o) => (
                    <option key={o.op} value={o.op}>
                      {o.label}
                    </option>
                  ))}
                </select>
                {needsValue ? (
                  <input
                    className="filter-value"
                    value={f.value}
                    placeholder={opInfo?.placeholder ?? (colType ? `value (${colType})` : 'value')}
                    onChange={(e) => update(f.id, { value: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') apply()
                    }}
                    spellCheck={false}
                  />
                ) : (
                  <span className="filter-value-none" />
                )}
                <button className="btn filter-remove" title="Remove filter" onClick={() => removeFilter(f.id)}>
                  <X size={12} />
                </button>
              </div>
            )
          })}
        </div>
      )}

      <div className="filter-actions">
        <button className="btn" onClick={addFilter} disabled={columns.length === 0} title="Add a filter condition">
          {filters.length === 0 ? <Filter size={12} /> : <Plus size={12} />}
          <span>{filters.length === 0 ? 'Add filter' : 'Add condition'}</span>
        </button>
        {filters.length > 0 && (
          <>
            <button
              className={'btn' + (dirty ? ' primary' : '')}
              onClick={apply}
              disabled={tab.running}
              title="Apply filters (Enter)"
            >
              <Play size={12} />
              <span>Apply</span>
            </button>
            <button className="btn" onClick={clearAll} disabled={tab.running} title="Remove all filters">
              <Eraser size={12} />
              <span>Clear</span>
            </button>
          </>
        )}
        {appliedCount > 0 && (
          <span className="filter-badge" title="Active filters on the current result">
            {appliedCount} active
          </span>
        )}
        {preview && (
          <code className="filter-preview" title={'WHERE ' + preview}>
            WHERE {preview}
          </code>
        )}
      </div>
    </div>
  )
}
