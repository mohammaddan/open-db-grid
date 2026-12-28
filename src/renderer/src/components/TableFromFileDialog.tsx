// New table from a file: main reads the whole file and says what each column
// holds; here the user settles names, types and the key, sees the statement,
// and the import makes the table and fills it, or leaves nothing.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, FileUp, Loader2, X } from 'lucide-react'
import { useUiStore } from '@renderer/state/ui'
import { useConnectionsStore } from '@renderer/state/connections'
import { useEditorStore } from '@renderer/state/editor'
import { useExplorerStore } from '@renderer/state/explorer'
import { dialectOf } from '@renderer/lib/engine'
import {
  columnNames,
  columnType,
  createTableSql,
  kindsOf,
  misfitFor,
  newTableErrors,
  suggestKey,
  suggestKind,
  tableNameFor,
  whyText,
  type ColumnKind,
  type NewTable
} from '@shared/import/newTable'
import type { CsvOptions, FileScan, ImportFile, ImportFormat, ImportPreview, ImportProgress, ImportResult } from '@shared/models/importData'

const DELIMITERS: Array<{ value: string; label: string }> = [
  { value: ',', label: 'Comma ,' },
  { value: '\t', label: 'Tab' },
  { value: ';', label: 'Semicolon ;' },
  { value: '|', label: 'Pipe |' }
]

const KIND_LABELS: Record<ColumnKind, string> = {
  integer: 'Whole number',
  decimal: 'Decimal',
  double: 'Floating point',
  boolean: 'True / false',
  date: 'Date',
  datetime: 'Date and time',
  datetimetz: 'Date and time with zone',
  json: 'JSON',
  text: 'Text'
}

interface Draft {
  include: boolean
  name: string
  kind: ColumnKind
  key: boolean
}

const errorText = (err: unknown): string =>
  err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : String(err)
const errorCode = (err: unknown): string | undefined => (err as { code?: string } | null)?.code

export function TableFromFileDialog(): JSX.Element | null {
  const req = useUiStore((s) => s.tableFromFile)
  const close = useUiStore((s) => s.closeTableFromFile)
  if (!req) return null
  return <Body key={`${req.connectionId}:${req.schema}`} {...req} onClose={close} />
}

