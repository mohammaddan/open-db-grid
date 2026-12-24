// Import data into a table: pick a file, check the preview and column
// mapping, choose append or replace, then watch progress. The import itself
// runs in main (all or nothing).

import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, FileUp, Loader2, X } from 'lucide-react'
import { useUiStore } from '@renderer/state/ui'
import { useConnectionsStore } from '@renderer/state/connections'
import { useEditorStore } from '@renderer/state/editor'
import { engineOf } from '@renderer/lib/engine'
import { useSettingsStore } from '@renderer/state/settings'
import {
  autoMapColumns,
  missingRequiredColumns,
  type ImportTargetColumn
} from '@shared/import/parse'
import type {
  CsvOptions,
  ImportFile,
  ImportFormat,
  ImportMode,
  ImportPreview,
  ImportProgress,
  ImportResult
} from '@shared/models/importData'

const DELIMITERS: Array<{ value: string; label: string }> = [
  { value: ',', label: 'Comma ,' },
  { value: '\t', label: 'Tab' },
  { value: ';', label: 'Semicolon ;' },
  { value: '|', label: 'Pipe |' }
]

const PREVIEW_SHOWN = 8

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}

const errorText = (err: unknown): string =>
  err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : String(err)

type Phase = 'setup' | 'running' | 'done'

export function ImportDialog(): JSX.Element | null {
  const req = useUiStore((s) => s.importDialog)
  const close = useUiStore((s) => s.closeImport)
  if (!req) return null
  // remount per target so state starts fresh
  return <ImportDialogBody key={`${req.connectionId}:${req.target.schema}.${req.target.table}`} {...req} onClose={close} />
}

