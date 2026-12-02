// Type-aware cell rendering and editing for the result grid.
// Editing only ever mutates the pending-changes model — nothing is written
// to the database until the user presses "Save changes".

import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { RenderCellProps, RenderEditCellProps } from 'react-data-grid'
import { Copy, Check, FileJson, X, AlignLeft, Maximize2 } from 'lucide-react'
import type { ResultRow } from '@shared/models/result'

/** OIDs for type-aware editing (informational; server casts parameters anyway). */
export const JSON_OIDS = new Set([114, 3802])
const BOOLEAN_OIDS = new Set([16])
const NUMERIC_OIDS = new Set([20, 21, 23, 26, 700, 701, 1700, 790])

export function isJsonType(dataType: string, typeOid?: number): boolean {
  if (typeOid !== undefined && JSON_OIDS.has(typeOid)) return true
  return /^(json|jsonb)$/i.test(dataType)
}

export function isBooleanType(dataType: string, typeOid?: number): boolean {
  return typeOid !== undefined ? BOOLEAN_OIDS.has(typeOid) : /^boolean$/i.test(dataType)
}

export function isNumericType(dataType: string, typeOid?: number): boolean {
  if (typeOid !== undefined) return NUMERIC_OIDS.has(typeOid)
  return /(int|numeric|decimal|real|double|money)/i.test(dataType)
}

export function formatCell(value: unknown): string {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

/** Long values are truncated in the grid; the full value is one click away. */
const CELL_PREVIEW_LIMIT = 120

export function ValueCell(
  props: RenderCellProps<ResultRow> & {
    onOpenValue?: (rowKey: number, column: string) => void
    /** foreign-key cell: render the value as a link to the referenced row */
    link?: { title: string; onFollow: (row: ResultRow) => void }
  }
): JSX.Element {
  const { row, column, onOpenValue, link } = props
  const value = row[column.key]
  const rowKey = row.__rowId

  if (value === null || value === undefined) {
    return <span className="cell-null">NULL</span>
  }
  if (link) {
    return (
      <span
        className="cell-fk"
        title={link.title}
        onClick={(e) => {
          e.stopPropagation()
          link.onFollow(row)
        }}
      >
        {formatCell(value)}
      </span>
    )
  }
  if (typeof value === 'boolean') {
    return <span className={value ? 'cell-true' : 'cell-false'}>{String(value)}</span>
  }
  // the expand button opens the full value; a plain click only selects the
  // cell, so double-click / Enter still edit it
  const expand = onOpenValue ? (
    <button
      type="button"
      className="cell-expand"
      title="Open the full value (Shift+Enter)"
      tabIndex={-1}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation()
        onOpenValue(rowKey, column.key)
      }}
    >
      <Maximize2 size={11} />
    </button>
  ) : null
  if (typeof value === 'object') {
    return (
      <span className="cell-with-expand">
        <span className="cell-json">{formatCell(value)}</span>
        {expand}
      </span>
    )
  }
  const text = String(value)
  if (text.length > CELL_PREVIEW_LIMIT || text.includes('\n')) {
    return (
      <span className="cell-with-expand">
        <span className="cell-long">
          {text.slice(0, CELL_PREVIEW_LIMIT).replace(/\n/g, '↵')}
          {text.length > CELL_PREVIEW_LIMIT ? '…' : ''}
        </span>
        {expand}
      </span>
    )
  }
  return <span className="cell-text">{text}</span>
}

// ---------------------------------------------------------------------------
// Editors
// ---------------------------------------------------------------------------

export function TextEditor(
  props: RenderEditCellProps<ResultRow> & { longText?: boolean }
): JSX.Element {
  const { row, column, onRowChange, onClose } = props
  const initial = row[column.key]
  const [text, setText] = useState<string>(
    initial === null || initial === undefined ? '' : String(initial)
  )
  const ref = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null)

  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])

  const commit = (): void =>
    onRowChange({ ...row, [column.key]: text === '' ? '' : text }, true)

  if (props.longText) {
    return (
      <textarea
        ref={ref as React.RefObject<HTMLTextAreaElement>}
        className="cell-editor area"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) commit()
          if (e.key === 'Escape') onClose(false)
          e.stopPropagation()
        }}
      />
    )
  }
  return (
    <input
      ref={ref as React.RefObject<HTMLInputElement>}
      className="cell-editor"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => onRowChange({ ...row, [column.key]: text }, true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit()
        if (e.key === 'Escape') onClose(false)
        e.stopPropagation()
      }}
    />
  )
}

