// Schema diff: compare two schemas (on one or two connections) and get the
// script that makes the target match the source. Nothing runs from here: the
// script opens in an editor tab on the target, where the usual checks apply.

import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowLeftRight, CheckCircle2, Code2, Copy, Loader2, X } from 'lucide-react'
import { useUiStore } from '@renderer/state/ui'
import { useConnectionsStore } from '@renderer/state/connections'
import { useEditorStore } from '@renderer/state/editor'
import { extractApiError } from '@renderer/lib/api'
import { copyText } from '@renderer/lib/clipboard'
import { diffSchemas, migrationScript, planIsEmpty, planMigration, type DiffEntry, type DiffStatus, type ObjectKind } from '@shared/diff/schemaDiff'
import { diffLines } from '@shared/diff/lineDiff'
import type { SchemaSnapshot } from '@shared/diff/snapshot'

interface Side {
  connectionId: string
  schema: string
}
interface Compared {
  source: SchemaSnapshot
  target: SchemaSnapshot
  sourceSide: Side
  targetSide: Side
}

const KIND_LABEL: Record<ObjectKind, string> = {
  table: 'Tables',
  view: 'Views',
  matview: 'Materialized views',
  function: 'Functions',
  procedure: 'Procedures',
  sequence: 'Sequences',
  type: 'Enum types'
}
const STATUS_LABEL: Record<DiffStatus, string> = { changed: 'Changed', added: 'Added', removed: 'Removed', same: 'Unchanged' }
const STATUS_HINT: Record<DiffStatus, string> = {
  changed: 'In both schemas, but different',
  added: 'Only in the source: the script creates it',
  removed: 'Only in the target: left alone unless you include drops',
  same: 'The same in both schemas'
}
const STATUSES: DiffStatus[] = ['changed', 'added', 'removed', 'same']

export function SchemaDiffDialog(): JSX.Element | null {
  const req = useUiStore((s) => s.diffDialog)
  if (!req) return null
  return <DiffBody connectionId={req.connectionId ?? ''} schema={req.schema} />
}

