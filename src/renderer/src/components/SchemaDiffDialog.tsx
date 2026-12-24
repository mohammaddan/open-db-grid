// Schema diff: compare two schemas (on one or two connections) and get the
// script that makes the target match the source.
//
// PostgreSQL: nothing runs from here. The script is one transaction and opens in
// an editor tab on the target, where the usual checks apply.
// MySQL has no such transaction, and the script needs session settings that the
// editor's statements don't share: so here you pick the differences and apply them from the dialog,
// which reports what ran when a statement fails.

import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowLeftRight, CheckCircle2, Code2, Copy, Loader2, Play, X } from 'lucide-react'
import { useUiStore } from '@renderer/state/ui'
import { useConnectionsStore } from '@renderer/state/connections'
import { pendingChangeCount, useEditorStore } from '@renderer/state/editor'
import { useExplorerStore } from '@renderer/state/explorer'
import { useSettingsStore } from '@renderer/state/settings'
import { extractApiError } from '@renderer/lib/api'
import { copyText } from '@renderer/lib/clipboard'
import { ENGINE_LABELS, engineOf, supports } from '@renderer/lib/engine'
import { assessDesign, type PlannedStatement } from '@shared/design/tableDesign'
import { diffSchemas, migrationScript, planIsEmpty, planMigration, type DiffEntry, type DiffStatus, type ObjectKind } from '@shared/diff/schemaDiff'
import { diffMysql, mysqlMigrationScript, mysqlSnapshotKey, planMysqlMigration } from '@shared/diff/mysqlDiff'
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
/** what an apply did, kept on screen after comparing again */
interface Report {
  statements: PlannedStatement[]
  /** the statement that failed */
  failedAt?: number
  /** the one before it was a drop, and what it dropped is back */
  putBack?: boolean
  message: string
}