function Body(props: { connectionId: string; schema: string; onClose: () => void }): JSX.Element {
  const { connectionId, schema, onClose } = props
  const conn = useConnectionsStore((s) => s.connections.find((c) => c.id === connectionId))
  const inTxn = useEditorStore((s) => s.txnState[connectionId] === 'open')
  const dialect = dialectOf(connectionId)

  const [file, setFile] = useState<ImportFile | null>(null)
  const [options, setOptions] = useState<Pick<ImportPreview, 'format' | 'csv'> | null>(null)
  const [scan, setScan] = useState<FileScan | null>(null)
  const [scanning, setScanning] = useState(false)
  const [name, setName] = useState('')
  const [draft, setDraft] = useState<Draft[]>([])
  const [error, setError] = useState<string | null>(null)
  const [phase, setPhase] = useState<'setup' | 'running' | 'done'>('setup')
  const [stopping, setStopping] = useState(false)
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const [result, setResult] = useState<ImportResult | null>(null)
  /** the scan or import whose progress and answer still count */
  const current = useRef<string | null>(null)
  const existing = useRef<Promise<string[]>>(Promise.resolve([]))
  const picked = useRef(false)

  useEffect(() => {
    useUiStore.getState().setImportBusy(phase === 'running')
    return () => useUiStore.getState().setImportBusy(false)
  }, [phase])

  useEffect(
    () =>
      window.api.import.onProgress((p) => {
        if (p.importId === current.current) setProgress(p)
      }),
    []
  )

  // a scan nobody waits for any more ends
  useEffect(
    () => () => {
      if (current.current) void window.api.import.cancel(current.current).catch(() => undefined)
      current.current = null
    },
    []
  )

  const read = useCallback(
    async (f: ImportFile, format?: ImportFormat, csv?: CsvOptions): Promise<void> => {
      if (current.current) void window.api.import.cancel(current.current).catch(() => undefined)
      const scanId = crypto.randomUUID()
      current.current = scanId
      setScan(null)
      setError(null)
      setProgress(null)
      setScanning(true)
      try {
        const opts = format && csv ? { format, csv } : await window.api.import.preview({ token: f.token, format, csv })
        if (current.current !== scanId) return
        setOptions({ format: opts.format, csv: opts.csv })
        const found = await window.api.import.scan({ scanId, token: f.token, format: opts.format, csv: opts.csv })
        if (current.current !== scanId) return
        const key = suggestKey(found.columns)
        const names = columnNames(found.columns.map((c) => c.source), dialect)
        setDraft(found.columns.map((c, i) => ({ include: true, name: names[i], kind: suggestKind(c, dialect), key: i === key })))
        setScan(found)
      } catch (err) {
        if (current.current === scanId) setError(errorText(err))
      } finally {
        if (current.current === scanId) {
          current.current = null
          setScanning(false)
        }
      }
    },
    [dialect]
  )

  const pick = async (): Promise<void> => {
    try {
      const f = await window.api.import.pickFile()
      if (!f) return
      setFile(f)
      setOptions(null)
      setName(tableNameFor(f.fileName, dialect, await existing.current))
      await read(f)
    } catch (err) {
      setError(errorText(err))
    }
  }

  // the names already there, then the file
  useEffect(() => {
    if (picked.current) return
    picked.current = true
    const list = (section: string): Promise<string[]> =>
      window.api.explorer
        .children({ connectionId, parentKey: `${section}:${schema}`, forceRefresh: true })
        .then((nodes) => nodes.map((n) => n.name))
        .catch(() => [])
    existing.current = Promise.all([list('tables'), list('views'), dialect === 'postgresql' ? list('matviews') : []]).then((l) => l.flat())
    void pick()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const patch = (i: number, change: Partial<Draft>): void => setDraft((d) => d.map((c, k) => (k === i ? { ...c, ...change } : c)))

  const table = useMemo<NewTable | null>(
    () =>
      scan && {
        columns: draft.flatMap((d, i) => {
          if (!d.include) return []
          const { maxLength, intDigits, scale, fraction } = scan.columns[i]
          return [{ name: d.name, kind: d.kind, key: d.key, maxLength, intDigits, scale, fraction }]
        })
      },
    [scan, draft]
  )
  const problems = useMemo(() => {
    if (!table || !scan) return []
    const out = newTableErrors(dialect, name, table)
    draft.forEach((d, i) => {
      if (!d.include) return
      const c = scan.columns[i]
      const m = misfitFor(c, d.kind, dialect)
      if (m) out.push(`"${d.name}" can't be ${KIND_LABELS[d.kind].toLowerCase()}: line ${m.line} has ${JSON.stringify(m.value)}.`)
      if (d.key && c.nulls) out.push(`"${d.name}" can't be the primary key: ${c.nulls.toLocaleString()} rows have no value for it.`)
    })
    return out
  }, [table, scan, draft, name, dialect])

  const sql = table && table.columns.length > 0 ? createTableSql(dialect, schema, name, table) : ''
  const blocked = conn?.accessMode === 'read-only' || (dialect === 'mysql' && inTxn)
  const target = { schema, table: name }

  const start = async (): Promise<void> => {
    if (!file || !options || !scan || !table) return
    const importId = crypto.randomUUID()
    current.current = importId
    setPhase('running')
    setStopping(false)
    setProgress(null)
    setError(null)
    try {
      const res = await window.api.import.run({
        importId,
        connectionId,
        token: file.token,
        format: options.format,
        csv: options.csv,
        target,
        sourceColumns: scan.columns.map((c) => c.source),
        mapping: draft.map((d) => (d.include ? d.name : null)),
        mode: 'append',
        create: table
      })
      setResult(res)
      setPhase('done')
      void useExplorerStore.getState().refreshLoaded(connectionId)
    } catch (err) {
      setError(errorText(err))
      setPhase('setup')
      if (errorCode(err) === 'ODG_IMPORT_LEFT_TABLE') void useExplorerStore.getState().refreshLoaded(connectionId)
    } finally {
      current.current = null
    }
  }

  const confirmAndStart = (): void => {
    if (!conn?.production) return void start()
    useUiStore.getState().requestConfirm({
      title: `Create ${schema}.${name} on a production connection?`,
      message: 'The table is created and the rows of the file are added. If anything fails, the table is not kept.',
      detail: `Connection "${conn.name}" is marked as production.`,
      confirmLabel: 'Create and import',
      danger: true,
      onConfirm: () => void start()
    })
  }

  const stop = (): void => {
    if (!current.current) return
    setStopping(true)
    void window.api.import.cancel(current.current).catch(() => undefined)
  }

  const pct = progress && progress.totalBytes > 0 ? Math.min(100, Math.round((progress.bytesRead / progress.totalBytes) * 100)) : 0
  const running = phase === 'running'
  const included = draft.filter((d) => d.include)
  const allIncluded = draft.length > 0 && included.length === draft.length

  return (
    <div className="modal-backdrop" onMouseDown={running ? undefined : onClose}>
      <div className="modal import-dialog" role="dialog" aria-label="New table from file" onMouseDown={(e) => e.stopPropagation()}>
        <div className="settings-header">
          <span className="settings-title">
            New table from file in <span className="import-target">{schema}</span>
            {conn && <span className="settings-hint inline"> {conn.name}</span>}
          </span>
          <span className="spacer" />
          {!running && (
            <button type="button" className="btn icon-only" onClick={onClose} title="Close (Esc)">
              <X size={14} />
            </button>
          )}
        </div>

        <div className="import-body">
          {inTxn && phase === 'setup' && (
            <div className="import-banner">
              <AlertTriangle size={14} />
              {dialect === 'mysql'
                ? 'A transaction is open on this connection, and creating a table in MySQL would commit it. Commit it or roll it back first.'
                : 'A transaction is open on this connection. The new table joins it and is kept only when you commit.'}
            </div>
          )}

          {phase === 'done' && result ? (
            <div className="import-done">
              <CheckCircle2 size={28} className="import-done-icon" />
              <div className="import-done-title">
                Created {schema}.{name} with {result.rows.toLocaleString()} row{result.rows === 1 ? '' : 's'} in{' '}
                {(result.durationMs / 1000).toFixed(1)} s
              </div>
              {result.warnings?.map((w) => (
                <div className="import-banner" key={w}>
                  <AlertTriangle size={14} /> <span>{w}</span>
                </div>
              ))}
              {result.inTransaction && (
                <div className="import-banner">
                  <AlertTriangle size={14} /> Not saved yet: commit the open transaction to keep the table.
                </div>
              )}
            </div>
          ) : (
            <>
              <div className="import-file">
                <FileUp size={16} />
                {file ? <strong>{file.fileName}</strong> : <span className="settings-hint inline">No file chosen</span>}
                {scan && <span className="settings-hint inline">{scan.rowCount.toLocaleString()} rows</span>}
                <button type="button" className="btn" onClick={() => void pick()} disabled={running}>
                  {file ? 'Choose another file…' : 'Choose file…'}
                </button>
              </div>

              {options && file && (
                <div className="import-options">
                  <label>
                    Format
                    <select value={options.format} disabled={running} onChange={(e) => void read(file, e.target.value as ImportFormat, options.csv)}>
                      <option value="csv">CSV / TSV</option>
                      <option value="json">JSON array</option>
                      <option value="jsonl">JSON Lines</option>
                    </select>
                  </label>
                  {options.format === 'csv' && (
                    <>
                      <label>
                        Delimiter
                        <select
                          value={options.csv.delimiter}
                          disabled={running}
                          onChange={(e) => void read(file, 'csv', { ...options.csv, delimiter: e.target.value })}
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
                          checked={options.csv.header}
                          disabled={running}
                          onChange={(e) => void read(file, 'csv', { ...options.csv, header: e.target.checked })}
                        />
                        First row is column names
                      </label>
                      <label className="check" title='A quoted "" stays an empty string'>
                        <input
                          type="checkbox"
                          checked={options.csv.emptyIsNull}
                          disabled={running}
                          onChange={(e) => void read(file, 'csv', { ...options.csv, emptyIsNull: e.target.checked })}
                        />
                        Empty cells are NULL
                      </label>
                    </>
                  )}
                </div>
              )}

              {(scanning || running) && (
                <div className="import-progress">
                  <div className="import-progress-bar">
                    <span style={{ width: `${pct}%` }} />
                  </div>
                  <span className="settings-hint inline">
                    {running ? 'Creating the table and adding rows' : 'Reading the whole file to find the column types'}
                    {progress ? ` · ${pct}% · ${progress.rows.toLocaleString()} rows` : '…'}
                  </span>
                </div>
              )}

              {scan && (
                <>
                  <label className="new-table-name">
                    Table name
                    <input value={name} disabled={running} spellCheck={false} onChange={(e) => setName(e.target.value)} />
                  </label>
                  <div className="new-table-columns">
                    <table>
                      <thead>
                        <tr>
                          <th>
                            <input
                              type="checkbox"
                              aria-label="Import all columns"
                              title="Import all columns"
                              checked={allIncluded}
                              disabled={running}
                              onChange={(e) => setDraft((d) => d.map((c) => ({ ...c, include: e.target.checked, key: c.key && e.target.checked })))}
                            />
                          </th>
                          <th>Column</th>
                          <th>Type</th>
                          <th title="Primary key">Key</th>
                          <th>First values</th>
                        </tr>
                      </thead>
                      <tbody>
                        {draft.map((d, i) => {
                          const c = scan.columns[i]
                          const bad = misfitFor(c, d.kind, dialect)
                          const why = d.kind === 'text' ? whyText(c, dialect) : null
                          const col = table?.columns.find((x) => x.name === d.name)
                          return (
                            <tr key={i} className={d.include ? '' : 'skipped'}>
                              <td>
                                <input
                                  type="checkbox"
                                  aria-label={`Import ${d.name}`}
                                  checked={d.include}
                                  disabled={running}
                                  onChange={(e) => patch(i, { include: e.target.checked, key: d.key && e.target.checked })}
                                />
                              </td>
                              <td>
                                <input
                                  value={d.name}
                                  aria-label={`Name of column ${i + 1}`}
                                  title={d.name === c.source ? undefined : `In the file: ${c.source}`}
                                  spellCheck={false}
                                  disabled={running || !d.include}
                                  onChange={(e) => patch(i, { name: e.target.value })}
                                />
                              </td>
                              <td>
                                <select
                                  value={d.kind}
                                  aria-label={`Type of ${d.name}`}
                                  disabled={running || !d.include}
                                  onChange={(e) => patch(i, { kind: e.target.value as ColumnKind })}
                                >
                                  {kindsOf(dialect).map((k) => (
                                    <option key={k} value={k}>
                                      {KIND_LABELS[k]}
                                    </option>
                                  ))}
                                </select>{' '}
                                <span className="new-table-note">{d.include && table && col ? columnType(col, dialect, table) : ''}</span>
                                {d.include && (bad || why) && (
                                  <div className={'new-table-note' + (bad ? ' bad' : '')}>
                                    {bad ? 'Does not fit' : 'Text because of'} line {(bad ?? why)!.line}: {(bad ?? why)!.value || '(empty)'}
                                  </div>
                                )}
                              </td>
                              <td>
                                <input
                                  type="checkbox"
                                  aria-label={`${d.name} is in the primary key`}
                                  checked={d.key}
                                  disabled={running || !d.include}
                                  onChange={(e) => patch(i, { key: e.target.checked })}
                                />
                              </td>
                              <td>
                                <div className="new-table-sample">
                                  {scan.rows
                                    .slice(0, 5)
                                    .map((r) => (r[i] === null ? 'NULL' : r[i]!.slice(0, 40)))
                                    .join(' · ')}
                                </div>
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                  {!included.some((d) => d.key) && dialect !== 'sqlite' && (
                    <div className="settings-hint">Without a primary key the rows can't be edited in the grid.</div>
                  )}
                  {problems.length > 0 ? (
                    <div className="import-banner error import-error">
                      <AlertTriangle size={14} />
                      <span>{problems.slice(0, 6).join('\n') + (problems.length > 6 ? `\n… and ${problems.length - 6} more` : '')}</span>
                    </div>
                  ) : (
                    <pre className="new-table-sql">{sql}</pre>
                  )}
                </>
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
          <span className="settings-hint inline">{phase === 'setup' && scan ? 'All or nothing: if any row fails, there is no new table.' : ''}</span>
          <div className="spacer" />
          {phase === 'setup' && (
            <>
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
              <button type="button" className="btn primary" disabled={!scan || problems.length > 0 || blocked} onClick={confirmAndStart}>
                Create and import
              </button>
            </>
          )}
          {running && (
            <button type="button" className="btn" onClick={stop} disabled={stopping}>
              <Loader2 size={12} className="spin" /> {stopping ? 'Stopping…' : 'Stop'}
            </button>
          )}
          {phase === 'done' && (
            <>
              <button type="button" className="btn" onClick={onClose}>
                Done
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  void useEditorStore.getState().openBrowse(connectionId, target)
                  onClose()
                }}
              >
                Open table
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
