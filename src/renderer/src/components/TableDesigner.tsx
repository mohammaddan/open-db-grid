// Table designer: edit a table's columns, keys and indexes (or create a new
// table), review the SQL, then apply it: in one transaction on PostgreSQL and
// SQLite, as one ALTER TABLE on MySQL. The SQL comes from @shared/design; main runs exactly the
// reviewed statements.

import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, ArrowDown, ArrowUp, CheckCircle2, Code2, Loader2, Plus, RotateCcw, Trash2, Undo2, X } from 'lucide-react'
import { useUiStore } from '@renderer/state/ui'
import { useConnectionsStore } from '@renderer/state/connections'
import { useEditorStore, pendingChangeCount } from '@renderer/state/editor'
import { useExplorerStore } from '@renderer/state/explorer'
import { useSettingsStore } from '@renderer/state/settings'
import { useEngine } from '@renderer/lib/engine'
import { mysqlPlanAsScript, normalizeType, planMysqlDesign, withMysqlCascades } from '@shared/design/mysqlDesign'
import { normalizeSqliteType, planSqliteDesign, sqlitePlanAsScript } from '@shared/design/sqliteDesign'
import type { SqlDialect } from '@shared/sql/dialect'
import {
  FK_ACTIONS,
  INDEX_METHODS,
  assessDesign,
  designFingerprint,
  emptyTable,
  newColumn,
  newConstraint,
  newIndex,
  planAsScript,
  planDesign,
  suggestName,
  withCascadedDrops,
  type DesignColumn,
  type DesignConstraint,
  type DesignIndex,
  type FkAction,
  type LoadedTableDesign,
  type TableDesign
} from '@shared/design/tableDesign'

const COMMON_TYPES = [
  'integer', 'bigint', 'smallint', 'numeric', 'numeric(12,2)', 'real', 'double precision',
  'text', 'varchar(255)', 'char(1)', 'boolean', 'date', 'timestamp', 'timestamptz', 'time', 'interval',
  'uuid', 'json', 'jsonb', 'bytea', 'inet', 'serial', 'bigserial', 'text[]', 'integer[]'
]
const MYSQL_TYPES = [
  'int', 'int unsigned', 'bigint', 'bigint unsigned', 'smallint', 'tinyint', 'tinyint(1)', 'decimal(12,2)', 'float', 'double',
  'varchar(255)', 'char(1)', 'text', 'mediumtext', 'longtext', 'json', "enum('a','b')", "set('a','b')",
  'date', 'datetime', 'datetime(6)', 'timestamp', 'time', 'year', 'binary(16)', 'varbinary(255)', 'blob', 'longblob', 'bit(1)', 'point'
]
const SQLITE_TYPES = ['INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC', 'BOOLEAN', 'DATE', 'DATETIME', 'VARCHAR(255)', 'DECIMAL(12,2)', 'JSON', 'ANY']
const TYPES: Record<SqlDialect, string[]> = { postgresql: COMMON_TYPES, mysql: MYSQL_TYPES, sqlite: SQLITE_TYPES }
const PLANNERS = { postgresql: planDesign, mysql: planMysqlDesign, sqlite: planSqliteDesign }
/** a type in one spelling, to tell a real change */
const sameType = (dialect: SqlDialect, a: string, b: string): boolean =>
  dialect === 'mysql' ? normalizeType(a) === normalizeType(b) : dialect === 'sqlite' ? normalizeSqliteType(a) === normalizeSqliteType(b) : a.trim() === b
/** types an index can cover by their first characters or bytes */
const PREFIXABLE = /^(char|varchar|binary|varbinary|(tiny|medium|long)?(text|blob))\b/i
const MYSQL_INDEX_METHODS = ['btree', 'fulltext', 'spatial']
const KIND_LABEL: Record<DesignConstraint['kind'], string> = {
  p: 'Primary key',
  u: 'Unique',
  c: 'Check',
  f: 'Foreign key',
  x: 'Exclusion'
}

const errorInfo = (err: unknown): { message: string; code?: string; statementIndex?: number; detail?: string } =>
  err && typeof err === 'object' && 'message' in err
    ? (err as { message: string; code?: string; statementIndex?: number; detail?: string })
    : { message: String(err) }

type Section = 'columns' | 'constraints' | 'indexes' | 'sql'

export function TableDesigner(): JSX.Element | null {
  const req = useUiStore((s) => s.designDialog)
  const close = useUiStore((s) => s.closeDesigner)
  if (!req) return null
  return <DesignerBody key={`${req.connectionId}:${req.schema}.${req.table ?? ''}`} {...req} onClose={close} />
}

