// Spreadsheet-like result grid built on react-data-grid (virtualized:
// 1M-row cursors never enter the DOM). Editing routes through the
// pending-changes model — cells only change after "Save changes".
// Styled according to Concept 1: Obsidian Cyber Dark.

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  DataGrid,
  SelectColumn,
  SELECT_COLUMN_KEY,
  type Column,
  type SortColumn,
  type RenderEditCellProps,
  type CellMouseArgs,
  type DataGridHandle
} from 'react-data-grid'
import 'react-data-grid/lib/styles.css'
import {
  Check,
  X,
  Search,
  Download,
  Copy,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Loader2,
  Plus,
  Trash2,
  RotateCcw
} from 'lucide-react'
import {
  useEditorStore,
  pendingChangeCount,
  describeChanges,
  type EditorTab
} from '@renderer/state/editor'
import { useUiStore } from '@renderer/state/ui'
import { copyText as copyToClipboard } from '@renderer/lib/clipboard'
import { rowsToText } from '@shared/export/encode'
import type { PendingEdit, QueryColumn } from '@shared/models/explorer'
import type { ForeignKeyRef, ResultRow } from '@shared/models/result'
import type { FilterCondition } from '@shared/sql/filters'
import {
  ValueCell,
  TextEditor,
  NumericEditor,
  BooleanEditor,
  ValueViewerModal,
  isJsonType,
  isBooleanType,
  isNumericType,
  formatCell,
  needsValueModal
} from './CellEditor'
import { useSettingsStore } from '@renderer/state/settings'
import { LoadingOverlay } from './LoadingOverlay'
import { ContextMenuView, useContextMenu, type ContextMenuItem } from './ContextMenu'
import { describeOutcome } from '@shared/sql/scriptTransaction'

interface Props {
  tab: EditorTab
  readOnly: boolean
  onLoadMore: () => void
  onApplyEdit: (
    rowKey: number,
    column: string,
    oldValue: unknown,
    newValue: unknown,
    pkValues: Array<{ column: string; value: unknown }>
  ) => void
  onSaveEdits: () => void
  onDiscardEdits: () => void
  /** scope: only for table tabs */
  onExport: (format: 'csv' | 'json' | 'tsv', scope?: 'page' | 'all', to?: 'file' | 'clipboard') => void
}

interface ValueViewer {
  rowKey: number
  column: string
  value: unknown
  dataType: string
  jsonColumn: boolean
  editable: boolean
}