const KIND_LABEL: Record<ObjectKind, string> = {
  table: 'Tables',
  view: 'Views',
  matview: 'Materialized views',
  function: 'Functions',
  procedure: 'Procedures',
  sequence: 'Sequences',
  type: 'Enum types',
  event: 'Events'
}
const STATUS_LABEL: Record<DiffStatus, string> = { changed: 'Changed', added: 'Added', removed: 'Removed', same: 'Unchanged' }
const STATUS_HINT: Record<DiffStatus, string> = {
  changed: 'On both sides, but different',
  added: 'Only in the source: the script creates it',
  removed: 'Only in the target: left alone unless you include drops',
  same: 'The same on both sides'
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
  /** MySQL: differences the user left out */
  const [skip, setSkip] = useState<Set<string>>(new Set())
  const [report, setReport] = useState<Report | null>(null)
  const applyIdRef = useRef<string | null>(null)
  const applying = useUiStore((s) => s.designBusy)
  // an answer for a pair that is no longer picked is thrown away
  const runRef = useRef(0)

  const conn = (id: string): (typeof connections)[number] | undefined => connections.find((c) => c.id === id)
  const label = (s: Side, snapshot?: SchemaSnapshot): string =>
    `${conn(s.connectionId)?.name ?? '?'} / ${snapshot && !snapshot.mysql ? snapshot.database + '.' : ''}${s.schema}`

  const same = source.connectionId === target.connectionId && source.schema === target.schema
  const engines = [target, source].map((s) => (s.connectionId ? engineOf(s.connectionId) : null))
  const mixed = !!engines[0] && !!engines[1] && engines[0] !== engines[1]
  const mysql = (engines[0] ?? engines[1]) === 'mysql'
  const noun = mysql ? 'database' : 'schema'
  const ready = !!source.connectionId && !!source.schema && !!target.connectionId && !!target.schema && !same && !mixed

  const pick = (which: 'source' | 'target', side: Side): void => {
    runRef.current++
    setLoading(false)
    setResult(null)
    setError(null)
    setReport(null)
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
      const there = new Set((t.mysql ? diffMysql(s, t) : []).map((e) => e.key))
      setSkip((prev) => new Set([...prev].filter((k) => there.has(k))))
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
    setReport(null)
    setSkip(new Set())
    setSource(target)
    setTarget(source)
    setSelected(null)
    setResult((r) => r && { source: r.target, target: r.source, sourceSide: r.targetSide, targetSide: r.sourceSide })
  }

  const isMysql = !!result?.target.mysql
  const entries = useMemo(() => {
    if (!result) return []
    return result.target.mysql ? diffMysql(result.source, result.target) : diffSchemas(result.source, result.target)
  }, [result])
  const pgPlan = useMemo(
    () => (result && !result.target.mysql ? planMigration(result.source, result.target, { includeDrops }) : null),
    [result, includeDrops]
  )
  const myPlan = useMemo(
    () => (result?.target.mysql ? planMysqlMigration(result.source, result.target, { includeDrops, skip }) : null),
    [result, includeDrops, skip]
  )
  const plan = myPlan ?? pgPlan
  const counts = useMemo(() => {
    const n: Record<DiffStatus, number> = { changed: 0, added: 0, removed: 0, same: 0 }
    for (const e of entries) n[e.status]++
    return n
  }, [entries])
  const script = useMemo(() => {
    if (!result) return ''
    const to = { schema: result.target.schema, label: label(result.targetSide, result.target) }
    const from = { schema: result.source.schema, label: label(result.sourceSide, result.source) }
    return myPlan ? mysqlMigrationScript(myPlan, to, from) : pgPlan ? migrationScript(pgPlan, to, from) : ''
  }, [result, myPlan, pgPlan, connections])
  const planEmpty = myPlan ? myPlan.statements.length === 0 : !pgPlan || planIsEmpty(pgPlan)

  const needle = filter.trim().toLowerCase()
  const visible = entries.filter((e) => shown.has(e.status) && (!needle || e.name.toLowerCase().includes(needle)))
  const current = visible.find((e) => e.key === selected) ?? visible[0] ?? null
  const differs = counts.changed + counts.added + counts.removed > 0

  const targetConn = conn(target.connectionId)
  const targetReadOnly = useConnectionsStore((s) => s.openInfo[target.connectionId]?.readOnly ?? false) || targetConn?.accessMode === 'read-only'
  const targetTxn = useEditorStore((s) => s.txnState[target.connectionId] === 'open')

  // -- MySQL: pick and apply --------------------------------------------------
  /** a removal is only ever part of the plan when drops are included */
  const pickable = (e: DiffEntry): boolean => e.status !== 'same' && (e.status !== 'removed' || includeDrops)
  const picked = (e: DiffEntry): boolean => pickable(e) && !skip.has(e.key)
  const toggle = (list: DiffEntry[], on: boolean): void =>
    setSkip((prev) => {
      const next = new Set(prev)
      for (const e of list) {
        if (on) next.delete(e.key)
        else next.add(e.key)
      }
      return next
    })
  const choices = visible.filter(pickable)
  const pickedCount = entries.filter(picked).length

  const run = async (statements: PlannedStatement[]): Promise<void> => {
    if (!result) return
    const { connectionId, schema } = result.targetSide
    const applyId = `diff-${Date.now()}`
    applyIdRef.current = applyId
    useUiStore.getState().setDesignBusy(true)
    setError(null)
    setReport(null)
    // the database may look different now, whether or not everything ran
    const settle = async (r: Report): Promise<void> => {
      setReport(r)
      void useExplorerStore.getState().refreshLoaded(connectionId)
      useUiStore.getState().bumpDesignVersion()
      const columns = (s: SchemaSnapshot, table: string): string[] => s.mysql!.tables.find((t) => t.design.name === table)?.design.columns.map((c) => c.name) ?? []
      for (const e of entries.filter((x) => x.kind === 'table' && x.status === 'changed' && picked(x))) {
        const kept = columns(result.source, e.name)
        const dropped = includeDrops && columns(result.target, e.name).some((c) => !kept.includes(c))
        useEditorStore.getState().afterTableChanged(connectionId, schema, e.name, e.name, dropped)
      }
      await compare()
    }
    try {
      await window.api.design.apply({
        connectionId, applyId, schema, statements, after: [], lockTimeoutMs: 5000,
        snapshotKey: mysqlSnapshotKey(result.target)
      })
      useUiStore.getState().setDesignBusy(false)
      await settle({ statements, message: `Applied ${statements.length} statement${statements.length === 1 ? '' : 's'} to ${label(result.targetSide)}.` })
    } catch (err) {
      const info = extractApiError(err)
      useUiStore.getState().setDesignBusy(false)
      const failed: Report = { statements, failedAt: info.statementIndex, putBack: !!info.hint?.startsWith('The old version was put back'), message: [info.message, info.hint].filter(Boolean).join(' ') }
      if (info.code === 'ODG_DESIGN_PARTIAL') await settle(failed)
      else if (info.statementIndex !== undefined) setReport(failed)
      else setError(info.message)
    } finally {
      applyIdRef.current = null
      useUiStore.getState().setDesignBusy(false)
    }
  }

  const apply = (): void => {
    if (!result || !myPlan || myPlan.statements.length === 0 || applying) return
    const { connectionId, schema } = result.targetSide
    const busyTab = useEditorStore
      .getState()
      .tabs.find((t) => t.connectionId === connectionId && t.browseTarget?.schema === schema && pendingChangeCount(t) > 0)
    if (busyTab) {
      setError(`Save or discard the unsaved grid changes in "${busyTab.title}" first.`)
      return
    }
    const statements = myPlan.statements
    const production = !!targetConn?.production
    const verdict = assessDesign(
      { statements, after: [], warnings: [], errors: [] },
      { dialect: 'mysql', readOnly: targetReadOnly, production, protection: useSettingsStore.getState().settings.protection }
    )
    if (verdict.action === 'block') {
      setError(verdict.reason)
      return
    }
    const flagged = verdict.action === 'confirm' ? verdict.flagged : []
    const notes = myPlan.byHand.length + myPlan.warnings.length
    useUiStore.getState().requestConfirm({
      title: `Run ${statements.length} statement${statements.length === 1 ? '' : 's'} on ${production ? 'production: ' : ''}${label(result.targetSide)}?`,
      message: 'MySQL commits each statement by itself and cannot undo it. If one fails, the ones before it stay and the rest does not run.' +
        (notes ? `\n\nThe Migration script tab has ${notes} note${notes === 1 ? '' : 's'} about this change.` : ''),
      detail: flagged.map((f) => `${f.reason}\n   ${f.text.replace(/\s+/g, ' ').slice(0, 160)}`).join('\n\n') || undefined,
      confirmLabel: 'Apply',
      danger: flagged.length > 0,
      onConfirm: () => void run(statements)
    })
  }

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
          <span className="settings-title">Compare {noun}s</span>
          <span className="spacer" />
          <button type="button" className="btn icon-only" onClick={onClose} disabled={applying} title="Close (Esc)">
            <X size={14} />
          </button>
        </div>

        <div className="diff-sides">
          <SidePicker title="Target" hint={`the ${noun} to change`} side={target} disabled={applying} onChange={(s) => pick('target', s)} />
          <button type="button" className="btn icon-only" onClick={swap} disabled={applying} title="Swap target and source" aria-label="Swap target and source">
            <ArrowLeftRight size={14} />
          </button>
          <SidePicker title="Source" hint="what it should look like" side={source} disabled={applying} onChange={(s) => pick('source', s)} />
          <button type="button" className="btn primary diff-go" disabled={!ready || loading || applying}
            onClick={() => {
              setReport(null)
              void compare()
            }}
          >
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

        {report && <ReportView report={report} onClose={() => setReport(null)} />}

        {!result ? (
          <div className="diff-blank">
            {loading
              ? `Reading both ${noun}s…`
              : mixed
                ? `Target and source must be the same kind of database, not ${ENGINE_LABELS[engines[0]!]} and ${ENGINE_LABELS[engines[1]!]}.`
              : same && target.schema
                ? `Target and source are the same ${noun}. Pick two different ones.`
                : !error && `Pick two ${noun}s to see what differs, and to get the script that makes the target match the source.`}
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

            {tab === 'diff' && !!myPlan?.limits.length && (
              <div className="diff-pad">
                {myPlan.limits.map((l) => (
                  <div key={l} className="import-banner">
                    <AlertTriangle size={14} /> {l}
                  </div>
                ))}
              </div>
            )}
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
                  {isMysql && choices.length > 0 && (
                    <label className="diff-all" title="Applies to the differences listed below">
                      <input
                        type="checkbox"
                        disabled={applying}
                        checked={choices.every(picked)}
                        ref={(el) => {
                          if (el) el.indeterminate = choices.some(picked) && !choices.every(picked)
                        }}
                        onChange={(e) => toggle(choices, e.target.checked)}
                      />
                      Include all listed
                    </label>
                  )}
                  <div className="diff-items">
                    {visible.map((e, i) => (
                      <div key={e.key}>
                        {(i === 0 || visible[i - 1].kind !== e.kind) && <div className="diff-kind">{KIND_LABEL[e.kind]}</div>}
                        <div className="diff-line">
                        {isMysql && e.status !== 'same' && (
                          <input
                            type="checkbox"
                            aria-label={`Include ${e.kind} ${e.name}`}
                            title={pickable(e) ? 'Include this difference' : 'Only in the target: turn on "Drop what only the target has" to include it'}
                            disabled={!pickable(e) || applying}
                            checked={picked(e)}
                            onChange={(ev) => toggle([e], ev.target.checked)}
                          />
                        )}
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
                      </div>
                    ))}
                    {visible.length === 0 && (
                      <div className="diff-none">
                        {differs ? 'Nothing matches the filter.' : entries.length ? 'No differences.' : `Both ${noun}s are empty.`}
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
                        <CheckCircle2 size={16} /> The {noun}s match.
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
                    comparison. Commit or roll back {isMysql ? 'before you apply this: MySQL cannot change tables inside a transaction' : 'before you run the script, which ends with a COMMIT'}.
                  </div>
                )}
                {isMysql && !planEmpty && (
                  <div className="import-banner">
                    <AlertTriangle size={14} /> MySQL commits each statement by itself. If one fails, the ones before it stay and the rest does not run.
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
                {planEmpty && plan!.removals.length === 0 ? (
                  <div className="designer-empty">{plan!.byHand.length ? 'Nothing the script can do.' : 'Nothing to change.'}</div>
                ) : (
                  <pre className="diff-script">{script}</pre>
                )}
              </div>
            )}

            <div className="designer-footer">
              <label className="designer-option" title="Otherwise their drops are listed at the end of the script as comments">
                <input type="checkbox" checked={includeDrops} disabled={applying} onChange={(e) => setIncludeDrops(e.target.checked)} />
                Drop what only the target has
              </label>
              {includeDrops && counts.removed + counts.changed > 0 && <span className="designer-status error">Dropped tables and columns lose their data.</span>}
              <span className="spacer" />
              <button type="button" className="btn" onClick={copy} disabled={!differs}>
                <Copy size={13} /> Copy script
              </button>
              {!isMysql && (
                <button type="button" className="btn primary" onClick={openInEditor} disabled={!differs}>
                  <Code2 size={13} /> Open in editor
                </button>
              )}
              {isMysql &&
                (applying ? (
                  <button type="button" className="btn" onClick={() => applyIdRef.current && void window.api.design.cancel(applyIdRef.current)}>
                    <Loader2 size={13} className="spin" /> Cancel
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn primary"
                    onClick={apply}
                    disabled={planEmpty || targetReadOnly || targetTxn}
                    title={
                      targetReadOnly
                        ? 'The target connection is read-only'
                        : targetTxn
                          ? 'A transaction is open on the target connection: commit or roll back first'
                          : `${pickedCount} difference${pickedCount === 1 ? '' : 's'} picked`
                    }
                  >
                    <Play size={13} /> Apply {myPlan!.statements.length} statement{myPlan!.statements.length === 1 ? '' : 's'}…
                  </button>
                ))}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function SidePicker({ title, hint, side, disabled, onChange }: { title: string; hint: string; side: Side; disabled: boolean; onChange: (s: Side) => void }): JSX.Element {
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
        <select value={side.connectionId} disabled={disabled} aria-label={`${title} connection`} onChange={(e) => onChange({ connectionId: e.target.value, schema: '' })}>
          <option value="">Connection…</option>
          {connections.filter((c) => supports(c.id, 'diff')).map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
              {c.config.database ? ` (${c.config.database})` : ''}
            </option>
          ))}
        </select>
        <select
          value={side.schema}
          aria-label={`${title} ${conn?.driver === 'mysql' ? 'database' : 'schema'}`}
          disabled={disabled || !side.connectionId || !schemas}
          onChange={(e) => onChange({ ...side, schema: e.target.value })}
        >
          <option value="">{side.connectionId && !schemas && !error ? 'Loading…' : conn?.driver === 'mysql' ? 'Database…' : 'Schema…'}</option>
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

/** what ran, what failed, what did not run */
function ReportView({ report, onClose }: { report: Report; onClose: () => void }): JSX.Element {
  const { statements, failedAt, putBack } = report
  const failed = failedAt !== undefined
  const state = (i: number): 'ok' | 'failed' | 'back' | 'skipped' =>
    !failed || i < failedAt - (putBack ? 1 : 0) ? 'ok' : i === failedAt ? 'failed' : i < failedAt ? 'back' : 'skipped'
  const text = { ok: 'applied', failed: 'failed', back: 'undone', skipped: 'not run' }
  return (
    <div className="diff-pad">
      <div className={'import-banner diff-report ' + (failed ? 'error' : 'success')}>
        {failed ? <AlertTriangle size={14} /> : <CheckCircle2 size={14} />}
        <div>
          {report.message}
          {failed && (
            <ol>
              {statements.map((s, i) => (
                <li key={i} className={state(i)}>
                  <b>{text[state(i)]}</b> <code title={s.sql}>{s.sql.replace(/\s+/g, ' ').slice(0, 140)}</code>
                </li>
              ))}
            </ol>
          )}
        </div>
        <button type="button" className="btn icon-only" onClick={onClose} title="Dismiss" aria-label="Dismiss">
          <X size={12} />
        </button>
      </div>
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