function DesignerBody(props: { connectionId: string; schema: string; table?: string; onClose: () => void }): JSX.Element {
  const { connectionId, schema, onClose } = props
  const conn = useConnectionsStore((s) => s.connections.find((c) => c.id === connectionId))
  const dialect: SqlDialect = useEngine(connectionId)
  const mysql = dialect === 'mysql'
  const sqlite = dialect === 'sqlite'
  const openReadOnly = useConnectionsStore((s) => s.openInfo[connectionId]?.readOnly ?? false)
  const inTxn = useEditorStore((s) => s.txnState[connectionId] === 'open')
  const readOnly = openReadOnly || conn?.accessMode === 'read-only'

  // the table being edited; follows a rename after applying
  const [table, setTable] = useState(props.table)
  const [loaded, setLoaded] = useState<LoadedTableDesign | null>(null)
  const [draft, setDraft] = useState<TableDesign>(() => emptyTable(schema))
  const [loading, setLoading] = useState(!!props.table)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [section, setSection] = useState<Section>('columns')
  const [lockSeconds, setLockSeconds] = useState(5)
  const [phase, setPhase] = useState<'edit' | 'running'>('edit')
  const [applyError, setApplyError] = useState<ReturnType<typeof errorInfo> | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const applyIdRef = useRef<string | null>(null)
  const keyN = useRef(0)
  const nextKey = (): string => `n${++keyN.current}`

  useEffect(() => {
    useUiStore.getState().setDesignBusy(phase === 'running')
    return () => useUiStore.getState().setDesignBusy(false)
  }, [phase])

  const load = async (name: string): Promise<void> => {
    setLoading(true)
    setLoadError(null)
    try {
      const res = await window.api.design.load(connectionId, { schema, table: name })
      if (!res) throw new Error(`${schema}.${name} was not found.`)
      setLoaded(res)
      setDraft(structuredClone(res.design))
    } catch (err) {
      setLoadError(errorInfo(err).message)
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    if (props.table) void load(props.table)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const original = loaded?.design ?? null
  // "Created…" / "Applied…" belongs to the previous change: it goes once editing starts again
  useEffect(() => {
    if (original && draft !== original && JSON.stringify(draft) !== JSON.stringify(original)) setDone(null)
  }, [draft, original])
  const isNew = !original
  // CONCURRENTLY and NOT VALID foreign keys: after a commit, never on partitioned tables
  const laterSteps = dialect === 'postgresql' && !isNew && !inTxn && loaded?.relkind !== 'partitioned'
  const editable = isNew || !!loaded?.editable
  const plan = useMemo(() => PLANNERS[dialect](original, draft), [dialect, original, draft])
  // keys of constraints and indexes that go away with a dropped column
  const cascaded = useMemo(() => {
    const { design } = mysql ? withMysqlCascades(draft) : withCascadedDrops(draft)
    return new Set([...design.constraints, ...design.indexes].filter((x) => x.dropped).map((x) => x.key))
  }, [mysql, draft])
  // MySQL commits an open transaction before any table change: never do that to the user's work.
  // SQLite can't switch foreign keys off inside one, and a rebuild needs that
  const txnBlocks = inTxn && (mysql || !!plan.rebuild)
  const total = plan.statements.length + plan.after.length
  // MySQL puts many changes into one statement
  const changes = [...plan.statements, ...plan.after].reduce((n, s) => n + (s.changes ?? 1), 0)
  useEffect(() => {
    useUiStore.getState().setDesignDirty(total > 0)
    return () => useUiStore.getState().setDesignDirty(false)
  }, [total])
  const liveColumns = draft.columns.filter((c) => !c.dropped)

  // edits
  const patch = (p: Partial<TableDesign>): void => setDraft((d) => ({ ...d, ...p }))
  const patchColumn = (key: string, p: Partial<DesignColumn>): void =>
    setDraft((d) => ({ ...d, columns: d.columns.map((c) => (c.key === key ? { ...c, ...p } : c)) }))
  const patchConstraint = (key: string, p: Partial<DesignConstraint>): void =>
    setDraft((d) => ({ ...d, constraints: d.constraints.map((c) => (c.key === key ? { ...c, ...p } : c)) }))
  const patchIndex = (key: string, p: Partial<DesignIndex>): void =>
    setDraft((d) => ({ ...d, indexes: d.indexes.map((i) => (i.key === key ? { ...i, ...p } : i)) }))
  const removeNew = (list: 'columns' | 'constraints' | 'indexes', key: string): void =>
    setDraft((d) => {
      const next = { ...d, [list]: (d[list] as Array<{ key: string }>).filter((x) => x.key !== key) } as TableDesign
      if (list === 'columns') {
        // new keys and indexes stop using the removed column
        next.constraints = next.constraints.map((c) => (c.originalName ? c : { ...c, columns: c.columns.filter((k) => k !== key) }))
        next.indexes = next.indexes.map((i) => (i.originalName ? i : { ...i, columns: i.columns.filter((k) => k !== key) }))
      }
      return next
    })

  const addColumn = (): void => {
    const c = { ...newColumn(nextKey()), name: '', ...(mysql ? { type: 'varchar(255)' } : sqlite ? { type: 'TEXT' } : {}) }
    // SQLite numbers an INTEGER primary key by itself
    if (isNew && draft.columns.length === 0) Object.assign(c, { name: 'id', type: sqlite ? 'INTEGER' : 'bigint', identity: sqlite ? '' : mysql ? 'd' : 'a', nullable: false })
    setDraft((d) => {
      const next = { ...d, columns: [...d.columns, c] }
      // the first column of a new table becomes its primary key
      if (isNew && d.columns.length === 0 && !d.constraints.some((x) => x.kind === 'p'))
        next.constraints = [...d.constraints, { ...newConstraint(nextKey(), 'p'), columns: [c.key], name: suggestName(next, 'p', [c.key], dialect) }]
      return next
    })
    setTimeout(() => document.querySelector<HTMLInputElement>('.designer-col-row:last-child .designer-col-name')?.focus(), 0)
  }
  /** SQLite: the order of the columns can be changed */
  const moveColumn = (key: string, by: -1 | 1): void =>
    setDraft((d) => {
      const at = d.columns.findIndex((c) => c.key === key)
      if (at < 0 || !d.columns[at + by]) return d
      const columns = [...d.columns]
      ;[columns[at], columns[at + by]] = [columns[at + by], columns[at]]
      return { ...d, columns }
    })
  const addConstraint = (kind: DesignConstraint['kind']): void => {
    const c = newConstraint(nextKey(), kind)
    if (kind === 'p') c.name = suggestName(draft, 'p', [], dialect)
    if (kind === 'f') {
      c.refSchema = schema
      c.notValid = laterSteps && draft.estimatedRows !== 0
    }
    setDraft((d) => ({ ...d, constraints: [...d.constraints, c] }))
  }
  const addIndex = (): void =>
    setDraft((d) => ({ ...d, indexes: [...d.indexes, { ...newIndex(nextKey()), concurrently: laterSteps && d.estimatedRows !== 0 }] }))

  // in a transaction (or on a partitioned table) nothing can run after a commit
  useEffect(() => {
    if (laterSteps) return
    setDraft((d) =>
      d.indexes.some((i) => i.concurrently) || d.constraints.some((c) => c.notValid)
        ? {
            ...d,
            indexes: d.indexes.map((i) => ({ ...i, concurrently: false })),
            constraints: d.constraints.map((c) => ({ ...c, notValid: false }))
          }
        : d
    )
  }, [laterSteps])

  // a new key's name follows its columns until the user types one
  const autoName = (kind: 'u' | 'c' | 'f' | 'i', current: string, before: string[], after: string[]): string =>
    !current || current === suggestName(draft, kind, before, dialect) ? suggestName(draft, kind, after, dialect) : current

  // title of a table tab with unsaved grid edits on this table (a string: selectors must return stable values)
  const busyTab = useEditorStore(
    (s) =>
      s.tabs.find(
        (t) =>
          !!table &&
          t.connectionId === connectionId &&
          t.browseTarget?.schema === schema &&
          t.browseTarget.table === table &&
          pendingChangeCount(t) > 0
      )?.title ?? null
  )

  const apply = (): void => {
    if (!editable || txnBlocks || plan.errors.length || total === 0) return
    if (busyTab) {
      setApplyError({ message: `Save or discard the unsaved grid changes in "${busyTab}" first.` })
      return
    }
    const settings = useSettingsStore.getState().settings
    const verdict = assessDesign(plan, { dialect, readOnly, production: !!conn?.production, protection: settings.protection })
    if (verdict.action === 'block') {
      setApplyError({ message: verdict.reason })
      return
    }
    const txnNote = inTxn ? '\n\nThis joins your open transaction: the table stays locked until you commit or roll back.' : ''
    if (verdict.action === 'confirm' || inTxn) {
      const flagged = verdict.action === 'confirm' ? verdict.flagged : []
      useUiStore.getState().requestConfirm({
        title: conn?.production ? `Change ${draft.name} on production — ${conn.name}?` : `Apply ${changes} change${changes === 1 ? '' : 's'} to ${draft.name}?`,
        message: (flagged.length ? (mysql ? 'MySQL cannot undo table changes.' : 'Some of these changes cannot be undone.') : 'Review the change before it runs.') + txnNote,
        detail: flagged.map((f) => `${f.reason}\n   ${f.text.replace(/\s+/g, ' ').slice(0, 160)}`).join('\n\n') || undefined,
        confirmLabel: 'Apply',
        danger: flagged.length > 0,
        onConfirm: () => void run()
      })
      return
    }
    void run()
  }

  const run = async (): Promise<void> => {
    const applyId = `design-${Date.now()}`
    applyIdRef.current = applyId
    setPhase('running')
    setApplyError(null)
    setDone(null)
    const finalName = draft.name.trim()
    const columnsChanged = !!original && draft.columns.some((c) => c.dropped || (original.columns.find((o) => o.key === c.key)?.name ?? c.name) !== c.name)
    try {
      const res = await window.api.design.apply({
        connectionId,
        applyId,
        schema,
        table: original?.originalName,
        fingerprint: original ? designFingerprint(original) : undefined,
        statements: plan.statements,
        after: plan.after,
        lockTimeoutMs: Math.max(1, lockSeconds) * 1000
      })
      const n = changes - plan.after.length + res.afterDone
      setDone(
        (isNew ? `Created ${schema}.${finalName}.` : `Applied ${n} change${n === 1 ? '' : 's'}.`) +
          (res.inTransaction ? ' It is part of your open transaction: commit to keep it.' : '')
      )
      if (res.afterError) setApplyError({ message: `The table was changed, but a later step failed: ${res.afterError.message}`, detail: res.afterError.sql })
      // explorer, autocomplete, structure views and table tabs catch up
      void useExplorerStore.getState().refreshLoaded(connectionId)
      useUiStore.getState().bumpDesignVersion()
      if (original?.originalName) {
        useEditorStore.getState().afterTableChanged(connectionId, schema, original.originalName, finalName, columnsChanged)
      }
      setTable(finalName)
      await load(finalName)
      setSection('columns')
    } catch (err) {
      setApplyError(errorInfo(err))
      if (errorInfo(err).code === 'ODG_DESIGN_PARTIAL') {
        // MySQL kept the statements before the failed one: show the table as it is now
        void useExplorerStore.getState().refreshLoaded(connectionId)
        useUiStore.getState().bumpDesignVersion()
        if (original?.originalName)
          useEditorStore.getState().afterTableChanged(connectionId, schema, original.originalName, finalName, columnsChanged)
        setTable(finalName)
        await load(finalName)
        return
      }
      if (errorInfo(err).statementIndex !== undefined) setSection('sql')
    } finally {
      applyIdRef.current = null
      setPhase('edit')
    }
  }

  const cancel = (): void => {
    if (applyIdRef.current) void window.api.design.cancel(applyIdRef.current)
  }

  const openInEditor = (): void => {
    const editor = useEditorStore.getState()
    editor.newQueryTab(connectionId, mysql ? mysqlPlanAsScript(plan) : (sqlite ? sqlitePlanAsScript : planAsScript)(plan, inTxn))
    // the edits now live in the query tab: no "discard?" question
    useUiStore.getState().setDesignDirty(false)
    onClose()
  }

  const discard = (): void => {
    setDraft(original ? structuredClone(original) : emptyTable(schema))
    setApplyError(null)
  }

  const counts = {
    columns: liveColumns.length,
    constraints: draft.constraints.filter((c) => !c.dropped).length,
    indexes: draft.indexes.filter((i) => !i.dropped).length
  }
  const running = phase === 'running'
  const title = isNew ? (
    <>
      New table in <span className="import-target">{schema}</span>
    </>
  ) : (
    <>
      Edit <span className="import-target">{schema}.{table}</span>
    </>
  )

  return (
    <div className="modal-backdrop" onMouseDown={running ? undefined : onClose}>
      <div className="modal designer-dialog" role="dialog" aria-label="Table designer" onMouseDown={(e) => e.stopPropagation()}>
        <div className="settings-header">
          <span className="settings-title">{title}</span>
          <span className="spacer" />
          {!running && (
            <button type="button" className="btn icon-only" onClick={onClose} title="Close (Esc)">
              <X size={14} />
            </button>
          )}
        </div>

        {loading ? (
          <div className="designer-loading">
            <Loader2 size={16} className="spin" /> Loading table…
          </div>
        ) : loadError ? (
          <div className="designer-body">
            <div className="import-banner error">
              <AlertTriangle size={14} /> {loadError}
            </div>
          </div>
        ) : (
          <>
            <div className="designer-body">
              {readOnly && (
                <div className="import-banner error">
                  <AlertTriangle size={14} /> This connection is read-only. Tables cannot be changed.
                </div>
              )}
              {loaded && !loaded.editable && (
                <div className="import-banner error">
                  <AlertTriangle size={14} /> {loaded.reason}
                </div>
              )}
              {loaded?.relkind === 'partitioned' && (
                <div className="import-banner">
                  <AlertTriangle size={14} /> This table is partitioned: changes apply to every partition.
                </div>
              )}
              {txnBlocks && (
                <div className="import-banner error">
                  <AlertTriangle size={14} /> A transaction is open on this connection.{' '}
                  {mysql
                    ? 'MySQL cannot change a table inside one: commit or roll back first.'
                    : 'SQLite has to rebuild the table for this change, which it cannot do inside one: commit or roll back first.'}
                </div>
              )}
              {inTxn && !txnBlocks && (
                <div className="import-banner">
                  <AlertTriangle size={14} /> A transaction is open on this connection. The change joins it and is kept
                  only when you commit.
                </div>
              )}
              {done && (
                <div className="import-banner success">
                  <CheckCircle2 size={14} /> {done}
                </div>
              )}

              <div className="designer-table-fields">
                <label>
                  <span>Name</span>
                  <input
                    className="designer-input"
                    value={draft.name}
                    onChange={(e) => patch({ name: e.target.value })}
                    placeholder="table_name"
                    disabled={!editable || running}
                    autoFocus={isNew}
                    aria-label="Table name"
                  />
                </label>
                {!sqlite && (
                  <label className="grow">
                    <span>Comment</span>
                    <input
                      className="designer-input"
                      value={draft.comment}
                      onChange={(e) => patch({ comment: e.target.value })}
                      placeholder="What this table holds"
                      disabled={!editable || running}
                      aria-label="Table comment"
                    />
                  </label>
                )}
                {loaded?.options && (
                  <label>
                    <span>{sqlite ? 'Options' : 'Engine and collation'}</span>
                    <span className="designer-readonly designer-options">{loaded.options}</span>
                  </label>
                )}
              </div>

              <div className="designer-tabs" role="tablist">
                {(
                  [
                    ['columns', `Columns (${counts.columns})`],
                    ['constraints', `Keys & constraints (${counts.constraints})`],
                    ['indexes', `${mysql ? 'Indexes & unique keys' : 'Indexes'} (${counts.indexes})`],
                    ['sql', `Review SQL${total ? ` (${total})` : ''}`]
                  ] as Array<[Section, string]>
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={section === id}
                    className={'designer-tab' + (section === id ? ' active' : '') + (id === 'sql' && plan.errors.length ? ' has-errors' : '')}
                    onClick={() => setSection(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <fieldset className="designer-section" disabled={!editable || running}>
                {section === 'columns' && (
                  <ColumnsEditor
                    draft={draft}
                    original={original}
                    dialect={dialect}
                    onPatch={patchColumn}
                    onRemoveNew={(k) => removeNew('columns', k)}
                    onAdd={addColumn}
                    onMove={sqlite ? moveColumn : undefined}
                  />
                )}
                {section === 'constraints' && (
                  <ConstraintsEditor
                    draft={draft}
                    dialect={dialect}
                    connectionId={connectionId}
                    laterSteps={laterSteps}
                    cascaded={cascaded}
                    onPatch={patchConstraint}
                    onRemoveNew={(k) => removeNew('constraints', k)}
                    onAdd={addConstraint}
                    autoName={autoName}
                  />
                )}
                {section === 'indexes' && (
                  <IndexesEditor
                    draft={draft}
                    dialect={dialect}
                    laterSteps={laterSteps}
                    cascaded={cascaded}
                    onPatch={patchIndex}
                    onRemoveNew={(k) => removeNew('indexes', k)}
                    onAdd={addIndex}
                    autoName={autoName}
                  />
                )}
              </fieldset>
              {section === 'sql' && <Review plan={plan} dialect={dialect} failedIndex={applyError?.statementIndex} />}

              {applyError && (
                <div className="import-banner error designer-apply-error">
                  <AlertTriangle size={14} />
                  <span>
                    {applyError.statementIndex !== undefined && <strong>Statement {applyError.statementIndex + 1} failed: </strong>}
                    {applyError.message}
                    {applyError.detail && <span className="designer-error-detail">{applyError.detail}</span>}
                    {applyError.code === 'ODG_DESIGN_STALE' && table && (
                      <button type="button" className="btn designer-inline-btn" onClick={() => void load(table).then(() => setApplyError(null))}>
                        Reload (drops your edits)
                      </button>
                    )}
                  </span>
                </div>
              )}
            </div>

            <div className="designer-footer">
              <span className={'designer-status' + (plan.errors.length && total ? ' error' : '')}>
                {running
                  ? 'Applying…'
                  : total === 0
                    ? isNew
                      ? 'Add columns to create the table.'
                      : 'No changes.'
                    : plan.errors.length
                      ? plan.errors[0]
                      : `${total} statement${total === 1 ? '' : 's'} to run${plan.warnings.length ? ` · ${plan.warnings.length} warning${plan.warnings.length === 1 ? '' : 's'}` : ''}`}
              </span>
              <span className="spacer" />
              {!isNew && (
                <label className="designer-lock" title="How long to wait for other sessions to release the table before giving up">
                  Wait for locks
                  <input
                    type="number"
                    min={1}
                    max={600}
                    value={lockSeconds}
                    onChange={(e) => setLockSeconds(Math.max(1, Number(e.target.value) || 1))}
                    disabled={running}
                    aria-label="Lock timeout in seconds"
                  />
                  s
                </label>
              )}
              {running ? (
                <button type="button" className="btn" onClick={cancel}>
                  Cancel
                </button>
              ) : (
                <>
                  <button type="button" className="btn" onClick={discard} disabled={total === 0} title="Undo every edit">
                    <RotateCcw size={12} /> Discard
                  </button>
                  <button type="button" className="btn" onClick={openInEditor} disabled={total === 0 || plan.errors.length > 0} title="Copy the SQL into a new query tab">
                    <Code2 size={12} /> Open in editor
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={apply}
                    disabled={!editable || readOnly || txnBlocks || total === 0 || plan.errors.length > 0}
                  >
                    {isNew ? 'Create table' : 'Apply'}
                  </button>
                </>
              )}
              {running && <Loader2 size={14} className="spin" />}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function ColumnsEditor(props: {
  draft: TableDesign
  original: TableDesign | null
  dialect: SqlDialect
  onPatch: (key: string, p: Partial<DesignColumn>) => void
  onRemoveNew: (key: string) => void
  onAdd: () => void
  onMove?: (key: string, by: -1 | 1) => void
}): JSX.Element {
  const { draft, original, dialect, onPatch, onRemoveNew, onAdd, onMove } = props
  const mysql = dialect === 'mysql'
  const sqlite = dialect === 'sqlite'
  const pg = dialect === 'postgresql'
  const orig = new Map((original?.columns ?? []).map((c) => [c.key, c]))
  return (
    <div className={'designer-list' + (sqlite ? ' designer-sqlite' : '')}>
      <datalist id="designer-types">
        {TYPES[dialect].map((t) => (
          <option key={t} value={t} />
        ))}
      </datalist>
      <div className="designer-col-head">
        <span>Name</span>
        <span>Type</span>
        <span title="NOT NULL">Not null</span>
        <span>Default</span>
        {!sqlite && <span>Comment</span>}
        <span />
      </div>
      {draft.columns.map((c, at) => {
        const o = orig.get(c.key)
        const locked = !!c.generatedExpr || c.inherited
        const typeChanged = !!o && !sameType(dialect, c.type, o.type)
        const kept = [c.collation, c.extra].filter(Boolean).join(' ')
        const changed = !o || (o && JSON.stringify({ ...o, using: '' }) !== JSON.stringify({ ...c, using: '' }))
        return (
          <div key={c.key} className={'designer-col-row' + (c.dropped ? ' dropped' : '') + (changed && !c.dropped ? (o ? ' changed' : ' added') : '')}>
            <div className="designer-col-main">
              <input
                className="designer-input designer-col-name"
                value={c.name}
                placeholder="column_name"
                onChange={(e) => onPatch(c.key, { name: e.target.value })}
                disabled={c.dropped || c.inherited}
                aria-label="Column name"
              />
              <input
                className="designer-input mono"
                list="designer-types"
                value={c.type}
                onChange={(e) => onPatch(c.key, { type: e.target.value })}
                disabled={c.dropped || locked}
                title={!pg && kept ? `Kept as it is: ${kept}` : undefined}
                aria-label={`Type of ${c.name || 'new column'}`}
              />
              <input
                type="checkbox"
                className="designer-check"
                checked={!c.nullable}
                onChange={(e) => onPatch(c.key, { nullable: !e.target.checked })}
                disabled={c.dropped || c.inherited}
                aria-label={`${c.name} is NOT NULL`}
              />
              {c.generatedExpr ? (
                <span className="designer-readonly mono" title="Generated column: its expression is not edited here">
                  = {c.generatedExpr}
                </span>
              ) : c.identity && o && pg ? (
                <span className="designer-readonly">identity ({c.identity === 'a' ? 'always' : 'by default'})</span>
              ) : !o || !pg ? (
                <span className="designer-default">
                  <select
                    value={c.identity}
                    onChange={(e) => {
                      const identity = e.target.value as DesignColumn['identity']
                      onPatch(c.key, mysql && identity ? { identity, nullable: false } : { identity })
                    }}
                    disabled={c.dropped}
                    aria-label={pg ? 'Identity' : `Value of ${c.name || 'new column'}`}
                    title={
                      mysql
                        ? 'Number the rows automatically'
                        : sqlite
                          ? 'An INTEGER primary key numbers new rows by itself. AUTOINCREMENT also never uses the number of a deleted row again'
                          : 'Fill the column from a sequence'
                    }
                  >
                    <option value="">value</option>
                    {pg && <option value="a">identity</option>}
                    <option value="d">{mysql ? 'AUTO_INCREMENT' : sqlite ? 'AUTOINCREMENT' : 'identity (by default)'}</option>
                  </select>
                  {!c.identity && (
                    <input
                      className="designer-input mono"
                      value={c.defaultExpr}
                      placeholder="no default"
                      onChange={(e) => onPatch(c.key, { defaultExpr: e.target.value })}
                      disabled={c.dropped}
                      aria-label={`Default of ${c.name || 'new column'}`}
                    />
                  )}
                </span>
              ) : (
                <input
                  className="designer-input mono"
                  value={c.defaultExpr}
                  placeholder="no default"
                  onChange={(e) => onPatch(c.key, { defaultExpr: e.target.value })}
                  disabled={c.dropped}
                  aria-label={`Default of ${c.name}`}
                />
              )}
              {!sqlite && (
                <input
                  className="designer-input"
                  value={c.comment}
                  placeholder=""
                  onChange={(e) => onPatch(c.key, { comment: e.target.value })}
                  disabled={c.dropped}
                  aria-label={`Comment of ${c.name || 'new column'}`}
                />
              )}
              <span className="designer-row-actions">
                {onMove && (
                  <>
                    <button type="button" className="btn icon-only" title="Move up" aria-label={`Move ${c.name || 'new column'} up`} disabled={at === 0} onClick={() => onMove(c.key, -1)}>
                      <ArrowUp size={12} />
                    </button>
                    <button
                      type="button"
                      className="btn icon-only"
                      title="Move down"
                      aria-label={`Move ${c.name || 'new column'} down`}
                      disabled={at === draft.columns.length - 1}
                      onClick={() => onMove(c.key, 1)}
                    >
                      <ArrowDown size={12} />
                    </button>
                  </>
                )}
                {!o ? (
                  <button type="button" className="btn icon-only" title="Remove this new column" aria-label={`Remove ${c.name || 'new column'}`} onClick={() => onRemoveNew(c.key)}>
                    <Trash2 size={12} />
                  </button>
                ) : c.dropped ? (
                  <button type="button" className="btn icon-only" title="Keep this column" aria-label={`Keep ${c.name}`} onClick={() => onPatch(c.key, { dropped: false })}>
                    <Undo2 size={12} />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn icon-only danger-hover"
                    title={c.inherited ? 'Inherited from a parent table' : 'Drop this column and its data'}
                    aria-label={`Drop ${c.name}`}
                    disabled={c.inherited}
                    onClick={() => onPatch(c.key, { dropped: true })}
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </span>
            </div>
            {typeChanged && !c.dropped && mysql && (
              <div className="designer-col-extra">
                {o!.type} → {c.type.trim() || '?'}
              </div>
            )}
            {typeChanged && !c.dropped && !mysql && (
              <div className="designer-col-extra">
                <span>
                  {o!.type} → {c.type.trim() || '?'}. Convert existing values with
                </span>
                <input
                  className="designer-input mono"
                  value={c.using}
                  placeholder={
                    sqlite
                      ? `what fits is converted (or e.g. CAST(${JSON.stringify(c.name)} AS ${c.type.trim() || 'type'}))`
                      : `the default cast (or e.g. ${JSON.stringify(c.name)}::${c.type.trim() || 'type'})`
                  }
                  onChange={(e) => onPatch(c.key, { using: e.target.value })}
                  aria-label={sqlite ? `New values of ${c.name}` : `USING expression for ${c.name}`}
                />
              </div>
            )}
          </div>
        )
      })}
      <button type="button" className="btn designer-add" onClick={onAdd}>
        <Plus size={12} /> Add column
      </button>
    </div>
  )
}

function ColumnPicker(props: {
  draft: TableDesign
  value: string[]
  onChange: (keys: string[]) => void
  label: string
}): JSX.Element {
  const { draft, value, onChange, label } = props
  const live = draft.columns.filter((c) => !c.dropped)
  return (
    <span className="designer-picker" role="group" aria-label={label}>
      {live.map((c) => {
        const at = value.indexOf(c.key)
        return (
          <button
            key={c.key}
            type="button"
            className={'designer-chip' + (at >= 0 ? ' on' : '')}
            onClick={() => onChange(at >= 0 ? value.filter((k) => k !== c.key) : [...value, c.key])}
            title={at >= 0 ? `Position ${at + 1}; click to remove` : 'Add to the key'}
          >
            {at >= 0 && <span className="designer-chip-n">{at + 1}</span>}
            {c.name || '(unnamed)'}
          </button>
        )
      })}
    </span>
  )
}

function ConstraintsEditor(props: {
  draft: TableDesign
  dialect: SqlDialect
  connectionId: string
  laterSteps: boolean
  cascaded: Set<string>
  onPatch: (key: string, p: Partial<DesignConstraint>) => void
  onRemoveNew: (key: string) => void
  onAdd: (kind: DesignConstraint['kind']) => void
  autoName: (kind: 'u' | 'c' | 'f' | 'i', current: string, before: string[], after: string[]) => string
}): JSX.Element {
  const { draft, dialect, connectionId, laterSteps, cascaded, onPatch, onRemoveNew, onAdd, autoName } = props
  const mysql = dialect === 'mysql'
  const pg = dialect === 'postgresql'
  const hasPk = draft.constraints.some((c) => c.kind === 'p' && !c.dropped)
  return (
    <div className="designer-list">
      {draft.constraints.length === 0 && <div className="designer-empty">No keys or constraints.</div>}
      {draft.constraints.map((c) => {
        const dropped = c.dropped || (!!c.originalName && cascaded.has(c.key))
        if (c.originalName) {
          return (
            <div key={c.key} className={'designer-item' + (dropped ? ' dropped' : pg && c.name !== c.originalName ? ' changed' : '')}>
              <span className={`designer-kind k-${c.kind}`}>{KIND_LABEL[c.kind]}</span>
              <input
                className="designer-input designer-item-name"
                value={c.name}
                onChange={(e) => onPatch(c.key, { name: e.target.value })}
                disabled={dropped || !pg}
                placeholder={pg ? undefined : 'no name'}
                title={pg ? undefined : `${mysql ? 'MySQL' : 'SQLite'} cannot rename a key or check: drop it and add it again`}
                aria-label={`Name of constraint ${c.originalName}`}
              />
              <code className="designer-def" title={c.definition}>
                {c.definition}
              </code>
              <span className="designer-row-actions">
                {c.dropped ? (
                  <button type="button" className="btn icon-only" title="Keep" aria-label={`Keep ${c.originalName}`} onClick={() => onPatch(c.key, { dropped: false })}>
                    <Undo2 size={12} />
                  </button>
                ) : dropped ? (
                  <span className="designer-note">goes with its column</span>
                ) : (
                  <button type="button" className="btn icon-only danger-hover" title="Drop this constraint" aria-label={`Drop ${c.originalName}`} onClick={() => onPatch(c.key, { dropped: true })}>
                    <Trash2 size={12} />
                  </button>
                )}
              </span>
            </div>
          )
        }
        return (
          <div key={c.key} className="designer-item added new-item">
            <div className="designer-item-top">
              <span className={`designer-kind k-${c.kind}`}>{KIND_LABEL[c.kind]}</span>
              {!(mysql && c.kind === 'p') && (
                <input
                  className="designer-input designer-item-name"
                  value={c.name}
                  placeholder="name (optional)"
                  onChange={(e) => onPatch(c.key, { name: e.target.value })}
                  aria-label="Constraint name"
                />
              )}
              <span className="spacer" />
              <button type="button" className="btn icon-only" title="Remove" aria-label="Remove new constraint" onClick={() => onRemoveNew(c.key)}>
                <Trash2 size={12} />
              </button>
            </div>
            {c.kind === 'c' ? (
              <div className="designer-field">
                <span>CHECK (</span>
                <input
                  className="designer-input mono grow"
                  value={c.check}
                  placeholder="price >= 0"
                  onChange={(e) => onPatch(c.key, { check: e.target.value })}
                  aria-label="CHECK expression"
                />
                <span>)</span>
              </div>
            ) : (
              <div className="designer-field">
                <span>Columns</span>
                <ColumnPicker
                  draft={draft}
                  value={c.columns}
                  label="Constraint columns"
                  onChange={(columns) =>
                    onPatch(c.key, {
                      columns,
                      name: c.kind === 'p' ? c.name : autoName(c.kind as 'u' | 'f', c.name, c.columns, columns)
                    })
                  }
                />
              </div>
            )}
            {c.kind === 'f' && (
              <ForeignKeyFields c={c} dialect={dialect} schema={draft.schema} connectionId={connectionId} laterSteps={laterSteps} onPatch={(p) => onPatch(c.key, p)} />
            )}
          </div>
        )
      })}
      <div className="designer-add-row">
        <button type="button" className="btn designer-add" onClick={() => onAdd('p')} disabled={hasPk} title={hasPk ? 'The table has a primary key' : undefined}>
          <Plus size={12} /> Primary key
        </button>
        {/* in MySQL a unique key is an index: it lives with the indexes */}
        {!mysql && (
          <button type="button" className="btn designer-add" onClick={() => onAdd('u')}>
            <Plus size={12} /> Unique
          </button>
        )}
        <button type="button" className="btn designer-add" onClick={() => onAdd('f')}>
          <Plus size={12} /> Foreign key
        </button>
        <button type="button" className="btn designer-add" onClick={() => onAdd('c')}>
          <Plus size={12} /> Check
        </button>
      </div>
    </div>
  )
}

function ForeignKeyFields(props: {
  c: DesignConstraint
  dialect: SqlDialect
  /** the table's own schema */
  schema: string
  connectionId: string
  laterSteps: boolean
  onPatch: (p: Partial<DesignConstraint>) => void
}): JSX.Element {
  const { c, dialect, schema, connectionId, laterSteps, onPatch } = props
  // InnoDB has no SET DEFAULT
  const actions = Object.entries(FK_ACTIONS).filter(([k]) => dialect !== 'mysql' || k !== 'd')
  // a SQLite key can't point into another file
  const sqlite = dialect === 'sqlite'
  const [tables, setTables] = useState<Array<{ schema: string; name: string }>>([])
  const [refCols, setRefCols] = useState<string[] | null>(null)

  useEffect(() => {
    let live = true
    const t = setTimeout(() => {
      void window.api.explorer
        .searchTables(connectionId, c.refTable)
        .then((r) => live && setTables(r.filter((x) => (x.kind === 'table' || !x.kind) && (!sqlite || x.schema === schema)).slice(0, 30)))
        .catch(() => undefined)
    }, 200)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [connectionId, c.refTable, sqlite, schema])

  useEffect(() => {
    if (!c.refTable.trim()) return setRefCols(null)
    let live = true
    // not on every keystroke: loading a table takes a connection of its own on MySQL
    const t = setTimeout(() => {
      void window.api.design
        .load(connectionId, { schema: c.refSchema || (dialect === 'postgresql' ? 'public' : schema), table: c.refTable })
        .then((r) => {
          if (!live) return
          if (!r) return setRefCols(null)
          setRefCols(r.design.columns.map((x) => x.name))
          // point at the referenced table's primary key by default
          const pk = r.design.constraints.find((k) => k.kind === 'p')
          if (pk && c.refColumns.length === 0) onPatch({ refColumns: pk.columns.map((k) => r.design.columns.find((x) => x.key === k)?.name ?? '') })
        })
        .catch(() => live && setRefCols(null))
    }, 200)
    return () => {
      live = false
      clearTimeout(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, c.refSchema, c.refTable])

  const listId = `designer-ref-${c.key}`
  return (
    <>
      <div className="designer-field">
        <span>References</span>
        {!sqlite && (
          <>
            <input
              className="designer-input"
              value={c.refSchema}
              onChange={(e) => onPatch({ refSchema: e.target.value, refColumns: [] })}
              aria-label="Referenced schema"
              style={{ width: 110 }}
            />
            <span>.</span>
          </>
        )}
        <input
          className="designer-input"
          list={listId}
          value={c.refTable}
          placeholder="table"
          onChange={(e) => {
            const hit = tables.find((t) => `${t.schema}.${t.name}` === e.target.value)
            onPatch(hit ? { refSchema: hit.schema, refTable: hit.name, refColumns: [] } : { refTable: e.target.value, refColumns: [] })
          }}
          aria-label="Referenced table"
        />
        <datalist id={listId}>
          {tables.map((t) => (
            <option key={`${t.schema}.${t.name}`} value={t.schema === c.refSchema ? t.name : `${t.schema}.${t.name}`} />
          ))}
        </datalist>
      </div>
      <div className="designer-field">
        <span>Referenced columns</span>
        {refCols ? (
          <span className="designer-picker" role="group" aria-label="Referenced columns">
            {refCols.map((name) => {
              const at = c.refColumns.indexOf(name)
              return (
                <button
                  key={name}
                  type="button"
                  className={'designer-chip' + (at >= 0 ? ' on' : '')}
                  onClick={() => onPatch({ refColumns: at >= 0 ? c.refColumns.filter((n) => n !== name) : [...c.refColumns, name] })}
                >
                  {at >= 0 && <span className="designer-chip-n">{at + 1}</span>}
                  {name}
                </button>
              )
            })}
          </span>
        ) : (
          <span className="designer-note">{c.refTable ? 'Table not found.' : 'Pick a table first.'}</span>
        )}
      </div>
      <div className="designer-field">
        <span>On delete</span>
        <select value={c.onDelete} onChange={(e) => onPatch({ onDelete: e.target.value as FkAction })} aria-label="On delete">
          {actions.map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <span>On update</span>
        <select value={c.onUpdate} onChange={(e) => onPatch({ onUpdate: e.target.value as FkAction })} aria-label="On update">
          {actions.map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
      </div>
      {laterSteps && (
        <label className="designer-field designer-option">
          <input type="checkbox" checked={c.notValid} onChange={(e) => onPatch({ notValid: e.target.checked })} />
          Check existing rows after the commit (shorter lock)
        </label>
      )}
    </>
  )
}

function IndexesEditor(props: {
  draft: TableDesign
  dialect: SqlDialect
  laterSteps: boolean
  cascaded: Set<string>
  onPatch: (key: string, p: Partial<DesignIndex>) => void
  onRemoveNew: (key: string) => void
  onAdd: () => void
  autoName: (kind: 'u' | 'c' | 'f' | 'i', current: string, before: string[], after: string[]) => string
}): JSX.Element {
  const { draft, dialect, laterSteps, cascaded, onPatch, onRemoveNew, onAdd, autoName } = props
  const mysql = dialect === 'mysql'
  return (
    <div className="designer-list">
      {draft.indexes.length === 0 && <div className="designer-empty">{mysql ? 'No indexes besides the primary key.' : 'No indexes besides those of the keys.'}</div>}
      {draft.indexes.map((i) => {
        const dropped = i.dropped || (!!i.originalName && cascaded.has(i.key))
        if (i.originalName) {
          return (
            <div key={i.key} className={'designer-item' + (dropped ? ' dropped' : i.name !== i.originalName ? ' changed' : '')}>
              <span className="designer-kind k-i">{i.unique ? 'Unique index' : 'Index'}</span>
              <input
                className="designer-input designer-item-name"
                value={i.name}
                onChange={(e) => onPatch(i.key, { name: e.target.value })}
                disabled={dropped}
                aria-label={`Name of index ${i.originalName}`}
              />
              <code className="designer-def" title={i.definition}>
                {dialect === 'sqlite' ? i.definition.slice(i.definition.indexOf('(')) : i.definition.replace(/^CREATE (UNIQUE )?INDEX \S+ ON \S+ /, '')}
              </code>
              <span className="designer-row-actions">
                {i.dropped ? (
                  <button type="button" className="btn icon-only" title="Keep" aria-label={`Keep ${i.originalName}`} onClick={() => onPatch(i.key, { dropped: false })}>
                    <Undo2 size={12} />
                  </button>
                ) : dropped ? (
                  <span className="designer-note">goes with its column</span>
                ) : (
                  <button type="button" className="btn icon-only danger-hover" title="Drop this index" aria-label={`Drop ${i.originalName}`} onClick={() => onPatch(i.key, { dropped: true })}>
                    <Trash2 size={12} />
                  </button>
                )}
              </span>
            </div>
          )
        }
        return (
          <div key={i.key} className="designer-item added new-item">
            <div className="designer-item-top">
              <span className="designer-kind k-i">New index</span>
              <input
                className="designer-input designer-item-name"
                value={i.name}
                placeholder="name"
                onChange={(e) => onPatch(i.key, { name: e.target.value })}
                aria-label="Index name"
              />
              {(!mysql || i.method === 'btree') && (
                <label className="designer-option">
                  <input type="checkbox" checked={i.unique} onChange={(e) => onPatch(i.key, { unique: e.target.checked })} /> Unique
                </label>
              )}
              {dialect !== 'sqlite' && (
                <select
                  value={i.method}
                  onChange={(e) => onPatch(i.key, mysql && e.target.value !== 'btree' ? { method: e.target.value, unique: false } : { method: e.target.value })}
                  aria-label="Index method"
                >
                  {(mysql ? MYSQL_INDEX_METHODS : INDEX_METHODS).map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              )}
              <span className="spacer" />
              <button type="button" className="btn icon-only" title="Remove" aria-label="Remove new index" onClick={() => onRemoveNew(i.key)}>
                <Trash2 size={12} />
              </button>
            </div>
            <div className="designer-field">
              <span>Columns</span>
              <ColumnPicker
                draft={draft}
                value={i.columns}
                label="Index columns"
                onChange={(columns) => onPatch(i.key, { columns, name: autoName('i', i.name, i.columns, columns) })}
              />
            </div>
            {mysql && i.method === 'btree' && i.columns.some((k) => PREFIXABLE.test(draft.columns.find((c) => c.key === k)?.type.trim() ?? '')) && (
              <div className="designer-field">
                <span title="Index only the start of long values; TEXT and BLOB columns need it">First characters</span>
                {i.columns.map((k) => {
                  const col = draft.columns.find((c) => c.key === k)
                  if (!col || !PREFIXABLE.test(col.type.trim())) return null
                  return (
                    <label key={k} className="designer-option">
                      {col.name}
                      <input
                        type="number"
                        min={1}
                        max={3072}
                        className="designer-input designer-prefix"
                        value={i.prefixes?.[k] ?? ''}
                        placeholder="all"
                        onChange={(e) => {
                          const n = Math.floor(Number(e.target.value))
                          const { [k]: _old, ...others } = i.prefixes ?? {}
                          onPatch(i.key, { prefixes: n > 0 ? { ...others, [k]: n } : others })
                        }}
                        aria-label={`Characters of ${col.name} to index`}
                      />
                    </label>
                  )
                })}
              </div>
            )}
            {!mysql && (
              <div className="designer-field">
                <span>Only rows where</span>
                <input
                  className="designer-input mono grow"
                  value={i.where}
                  placeholder="(all rows)"
                  onChange={(e) => onPatch(i.key, { where: e.target.value })}
                  aria-label="Partial index condition"
                />
              </div>
            )}
            {laterSteps && (
              <label className="designer-field designer-option">
                <input type="checkbox" checked={i.concurrently} onChange={(e) => onPatch(i.key, { concurrently: e.target.checked })} />
                Build without blocking writes (CONCURRENTLY, after the commit)
              </label>
            )}
          </div>
        )
      })}
      <button type="button" className="btn designer-add" onClick={onAdd}>
        <Plus size={12} /> Add index
      </button>
    </div>
  )
}

function Review(props: { plan: ReturnType<typeof planDesign>; dialect: SqlDialect; failedIndex?: number }): JSX.Element {
  const { plan, dialect, failedIndex } = props
  return (
    <div className="designer-review">
      {plan.errors.map((e) => (
        <div key={e} className="import-banner error">
          <AlertTriangle size={14} /> {e}
        </div>
      ))}
      {plan.warnings.map((w) => (
        <div key={w} className="import-banner">
          <AlertTriangle size={14} /> {w}
        </div>
      ))}
      {plan.statements.length === 0 && plan.after.length === 0 ? (
        <div className="designer-empty">Nothing to run yet.</div>
      ) : (
        <>
          <div className="designer-review-label">
            {dialect !== 'mysql'
              ? 'In one transaction'
              : plan.statements.length === 1
                ? 'In one statement: all of it is applied, or nothing'
                : 'One at a time: MySQL cannot undo a finished statement'}
          </div>
          <ol className="designer-sql">
            {plan.statements.map((s, i) => (
              <li key={i} className={failedIndex === i ? 'failed' : ''}>
                <pre>{s.sql};</pre>
              </li>
            ))}
          </ol>
          {plan.after.length > 0 && (
            <>
              <div className="designer-review-label">After the commit, one at a time</div>
              <ol className="designer-sql">
                {plan.after.map((s, i) => (
                  <li key={i}>
                    <pre>{s.sql};</pre>
                  </li>
                ))}
              </ol>
            </>
          )}
        </>
      )}
    </div>
  )
}