export function ResultTable(props: Props): JSX.Element {
  const { tab, readOnly } = props
  const settings = useSettingsStore((s) => s.settings)
  const allowEditing = settings.editor.allowResultEditing && !readOnly

  const [widths, setWidths] = useState<Record<string, number>>({})
  const [order, setOrder] = useState<string[] | null>(null)
  const [localSort, setLocalSort] = useState<SortColumn[]>([])
  // a table tab sorts on the server (every page); a query result sorts the rows it shows
  const serverSort = tab.kind === 'browse' && !!tab.browseTarget
  const setBrowseSort = useEditorStore((s) => s.setBrowseSort)
  const browseSort = tab.browseSort
  const sortColumns: SortColumn[] = useMemo(
    () =>
      serverSort
        ? browseSort
          ? [{ columnKey: browseSort.column, direction: browseSort.direction === 'desc' ? 'DESC' : 'ASC' }]
          : []
        : localSort,
    [serverSort, browseSort, localSort]
  )
  const setSortColumns = (next: SortColumn[]): void => {
    if (!serverSort) return setLocalSort(next)
    const first = next[0]
    void setBrowseSort(tab.id, first ? { column: first.columnKey, direction: first.direction === 'DESC' ? 'desc' : 'asc' } : null)
  }
  const [filter, setFilter] = useState('')
  const [selectedRows, setSelectedRows] = useState<ReadonlySet<number>>(new Set())
  const [lastCell, setLastCell] = useState<{ row: ResultRow; key: string } | null>(null)
  const [viewer, setViewer] = useState<ValueViewer | null>(null)
  const [jumpInput, setJumpInput] = useState('')

  const goToPage = useEditorStore((s) => s.goToPage)
  const cancelRun = useEditorStore((s) => s.cancelRun)
  const changePageSize = useEditorStore((s) => s.changePageSize)
  const addRow = useEditorStore((s) => s.addRow)
  const deleteRows = useEditorStore((s) => s.deleteRows)
  const restoreRows = useEditorStore((s) => s.restoreRows)
  const gridRef = useRef<DataGridHandle>(null)
  /** new row to focus once it has rendered */
  const [focusRow, setFocusRow] = useState<number | null>(null)
  const pendingTotal = pendingChangeCount(tab)

  const page = tab.result?.page ?? null
  const resultColumns: QueryColumn[] = page?.columns ?? tab.result?.columns ?? []

  const pageNumber = tab.pageNumber ?? 1
  const defaultSize = settings.results.pageSize
  const pageSize = tab.pageSize ?? defaultSize
  /** the usual sizes plus the configured default and this tab's own */
  const pageSizeOptions = [...new Set([50, 100, 250, 500, 1000, defaultSize, pageSize])].sort((a, b) => a - b)
  const maxLoadedRows = settings.results.maxLoadedRows
  const totalRows = tab.result?.totalRows ?? page?.totalRows
  /** large tables report the planner's estimate rather than an exact count */
  const approx = Boolean(tab.result?.totalRowsEstimated ?? page?.totalRowsEstimated)
  const totalText = (n: number): string => (approx ? '≈ ' : '') + n.toLocaleString()
  const totalPages = totalRows !== undefined ? Math.max(1, Math.ceil(totalRows / pageSize)) : undefined
  const hasMore = tab.hasMore || (totalPages !== undefined && pageNumber < totalPages)
  const canGoPrev = pageNumber > 1 && !tab.running
  const canGoNext = hasMore && !tab.running
  const showPagination = (totalRows !== undefined && totalRows > pageSize) || tab.hasMore || pageNumber > 1

  const handlePageChange = (targetPage: number) => {
    // the last page of a table tab is read back from the end
    const opts = { toEnd: totalPages !== undefined && targetPage === totalPages && targetPage > 1 }
    if (pendingTotal > 0) {
      useUiStore.getState().requestConfirm({
        title: 'Unsaved Changes',
        message: `You have ${pendingTotal} pending change(s) on this page. Leaving this page will discard them.`,
        confirmLabel: 'Discard & Change Page',
        danger: true,
        onConfirm: () => {
          props.onDiscardEdits()
          void goToPage(tab.id, targetPage, pageSize, opts)
        }
      })
      return
    }
    void goToPage(tab.id, targetPage, pageSize, opts)
  }

  const handleJumpSubmit = (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    const p = parseInt(jumpInput, 10)
    if (Number.isFinite(p) && p >= 1) {
      const target = totalPages !== undefined ? Math.min(p, totalPages) : p
      handlePageChange(target)
      setJumpInput('')
    }
  }

  const handleSizeChange = (newSize: number) => {
    if (newSize === pageSize) return
    if (pendingTotal > 0) {
      useUiStore.getState().requestConfirm({
        title: 'Unsaved Changes',
        message: `You have ${pendingTotal} pending change(s) on this page. Changing page size will discard them.`,
        confirmLabel: 'Discard & Change',
        danger: true,
        onConfirm: () => {
          props.onDiscardEdits()
          void changePageSize(tab.id, newSize)
        }
      })
      return
    }
    void changePageSize(tab.id, newSize)
  }

  const orderedColumns = useMemo(() => {
    const names = resultColumns.map((c) => c.name)
    if (!order) return names
    const known = order.filter((k) => names.includes(k))
    const added = names.filter((k) => !known.includes(k))
    return [...known, ...added]
  }, [resultColumns, order])

  // base rows -> filter -> client-side sort (loaded pages only)
  const baseRows = useMemo(() => {
    let rows = page?.rows ?? []
    const q = filter.trim().toLowerCase()
    if (q) {
      rows = rows.filter((r) =>
        Object.keys(r).some((k) => {
          if (k === '__rowId') return false
          const v = r[k]
          return v !== null && v !== undefined && String(v).toLowerCase().includes(q)
        })
      )
    }
    if (!serverSort && sortColumns.length > 0) {
      const { columnKey, direction } = sortColumns[0]
      const cmp = (a: ResultRow, b: ResultRow): number => {
        const av = a[columnKey]
        const bv = b[columnKey]
        if (av === bv) return 0
        if (av === null || av === undefined) return -1
        if (bv === null || bv === undefined) return 1
        if (typeof av === 'number' && typeof bv === 'number') return av - bv
        return String(av).localeCompare(String(bv))
      }
      rows = [...rows].sort((a, b) => (direction === 'DESC' ? -cmp(a, b) : cmp(a, b)))
    }
    return rows
  }, [page?.rows, filter, sortColumns, serverSort])

  // overlay pending edits for display (the store rows stay pristine)
  // new rows always sit at the bottom, outside search and sort, so a row
  // being typed in never jumps away or disappears
  const displayRows = useMemo(() => {
    const inserts = tab.inserts ?? []
    let rows = baseRows
    if (tab.pending.length > 0) {
      const byRow = new Map<number, PendingEdit[]>()
      for (const p of tab.pending) {
        const list = byRow.get(p.rowKey) ?? []
        list.push(p)
        byRow.set(p.rowKey, list)
      }
      rows = baseRows.map((r) => {
        const edits = byRow.get(r.__rowId)
        if (!edits) return r
        const out = { ...r }
        for (const e of edits) out[e.column] = e.newValue
        return out
      })
    }
    if (inserts.length === 0) return rows
    return [...rows, ...inserts.map((ins) => ({ ...ins.values, __rowId: ins.rowKey }) as ResultRow)]
  }, [baseRows, tab.pending, tab.inserts])

  const deletedKeys = useMemo(
    () => new Set((tab.deletes ?? []).map((d) => d.rowKey)),
    [tab.deletes]
  )

  const pendingCells = useMemo(() => {
    const set = new Set<string>()
    for (const p of tab.pending) set.add(p.rowKey + ':' + p.column)
    return set
  }, [tab.pending])

  const planEditable = tab.plan?.editable === true && allowEditing
  /** the grid is locked while a save is in flight */
  const canChange = planEditable && !tab.saving
  const canInsert = canChange && !tab.plan?.insertBlockedReason
  const selectedKeys = [...selectedRows].filter((k) => displayRows.some((r) => r.__rowId === k))
  const selectionAllDeleted =
    selectedKeys.length > 0 && selectedKeys.every((k) => deletedKeys.has(k))

  function handleAddRow(): void {
    if (!canInsert) return
    setFocusRow(addRow(tab.id))
  }

  function handleDeleteSelected(): void {
    if (!canChange || selectedKeys.length === 0) return
    if (selectionAllDeleted) restoreRows(tab.id, selectedKeys)
    else deleteRows(tab.id, selectedKeys)
    // new rows that were removed outright can't stay selected
    setSelectedRows(new Set(selectedKeys.filter((k) => k > 0)))
  }

  // forget selected rows that are gone (deleted on save, discarded new rows)
  useEffect(() => {
    if (selectedRows.size === 0) return
    const present = new Set(displayRows.map((r) => r.__rowId))
    if ([...selectedRows].some((k) => !present.has(k))) {
      setSelectedRows(new Set([...selectedRows].filter((k) => present.has(k))))
    }
  }, [displayRows, selectedRows])

  // start editing a freshly added row in its first column the user may fill
  useEffect(() => {
    if (focusRow === null) return
    const rowIdx = displayRows.findIndex((r) => r.__rowId === focusRow)
    if (rowIdx < 0) return
    const colIdx = orderedColumns.findIndex((name) => {
      const pc = tab.plan?.columns.find((c) => c.key === name)
      return pc?.insertable && !pc.hasDefault
    })
    const firstInsertable = orderedColumns.findIndex(
      (name) => tab.plan?.columns.find((c) => c.key === name)?.insertable
    )
    const idx = (colIdx >= 0 ? colIdx : Math.max(0, firstInsertable)) + 1 // +1: select column
    gridRef.current?.scrollToCell({ rowIdx, idx })
    gridRef.current?.setActivePosition({ rowIdx, idx }, { enableEditor: colIdx >= 0, shouldFocus: true })
    setFocusRow(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRow, displayRows])

  // Foreign keys reachable from the result columns (table tabs: the browsed
  // table's FKs; query tabs: FKs whose key columns all appear in the result).
  // A column in several FKs links through the first (single-column FKs first).
  const fkByColumn = useMemo(() => {
    const map = new Map<string, ForeignKeyRef>()
    if (!tab.connectionId) return map
    const fks = [...(tab.result?.foreignKeys ?? [])].sort((a, b) => a.columns.length - b.columns.length)
    for (const fk of fks) for (const c of fk.columns) if (!map.has(c)) map.set(c, fk)
    return map
  }, [tab.connectionId, tab.result?.foreignKeys])

  /** open the referenced table filtered to the row this cell points at */
  function followForeignKey(fk: ForeignKeyRef, row: ResultRow): void {
    if (!tab.connectionId) return
    const filters: FilterCondition[] = []
    for (let i = 0; i < fk.columns.length; i++) {
      const v = row[fk.columns[i]]
      // MATCH SIMPLE: a NULL in any key column means no referenced row
      if (v === null || v === undefined) return
      filters.push({
        id: `fk-${Date.now().toString(36)}-${i}`,
        connector: 'AND',
        column: fk.refColumns[i],
        operator: '=',
        value: typeof v === 'object' ? JSON.stringify(v) : String(v),
        enabled: true
      })
    }
    void useEditorStore
      .getState()
      .openBrowse(tab.connectionId, { schema: fk.refSchema, table: fk.refTable }, filters)
  }

  const columns: Column<ResultRow>[] = useMemo(() => {
    const cols: Column<ResultRow>[] = [
      {
        ...SelectColumn,
        width: 36,
        maxWidth: 36,
        resizable: false,
        sortable: false
      }
    ]
    for (const name of orderedColumns) {
      const qc = resultColumns.find((c) => c.name === name)
      const planCol = tab.plan?.columns.find((c) => c.key === name)
      const updatable = canChange && (planCol?.editable ?? false)
      const insertable = canChange && (planCol?.insertable ?? false)
      const isBool = isBooleanType(qc?.dataType ?? '', qc?.typeOid)
      const isJson = isJsonType(qc?.dataType ?? '', qc?.typeOid)
      const isNum = isNumericType(qc?.dataType ?? '', qc?.typeOid)
      const isPk = tab.plan?.pkColumns.includes(name) ?? false
      const fk = fkByColumn.get(name)
      const fkTarget = fk
        ? `${fk.refSchema}.${fk.refTable}(${fk.refColumns.join(', ')})`
        : ''
      const rawType = qc?.dataType ?? ''
      const displayType =
        rawType && !rawType.startsWith('oid:')
          ? rawType
          : isNum
          ? 'NUMERIC'
          : isBool
          ? 'BOOLEAN'
          : isJson
          ? 'JSON'
          : ''

      cols.push({
        key: name,
        name,
        width: widths[name] ?? undefined,
        minWidth: 70,
        resizable: true,
        // the server can't order json, xml or geometric values
        sortable: !serverSort || !UNSORTABLE_TYPES.has(qc?.typeOid ?? 0),
        draggable: true,
        // new rows take any real table column (PK included); existing rows
        // only non-key columns, and never once marked for deletion
        // our editors commit on blur themselves; the grid's own outside-click
        // commit would unmount them first and lose what was typed
        editorOptions: { commitOnOutsideClick: false },
        editable: (row: ResultRow): boolean =>
          row.__rowId < 0 ? insertable : updatable && !deletedKeys.has(row.__rowId),
        cellClass: (row: ResultRow): string =>
          pendingCells.has(row.__rowId + ':' + name) ||
          (row.__rowId < 0 && Object.prototype.hasOwnProperty.call(row, name))
            ? 'cell-pending'
            : '',
        renderHeaderCell: () => (
          <div className="grid-header-cell">
            <span className="grid-header-title" title={name}>
              {name}
            </span>
            <div className="grid-header-badges">
              {isPk && (
                <span className="badge-pk" title="Primary Key">
                  PK
                </span>
              )}
              {fk && (
                <span className="badge-fk" title={`Foreign key → ${fkTarget}`}>
                  FK
                </span>
              )}
              {displayType && (
                <span className="badge-type" title={rawType || displayType}>
                  {displayType.slice(0, 9)}
                </span>
              )}
            </div>
          </div>
        ),
        renderCell: (p) =>
          p.row.__rowId < 0 && !Object.prototype.hasOwnProperty.call(p.row, name) ? (
            // left empty in a new row: the table decides (DEFAULT) or it is NULL
            <span className={planCol?.hasDefault ? 'cell-default' : 'cell-null'}>
              {planCol?.hasDefault ? 'DEFAULT' : planCol?.insertable === false ? '' : 'NULL'}
            </span>
          ) : (
          <ValueCell
            {...p}
            onOpenValue={(rk, ck) => openViewer(rk, ck)}
            link={
              fk
                ? { title: `Open ${fkTarget} filtered to this value`, onFollow: (r) => followForeignKey(fk, r) }
                : undefined
            }
          />
          ),
        renderEditCell: (p: RenderEditCellProps<ResultRow>) =>
          wrapEditor(p, isBool, isJson, isNum)
      })
    }
    return cols
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderedColumns, resultColumns, widths, pendingCells, canChange, deletedKeys, tab.plan, fkByColumn, serverSort])

  /** same rule as the column's `editable`, for one cell */
  function cellEditable(row: ResultRow, key: string): boolean {
    const planCol = tab.plan?.columns.find((c) => c.key === key)
    if (!canChange || !planCol) return false
    if (row.__rowId < 0) return planCol.insertable === true
    return planCol.editable && !deletedKeys.has(row.__rowId)
  }

  /** readable type for the value modal: the table's column type when known */
  function typeLabel(key: string): string {
    const planCol = tab.plan?.columns.find((c) => c.key === key)
    if (planCol?.fromTable && planCol.dataType) return planCol.dataType
    const raw = resultColumns.find((c) => c.name === key)?.dataType ?? ''
    return raw.startsWith('oid:') ? '' : raw
  }

  function isJsonColumn(key: string): boolean {
    const qc = resultColumns.find((c) => c.name === key)
    return isJsonType(qc?.dataType ?? '', qc?.typeOid)
  }

  function openViewer(rowKey: number, columnKey: string): void {
    // displayed rows: includes pending edits and new rows
    const row = displayRows.find((r) => r.__rowId === rowKey)
    if (!row) return
    setViewer({
      rowKey,
      column: columnKey,
      value: row[columnKey],
      dataType: typeLabel(columnKey),
      jsonColumn: isJsonColumn(columnKey),
      editable: cellEditable(row, columnKey)
    })
  }

  /** record a new value for one cell in the pending-changes model */
  function applyCellValue(row: ResultRow, key: string, newValue: unknown): void {
    const oldValue = row[key]
    if (newValue === oldValue) return
    const pkValues = (tab.plan?.pkColumns ?? []).map((pk) => ({ column: pk, value: row[pk] }))
    props.onApplyEdit(row.__rowId, key, oldValue, newValue, pkValues)
  }

  /** Editors report through onRowChange — we redirect that into the pending model. */
  function wrapEditor(
    p: RenderEditCellProps<ResultRow>,
    isBool: boolean,
    isJson: boolean,
    isNum: boolean
  ): JSX.Element {
    const key = p.column.key
    const shared: RenderEditCellProps<ResultRow> = {
      ...p,
      onRowChange: (row: ResultRow, commitChanges?: boolean) => {
        applyCellValue(p.row, key, row[key])
        // the grid only closes the editor itself through onRowsChange, which
        // this pending-changes model doesn't use: close it on every commit
        // refocus the cell only when the commit came from inside the grid
        // (Enter), not from a blur caused by clicking elsewhere
        if (commitChanges) {
          p.onClose(false, gridRef.current?.element?.contains(document.activeElement) ?? false)
        }
      }
    }
    if (isBool) return <BooleanEditor {...shared} />
    // JSON and long / multi-line text are edited in the value modal; the
    // cell keeps showing its current value underneath
    if (needsValueModal(p.row[key], isJson)) {
      return (
        <>
          <span className="cell-editing-preview">{formatCell(p.row[key])}</span>
          <ValueViewerModal
            value={p.row[key]}
            dataType={typeLabel(key)}
            jsonColumn={isJson}
            onSave={(v) => {
              applyCellValue(p.row, key, v)
              p.onClose(false, true)
            }}
            onClose={() => p.onClose(false, true)}
          />
        </>
      )
    }
    if (isNum) return <NumericEditor {...shared} />
    return <TextEditor {...shared} />
  }

  // -- clipboard helpers -----------------------------------------------------

  function copyText(text: string): void {
    void navigator.clipboard.writeText(text)
  }

  function copyCell(): void {
    if (!lastCell) return
    copyText(formatCell(lastCell.row[lastCell.key]))
  }

  function copyRow(): void {
    if (!lastCell) return
    const values = orderedColumns.map((k) =>
      lastCell.row[k] === null ? 'NULL' : String(lastCell.row[k] ?? '')
    )
    copyText(values.join('\t'))
  }

  function copySelectedRows(): void {
    if (selectedRows.size === 0) return
    const header = orderedColumns.join('\t')
    const lines = displayRows
      .filter((r) => selectedRows.has(r.__rowId))
      .map((r) =>
        orderedColumns
          .map((k) => (r[k] === null ? 'NULL' : String(r[k] ?? '')))
          .join('\t')
      )
    copyText([header, ...lines].join('\n'))
  }

  // -- export -----------------------------------------------------------------

  const exportMenu = useContextMenu()
  const cancelExport = useEditorStore((s) => s.cancelExport)
  // a query result is exported whole; so is a table that fits the page
  const onePage = tab.kind !== 'browse' || (tab.pageNumber === 1 && !tab.hasMore)

  function startExport(e: React.MouseEvent<HTMLButtonElement>, format: 'csv' | 'json' | 'tsv'): void {
    const at = e.currentTarget.getBoundingClientRect()
    const count = (n: string): string => ` (${n})`
    const filtered = tab.appliedFilters.some((f) => f.enabled)
    const all = (filtered ? 'all rows matching the filters' : 'all rows') + (totalRows !== undefined ? count(totalText(totalRows)) : '')
    const thisPage = 'this page only' + count((page?.rows.length ?? 0).toLocaleString())
    const selected = displayRows.filter((r) => selectedRows.has(r.__rowId))
    if (selected.length > 0) {
      const rows = selected.length === 1 ? '1 selected row' : `${selected.length.toLocaleString()} selected rows`
      exportMenu.open(
        e,
        [
          ...items('file', 'Save to file'),
          { label: `Copy to clipboard: ${rows}`, icon: <Copy size={12} />, separatorBefore: true, action: () => void copySelectedAs(format, selected, rows) }
        ],
        { x: at.left, y: at.bottom + 4 }
      )
      return
    }
    exportMenu.open(
      e,
      [...items('file', 'Save to file'), ...items('clipboard', 'Copy to clipboard')],
      { x: at.left, y: at.bottom + 4 }
    )

    function items(to: 'file' | 'clipboard', what: string): ContextMenuItem[] {
      const icon = to === 'file' ? <Download size={12} /> : <Copy size={12} />
      const more = to === 'file' ? '…' : ''
      if (onePage) {
        return [
          {
            label: to === 'clipboard' ? `${what}: all rows` : what + more,
            icon,
            separatorBefore: to === 'clipboard',
            action: () => props.onExport(format, tab.kind === 'browse' ? 'all' : undefined, to)
          }
        ]
      }
      return [
        { label: `${what}: ${all}${more}`, icon, separatorBefore: to === 'clipboard', action: () => props.onExport(format, 'all', to) },
        { label: `${what}: ${thisPage}${more}`, icon, action: () => props.onExport(format, 'page', to) }
      ]
    }
  }

  /** the ticked rows as the grid shows them: its column order, search, sort and unsaved changes */
  async function copySelectedAs(format: 'csv' | 'json' | 'tsv', rows: ResultRow[], what: string): Promise<void> {
    const text = rowsToText(format, orderedColumns, rows, { nullAs: settings.results.exportNull })
    const toast = useUiStore.getState().pushToast
    const unsaved = rows.some((r) => r.__rowId < 0 || tab.pending.some((p) => p.rowKey === r.__rowId))
    if (await copyToClipboard(text)) {
      toast('success', `Copied to the clipboard (${format.toUpperCase()}): ${what}.${unsaved ? ' Unsaved changes in the grid are included.' : ''}`)
    } else toast('error', 'The rows could not be copied to the clipboard.')
  }

  // -- render -----------------------------------------------------------------

  const fetched = page?.fetched ?? 0
  const duration = tab.result?.durationMs ?? 0
  const rowsText =
    totalRows !== undefined && tab.hasMore && fetched < totalRows
      ? `${totalText(totalRows)} rows (${fetched.toLocaleString()} loaded)`
      : totalRows !== undefined
      ? `${totalText(totalRows)} rows`
      : tab.hasMore
      ? `${fetched.toLocaleString()}+ rows`
      : `${fetched.toLocaleString()} rows`

  const kindLabel =
    tab.result?.kind === 'DML'
      ? tab.result.rowsAffected !== undefined
        ? tab.result.rowsAffected.toLocaleString() + ' rows affected'
        : 'done'
      : `${duration} ms • ${rowsText}`

  return (
    <div className="result-pane">
      <div className="result-toolbar">
        <span className={'result-status ' + (tab.running ? 'running' : tab.error ? 'error' : 'ok')}>
          {tab.running ? (
            <>
              <Loader2 size={10} className="spin" /> Running
            </>
          ) : tab.error ? (
            'Error'
          ) : (
            'Completed'
          )}
        </span>
        {!tab.running && <span className="result-meta">{kindLabel}</span>}
        {!tab.running && !tab.error && tab.result?.transaction && (
          <span className="result-meta txn-outcome">{describeOutcome(tab.result.transaction)}</span>
        )}
        {!tab.running && !tab.error && tab.result?.warning && (
          <span className="result-meta result-warning" title={tab.result.warning}>
            {tab.result.warning}
          </span>
        )}

        {tab.hasMore && tab.kind !== 'browse' && (
          <button
            className="btn icon-only"
            onClick={props.onLoadMore}
            disabled={fetched >= maxLoadedRows}
            title={
              fetched >= maxLoadedRows
                ? `Row limit reached (${maxLoadedRows.toLocaleString()}, set in Settings → Results). Export to get every row.`
                : 'Fetch the next page from cursor'
            }
          >
            <RefreshCw size={12} />
          </button>
        )}
        {tab.hasMore && tab.kind !== 'browse' && (
          <span className="result-meta muted">
            {totalRows !== undefined
              ? `showing ${fetched.toLocaleString()} of ${totalText(totalRows)}`
              : `showing ${fetched.toLocaleString()} of more`}
          </span>
        )}

        <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
          <Search size={12} style={{ position: 'absolute', left: 7, color: 'var(--fg-dim)', pointerEvents: 'none' }} />
          <input
            className="result-search"
            style={{ paddingLeft: 24 }}
            placeholder="Search in results…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>

        <div className="spacer" />

        {tab.plan && !tab.plan.editable && (
          <span className="result-readonly" title={tab.plan.reason ?? ''}>
            Read-Only Result
          </span>
        )}
        {planEditable && pendingTotal === 0 && (
          <span className="result-editable">Editable</span>
        )}
        {planEditable && (
          <>
            <button
              className="btn"
              onClick={handleAddRow}
              disabled={!canInsert}
              title={
                tab.plan?.insertBlockedReason
                  ? 'Cannot add rows here: ' + tab.plan.insertBlockedReason
                  : 'Add a new row (Insert)'
              }
            >
              <Plus size={12} /> Row
            </button>
            <button
              className="btn"
              onClick={handleDeleteSelected}
              disabled={!canChange || selectedKeys.length === 0}
              title={
                selectedKeys.length === 0
                  ? 'Select rows with the checkboxes to delete them'
                  : selectionAllDeleted
                  ? 'Keep the selected rows (undo delete)'
                  : 'Mark the selected rows for deletion (Delete)'
              }
            >
              {selectionAllDeleted ? <RotateCcw size={12} /> : <Trash2 size={12} />}
              {selectionAllDeleted ? ' Restore' : ' Delete'}
              {selectedKeys.length > 0 ? ` (${selectedKeys.length})` : ''}
            </button>
            <div className="sep" />
          </>
        )}

        <button className="btn" onClick={copyCell} disabled={!lastCell} title="Copy cell">
          <Copy size={12} /> Cell
        </button>
        <button className="btn" onClick={copyRow} disabled={!lastCell} title="Copy row (TSV)">
          <Copy size={12} /> Row
        </button>
        {selectedRows.size > 0 && (
          <button className="btn" onClick={copySelectedRows} title={`Copy ${selectedRows.size} selected rows`}>
            <Copy size={12} /> Rows ({selectedRows.size})
          </button>
        )}

        <div className="sep" />

        {tab.exporting ? (
          <>
            <span className="result-meta export-progress">
              <Loader2 size={12} className="spin" />{' '}
              {tab.exporting.stopping
                ? 'Stopping…'
                : `${tab.exporting.to === 'clipboard' ? 'Copying' : 'Exporting'} ${tab.exporting.format.toUpperCase()}: ${tab.exporting.rows.toLocaleString()}` +
                  (tab.exporting.total !== undefined ? ` of ${tab.exporting.estimated ? '≈ ' : ''}${tab.exporting.total.toLocaleString()}` : '') +
                  ' rows'}
            </span>
            <button
              className="btn"
              onClick={() => void cancelExport(tab.id)}
              disabled={tab.exporting.stopping}
              title={tab.exporting.to === 'clipboard' ? 'Stop; the clipboard keeps what it has' : 'Stop the export; no file is saved'}
            >
              <X size={12} /> Stop
            </button>
          </>
        ) : (
          (['csv', 'json', 'tsv'] as const).map((format) => (
            <button
              key={format}
              className="btn"
              onClick={(e) => startExport(e, format)}
              disabled={!tab.result?.sessionId}
              title={`${format.toUpperCase()}: save to a file, or copy the selected rows to the clipboard`}
              aria-haspopup="menu"
            >
              <Download size={12} /> {format.toUpperCase()}
            </button>
          ))
        )}
        {exportMenu.menu && <ContextMenuView menu={exportMenu.menu} onClose={exportMenu.close} />}
      </div>

      {tab.error && (
        <div className="result-error">
          {tab.error.message}
          {tab.error.transaction && (
            <div className={'result-error-txn ' + tab.error.transaction.state}>{describeOutcome(tab.error.transaction)}</div>
          )}
        </div>
      )}

      <div className="result-body">
        {page ? (
          <DataGrid
            ref={gridRef}
            className="result-grid rdg"
            columns={columns}
            rows={displayRows}
            rowKeyGetter={(r) => r.__rowId}
            rowClass={(r) =>
              [
                r.__rowId < 0 ? 'row-new' : '',
                deletedKeys.has(r.__rowId) ? 'row-deleted' : '',
                tab.saveErrorRow === r.__rowId ? 'row-save-error' : ''
              ]
                .filter(Boolean)
                .join(' ') || undefined
            }
            selectedRows={selectedRows}
            onSelectedRowsChange={(rows: ReadonlySet<number>) => setSelectedRows(rows)}
            sortColumns={sortColumns}
            onSortColumnsChange={setSortColumns}
            onColumnResize={(c, w) => setWidths((prev) => ({ ...prev, [c.key]: w }))}
            onColumnsReorder={(source, target) =>
              setOrder((prev) => {
                const cur = prev ?? orderedColumns
                const from = cur.indexOf(source)
                const to = cur.indexOf(target)
                if (from < 0 || to < 0) return prev
                const next = [...cur]
                next.splice(to, 0, next.splice(from, 1)[0])
                return next
              })
            }
            onCellClick={(args: CellMouseArgs<ResultRow>) => {
              if (args.row && args.column) setLastCell({ row: args.row, key: args.column.key })
            }}
            onCellKeyDown={(args, event) => {
              if (args.mode === 'ACTIVE' && event.shiftKey && event.key === 'Enter' && args.row && args.column) {
                if (args.column.key !== SELECT_COLUMN_KEY) {
                  event.preventGridDefault()
                  openViewer(args.row.__rowId, args.column.key)
                  return
                }
              }
              if (args.mode === 'ACTIVE' && !event.ctrlKey && !event.metaKey && !event.altKey) {
                if (event.key === 'Insert' && canInsert) {
                  event.preventGridDefault()
                  handleAddRow()
                  return
                }
                // only rows ticked in the checkbox column: Delete on a lone
                // cell must not silently remove its row
                if (event.key === 'Delete' && canChange && selectedKeys.length > 0) {
                  event.preventGridDefault()
                  handleDeleteSelected()
                  return
                }
              }
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
                const { row, column } = args
                if (!row || !column) return
                setLastCell({ row, key: column.key })
                copyText(formatCell(row[column.key]))
              }
            }}
            defaultColumnOptions={{ resizable: true }}
            rowHeight={27}
            headerRowHeight={30}
            enableVirtualization
          />
        ) : (
          <div className="result-empty">
            {tab.running ? '' : 'No results — run a query to display rows here.'}
          </div>
        )}

        {tab.running && (
          <LoadingOverlay
            // remount per attempt so the elapsed timer restarts
            key={tab.runningKey ?? 'load'}
            label={tab.runningKey ? 'Running query…' : page ? 'Loading page…' : 'Loading rows…'}
            onCancel={tab.runningKey ? () => void cancelRun(tab.id) : undefined}
          />
        )}
      </div>

      {/* Modern Obsidian Cyber Pagination Dock */}
      {page && (
        <div className="grid-pagination-bar">
          <div className="pagination-info">
            <span className="pagination-range">
              {totalRows !== undefined ? (
                <>
                  Showing{' '}
                  <span className="hl">
                    {Math.min((pageNumber - 1) * pageSize + 1, totalRows).toLocaleString()}–
                    {Math.min(pageNumber * pageSize, totalRows).toLocaleString()}
                  </span>{' '}
                  of{' '}
                  <span className="hl" title={approx ? 'Estimated from table statistics' : undefined}>
                    {totalText(totalRows)}
                  </span>{' '}
                  rows
                </>
              ) : (
                <>
                  Showing{' '}
                  <span className="hl">
                    {((pageNumber - 1) * pageSize + 1).toLocaleString()}–
                    {((pageNumber - 1) * pageSize + page.rows.length).toLocaleString()}
                  </span>{' '}
                  rows
                </>
              )}
            </span>
            <span className="pagination-dot">•</span>
            <span className="pagination-duration">{duration} ms</span>
            {tab.result?.paging && (
              <>
                <span className="pagination-dot">•</span>
                {tab.result.paging.key.length ? (
                  <span
                    className="pagination-order"
                    title={`Pages follow ${tab.result.paging.sort ? 'this sort, then ' : ''}the table's key (${tab.result.paging.key.join(', ')}): each page loads as fast as the first, and rows changed meanwhile are neither repeated nor skipped.`}
                  >
                    by {tab.result.paging.sort ? `${tab.result.paging.sort.column} ${tab.result.paging.sort.direction === 'desc' ? '↓' : '↑'}, ` : ''}
                    {tab.result.paging.key.join(', ')}
                  </span>
                ) : (
                  <span
                    className="pagination-order nokey"
                    title="This table has no primary key or unique NOT NULL index, so pages are counted with OFFSET: deep pages are slower, and rows changed meanwhile can shift between pages."
                  >
                    no key: pages use OFFSET
                  </span>
                )}
              </>
            )}
          </div>

          <div className="spacer" />

          {/* Navigation controls if table has more rows or multi-page */}
          {showPagination ? (
            <div className="pagination-controls">
              <div className="pagination-nav-strip">
                <button
                  className="page-btn"
                  title="First page"
                  disabled={!canGoPrev}
                  onClick={() => handlePageChange(1)}
                >
                  <ChevronsLeft size={13} />
                </button>
                <button
                  className="page-btn"
                  title="Previous page"
                  disabled={!canGoPrev}
                  onClick={() => handlePageChange(pageNumber - 1)}
                >
                  <ChevronLeft size={13} />
                </button>

                <div className="page-indicator">
                  <span className="page-label">Page</span>
                  <input
                    type="number"
                    min={1}
                    max={totalPages ?? 999999}
                    className="page-num-input"
                    value={pageNumber}
                    onChange={(e) => {
                      const val = parseInt(e.target.value, 10)
                      if (Number.isFinite(val) && val >= 1) {
                        handlePageChange(val)
                      }
                    }}
                  />
                  <span className="page-total">
                    of {totalPages !== undefined ? (approx ? '≈ ' : '') + totalPages.toLocaleString() : '?'}
                  </span>
                </div>

                <button
                  className="page-btn"
                  title="Next page"
                  disabled={!canGoNext}
                  onClick={() => handlePageChange(pageNumber + 1)}
                >
                  <ChevronRight size={13} />
                </button>
                {totalPages !== undefined && (
                  <button
                    className="page-btn"
                    title="Last page"
                    disabled={pageNumber >= totalPages || tab.running}
                    onClick={() => handlePageChange(totalPages)}
                  >
                    <ChevronsRight size={13} />
                  </button>
                )}
              </div>

              <div className="pagination-sep" />

              <form onSubmit={handleJumpSubmit} className="pagination-jump-form">
                <span className="jump-label">Go to</span>
                <input
                  type="number"
                  min={1}
                  max={totalPages ?? 999999}
                  className="jump-input"
                  placeholder="#"
                  value={jumpInput}
                  onChange={(e) => setJumpInput(e.target.value)}
                />
                <button
                  type="submit"
                  className="jump-btn"
                  disabled={!jumpInput || tab.running}
                  title="Go to specific page"
                >
                  Go
                </button>
              </form>

              <div className="pagination-sep" />

              <select
                className="pagination-size-select"
                value={pageSize}
                onChange={(e) => handleSizeChange(Number(e.target.value))}
                title="Rows per page"
              >
                {pageSizeOptions.map((n) => (
                  <option key={n} value={n}>
                    {n.toLocaleString()} / page
                  </option>
                ))}
              </select>

              {tab.running && <Loader2 size={12} className="spin pagination-spinner" />}
            </div>
          ) : (
            <div className="pagination-controls single">
              <span className="pagination-single-label">All rows loaded (Page 1 of 1)</span>
              <select
                className="pagination-size-select"
                value={pageSize}
                onChange={(e) => handleSizeChange(Number(e.target.value))}
                title="Rows per page"
              >
                {pageSizeOptions.map((n) => (
                  <option key={n} value={n}>
                    {n.toLocaleString()} / page
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}

      {/* Concept 1 Obsidian Cyber Pending Changes Dock */}
      {pendingTotal > 0 && (
        <div className="pending-dock">
          <span className="pending-count">
            <span className="dot" style={{ background: 'var(--warning)', boxShadow: '0 0 6px var(--warning)' }} />
            {pendingTotal} Pending Change{pendingTotal === 1 ? '' : 's'}
          </span>
          <span className="result-meta muted">
            {describeChanges({
              inserts: tab.inserts ?? [],
              deletes: tab.deletes ?? [],
              updates: tab.pending
            })}
          </span>
          <button
            className="btn primary cyber-btn"
            onClick={props.onSaveEdits}
            disabled={tab.saving}
            title="Save all pending changes in one transaction"
          >
            {tab.saving ? (
              <>
                <Loader2 size={13} className="spin" /> Saving…
              </>
            ) : (
              <>
                <Check size={13} /> Save Changes
              </>
            )}
          </button>
          <button
            className="btn"
            onClick={props.onDiscardEdits}
            disabled={tab.saving}
            title="Discard all pending changes"
          >
            <X size={13} /> Discard
          </button>
          <div className="spacer" />
          <span className="result-meta muted">
            {duration} ms • {rowsText}
          </span>
        </div>
      )}

      {viewer && (
        <ValueViewerModal
          value={viewer.value}
          dataType={viewer.dataType}
          jsonColumn={viewer.jsonColumn}
          onSave={
            viewer.editable
              ? (v) => {
                  const row = displayRows.find((r) => r.__rowId === viewer.rowKey)
                  if (row) applyCellValue(row, viewer.column, v)
                  setViewer(null)
                }
              : undefined
          }
          onClose={() => setViewer(null)}
        />
      )}
    </div>
  )
}

/** types PostgreSQL can't sort with ORDER BY: json, xml and the geometric ones (and their arrays) */
const UNSORTABLE_TYPES = new Set([114, 199, 142, 143, 600, 601, 602, 603, 604, 628, 718, 1017, 1018, 1019, 1020, 1027, 629, 719])
