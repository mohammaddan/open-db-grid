// A query plan as a tree: each step with the time (or cost) spent in it alone,
// rows estimated vs actual, and hotspots; the selected step's details on the
// right. Arrow keys move the selection; left/right fold.

import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowUpDown, ChevronDown, ChevronRight, Clock, Database, HardDrive, Layers, Repeat, Target } from 'lucide-react'
import { fmtCount, fmtMs, type HotspotKind, type PlanDoc, type PlanNode } from '@shared/plan/plan'

const HOTSPOT_ICON: Record<HotspotKind, JSX.Element> = {
  slow: <Clock size={11} />,
  estimate: <Target size={11} />,
  seqscan: <Database size={11} />,
  disk: <HardDrive size={11} />,
  loops: <Repeat size={11} />,
  sort: <ArrowUpDown size={11} />,
  temp: <Layers size={11} />,
  autoindex: <Layers size={11} />
}
const HOTSPOT_LABEL: Record<HotspotKind, string> = {
  slow: 'Slow',
  estimate: 'Row estimate',
  seqscan: 'Full scan',
  disk: 'Disk',
  loops: 'Many loops',
  sort: 'Sort',
  temp: 'Temporary table',
  autoindex: 'Temporary index'
}

interface Row {
  node: PlanNode
  depth: number
}

function flatten(node: PlanNode, depth: number, collapsed: Set<number>, out: Row[]): Row[] {
  out.push({ node, depth })
  if (!collapsed.has(node.id)) for (const c of node.children) flatten(c, depth + 1, collapsed, out)
  return out
}

/** the step to look at first: the first hotspot where no step has a cost, else the heaviest */
function heaviest({ root, stepsOnly }: PlanDoc): PlanNode {
  if (stepsOnly) {
    const flagged = (n: PlanNode): PlanNode | undefined => (n.hotspots.length ? n : n.children.map(flagged).find(Boolean))
    return flagged(root) ?? root.children[0] ?? root
  }
  let best = root
  const visit = (n: PlanNode): void => {
    if (n.share > best.share) best = n
    n.children.forEach(visit)
  }
  visit(root)
  return best
}

const level = (share: number): string => (share >= 0.3 ? 'hot' : share >= 0.1 ? 'warm' : '')

function onWhat(n: PlanNode): string {
  if (n.relation) return `on ${n.relation}${n.alias && n.alias !== n.relation ? ' ' + n.alias : ''}`
  if (n.index) return `on ${n.index}`
  return ''
}