function ImportDialogBody(props: {
  connectionId: string
  target: { schema: string; table: string }
  onClose: () => void
}): JSX.Element {
  const { connectionId, target, onClose } = props
  const conn = useConnectionsStore((s) => s.connections.find((c) => c.id === connectionId))
  const inTxn = useEditorStore((s) => s.txnState[connectionId] === 'open')
  const confirmDangerous = useSettingsStore((s) => s.settings.protection.confirmDangerous)
  const readOnly = conn?.accessMode === 'read-only'

  const [file, setFile] = useState<ImportFile | null>(null)
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [tableColumns, setTableColumns] = useState<ImportTargetColumn[] | null>(null)
  const [mapping, setMapping] = useState<Array<string | null>>([])
  const [mode, setMode] = useState<ImportMode>('append')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [phase, setPhase] = useState<Phase>('setup')
  useEffect(() => {
    useUiStore.getState().setImportBusy(phase === 'running')
    return () => useUiStore.getState().setImportBusy(false)
  }, [phase])
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const [result, setResult] = useState<ImportResult | null>(null)
  const importIdRef = useRef<string | null>(null)
  const picked = useRef(false)

  // table columns for mapping
  useEffect(() => {
    const sqlite = engineOf(connectionId) === 'sqlite'
    void window.api.explorer
      .structure(connectionId, target)
      .then((info) =>
        setTableColumns(
          info.columns.map((c) => ({
            name: c.name,
            dataType: c.dataType,
            nullable: c.nullable,
            hasDefault: (c.defaultValue !== null && c.defaultValue !== undefined) || Boolean(c.identity),
            // SQLite's INTEGER PRIMARY KEY is an ordinary column to fill: skipping it would renumber the rows
            identity: sqlite ? undefined : c.identity || undefined,
            generated: c.generated
          }))
        )
      )
      .catch((err) => setError('Could not read the table columns: ' + errorText(err)))
  }, [connectionId, target])

  // progress events for this import
  useEffect(
    () =>
      window.api.import.onProgress((p) => {
        if (p.importId === importIdRef.current) setProgress(p)
      }),
    []
  )

  const pick = async (): Promise<void> => {
    setError(null)
    try {
      const f = await window.api.import.pickFile()
      if (!f) return
      setFile(f)
      await loadPreview(f.token)
    } catch (err) {
      setError(errorText(err))
    }
  }

  // open the file picker right away
  useEffect(() => {
    if (picked.current || readOnly) return
    picked.current = true
    void pick()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const loadPreview = async (token: string, format?: ImportFormat, csv?: CsvOptions): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const p = await window.api.import.preview({ token, format, csv })
      setPreview(p)
    } catch (err) {
      setPreview(null)
      setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }

  // re-match columns whenever the file's columns or the table change
  const sourceKey = preview ? preview.columns.join('\u0000') : ''
  useEffect(() => {
    if (preview && tableColumns) setMapping(autoMapColumns(preview.columns, tableColumns))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey, tableColumns])

  const missing = useMemo(
    () => (tableColumns ? missingRequiredColumns(mapping, tableColumns) : []),
    [mapping, tableColumns]
  )
  const mappedCount = mapping.filter((m) => m !== null).length

  const setColumn = (index: number, column: string | null): void => {
    setMapping((m) => m.map((v, i) => (i === index ? column : column !== null && v === column ? null : v)))
  }

  const changeOptions = (format: ImportFormat, csv: CsvOptions): void => {
    if (file) void loadPreview(file.token, format, csv)
  }

  const start = async (): Promise<void> => {
    if (!file || !preview) return
    const importId = crypto.randomUUID()
    importIdRef.current = importId
    setPhase('running')
    setProgress({ importId, rows: 0, bytesRead: 0, totalBytes: file.sizeBytes })
    setError(null)
    try {
      const res = await window.api.import.run({
        importId,
        connectionId,
        token: file.token,
        format: preview.format,
        csv: preview.csv,
        target,
        sourceColumns: preview.columns,
        mapping,
        mode
      })
      setResult(res)
      setPhase('done')
      // open table tabs of this table show the new rows
      const editor = useEditorStore.getState()
      for (const t of editor.tabs) {
        if (
          t.kind === 'browse' &&
          t.connectionId === connectionId &&
          t.browseTarget?.schema === target.schema &&
          t.browseTarget?.table === target.table
        ) {
          void editor.reloadBrowse(t.id)
        }
      }
    } catch (err) {
      setError(errorText(err))
      setPhase('setup')
    } finally {
      importIdRef.current = null
    }
  }

  const confirmAndStart = (): void => {
    const name = `${target.schema}.${target.table}`
    const needsConfirm = mode === 'replace' ? confirmDangerous || conn?.production : conn?.production
    if (!needsConfirm) {
      void start()
      return
    }
    useUiStore.getState().requestConfirm({
      title: mode === 'replace' ? `Delete all rows in ${name} first?` : `Import into ${name} on a production connection?`,
      message:
        mode === 'replace'
          ? 'Every existing row is deleted, then the file is imported. If anything fails, nothing changes.'
          : 'Rows from the file are added to the table. If anything fails, nothing changes.',
      detail: conn?.production ? `Connection "${conn.name}" is marked as production.` : undefined,
      confirmLabel: mode === 'replace' ? 'Delete and import' : 'Import',
      danger: true,
      onConfirm: () => void start()
    })
  }

  const cancel = (): void => {
    if (importIdRef.current) void window.api.import.cancel(importIdRef.current)
  }

  const openTable = (): void => {
    void useEditorStore.getState().openBrowse(connectionId, target)
    onClose()
  }

  const pct =
    progress && progress.totalBytes > 0 ? Math.min(100, Math.round((progress.bytesRead / progress.totalBytes) * 100)) : 0
  const canStart =
    phase === 'setup' &&
    !!preview &&
    mapping.length === preview.columns.length &&
    mappedCount > 0 &&
    !loading &&
    !readOnly &&
    !!tableColumns
  const usable = (tableColumns ?? []).filter((c) => !c.generated)

  return (
    <div className="modal-backdrop" onMouseDown={phase === 'running' ? undefined : onClose}>
      <div className="modal import-dialog" role="dialog" aria-label="Import data" onMouseDown={(e) => e.stopPropagation()}>
        <div className="settings-header">
          <span className="settings-title">
            Import into <span className="import-target">{target.schema}.{target.table}</span>
          </span>
          <span className="spacer" />
          {phase !== 'running' && (
            <button type="button" className="btn icon-only" onClick={onClose} title="Close (Esc)">
              <X size={14} />
            </button>
          )}
        </div>

        <div className="import-body">
          {readOnly && (
            <div className="import-banner error">
              <AlertTriangle size={14} /> This connection is read-only. Importing data is not allowed.
            </div>
          )}
          {inTxn && phase === 'setup' && (
            <div className="import-banner">
              <AlertTriangle size={14} /> A transaction is open on this connection. The import joins it and is kept only
              when you commit.
            </div>
          )}

          {phase === 'done' && result ? (
            <div className="import-done">
              <CheckCircle2 size={28} className="import-done-icon" />
              <div className="import-done-title">
                Imported {result.rows.toLocaleString()} row{result.rows === 1 ? '' : 's'} in{' '}
                {(result.durationMs / 1000).toFixed(1)} s
              </div>
              {result.deletedRows !== undefined && (
                <div className="settings-hint">{result.deletedRows.toLocaleString()} existing rows were deleted first.</div>
              )}
              {result.sequencesAdjusted.length > 0 && (
                <div className="settings-hint">
                  Moved {result.sequencesAdjusted.join(', ')} past the imported ids, so new rows get fresh ids.
                </div>
              )}
              {result.warnings?.map((w) => (
                <div className="import-banner" key={w}>
                  <AlertTriangle size={14} /> <span>{w}</span>
                </div>
              ))}
              {result.inTransaction && (
                <div className="import-banner">
                  <AlertTriangle size={14} /> Not saved yet: commit the open transaction to keep these rows.
                </div>
              )}
            </div>
          ) : (
            <>
              <div className="import-file">
                <FileUp size={16} />
                {file ? (
                  <span>
                    <strong>{file.fileName}</strong> <span className="settings-hint inline">{formatBytes(file.sizeBytes)}</span>
                  </span>
                ) : (
                  <span className="settings-hint inline">No file chosen</span>
                )}
                <button type="button" className="btn" onClick={() => void pick()} disabled={phase === 'running' || readOnly}>
                  {file ? 'Choose another file…' : 'Choose file…'}
                </button>
              </div>

              {preview && (
                <>
                  <div className="import-options">
                    <label>
                      Format
                      <select
                        value={preview.format}
                        disabled={phase === 'running'}
                        onChange={(e) => changeOptions(e.target.value as ImportFormat, preview.csv)}
                      >
                        <option value="csv">CSV / TSV</option>
                        <option value="json">JSON array</option>
                        <option value="jsonl">JSON Lines</option>
                      </select>
                    </label>
                    {preview.format === 'csv' && (
                      <>
                        <label>
                          Delimiter
                          <select
                            value={preview.csv.delimiter}
                            disabled={phase === 'running'}
                            onChange={(e) => changeOptions('csv', { ...preview.csv, delimiter: e.target.value })}
                          >
                            {DELIMITERS.map((d) => (
                              <option key={d.label} value={d.value}>
                                {d.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="check">
                          <input
                            type="checkbox"
                            checked={preview.csv.header}
                            disabled={phase === 'running'}
                            onChange={(e) => changeOptions('csv', { ...preview.csv, header: e.target.checked })}
                          />
                          First row is column names
                        </label>
                        <label className="check" title='A quoted "" stays an empty string'>
                          <input
                            type="checkbox"
                            checked={preview.csv.emptyIsNull}
                            disabled={phase === 'running'}
                            onChange={(e) => changeOptions('csv', { ...preview.csv, emptyIsNull: e.target.checked })}
                          />
                          Empty cells are NULL
                        </label>
                      </>
                    )}
                    {loading && <Loader2 size={13} className="spin" />}
                  </div>

                  {preview.warning && (
                    <div className="import-banner error">
                      <AlertTriangle size={14} /> {preview.warning}
                    </div>
                  )}

                  <div className="import-section-label">
                    Columns <span className="settings-hint inline">{mappedCount} of {preview.columns.length} imported</span>
                  </div>
                  <div className="import-grid-wrap">
                    <table className="import-grid">
                      <thead>
                        <tr>
                          {preview.columns.map((c, i) => (
                            <th key={i} className={mapping[i] ? '' : 'skipped'}>
                              <div className="import-src" title={c}>
                                {c}
                              </div>
                              <select
                                value={mapping[i] ?? ''}
                                disabled={phase === 'running' || !tableColumns}
                                onChange={(e) => setColumn(i, e.target.value === '' ? null : e.target.value)}
                              >
                                <option value="">— skip —</option>
                                {usable.map((tc) => (
                                  <option key={tc.name} value={tc.name}>
                                    {tc.name} · {tc.dataType}
                                    {tc.identity ? ' (identity)' : ''}
                                  </option>
                                ))}
                              </select>
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {preview.rows.slice(0, PREVIEW_SHOWN).map((row, r) => (
                          <tr key={r}>
                            {row.map((v, i) => (
                              <td key={i} className={(mapping[i] ? '' : 'skipped ') + (v === null ? 'null' : '')}>
                                {v === null ? 'NULL' : v.length > 80 ? v.slice(0, 80) + '…' : v}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="settings-hint">
                    Showing the first {Math.min(PREVIEW_SHOWN, preview.rows.length)} rows
                    {preview.truncated ? ' of the file' : ''}. Table columns you don't fill get their default
                    {preview.format !== 'csv' ? '; a missing key imports as NULL' : ''}.
                  </div>
                  {missing.length > 0 && (
                    <div className="import-banner error">
                      <AlertTriangle size={14} /> Required column{missing.length > 1 ? 's' : ''} without a value or
                      default: {missing.join(', ')}. The import will fail unless you map {missing.length > 1 ? 'them' : 'it'}.
                    </div>
                  )}

                  <div className="import-section-label">Rows already in the table</div>
                  <div className="import-modes">
                    <label className="check">
                      <input
                        type="radio"
                        name="import-mode"
                        checked={mode === 'append'}
                        disabled={phase === 'running'}
                        onChange={() => setMode('append')}
                      />
                      Keep them and add the file's rows
                    </label>
                    <label className="check">
                      <input
                        type="radio"
                        name="import-mode"
                        checked={mode === 'replace'}
                        disabled={phase === 'running'}
                        onChange={() => setMode('replace')}
                      />
                      Delete them first
                    </label>
                  </div>
                </>
              )}

              {phase === 'running' && progress && (
                <div className="import-progress">
                  <div className="import-progress-bar">
                    <span style={{ width: `${pct}%` }} />
                  </div>
                  <span className="settings-hint inline">
                    {pct}% · {progress.rows.toLocaleString()} rows · {formatBytes(progress.bytesRead)} of{' '}
                    {formatBytes(progress.totalBytes)}
                  </span>
                </div>
              )}
            </>
          )}

          {error && (
            <div className="import-banner error import-error">
              <AlertTriangle size={14} /> <span>{error}</span>
            </div>
          )}
        </div>

        <div className="settings-footer">
          <span className="settings-hint inline">
            {phase === 'setup' ? 'All or nothing: if any row fails, no rows are added.' : ''}
          </span>
          <div className="spacer" />
          {phase === 'setup' && (
            <>
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="btn primary" disabled={!canStart} onClick={confirmAndStart}>
                Import
              </button>
            </>
          )}
          {phase === 'running' && (
            <button type="button" className="btn" onClick={cancel}>
              <Loader2 size={12} className="spin" /> Stop import
            </button>
          )}
          {phase === 'done' && (
            <>
              <button type="button" className="btn" onClick={onClose}>
                Done
              </button>
              <button type="button" className="btn primary" onClick={openTable}>
                Open table
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
