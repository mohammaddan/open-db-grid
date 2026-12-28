// Export several tables of a schema: pick them, a format and a folder, then
// watch each one. Reading, naming and writing happen in main.

import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, CheckCircle2, FolderOpen, Loader2, Search, X } from 'lucide-react'
import { useUiStore } from '@renderer/state/ui'
import { useConnectionsStore } from '@renderer/state/connections'
import { useEditorStore } from '@renderer/state/editor'
import { useSettingsStore } from '@renderer/state/settings'
import { engineOf } from '@renderer/lib/engine'
import type { ExplorerNode } from '@shared/models/explorer'
import type { ExportFormat, ExportTablesProgress, ExportTablesResult } from '@shared/models/result'

const errorText = (err: unknown): string =>
  err && typeof err === 'object' && 'message' in err ? String((err as { message: unknown }).message) : String(err)

const plural = (n: number, one: string): string => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`

/** names listed in a question or message: a few, then how many more */
const some = (names: string[], max = 8): string =>
  names.slice(0, max).join(', ') + (names.length > max ? ` and ${names.length - max} more` : '')

interface Pick {
  name: string
  kind: 'table' | 'view' | 'matview'
  /** a partition: its rows are in this table's file too */
  partOf?: string
}

const KIND_LABEL: Record<Pick['kind'], string> = { table: '', view: 'view', matview: 'materialized view' }

export function ExportTablesDialog(): JSX.Element | null {
  const req = useUiStore((s) => s.exportDialog)
  const close = useUiStore((s) => s.closeExportTables)
  if (!req) return null
  return <Body key={`${req.connectionId}:${req.schema}`} {...req} onClose={close} />
}

function Body(props: { connectionId: string; schema: string; onClose: () => void }): JSX.Element {
  const { connectionId, schema, onClose } = props
  const conn = useConnectionsStore((s) => s.connections.find((c) => c.id === connectionId))
  const inTxn = useEditorStore((s) => s.txnState[connectionId] === 'open')
  const nullAs = useSettingsStore((s) => s.settings.results.exportNull)

  const [tables, setTables] = useState<Pick[] | null>(null)
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set())
  const [filter, setFilter] = useState('')
  const [format, setFormat] = useState<ExportFormat>('csv')
  const [folder, setFolder] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [running, setRunning] = useState<string[] | null>(null)
  const [stopping, setStopping] = useState(false)
  const [progress, setProgress] = useState<Record<string, ExportTablesProgress>>({})
  const [result, setResult] = useState<ExportTablesResult | null>(null)
  const exportId = useRef<string | null>(null)

  useEffect(() => {
    useUiStore.getState().setExportBusy(running !== null)
    return () => useUiStore.getState().setExportBusy(false)
  }, [running])

  useEffect(
    () =>
      window.api.query.onExportTablesProgress((p) => {
        if (p.exportId === exportId.current) setProgress((all) => ({ ...all, [p.table]: p }))
      }),
    []
  )

  useEffect(() => {
    let gone = false
    const list = (section: string): Promise<ExplorerNode[]> =>
      window.api.explorer.children({ connectionId, parentKey: `${section}:${schema}`, forceRefresh: true })
    void Promise.all([list('tables'), list('views'), engineOf(connectionId) === 'postgresql' ? list('matviews') : []])
      .then((lists) => {
        if (gone) return
        const all = lists.flat().map(
          (n): Pick => ({
            name: String(n.meta?.table ?? n.name),
            kind: n.kind as Pick['kind'],
            partOf: typeof n.meta?.partOf === 'string' ? n.meta.partOf : undefined
          })
        )
        setTables(all)
        setChosen(new Set(all.filter((t) => t.kind === 'table' && !t.partOf).map((t) => t.name)))
      })
      .catch((err) => !gone && setError('Could not list the tables: ' + errorText(err)))
    return () => {
      gone = true
    }
  }, [connectionId, schema])

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase()
    return (tables ?? []).filter((t) => !q || t.name.toLowerCase().includes(q))
  }, [tables, filter])
  const picked = (tables ?? []).filter((t) => chosen.has(t.name)).map((t) => t.name)
  const hidden = picked.length - shown.filter((t) => chosen.has(t.name)).length
  const allShown = shown.length > 0 && shown.every((t) => chosen.has(t.name))

  const choose = (names: string[], on: boolean): void =>
    setChosen((s) => {
      const next = new Set(s)
      for (const n of names) {
        if (on) next.add(n)
        else next.delete(n)
      }
      return next
    })

  const pickFolder = async (): Promise<void> => {
    const f = await window.api.dialog.chooseExportFolder().catch(() => null)
    if (f) setFolder(f)
  }

  const start = async (names: string[], into: string, replace: string[] = []): Promise<void> => {
    const id = crypto.randomUUID()
    exportId.current = id
    setError(null)
    setProgress({})
    setStopping(false)
    setRunning(names)
    try {
      const res = await window.api.query.exportTables({
        exportId: id,
        connectionId,
        schema,
        tables: names,
        format,
        folder: into,
        replace,
        options: { nullAs }
      })
      if (res.conflicts.length) {
        useUiStore.getState().requestConfirm({
          title: `Replace ${plural(res.conflicts.length, 'file')}?`,
          message: 'The folder has files with these names already. Nothing has been written yet.',
          detail: some(res.conflicts, 20),
          confirmLabel: 'Replace',
          danger: true,
          onConfirm: () => void start(names, into, [...replace, ...res.conflicts])
        })
      } else setResult(res)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setRunning(null)
      exportId.current = null
    }
  }

  const stop = (): void => {
    if (!exportId.current) return
    setStopping(true)
    void window.api.query.cancelExport(exportId.current).catch(() => undefined)
  }

  const finished = running?.filter((t) => progress[t] && progress[t].state !== 'reading').length ?? 0
  const pct = running?.length ? Math.round((finished / running.length) * 100) : 0

  return (
    <div className="modal-backdrop" onMouseDown={running ? undefined : onClose}>
      <div className="modal import-dialog export-tables" role="dialog" aria-label="Export tables" onMouseDown={(e) => e.stopPropagation()}>
        <div className="settings-header">
          <span className="settings-title">
            Export tables of <span className="import-target">{schema}</span>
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
          {inTxn && !running && !result && (
            <div className="import-banner">
              <AlertTriangle size={14} /> A transaction is open on this connection. Commit it or roll it back first: the export reads
              every table as of one moment, outside your transaction.
            </div>
          )}

          {result ? (
            <Summary result={result} folder={folder ?? ''} />
          ) : running ? (
            <>
              <div className="import-progress">
                <div className="import-progress-bar">
                  <span style={{ width: `${pct}%` }} />
                </div>
                <span className="settings-hint inline">
                  {finished} of {plural(running.length, 'table')}
                </span>
              </div>
              <ul className="export-tables-list">
                {running.map((t) => {
                  const p = progress[t]
                  return (
                    <li key={t}>
                      <span className="export-tables-state">
                        {p?.state === 'reading' && <Loader2 size={12} className="spin" />}
                        {p?.state === 'saved' && <Check size={12} />}
                        {p?.state === 'failed' && <AlertTriangle size={12} />}
                      </span>
                      <span className="export-tables-name">{t}</span>
                      <span className="settings-hint inline">
                        {!p ? 'waiting' : p.state === 'failed' ? 'failed' : plural(p.rows, 'row')}
                      </span>
                    </li>
                  )
                })}
              </ul>
            </>
          ) : (
            <>
              <div className="import-options">
                <label>
                  Format
                  <select value={format} onChange={(e) => setFormat(e.target.value as ExportFormat)}>
                    <option value="csv">CSV</option>
                    <option value="tsv">TSV</option>
                    <option value="json">JSON</option>
                  </select>
                </label>
                <button type="button" className="btn" onClick={() => void pickFolder()}>
                  <FolderOpen size={12} /> {folder ? 'Change folder…' : 'Choose folder…'}
                </button>
                <span className="export-tables-folder" title={folder ?? undefined}>
                  {folder ?? 'No folder chosen'}
                </span>
              </div>
              <div className="export-tables-pick">
                <label className="check" title="The tables listed below">
                  <input
                    type="checkbox"
                    checked={allShown}
                    disabled={shown.length === 0}
                    onChange={(e) => choose(shown.map((t) => t.name), e.target.checked)}
                  />
                  {filter.trim() ? 'All matching' : 'All'}
                </label>
                <div className="explorer-filter-input-wrap">
                  <Search size={11} className="explorer-filter-icon" />
                  <input
                    className="explorer-filter-input"
                    placeholder="Filter by name…"
                    aria-label="Filter tables by name"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                  />
                </div>
              </div>
              {tables === null ? (
                !error && (
                  <div className="tree-empty">
                    <Loader2 size={12} className="spin" /> Loading tables…
                  </div>
                )
              ) : shown.length === 0 ? (
                <div className="tree-empty">{tables.length ? 'No tables match.' : 'There are no tables here.'}</div>
              ) : (
                <ul className="export-tables-list">
                  {shown.map((t) => (
                    <li key={t.name}>
                      <label className="check">
                        <input type="checkbox" checked={chosen.has(t.name)} onChange={(e) => choose([t.name], e.target.checked)} />
                        <span className="export-tables-name">{t.name}</span>
                        <span className="settings-hint inline">
                          {t.partOf ? `partition: its rows are in ${t.partOf} too` : KIND_LABEL[t.kind]}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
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
            {!running && !result && `${picked.length} selected${hidden ? `, ${hidden} of them not shown by the filter` : ''}`}
          </span>
          <div className="spacer" />
          {running ? (
            <button type="button" className="btn" onClick={stop} disabled={stopping} title="Finished files are kept">
              <Loader2 size={12} className="spin" /> {stopping ? 'Stopping…' : 'Stop'}
            </button>
          ) : result ? (
            <button type="button" className="btn primary" onClick={onClose}>
              Done
            </button>
          ) : (
            <>
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={!folder || picked.length === 0 || inTxn}
                title={!folder ? 'Choose a folder first' : undefined}
                onClick={() => folder && void start(picked, folder)}
              >
                Export {plural(picked.length, 'table')}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function Summary({ result, folder }: { result: ExportTablesResult; folder: string }): JSX.Element {
  const rows = result.saved.reduce((n, t) => n + t.rows, 0)
  const complete = result.failed.length === 0 && result.notRun.length === 0
  return (
    <>
      <div className="import-done">
        {complete ? <CheckCircle2 size={28} className="import-done-icon" /> : <AlertTriangle size={28} />}
        <div className="import-done-title">
          {result.stopped ? 'Stopped. ' : ''}
          Saved {plural(result.saved.length, 'table')}, {plural(rows, 'row')} in {(result.durationMs / 1000).toFixed(1)} s
        </div>
        <div className="settings-hint">{folder}</div>
      </div>
      {result.notSameMoment.length > 0 && (
        <div className="import-banner">
          <AlertTriangle size={14} />
          <span>
            Not as of the same moment as the rest: {some(result.notSameMoment)}. Their storage engine has no transactions, so
            changes made during the export may be in their files.
          </span>
        </div>
      )}
      {result.failed.length > 0 && (
        <div className="import-banner error import-error">
          <AlertTriangle size={14} />
          <span>
            Not exported:
            {result.failed.map((f) => `\n${f.table}: ${f.message}`).join('')}
          </span>
        </div>
      )}
      {result.notRun.length > 0 && (
        <div className="import-banner">
          <AlertTriangle size={14} />
          <span>
            {result.stopped ? 'Stopped before these were saved' : `Not tried${result.failed.length || !result.reason ? '' : ` (${result.reason})`}`}:{' '}
            {some(result.notRun)}
          </span>
        </div>
      )}
      {result.saved.length > 0 && (
        <ul className="export-tables-list">
          {result.saved.map((t) => (
            <li key={t.table}>
              <span className="export-tables-state">
                <Check size={12} />
              </span>
              <span className="export-tables-name">{t.file}</span>
              <span className="settings-hint inline">{plural(t.rows, 'row')}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}