export function NumericEditor(props: RenderEditCellProps<ResultRow>): JSX.Element {
  const { row, column, onRowChange, onClose } = props
  const initial = row[column.key]
  const [text, setText] = useState<string>(
    initial === null || initial === undefined ? '' : String(initial)
  )
  const ref = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])

  const commit = (): void => {
    if (text.trim() === '') {
      onRowChange({ ...row, [column.key]: null }, true)
      return
    }
    const num = Number(text)
    onRowChange({ ...row, [column.key]: Number.isFinite(num) ? num : text }, true)
  }

  return (
    <input
      ref={ref}
      className="cell-editor"
      inputMode="decimal"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit()
        if (e.key === 'Escape') onClose(false)
        e.stopPropagation()
      }}
    />
  )
}

export function BooleanEditor(props: RenderEditCellProps<ResultRow>): JSX.Element {
  const { row, column, onRowChange, onClose } = props
  const current = row[column.key]
  const ref = useRef<HTMLSelectElement | null>(null)

  useEffect(() => {
    ref.current?.focus()
  }, [])

  return (
    <select
      ref={ref}
      className="cell-editor select"
      value={current === null || current === undefined ? '' : current ? 'true' : 'false'}
      onChange={(e) => {
        const v = e.target.value
        onRowChange({ ...row, [column.key]: v === '' ? null : v === 'true' }, true)
      }}
      onBlur={() => onClose(true)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onRowChange({ ...row }, true)
        if (e.key === 'Escape') onClose(false)
        e.stopPropagation()
      }}
    >
      <option value="">NULL</option>
      <option value="true">true</option>
      <option value="false">false</option>
    </select>
  )
}

export function JsonEditor(props: RenderEditCellProps<ResultRow>): JSX.Element {
  const { row, column, onRowChange, onClose } = props
  const initial = row[column.key]
  const [text, setText] = useState<string>(
    initial === null || initial === undefined ? '' : formatCell(initial)
  )
  const [invalid, setInvalid] = useState(false)
  const ref = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    ref.current?.focus()
  }, [])

  const commit = (): void => {
    if (text.trim() === '') {
      onRowChange({ ...row, [column.key]: null }, true)
      return
    }
    try {
      const parsed = JSON.parse(text)
      setInvalid(false)
      onRowChange({ ...row, [column.key]: parsed }, true)
    } catch {
      setInvalid(true)
    }
  }

  return (
    <textarea
      ref={ref}
      className={'cell-editor area' + (invalid ? ' invalid' : '')}
      value={text}
      onChange={(e) => {
        setText(e.target.value)
        setInvalid(false)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) commit()
        if (e.key === 'Escape') onClose(false)
        e.stopPropagation()
      }}
      onBlur={commit}
      title={invalid ? 'Invalid JSON' : undefined}
    />
  )
}

// ---------------------------------------------------------------------------
// Value modal: inspect, or edit, a JSON / long-text cell
// ---------------------------------------------------------------------------

/** JSON-ish text: an object/array literal that parses */
function parseJsonText(text: string): unknown | undefined {
  const trimmed = text.trim()
  if (
    !((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))
  ) {
    return undefined
  }
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

/** the text a value is edited and copied as */
export function valueToEditText(value: unknown, pretty = true): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return JSON.stringify(value, null, pretty ? 2 : undefined)
  return String(value)
}

/** values that are edited in the modal rather than inline */
export function needsValueModal(value: unknown, isJsonColumn: boolean): boolean {
  if (isJsonColumn) return true
  if (value !== null && typeof value === 'object') return true
  return typeof value === 'string' && (value.length > CELL_PREVIEW_LIMIT || value.includes('\n'))
}