function DiffBody(props: Side): JSX.Element {
  const onClose = useUiStore((s) => s.closeDiff)
  const connections = useConnectionsStore((s) => s.connections)
  const [source, setSource] = useState<Side>(props)
  const [target, setTarget] = useState<Side>({ connectionId: props.connectionId, schema: '' })
  const [result, setResult] = useState<Compared | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<'diff' | 'script'>('diff')
  const [shown, setShown] = useState<Set<DiffStatus>>(new Set<DiffStatus>(['changed', 'added', 'removed']))
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [includeDrops, setIncludeDrops] = useState(false)
  // an answer for a pair that is no longer picked is thrown away
  const runRef = useRef(0)

  const conn = (id: string): (typeof connections)[number] | undefined => connections.find((c) => c.id === id)
  const label = (s: Side, snapshot?: SchemaSnapshot): string =>
    `${conn(s.connectionId)?.name ?? '?'} / ${snapshot ? snapshot.database + '.' : ''}${s.schema}`

  const same = source.connectionId === target.connectionId && source.schema === target.schema
  const ready = !!source.connectionId && !!source.schema && !!target.connectionId && !!target.schema && !same

  const pick = (which: 'source' | 'target', side: Side): void => {
    runRef.current++
    setLoading(false)
    setResult(null)
    setError(null)
    ;(which === 'source' ? setSource : setTarget)(side)
  }

  const compare = async (): Promise<void> => {
    if (!ready || loading) return
    const run = ++runRef.current
    setLoading(true)
    setError(null)
    setResult(null)
    const load = async (side: Side, which: string): Promise<SchemaSnapshot> => {
      try {
        return await window.api.diff.snapshot(side.connectionId, side.schema)
      } catch (err) {
        throw new Error(`Could not read the ${which}, ${label(side)}: ${extractApiError(err).message}`)
      }
    }
    try {
      // one after the other: both may be on the same connection
      const t = await load(target, 'target')
      const s = await load(source, 'source')
      if (run !== runRef.current) return
      setResult({ source: s, target: t, sourceSide: source, targetSide: target })
      setSelected(null)
    } catch (err) {
      if (run === runRef.current) setError((err as Error).message)
    } finally {
      if (run === runRef.current) setLoading(false)
      void useConnectionsStore.getState().refreshOpen()
    }
  }
  useEffect(() => () => void runRef.current++, [])

  const swap = (): void => {
    runRef.current++
    setLoading(false)
    setError(null)
    setSource(target)
    setTarget(source)
    setSelected(null)
    setResult((r) => r && { source: r.target, target: r.source, sourceSide: r.targetSide, targetSide: r.sourceSide })
  }

  const entries = useMemo(() => (result ? diffSchemas(result.source, result.target) : []), [result])
  const plan = useMemo(() => (result ? planMigration(result.source, result.target, { includeDrops }) : null), [result, includeDrops])
  const counts = useMemo(() => {
    const n: Record<DiffStatus, number> = { changed: 0, added: 0, removed: 0, same: 0 }
    for (const e of entries) n[e.status]++
    return n
  }, [entries])
  const script =
    plan && result
      ? migrationScript(
          plan,
          { schema: result.target.schema, label: label(result.targetSide, result.target) },
          { schema: result.source.schema, label: label(result.sourceSide, result.source) }
        )
      : ''

  const needle = filter.trim().toLowerCase()
  const visible = entries.filter((e) => shown.has(e.status) && (!needle || e.name.toLowerCase().includes(needle)))
  const current = visible.find((e) => e.key === selected) ?? visible[0] ?? null
  const differs = counts.changed + counts.added + counts.removed > 0

  const targetConn = conn(target.connectionId)
  const targetReadOnly = useConnectionsStore((s) => s.openInfo[target.connectionId]?.readOnly ?? false) || targetConn?.accessMode === 'read-only'
  const targetTxn = useEditorStore((s) => s.txnState[target.connectionId] === 'open')

  const openInEditor = (): void => {
    if (!result) return
    useEditorStore.getState().newQueryTab(result.targetSide.connectionId, script)
    // the tab belongs to the target connection: bring that into view
    useConnectionsStore.getState().select(result.targetSide.connectionId)
    onClose()
  }
  const copy = (): void => {
    void copyText(script).then(() => useUiStore.getState().pushToast('success', 'Migration script copied.'))
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal designer-dialog diff-dialog" role="dialog" aria-label="Compare schemas" onMouseDown={(e) => e.stopPropagation()}>
        <div className="settings-header">
          <span className="settings-title">Compare schemas</span>
          <span className="spacer" />
          <button type="button" className="btn icon-only" onClick={onClose} title="Close (Esc)">
            <X size={14} />
          </button>
        </div>

        <div className="diff-sides">
          <SidePicker title="Target" hint="the schema to change" side={target} onChange={(s) => pick('target', s)} />
          <button type="button" className="btn icon-only" onClick={swap} title="Swap target and source" aria-label="Swap target and source">
            <ArrowLeftRight size={14} />
          </button>
          <SidePicker title="Source" hint="what it should look like" side={source} onChange={(s) => pick('source', s)} />
          <button type="button" className="btn primary diff-go" disabled={!ready || loading} onClick={() => void compare()}>
            {loading ? <Loader2 size={13} className="spin" /> : null} {result ? 'Compare again' : 'Compare'}
          </button>
        </div>

        {error && (
          <div className="diff-pad">
            <div className="import-banner error">
              <AlertTriangle size={14} /> {error}
            </div>
          </div>
        )}

        {!result ? (
          <div className="diff-blank">
            {loading
              ? 'Reading both schemas…'
              : same && target.schema
                ? 'Target and source are the same schema. Pick two different ones.'
                : !error && 'Pick two schemas to see what differs, and to get the script that makes the target match the source.'}
          </div>
        ) : (
          <>
            <div className="designer-tabs diff-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={tab === 'diff'} className={'designer-tab' + (tab === 'diff' ? ' active' : '')} onClick={() => setTab('diff')}>
                Differences ({counts.changed + counts.added + counts.removed})
              </button>
              <button type="button" role="tab" aria-selected={tab === 'script'} className={'designer-tab' + (tab === 'script' ? ' active' : '')} onClick={() => setTab('script')}>
                Migration script
              </button>
            </div>

            {tab === 'diff' ? (
              <div className="diff-main">
                <div className="diff-list">
                  <div className="diff-filters">
                    {STATUSES.map((s) => (
                      <button
                        key={s}
                        type="button"
                        className={`designer-chip diff-chip ${s}` + (shown.has(s) ? ' on' : '')}
                        aria-pressed={shown.has(s)}
                        title={STATUS_HINT[s]}
                        onClick={() =>
                          setShown((prev) => {
                            const next = new Set(prev)
                            if (!next.delete(s)) next.add(s)
                            return next
                          })
                        }
                      >
                        {STATUS_LABEL[s]} {counts[s]}
                      </button>
                    ))}
                  </div>
                  <input
                    type="text"
                    className="designer-input"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                    placeholder="Filter by name"
                    aria-label="Filter by name"
                  />
                  <div className="diff-items">
                    {visible.map((e, i) => (
                      <div key={e.key}>
                        {(i === 0 || visible[i - 1].kind !== e.kind) && <div className="diff-kind">{KIND_LABEL[e.kind]}</div>}
                        <button
                          type="button"
                          className={`diff-item ${e.status}` + (e === current ? ' active' : '')}
                          onClick={() => setSelected(e.key)}
                          title={`${e.name}: ${STATUS_LABEL[e.status].toLowerCase()}`}
                        >
                          <span className="diff-mark">{{ changed: '~', added: '+', removed: '−', same: '=' }[e.status]}</span>
                          <span className="diff-name">{e.name}</span>
                        </button>
                      </div>
                    ))}
                    {visible.length === 0 && (
                      <div className="diff-none">
                        {differs ? 'Nothing matches the filter.' : entries.length ? 'No differences.' : 'Both schemas are empty.'}
                      </div>
                    )}
                  </div>
                </div>
                {current ? (
                  <SideBySide entry={current} targetLabel={label(result.targetSide)} sourceLabel={label(result.sourceSide)} />
                ) : (
                  <div className="diff-blank">
                    {!differs && entries.length > 0 && (
                      <>
                        <CheckCircle2 size={16} /> The schemas match.
                      </>
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="designer-body">
                {targetReadOnly && (
                  <div className="import-banner">
                    <AlertTriangle size={14} /> The target connection is read-only: the script cannot run there. You can still copy it.
                  </div>
                )}
                {targetTxn && (
                  <div className="import-banner">
                    <AlertTriangle size={14} /> A transaction is open on the target connection. Its uncommitted changes are not part of this
                    comparison. Commit or roll back before you run the script, which ends with a COMMIT.
                  </div>
                )}
                {plan!.byHand.length + plan!.warnings.length > 0 && (
                  <div className="diff-notes">
                    {plan!.byHand.map((h) => (
                      <div key={h} className="import-banner error">
                        <AlertTriangle size={14} /> <span>By hand: {h}</span>
                      </div>
                    ))}
                    {plan!.warnings.map((w) => (
                      <div key={w} className="import-banner">
                        <AlertTriangle size={14} /> <span>{w}</span>
                      </div>
                    ))}
                  </div>
                )}
                {planIsEmpty(plan!) && plan!.removals.length === 0 ? (
                  <div className="designer-empty">{plan!.byHand.length ? 'Nothing the script can do.' : 'Nothing to change.'}</div>
                ) : (
                  <pre className="diff-script">{script}</pre>
                )}
              </div>
            )}

            <div className="designer-footer">
              <label className="designer-option" title="Otherwise their drops are listed at the end of the script as comments">
                <input type="checkbox" checked={includeDrops} onChange={(e) => setIncludeDrops(e.target.checked)} />
                Drop what only the target has
              </label>
              {includeDrops && counts.removed + counts.changed > 0 && <span className="designer-status error">Dropped tables and columns lose their data.</span>}
              <span className="spacer" />
              <button type="button" className="btn" onClick={copy} disabled={!differs}>
                <Copy size={13} /> Copy script
              </button>
              <button type="button" className="btn primary" onClick={openInEditor} disabled={!differs}>
                <Code2 size={13} /> Open in editor
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function SidePicker({ title, hint, side, onChange }: { title: string; hint: string; side: Side; onChange: (s: Side) => void }): JSX.Element {
  const connections = useConnectionsStore((s) => s.connections)
  const [schemas, setSchemas] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setSchemas(null)
    setError(null)
    if (!side.connectionId) return
    let live = true
    window.api.explorer
      .children({ connectionId: side.connectionId, parentKey: 'schemas', forceRefresh: true })
      .then((nodes) => live && setSchemas(nodes.map((n) => n.name)))
      .catch((err) => live && setError(extractApiError(err).message))
    return () => {
      live = false
    }
  }, [side.connectionId])

  const conn = connections.find((c) => c.id === side.connectionId)
  return (
    <div className="diff-side">
      <div className="diff-side-title">
        {title} <span>{hint}</span>
        {conn?.production && <span className="diff-prod">production</span>}
      </div>
      <div className="diff-side-fields">
        <select value={side.connectionId} aria-label={`${title} connection`} onChange={(e) => onChange({ connectionId: e.target.value, schema: '' })}>
          <option value="">Connection…</option>
          {/* schema diff compares PostgreSQL schemas */}
          {connections.filter((c) => c.driver === 'postgresql').map((c) => (
            <option key={c.id} value={c.id}>
              {c.name} ({c.config.database})
            </option>
          ))}
        </select>
        <select
          value={side.schema}
          aria-label={`${title} schema`}
          disabled={!side.connectionId || !schemas}
          onChange={(e) => onChange({ ...side, schema: e.target.value })}
        >
          <option value="">{side.connectionId && !schemas && !error ? 'Loading…' : 'Schema…'}</option>
          {side.schema && !schemas?.includes(side.schema) && <option value={side.schema}>{side.schema}</option>}
          {schemas?.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </div>
      {error && <div className="diff-side-error">{error}</div>}
    </div>
  )
}

function SideBySide({ entry, targetLabel, sourceLabel }: { entry: DiffEntry; targetLabel: string; sourceLabel: string }): JSX.Element {
  const rows = useMemo(() => diffLines(entry.targetSql, entry.sourceSql), [entry])
  return (
    <div className="diff-view">
      <div className="diff-view-head">
        <span title={targetLabel}>Target: {targetLabel}</span>
        <span title={sourceLabel}>Source: {sourceLabel}</span>
      </div>
      <div className="diff-rows">
        {rows.map((r, i) => (
          <div key={i} className={`diff-row ${r.kind}`}>
            <code className={r.left === null ? 'blank' : ''}>{r.left ?? ''}</code>
            <code className={r.right === null ? 'blank' : ''}>{r.right ?? ''}</code>
          </div>
        ))}
      </div>
    </div>
  )
}