export function PlanView({ doc }: { doc: PlanDoc }): JSX.Element {
  const [collapsed, setCollapsed] = useState<Set<number>>(() => new Set())
  const [selectedId, setSelectedId] = useState<number>(() => heaviest(doc).id)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setCollapsed(new Set())
    setSelectedId(heaviest(doc).id)
  }, [doc])

  const rows = useMemo(() => flatten(doc.root, 0, collapsed, []), [doc, collapsed])
  const selected = rows.find((r) => r.node.id === selectedId)?.node ?? doc.root
  const hotspotCount = useMemo(() => {
    let n = 0
    const visit = (p: PlanNode): void => {
      n += p.hotspots.length
      p.children.forEach(visit)
    }
    visit(doc.root)
    return n
  }, [doc])

  useEffect(() => {
    listRef.current?.querySelector('.plan-row.selected')?.scrollIntoView({ block: 'nearest' })
  }, [selectedId])

  const toggle = (id: number): void =>
    setCollapsed((c) => {
      const next = new Set(c)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  const onKey = (e: React.KeyboardEvent): void => {
    const i = rows.findIndex((r) => r.node.id === selected.id)
    if (e.key === 'ArrowDown' && i < rows.length - 1) setSelectedId(rows[i + 1].node.id)
    else if (e.key === 'ArrowUp' && i > 0) setSelectedId(rows[i - 1].node.id)
    else if (e.key === 'ArrowLeft' && selected.children.length && !collapsed.has(selected.id)) toggle(selected.id)
    else if (e.key === 'ArrowRight' && collapsed.has(selected.id)) toggle(selected.id)
    else return
    e.preventDefault()
  }

  return (
    <div className="plan-view">
      <div className="plan-summary">
        {doc.stepsOnly ? (
          <span>
            Steps and indexes<span className="muted"> · SQLite gives no costs, row counts or times</span>
          </span>
        ) : doc.analyzed ? (
          <>
            {doc.executionMs !== undefined && (
              <span>
                Execution <strong>{fmtMs(doc.executionMs)}</strong>
              </span>
            )}
            {doc.planningMs !== undefined && <span>Planning {fmtMs(doc.planningMs)}</span>}
          </>
        ) : (
          <span>
            {doc.root.totalCost !== undefined ? (
              <>
                Estimated cost <strong>{doc.root.totalCost.toLocaleString('en-US')}</strong>
                <span className="muted"> · run Explain Analyze for real times</span>
              </>
            ) : (
              // MySQL's classic EXPLAIN (a single-table UPDATE or DELETE): estimates only, no ANALYZE
              <>
                Estimated rows only<span className="muted"> · MySQL can't analyze this statement</span>
              </>
            )}
          </span>
        )}
        <span>
          {doc.nodeCount} step{doc.nodeCount === 1 ? '' : 's'}
        </span>
        {hotspotCount > 0 && (
          <span className="plan-hot-count">
            <AlertTriangle size={11} /> {hotspotCount} hotspot{hotspotCount === 1 ? '' : 's'}
          </span>
        )}
        {doc.footer.map(([k, v]) => (
          <span key={k} className="muted">
            {k}
            {v ? `: ${v}` : ''}
          </span>
        ))}
      </div>
      <div className="plan-split">
        <div className={'plan-tree' + (doc.stepsOnly ? ' steps-only' : '')} ref={listRef} tabIndex={0} onKeyDown={onKey} role="tree" aria-label="Query plan">
          <div className="plan-row plan-head">
            <span className="plan-col-step">Step</span>
            {!doc.stepsOnly && (
              <>
                <span className="plan-col-bar">{doc.analyzed ? 'Own time' : 'Own cost'}</span>
                <span className="plan-col-rows" title="Actual rows per loop / estimated rows">Rows / est.</span>
                <span className="plan-col-loops">Loops</span>
              </>
            )}
          </div>
          {rows.map(({ node, depth }) => {
            const own = doc.analyzed ? node.exclusiveMs : node.exclusiveCost
            return (
              <div
                key={node.id}
                role="treeitem"
                aria-selected={node.id === selected.id}
                className={
                  'plan-row' + (node.id === selected.id ? ' selected' : '') + (node.neverExecuted ? ' never' : '')
                }
                onClick={() => setSelectedId(node.id)}
                onDoubleClick={() => node.children.length && toggle(node.id)}
              >
                <span className="plan-col-step" style={{ paddingLeft: 4 + depth * 16 }}>
                  <span
                    className="plan-chevron"
                    onClick={(e) => {
                      e.stopPropagation()
                      if (node.children.length) toggle(node.id)
                    }}
                  >
                    {node.children.length > 0 &&
                      (collapsed.has(node.id) ? <ChevronRight size={12} /> : <ChevronDown size={12} />)}
                  </span>
                  {node.subplan && <span className="plan-subplan">{node.subplan}</span>}
                  <span className="plan-title">{node.title}</span>
                  <span className="plan-on">{onWhat(node)}</span>
                  {node.hotspots.map((h, i) => (
                    <span key={i} className={'plan-flag ' + h.kind} title={h.text}>
                      {HOTSPOT_ICON[h.kind]}
                    </span>
                  ))}
                </span>
                {!doc.stepsOnly && (
                  <>
                    <span className="plan-col-bar">
                      <span className="plan-bar">
                        <span className={level(node.share)} style={{ width: `${Math.max(node.share * 100, own ? 1 : 0)}%` }} />
                      </span>
                      <span className="plan-bar-text">
                        {node.neverExecuted
                          ? 'never executed'
                          : doc.analyzed
                            ? `${fmtMs(own ?? 0)} · ${Math.round(node.share * 100)}%`
                            : `${(own ?? 0).toLocaleString('en-US', { maximumFractionDigits: 0 })} · ${Math.round(node.share * 100)}%`}
                      </span>
                    </span>
                    <span className="plan-col-rows">
                      {node.actualRows !== undefined && <strong>{fmtCount(node.actualRows)}</strong>}
                      {node.actualRows !== undefined && node.planRows !== undefined && ' / '}
                      {node.planRows !== undefined && <span className="muted">{fmtCount(node.planRows)}</span>}
                    </span>
                    <span className="plan-col-loops">{node.loops !== undefined && node.loops !== 1 ? fmtCount(node.loops) : ''}</span>
                  </>
                )}
              </div>
            )
          })}
        </div>
        <PlanDetails node={selected} analyzed={doc.analyzed} />
      </div>
    </div>
  )
}

function PlanDetails({ node, analyzed }: { node: PlanNode; analyzed: boolean }): JSX.Element {
  const stats: Array<[string, string]> = []
  if (analyzed) {
    if (node.neverExecuted) stats.push(['Time', 'never executed'])
    else {
      stats.push(['Time in this step', `${fmtMs(node.exclusiveMs ?? 0)} (${Math.round(node.share * 100)}%)`])
      stats.push(['With the steps below', fmtMs(node.inclusiveMs ?? 0)])
      if (node.actualStartup !== undefined) stats.push(['First row after', fmtMs(node.actualStartup)])
    }
  }
  if (node.actualRows !== undefined) {
    stats.push(['Rows', `${fmtCount(node.actualRows)}${node.loops && node.loops > 1 ? ` per loop × ${fmtCount(node.loops)}` : ''}`])
  }
  if (node.planRows !== undefined) stats.push(['Estimated rows', fmtCount(node.planRows)])
  if (node.rowsRemoved !== undefined) stats.push(['Removed by filter', fmtCount(node.rowsRemoved)])
  if (node.totalCost !== undefined) {
    // MySQL usually prints one cost, PostgreSQL startup .. total
    stats.push(['Cost', node.startupCost !== undefined ? `${node.startupCost.toFixed(2)} .. ${node.totalCost.toFixed(2)}` : node.totalCost.toFixed(2)])
    if (!analyzed) stats.push(['Cost of this step', `${(node.exclusiveCost ?? 0).toFixed(2)} (${Math.round(node.share * 100)}%)`])
  }
  if (node.planWidth !== undefined) stats.push(['Row width', `${node.planWidth} bytes`])
  return (
    <div className="plan-details">
      <div className="plan-details-title">
        {node.title} <span className="plan-on">{onWhat(node)}</span>
      </div>
      {node.index && node.relation && <div className="plan-details-sub">using index {node.index}</div>}
      {node.subplan && <div className="plan-details-sub">{node.subplan}</div>}
      {node.hotspots.length > 0 && (
        <div className="plan-hotspots">
          {node.hotspots.map((h, i) => (
            <div key={i} className={'plan-hotspot ' + h.kind}>
              {HOTSPOT_ICON[h.kind]}
              <div>
                <strong>{HOTSPOT_LABEL[h.kind]}</strong> {h.text}
              </div>
            </div>
          ))}
        </div>
      )}
      <dl className="plan-stats">
        {stats.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {node.details.length > 0 && (
        <dl className="plan-stats plan-raw">
          {node.details.map(([k, v], i) => (
            <div key={i}>
              <dt>{k}</dt>
              <dd>{v || '—'}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}