export function ValueViewerModal(props: {
  value: unknown
  dataType: string
  /** column is json/jsonb: edits must be valid JSON and are saved parsed */
  jsonColumn?: boolean
  /** present when the cell is editable: the modal becomes an editor */
  onSave?: (value: unknown) => void
  onClose: () => void
}): JSX.Element {
  const { value, dataType, onSave, onClose } = props
  const editing = onSave !== undefined
  const jsonColumn = props.jsonColumn ?? isJsonType(dataType)
  const [text, setText] = useState(() => valueToEditText(value))
  const [isNull, setIsNull] = useState(value === null || value === undefined)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const ref = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    if (editing) ref.current?.focus()
  }, [editing])

  const parsed = useMemo(() => (jsonColumn || typeof value === 'object' ? parseJsonText(text) : undefined), [
    text,
    jsonColumn,
    value
  ])
  const looksJson = jsonColumn || parsed !== undefined

  const apply = (): void => {
    if (!onSave) return
    if (isNull) {
      onSave(null)
      return
    }
    if (jsonColumn) {
      try {
        onSave(JSON.parse(text))
      } catch (err) {
        setError('Invalid JSON: ' + (err instanceof Error ? err.message : String(err)))
        return
      }
      return
    }
    onSave(text)
  }

  const reformat = (pretty: boolean): void => {
    try {
      setText(JSON.stringify(JSON.parse(text), null, pretty ? 2 : undefined))
      setError(null)
    } catch (err) {
      setError('Invalid JSON: ' + (err instanceof Error ? err.message : String(err)))
    }
  }

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(isNull ? 'NULL' : text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch {
      /* clipboard unavailable */
    }
  }

  const shown = isNull && !editing ? 'NULL' : text
  const lineCount = shown.split('\n').length

  // a portal: keys typed here must not reach the grid underneath
  const modal = (
    <div
      className="modal-backdrop value-viewer-backdrop"
      onMouseDown={onClose}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape') {
          e.preventDefault()
          onClose()
        }
        if (editing && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault()
          apply()
        }
      }}
    >
      <div
        className="modal value-viewer value-viewer-modal"
        role="dialog"
        aria-label={editing ? 'Edit value' : 'Cell value'}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="value-viewer-header">
          <div className="value-viewer-title-group">
            <span className="value-viewer-title">
              {looksJson ? <FileJson size={16} className="text-cyan-400" /> : <AlignLeft size={16} />}
              <span>{editing ? 'Edit Value' : 'Cell Value'}</span>
            </span>
            {dataType && <span className="value-viewer-badge">{dataType}</span>}
            {!isNull && parsed !== undefined && <span className="value-viewer-badge json-badge">Valid JSON</span>}
            {isNull && <span className="value-viewer-badge">NULL</span>}
            <span className="value-viewer-stats">
              {lineCount} {lineCount === 1 ? 'line' : 'lines'} · {shown.length} chars
            </span>
          </div>

          <div className="value-viewer-actions">
            {looksJson && !isNull && (
              <>
                <button type="button" className="btn secondary cyber-btn value-viewer-small" onClick={() => reformat(true)}>
                  Prettify
                </button>
                <button type="button" className="btn secondary cyber-btn value-viewer-small" onClick={() => reformat(false)}>
                  Compact
                </button>
              </>
            )}
            <button type="button" className="btn secondary cyber-btn value-viewer-small" onClick={() => void handleCopy()}>
              {copied ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
            <button
              type="button"
              className="btn icon-only"
              style={{ width: 26, height: 26 }}
              onClick={onClose}
              title="Close (Esc)"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="value-viewer-body">
          <textarea
            ref={ref}
            readOnly={!editing}
            spellCheck={false}
            className={'value-viewer-text value-viewer-textarea' + (looksJson ? '' : ' wrap') + (isNull ? ' is-null' : '')}
            value={shown}
            placeholder={editing && isNull ? 'NULL: type to set a value' : undefined}
            onChange={(e) => {
              setText(e.target.value)
              setIsNull(false)
              setError(null)
            }}
          />
        </div>

        <div className="value-viewer-footer">
          {error ? (
            <span className="value-viewer-error">{error}</span>
          ) : editing ? (
            <span>
              <kbd className="hint-kbd">Ctrl</kbd>+<kbd className="hint-kbd">Enter</kbd> apply ·{' '}
              <kbd className="hint-kbd">Esc</kbd> cancel · saved with the other pending changes
            </span>
          ) : (
            <span>
              Read-only · Press <kbd className="hint-kbd">ESC</kbd> to close
            </span>
          )}
          <div className="value-viewer-footer-actions">
            {editing ? (
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={isNull}
                  onClick={() => {
                    setIsNull(true)
                    setText('')
                    setError(null)
                  }}
                  title="Set the cell to NULL"
                >
                  Set NULL
                </button>
                <button type="button" className="btn" onClick={onClose}>
                  Cancel
                </button>
                <button type="button" className="btn primary cyber-btn" onClick={apply}>
                  Apply
                </button>
              </>
            ) : (
              <button type="button" className="btn cyber-btn" onClick={onClose}>
                Done
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
  return createPortal(modal, document.body)
}
