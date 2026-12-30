// SQLite driver: one file, opened through processes of its own.
//
// - The session process runs what may change something, and everything while a
//   transaction is open or the connection has ATTACHed databases, temporary
//   tables or PRAGMA settings of its own.
// - Reader processes (read-only, a few, ended when idle) run queries, table
//   pages, counts, metadata and exports the rest of the time. Stopping one
//   never costs the user's transaction.
//
// No statement is left half read between two requests: that would keep the
// file locked for every other program. A result keeps the rows after its first
// page that came along cheaply; pages past those run the query again.

import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { DriverSession } from './DatabaseDriver'
import { DatabaseError } from './errors'
import { exportStopped, streamExport, type ExportHooks } from './postgresExport'
import { refusedInOpenTransaction, type TableReader, type TableReadRequest } from './exportTables'
import { mapResultKind } from './postgresHelpers'
import { brokenObjects, keyProblems, loadSqliteTableDesign } from './sqliteDesign'
import { loadSqliteSnapshot, sqliteCatalog } from './sqliteSnapshot'
import type { SchemaSnapshot } from '@shared/diff/snapshot'
import { SqliteRowError, importIntoSqlite } from './sqliteImport'
import { sqliteAffinity, type SqliteAffinity } from '@shared/sql/sqliteTokens'
import { createSqlFor, importCancelled, nameTaken } from './createForImport'
import { checkMatch, mappedColumns, mergeStaged, stagingFor, type Staging } from './importMerge'
import type { CopyFileInput } from './postgresImport'
import { SqliteError, SqliteProcess, SqliteStopped, type SqliteConn } from './SqliteProcess'
import {
  databases as sqliteDatabases,
  exploreSqlite,
  sqliteImportKeys,
  sqliteEstimateRows,
  sqliteForeignKeys,
  sqliteSearchTables,
  sqliteStructure,
  sqliteTable,
  type SqliteTableInfo
} from './sqliteMetadata'
import type { SqliteValue, WorkerColumn, WorkerRows } from './sqliteWorker'
import type { DbConnection } from '@shared/models/connection'
import type {
  BrowsePaging,
  CancelResult,
  ExecuteResult,
  ExplainResult,
  ExportRequest,
  ExportResult,
  ForeignKeyRef,
  QueryColumn,
  QueryErrorInfo,
  QueryPage,
  RelationForeignKey,
  ResultRow,
  ScriptTransactionOutcome
} from '@shared/models/result'
import type {
  BrowseOptions,
  BrowseTarget,
  ExplorerNode,
  ExploreSource,
  PendingEdit,
  RowChanges,
  SafeEditPlan,
  SaveEditsResult,
  TableColumnMeta,
  TableSearchResult,
  TableStructureInfo
} from '@shared/models/explorer'
import { designFingerprint, type ApplyDesignRequest, type ApplyDesignResult, type LoadedTableDesign } from '@shared/design/tableDesign'
import { sqlitePlanLines } from '@shared/plan/sqlitePlan'
import { ImportParseError } from '@shared/import/parse'
import type { ImportKey, ImportMerged, ImportResult } from '@shared/models/importData'
import type { TransactionStatus } from '@shared/models/transactions'
import type { FilterCondition } from '@shared/sql/filters'
import { buildBrowseSql, buildWhereClause } from '@shared/sql/filters'
import { qualifiedName, quoteIdentIn } from '@shared/sql/dialect'
import { classifyStatement, transactionControl } from '@shared/sql/classifier'
import { splitSqlStatements } from '@shared/sql/splitter'
import { refusedInSqliteTransaction } from '@shared/sql/scriptTransaction'
import { isPlainNumber, isSqliteLiteral, pragmaInfo, sqliteNameOf, sqliteTokens } from '@shared/sql/sqliteTokens'
import {
  buildSqliteDelete,
  buildSqliteInsert,
  buildSqliteSelectRow,
  buildSqliteUpdate,
  planSafeEdit,
  type SqliteKeyValue
} from '@shared/sql/editplanner'
import {
  afterPredicate,
  orderByClause,
  orderTerms,
  orderValueColumns,
  planPage,
  reversed,
  type OrderValues,
  type PagePlan
} from '@shared/sql/keyset'

const DEFAULT_PAGE_SIZE = 500
const MAX_PAGE_SIZE = 5000
/** how long a statement waits for another program to release the file */
const BUSY_TIMEOUT_MS = 5000
const READER_BUSY_TIMEOUT_MS = 3000
/** counts stop before a waiting COMMIT would give up */
const BROWSE_COUNT_TIMEOUT_MS = 1500
const QUERY_COUNT_TIMEOUT_MS = 4000
const BROWSE_COUNT_TTL_MS = 60_000
const METADATA_TTL_MS = 30_000
/** counting inside a transaction can't be stopped without losing it: only up to here */
const TXN_COUNT_LIMIT = 1_000_000
/** rows read along with a page while that stays cheap */
const AHEAD = { rows: 10_000, bytes: 16 * 1024 * 1024, ms: 60 }
/** rows kept of a statement that can't be run again (RETURNING, PRAGMA) */
const INLINE_ROW_CAP = 10_000
const MAX_READERS = 4
/** one round of inserts: how soon Stop is heard */
const IMPORT_SLICE_MS = 200
/** after this, stopping an import ends its process (a long DELETE can't be asked to stop) */
const IMPORT_STOP_GRACE_MS = 1500
/**
 * Once its changes outgrow the cache (2 MB by default), a transaction writes
 * into the file early and locks every reader out until it ends. 256 MB, in KiB.
 */
const IMPORT_CACHE = -262_144
/** a finished import waits this many times the busy timeout for readers of the file */
const IMPORT_COMMIT_TRIES = 6
const READER_IDLE_MS = 30_000
const MAX_BUFFERS = 12
const ORDER_VALUE_PREFIX = '__odg_o'

const NOT_AVAILABLE = (what: string): DatabaseError =>
  new DatabaseError({ message: `${what} is not available for SQLite connections yet.`, code: 'ODG_NOT_SUPPORTED' })

const READ_ONLY = (what: string): DatabaseError => new DatabaseError({ message: what, sqlState: '25006', code: '25006' })

const STAGED_TYPE: Record<SqliteAffinity, string> = { integer: 'INTEGER', real: 'REAL', numeric: 'NUMERIC', text: 'TEXT', none: '' }

interface ImportJob {
  cancelled: boolean
  /** the end is being saved: ending the process now could go either way */
  finishing: boolean
  /** its own process, or null when it runs in the user's transaction */
  own: SqliteProcess | null
}

interface ResultSession {
  sql: string
  /** a table tab: every row with its filters and sort, not only the page */
  allSql?: string
  columns: QueryColumn[]
  /** rows read so far that are still kept: buffer[0] is row `from` */
  buffer: ResultRow[]
  from: number
  fetched: number
  totalRows?: number
  lastAccessAt: number
}

export class SqliteDriverSession implements DriverSession {
  readonly engine = 'sqlite' as const
  readonly connectionId: string
  readonly readOnly: boolean
  readonly production: boolean

  private readonly file: string
  private readonly session: SqliteProcess
  private readers: SqliteProcess[] = []
  private recovering: Promise<unknown> = Promise.resolve()
  /** ATTACH, temporary tables or PRAGMA settings that only the session process has */
  private custom = false
  private txnStartedAt: number | null = null
  private exporting = 0
  /** the session's transaction is an export's own, not the user's */
  private readingTables = false
  /** processes of running exports and imports: they end with the connection */
  private readonly helpers = new Set<SqliteProcess>()
  private readonly imports = new Map<string, ImportJob>()
  /** the designer's running changes stop the way imports do */
  private readonly designs = new Map<string, ImportJob>()
  private disposed = false
  private readonly results = new Map<string, ResultSession>()
  private readonly counts = new Map<string, Promise<number | undefined>>()
  private readonly browseCounts = new Map<string, { total?: number; estimated: boolean; at: number }>()
  private readonly metadataCache = new Map<string, { nodes: ExplorerNode[]; ts: number }>()
  private readonly tables = new Map<string, { info: SqliteTableInfo; at: number }>()
  /** tables seen in results, numbered so foreign keys can be looked up for them */
  private readonly tableIds: Array<{ schema: string; table: string; columns: string[] }> = []
  private readonly reaper: NodeJS.Timeout

  constructor(connection: DbConnection) {
    this.connectionId = connection.id
    this.readOnly = connection.accessMode === 'read-only'
    this.production = connection.production
    this.file = sqlitePath(connection.config.database)
    this.session = new SqliteProcess(this.file, this.readOnly, BUSY_TIMEOUT_MS, () => {
      this.custom = false
      this.txnStartedAt = null
      this.forget()
      // open the file again before a reader does: only a writing connection can
      // undo what the ended process left half written
      if (!this.disposed) this.recovering = this.session.run(async () => undefined, { first: true }).catch(() => undefined)
    })
    this.reaper = setInterval(() => this.reapReaders(), 10_000)
    this.reaper.unref()
  }

  // -------------------------------------------------------------------------
  // Processes
  // -------------------------------------------------------------------------

  private get onSession(): boolean {
    return this.session.inTxn || this.custom
  }

  private async reader(): Promise<SqliteProcess> {
    await this.recovering
    if (this.disposed) return this.session
    if (this.onSession) return this.session
    const idle = this.readers.find((r) => r.load === 0)
    if (idle) return idle
    if (this.readers.length < MAX_READERS) return this.newReader()
    return this.readers.reduce((a, b) => (b.load < a.load ? b : a))
  }

  private newReader(): SqliteProcess {
    const r = new SqliteProcess(this.file, true, READER_BUSY_TIMEOUT_MS)
    this.readers.push(r)
    return r
  }

  private reapReaders(): void {
    const now = Date.now()
    for (const r of [...this.readers]) {
      if (r.load > 0 || now - r.lastUsedAt < READER_IDLE_MS) continue
      this.readers = this.readers.filter((x) => x !== r)
      void r.close()
    }
  }

  /** a read, wherever it may run now */
  private async read<T>(fn: (c: SqliteConn) => Promise<T>, opts: { key?: string; timeoutMs?: number; sql?: string } = {}): Promise<T> {
    this.checkLostTxn()
    const where = await this.reader()
    const job = async (c: SqliteConn): Promise<T> => {
      try {
        return await fn(c)
      } catch (err) {
        throw await this.explainError(err, c, opts.sql)
      }
    }
    try {
      // a time limit ends the process: never the user's session
      return await where.run(job, { key: opts.key, timeoutMs: where === this.session ? undefined : opts.timeoutMs })
    } catch (err) {
      throw this.toError(err)
    }
  }

  /** something that may write: always the session process */
  private async write<T>(fn: (c: SqliteConn) => Promise<T>, opts: { key?: string; sql?: string } = {}): Promise<T> {
    this.checkLostTxn()
    await this.recovering
    try {
      return await this.session.run(
        async (c) => {
          const before = c.inTxn
          try {
            return await fn(c)
          } catch (err) {
            throw await this.explainError(err, c, opts.sql)
          } finally {
            if (c.inTxn !== before || !c.inTxn) this.txnStartedAt = c.inTxn ? Date.now() : null
          }
        },
        { key: opts.key }
      )
    } catch (err) {
      throw this.toError(err)
    }
  }

  /** a transaction that ended with its process: say so once instead of running on without it */
  private checkLostTxn(): void {
    if (this.session.takeLostTxn()) {
      throw new DatabaseError({
        message: 'The SQLite process ended unexpectedly and your open transaction was rolled back. This statement was not run.',
        code: 'ODG_TXN_LOST'
      })
    }
  }

  private async explainError(err: unknown, c: SqliteConn, sql?: string): Promise<unknown> {
    if (!(err instanceof SqliteError)) return err
    const info = toSqliteError(err, this.busyWith())
    if (sql) info.position = await locateSqliteError(sql, err.message, (s) => c.describe(s))
    return new DatabaseError(info)
  }

  private toError(err: unknown): unknown {
    if (err instanceof DatabaseError) return err
    if (err instanceof SqliteError) return new DatabaseError(toSqliteError(err, this.busyWith()))
    if (!(err instanceof SqliteStopped)) return err
    const lost = 'Your open transaction was rolled back, because stopping SQLite ends its process.'
    switch (err.why) {
      case 'cancelled':
        return new DatabaseError({ message: 'Query cancelled.' + (err.hadTxn ? '\n' + lost : ''), code: 'SQLITE_INTERRUPT', sqlState: '57014' })
      case 'timeout':
        return new DatabaseError({ message: 'The query took too long and was stopped.', code: 'SQLITE_INTERRUPT', sqlState: '57014' })
      case 'not-run':
        return new DatabaseError({ message: 'The open transaction was rolled back before this statement could run in it. It was not run.', code: 'ODG_TXN_LOST' })
      case 'closed':
        return new DatabaseError({ message: 'The connection is closed.' })
      default:
        return new DatabaseError({
          message:
            'The SQLite process ended unexpectedly. The file is safe: an unfinished change is undone when it is opened again.' +
            (err.hadTxn ? ' Your open transaction was rolled back.' : ''),
          code: 'ODG_PROCESS_LOST'
        })
    }
  }

  /** which of the app's own long jobs may be what holds the file */
  private busyWith(importing = this.imports.size > 0): 'export' | 'import' | undefined {
    return importing ? 'import' : this.exporting > 0 ? 'export' : undefined
  }

  private forget(): void {
    this.browseCounts.clear()
    this.metadataCache.clear()
    this.tables.clear()
  }

  // -------------------------------------------------------------------------

  async probe(): Promise<{ ok: boolean; serverVersion?: string; latencyMs?: number; error?: QueryErrorInfo }> {
    const startedAt = Date.now()
    try {
      const s = await stat(this.file).catch(() => null)
      if (!s) {
        throw new DatabaseError({
          message: `There is no file at ${this.file}.`,
          code: 'SQLITE_CANTOPEN',
          hint: 'Check the path, or use "New file…" in the connection form to create an empty database there.'
        })
      }
      if (!s.isFile()) throw new DatabaseError({ message: `${this.file} is not a file.`, code: 'SQLITE_CANTOPEN' })
      await this.write(async () => undefined)
      return { ok: true, serverVersion: `SQLite ${this.session.version}`, latencyMs: Date.now() - startedAt }
    } catch (err) {
      return { ok: false, error: err instanceof DatabaseError ? err.info : { message: String((err as Error).message ?? err) } }
    }
  }

  // -------------------------------------------------------------------------
  // Execution
  // -------------------------------------------------------------------------

  async execute(text: string, opts?: { pageSize?: number; sessionKey?: string }): Promise<ExecuteResult> {
    const pageSize = Math.min(opts?.pageSize ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
    const startedAt = Date.now()
    const key = opts?.sessionKey ?? randomUUID()
    // SQLite runs the first statement of a text and silently drops the rest
    const parts = splitSqlStatements(text, 'sqlite')
    if (parts.length > 1) throw new DatabaseError({ message: 'Only one statement can run at a time here.' })
    const sql = parts[0]?.text ?? text
    const c = classifyStatement(sql, 'sqlite')
    if (this.readOnly && c.isModifying) {
      throw READ_ONLY(`Execution blocked: "${c.kind}" modifies data/schema and this connection is read-only.`)
    }
    if (c.kind === 'SELECT') {
      const page = await this.openResult(key, sql, pageSize)
      return {
        kind: 'SELECT',
        sql,
        durationMs: Date.now() - startedAt,
        sessionId: key,
        columns: page.columns,
        page,
        totalRows: page.totalRows,
        rowsAffected: 0
      }
    }
    return this.write((conn) => this.runInline(conn, sql, startedAt), { key, sql })
  }

  private async openResult(sessionId: string, sql: string, pageSize: number): Promise<QueryPage> {
    const run = (c: SqliteConn): Promise<WorkerRows> => c.query(sql, { rows: pageSize, ahead: AHEAD })
    // these read what the session's last statement did
    const own = /\b(last_insert_rowid|changes|total_changes)\s*\(/i.test(sql)
    const r = own ? await this.write(run, { key: sessionId, sql }) : await this.read(run, { key: sessionId, sql })
    const columns = this.columnsOf(r.columns)
    const buffer = rowsOf(r, columns, 0)
    const rows = buffer.slice(0, pageSize)
    this.results.set(sessionId, {
      sql,
      columns,
      buffer,
      from: 0,
      fetched: rows.length,
      totalRows: r.total,
      lastAccessAt: Date.now()
    })
    this.trimResults()
    return { columns, rows, hasMore: r.more || buffer.length > rows.length, fetched: rows.length, totalRows: r.total }
  }

  /** one statement that isn't a query, on the session process */
  private async runInline(c: SqliteConn, sql: string, startedAt: number): Promise<ExecuteResult> {
    const cls = classifyStatement(sql, 'sqlite')
    const control = transactionControl(sql)
    const inTxn = c.inTxn
    let r: WorkerRows
    try {
      r = await c.query(sql, { rows: INLINE_ROW_CAP, drain: true })
    } catch (err) {
      if (!(err instanceof SqliteError)) throw err
      const e = (await this.explainError(err, c, sql)) as DatabaseError
      const note =
        inTxn && !c.inTxn && control !== 'rollback'
          ? 'SQLite rolled back the whole transaction: the earlier statements in it were undone.'
          : inTxn && c.inTxn && control === 'commit'
            ? 'Your transaction is still open: commit again, or roll back.'
            : undefined
      throw note ? new DatabaseError({ ...e.info, message: `${e.info.message}\n${note}` }) : e
    }
    const warnings: string[] = []
    this.browseCounts.clear()
    if (mapResultKind(cls.kind) !== 'DML') {
      this.metadataCache.clear()
      this.tables.clear()
    }
    const pragma = pragmaInfo(sql)
    if (cls.keyword === 'ATTACH' || cls.keyword === 'DETACH' || pragma?.effect === 'connection' || /\btemp(orary)?\b/i.test(sql)) this.custom = true
    if (inTxn && pragma && pragma.effect !== 'read' && refusedInSqliteTransaction(sql)) {
      warnings.push(`${refusedInSqliteTransaction(sql)}: nothing was changed.`)
    }
    const dml = mapResultKind(cls.kind) === 'DML'
    const what = cls.keyword || 'Statement'
    const res: ExecuteResult = {
      kind: mapResultKind(cls.kind),
      sql,
      durationMs: Date.now() - startedAt,
      // SQLite's own counter keeps its last value after other statements
      rowsAffected: dml ? r.changes : undefined,
      message: `${what} complete`
    }
    if (r.columns.length > 0) {
      const columns = this.columnsOf(r.columns)
      const rows = rowsOf(r, columns, 0)
      res.columns = columns
      res.page = { columns, rows, hasMore: false, fetched: rows.length, totalRows: r.total }
      res.totalRows = r.total
      if ((r.total ?? 0) > rows.length) {
        warnings.push(`Showing the first ${rows.length.toLocaleString()} of ${(r.total ?? 0).toLocaleString()} rows: this statement can't be run again to read the rest.`)
      }
    }
    if (warnings.length) res.warning = warnings.join('\n')
    return res
  }

  // -------------------------------------------------------------------------
  // Scripts as one transaction
  // -------------------------------------------------------------------------

  async executeScriptTransaction(
    statements: string[],
    opts: {
      pageSize?: number
      sessionKey?: string
      blocks?: number[]
      record?: (sql: string, result?: ExecuteResult, error?: QueryErrorInfo) => Promise<void>
    }
  ): Promise<ExecuteResult> {
    const pageSize = Math.min(opts.pageSize ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
    const startedAt = Date.now()
    const blockStarts = new Set(opts.blocks && opts.blocks.length > 1 ? opts.blocks : [])
    const blocks = blockStarts.size
    let writes = false
    statements.forEach((sql, i) => {
      const c = classifyStatement(sql, 'sqlite')
      if (c.isModifying) writes = true
      if (this.readOnly && c.isModifying) {
        throw new DatabaseError({
          message: `Statement ${i + 1} blocked: "${c.kind}" modifies data/schema and this connection is read-only.`,
          sqlState: '25006',
          statementIndex: i
        })
      }
      const refused = refusedInSqliteTransaction(sql)
      if (refused) {
        throw new DatabaseError({
          message: `Statement ${i + 1}: ${refused}. Turn off "One transaction" or run it on its own. Nothing was run.`,
          code: 'ODG_NOT_IN_TRANSACTION',
          statementIndex: i
        })
      }
    })

    let scope: ScriptTransactionOutcome['scope'] = 'own'
    let current = 0
    const outcome = (state: ScriptTransactionOutcome['state'], blocksDone?: number): ScriptTransactionOutcome =>
      blocks ? { scope, state, blocks, blocksDone } : { scope, state }
    try {
      return await this.write(
        async (c) => {
          scope = c.inTxn ? 'savepoint' : 'own'
          const own = scope === 'own'
          // IMMEDIATE: a script that writes waits for the file now, not halfway
          await c.query(own ? (writes ? 'BEGIN IMMEDIATE' : 'BEGIN') : 'SAVEPOINT odg_script')
          const undo = async (): Promise<void> => {
            if (!c.inTxn) return
            if (own) await c.query('ROLLBACK')
            else {
              await c.query('ROLLBACK TO odg_script')
              await c.query('RELEASE odg_script')
            }
          }
          let last: ExecuteResult | undefined
          let lastRows: ExecuteResult | undefined
          let block = -1
          try {
            for (current = 0; current < statements.length; current++) {
              if (blockStarts.has(current)) {
                if (block >= 0) await c.query('RELEASE odg_block')
                await c.query('SAVEPOINT odg_block')
                block++
              }
              const sql = statements[current]
              const res = await this.runInScript(c, sql, pageSize)
              last = res
              if (res.page) lastRows = { ...res, resultStatementIndex: current }
              await opts.record?.(sql, res)
            }
          } catch (err) {
            // the process was stopped: everything is undone with it
            if (err instanceof SqliteStopped) throw err
            const info = { ...((await this.explainError(err, c, statements[current])) as DatabaseError).info }
            await opts.record?.(statements[current] ?? '', undefined, info)
            const failure = (transaction: ScriptTransactionOutcome): DatabaseError =>
              new DatabaseError({ ...info, message: `Statement ${current + 1} failed: ${info.message}`, statementIndex: current, transaction })
            // a failed block is undone alone; the ones before it stay for the user to decide
            if (block > 0 && c.inTxn) {
              await c.query('ROLLBACK TO odg_block')
              await c.query('RELEASE odg_block')
              if (!own) await c.query('RELEASE odg_script')
              throw failure(outcome('partial', block))
            }
            await undo()
            throw failure(outcome('rolled-back', blocks ? block : undefined))
          }
          try {
            // deferred foreign keys and a locked file only show up here
            await c.query(own ? 'COMMIT' : 'RELEASE odg_script')
          } catch (err) {
            if (err instanceof SqliteStopped) throw err
            const info = ((await this.explainError(err, c)) as DatabaseError).info
            await opts.record?.(own ? 'COMMIT' : 'RELEASE odg_script', undefined, info)
            await undo()
            throw new DatabaseError({ ...info, message: `Commit failed: ${info.message}`, transaction: outcome('rolled-back') })
          }
          const result = lastRows ?? last ?? { kind: 'UTILITY' as const, sql: '', durationMs: 0 }
          return { ...result, durationMs: Date.now() - startedAt, transaction: outcome('committed', blocks || undefined) }
        },
        { key: opts.sessionKey }
      )
    } catch (err) {
      if (err instanceof DatabaseError && err.info.code === 'SQLITE_INTERRUPT') {
        await opts.record?.(statements[current] ?? '', undefined, err.info)
        throw new DatabaseError({
          ...err.info,
          message: scope === 'own' ? 'Query cancelled.' : err.info.message,
          statementIndex: current,
          transaction: scope === 'own' ? outcome('rolled-back') : undefined
        })
      }
      throw err
    } finally {
      this.forget()
    }
  }

  private async runInScript(c: SqliteConn, sql: string, pageSize: number): Promise<ExecuteResult> {
    const startedAt = Date.now()
    if (classifyStatement(sql, 'sqlite').kind !== 'SELECT') return this.runInline(c, sql, startedAt)
    const r = await c.query(sql, { rows: pageSize })
    const columns = this.columnsOf(r.columns)
    const rows = rowsOf(r, columns, 0)
    return {
      kind: 'SELECT',
      sql,
      durationMs: Date.now() - startedAt,
      columns,
      page: { columns, rows, hasMore: false, fetched: rows.length, totalRows: r.total },
      totalRows: r.total,
      rowsAffected: 0
    }
  }

  // -------------------------------------------------------------------------
  // Results
  // -------------------------------------------------------------------------

  /** tables behind result columns get a number, so foreign keys can link them */
  private columnsOf(cols: WorkerColumn[]): QueryColumn[] {
    const names = uniqueNames(cols.map((c) => c.name))
    return cols.map((c, i) => {
      const out: QueryColumn = {
        name: names[i],
        dataType: c.type,
        nullable: true,
        // no PostgreSQL type: values are edited as text and SQLite converts them
        typeOid: 0
      }
      if (c.table && c.column && c.database) {
        let id = this.tableIds.findIndex((t) => t.schema === c.database && t.table === c.table)
        if (id < 0) id = this.tableIds.push({ schema: c.database, table: c.table, columns: [] }) - 1
        const known = this.tableIds[id].columns
        let at = known.indexOf(c.column)
        if (at < 0) at = known.push(c.column) - 1
        out.tableOid = id + 1
        out.columnAttnum = at + 1
      }
      return out
    })
  }

  private trimResults(): void {
    const byAge = [...this.results.entries()].sort((a, b) => b[1].lastAccessAt - a[1].lastAccessAt)
    // older results keep their SQL: a page or an export runs it again
    for (const [, r] of byAge.slice(MAX_BUFFERS)) r.buffer = []
    for (const [id] of byAge.slice(300)) this.results.delete(id)
  }

  async fetchPage(sessionId: string, pageSize?: number, pageNumber?: number): Promise<QueryPage> {
    const n = Math.min(pageSize ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
    const r = this.results.get(sessionId)
    if (!r) {
      throw new DatabaseError({ message: 'Result set expired — run the query again to continue browsing.', code: 'EFORGE_SESSION_GONE' })
    }
    r.lastAccessAt = Date.now()
    const offset = pageNumber !== undefined ? (pageNumber - 1) * n : r.fetched
    const inBuffer = (): boolean =>
      offset >= r.from && (offset + n <= r.from + r.buffer.length || (r.totalRows !== undefined && r.from + r.buffer.length >= r.totalRows))
    if (!inBuffer()) {
      const got = await this.read((c) => c.query(r.sql, { skip: offset, rows: n, ahead: AHEAD }), { key: sessionId, sql: r.sql })
      r.buffer = rowsOf(got, r.columns, offset)
      r.from = offset
      if (got.total !== undefined) r.totalRows = got.total
      this.trimResults()
    }
    const rows = r.buffer.slice(offset - r.from, offset - r.from + n)
    const end = offset + rows.length
    if (pageNumber === undefined) r.fetched = end
    return {
      columns: r.columns,
      rows,
      hasMore: r.totalRows !== undefined ? end < r.totalRows : true,
      fetched: pageNumber === undefined ? r.fetched : rows.length,
      totalRows: r.totalRows
    }
  }

  async totalRows(sessionId: string): Promise<number | undefined> {
    const r = this.results.get(sessionId)
    if (!r || r.totalRows !== undefined) return r?.totalRows
    const running = this.counts.get(sessionId)
    if (running) return running
    // counting can't be stopped without the session's transaction and settings
    if (this.onSession) return undefined
    const job = this.read((c) => countOf(c, `SELECT count(*) FROM (${r.sql}\n)`), {
      key: `count:${sessionId}`,
      timeoutMs: QUERY_COUNT_TIMEOUT_MS
    })
      .then((total) => {
        if (r.totalRows === undefined) r.totalRows = total
        return r.totalRows
      })
      .catch(() => undefined)
      .finally(() => this.counts.delete(sessionId))
    this.counts.set(sessionId, job)
    return job
  }

  async closeSession(sessionId: string): Promise<void> {
    this.results.delete(sessionId)
    if (this.counts.has(sessionId)) for (const p of this.readers) p.stop(`count:${sessionId}`)
  }

  async cancel(sessionId: string): Promise<CancelResult> {
    for (const p of [this.session, ...this.readers]) {
      const hadTxn = p.inTxn
      const hadCustom = p === this.session && this.custom
      const res = p.stop(sessionId)
      if (res === 'none') continue
      if (res === 'unsafe') {
        return {
          canceled: false,
          message: 'Not stopped: with journal_mode OFF or MEMORY, stopping in the middle of a statement could damage the file. It runs to its end.'
        }
      }
      if (res === 'removed') return { canceled: true, message: 'The query was waiting and will not run.' }
      const gone = [
        ...(hadTxn ? ['Your open transaction was rolled back.'] : []),
        ...(hadCustom ? ['Attached databases, temporary tables and PRAGMA settings of this connection are gone.'] : [])
      ]
      return { canceled: true, message: ['Query stopped.', ...gone].join(' ') }
    }
    return { canceled: false, message: 'No running query for this session.' }
  }

  // -------------------------------------------------------------------------
  // Transactions
  // -------------------------------------------------------------------------

  async txnStatus(): Promise<TransactionStatus> {
    return { connectionId: this.connectionId, state: this.session.inTxn && !this.readingTables ? 'open' : 'none', startedAt: this.txnStartedAt ?? undefined }
  }

  async begin(): Promise<void> {
    await this.write(async (c) => {
      if (c.inTxn) throw new DatabaseError({ message: 'A transaction is already open.' })
      await c.query('BEGIN')
    })
  }

  commit(): Promise<void> {
    return this.endTxn('COMMIT')
  }

  rollback(): Promise<void> {
    return this.endTxn('ROLLBACK')
  }

  private async endTxn(sql: 'COMMIT' | 'ROLLBACK'): Promise<void> {
    await this.write(async (c) => {
      if (!c.inTxn) throw new DatabaseError({ message: 'No transaction is open.' })
      await this.runInline(c, sql, Date.now())
    })
    this.forget()
  }

  // -------------------------------------------------------------------------
  // Table browse
  // -------------------------------------------------------------------------

  private async table(c: SqliteConn, schema: string, table: string): Promise<SqliteTableInfo> {
    const id = JSON.stringify([schema, table])
    const hit = this.tables.get(id)
    if (hit && Date.now() - hit.at < METADATA_TTL_MS) return hit.info
    const info = await sqliteTable(c, schema, table)
    if (this.tables.size > 200) this.tables.clear()
    this.tables.set(id, { info, at: Date.now() })
    return info
  }

  async browse(
    target: BrowseTarget,
    pageSize?: number,
    pageNumber?: number,
    filters?: FilterCondition[],
    options?: BrowseOptions
  ): Promise<ExecuteResult> {
    const size = Math.min(pageSize ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
    const page = Math.max(1, pageNumber ?? 1)
    const offset = (page - 1) * size
    const { schema, table } = target
    const startedAt = Date.now()
    const baseSql = buildBrowseSql(schema, table, filters, 'sqlite')
    const where = buildWhereClause(filters, 'sqlite')
    const from = `FROM ${qualifiedName('sqlite', schema, table)}`
    const filtered = (filters ?? []).some((f) => f.enabled)
    const toEnd = Boolean(options?.toEnd && page > 1)
    const count = (): Promise<{ total?: number; estimated: boolean }> => this.browseRowCount(schema, table, baseSql, filtered, page > 1)
    const endCount = toEnd ? await count() : undefined

    const loadPage = (): Promise<{ res: WorkerRows; sql: string; allSql: string; paging: BrowsePaging; foreignKeys: ForeignKeyRef[] }> =>
      this.read(async (c) => {
        const info = await this.table(c, schema, table)
        const known = new Map(info.columns.map((x) => [x.name, x]))
        const showRowid = shownRowid(info)
        let sort = options?.sort ?? null
        if (sort && !known.has(sort.column) && sort.column !== showRowid) sort = null
        const key = orderKey(info)
        const terms = orderTerms(key, sort, sort ? (known.get(sort.column)?.nullable ?? false) : true)
        const bounds = options?.bounds && saneBounds(options.bounds, terms.length)
        const plan: PagePlan | { how: 'end' } = !key.length
          ? page > 1
            ? { how: 'offset', offset }
            : { how: 'start' }
          : toEnd
            ? { how: 'end' }
            : planPage(page, size, bounds)
        let order = terms
        let limit = size
        let skip = 0
        const conds: string[] = where ? [`(${where})`] : []
        if (plan.how === 'after') {
          conds.push(afterPredicate(terms, plan.values, 1, 'sqlite').sql)
          skip = plan.offset
        } else if (plan.how === 'before') {
          order = reversed(terms)
          conds.push(afterPredicate(order, plan.values, 1, 'sqlite').sql)
        } else if (plan.how === 'end') {
          order = reversed(terms)
          if (endCount?.total !== undefined && !endCount.estimated) limit = Math.max(1, Math.min(size, endCount.total - offset))
        } else if (plan.how === 'offset') {
          skip = plan.offset
        }
        const list = shownColumns(info)
        const values = key.length ? `, ${orderValueColumns(terms, ORDER_VALUE_PREFIX, 'sqlite')}` : ''
        const orderSql = (t: typeof terms): string => (t.length ? `\nORDER BY ${orderByClause(t, 'sqlite')}` : '')
        const res = await c.query(
          `SELECT ${list}${values} ${from}${conds.length ? `\nWHERE ${conds.join(' AND ')}` : ''}${orderSql(order)}\nLIMIT ${limit}${skip ? ` OFFSET ${skip}` : ''}`,
          { rows: size }
        )
        if (plan.how === 'before' || plan.how === 'end') res.rows.reverse()
        const paging: BrowsePaging = { key, sort: sort ?? undefined, how: plan.how }
        if (key.length) {
          const at = res.columns.length - terms.length
          const valuesOf = (row: SqliteValue[]): OrderValues => row.slice(at).map((v) => (v === 'NULL' || v === null ? null : String(v)))
          if (res.rows.length) {
            paging.first = valuesOf(res.rows[0])
            paging.last = valuesOf(res.rows[res.rows.length - 1])
          }
          res.columns = res.columns.slice(0, at)
          res.rows = res.rows.map((row) => row.slice(0, at))
        }
        const foreignKeys = info.kind === 'table' ? await sqliteForeignKeys(c, schema, table).catch(() => []) : []
        const allSql = `SELECT ${list} ${from}${where ? `\nWHERE ${where}` : ''}${orderSql(terms)}`
        const sql = `${allSql}\nLIMIT ${size} OFFSET ${offset}`
        return { res, sql, allSql, paging, foreignKeys }
      })

    const [{ res, sql, allSql, paging, foreignKeys }, counted] = await Promise.all([loadPage(), endCount ?? count()])
    const columns = this.columnsOf(res.columns)
    const rows = rowsOf(res, columns, offset)
    const totalRows = counted.total
    const hasMore = totalRows !== undefined && !counted.estimated ? offset + rows.length < totalRows : rows.length === size
    const sessionId = randomUUID()
    // kept so the page, or the whole table, can be exported
    this.results.set(sessionId, { sql, allSql, columns, buffer: [], from: 0, fetched: rows.length, lastAccessAt: Date.now() })
    this.trimResults()
    return {
      kind: 'SELECT',
      sql,
      durationMs: Date.now() - startedAt,
      sessionId,
      columns,
      page: { columns, rows, hasMore, fetched: rows.length, totalRows, totalRowsEstimated: counted.estimated || undefined },
      totalRows,
      totalRowsEstimated: counted.estimated || undefined,
      rowsAffected: 0,
      foreignKeys: foreignKeys.map(({ name, columns: c, refSchema, refTable, refColumns }) => ({ name, columns: c, refSchema, refTable, refColumns })),
      paging
    }
  }

  private async browseRowCount(
    schema: string,
    table: string,
    baseSql: string,
    filtered: boolean,
    reuse: boolean
  ): Promise<{ total?: number; estimated: boolean }> {
    const cached = this.browseCounts.get(baseSql)
    if (reuse && cached && Date.now() - cached.at < BROWSE_COUNT_TTL_MS) return { total: cached.total, estimated: cached.estimated }
    let result: { total?: number; estimated: boolean } = { estimated: false }
    try {
      await this.recovering
      const bounded = this.onSession
      const total = await this.read(
        (c) =>
          countOf(c, bounded ? `SELECT count(*) FROM (${baseSql}\nLIMIT ${TXN_COUNT_LIMIT + 1})` : `SELECT count(*) FROM (${baseSql}\n)`),
        { timeoutMs: BROWSE_COUNT_TIMEOUT_MS }
      )
      if (total !== undefined && (!bounded || total <= TXN_COUNT_LIMIT)) result = { total, estimated: false }
      else throw new Error('too many to count')
    } catch {
      if (!filtered) {
        const total = await this.read((c) => sqliteEstimateRows(c, schema, table)).catch(() => undefined)
        result = { total, estimated: total !== undefined }
      }
    }
    if (this.browseCounts.size > 200) this.browseCounts.clear()
    this.browseCounts.set(baseSql, { ...result, at: Date.now() })
    return result
  }

  // -------------------------------------------------------------------------
  // Export
  // -------------------------------------------------------------------------

  async exportResult(req: ExportRequest, hooks: ExportHooks = {}): Promise<ExportResult> {
    const r = this.results.get(req.sessionId)
    const sql = req.scope === 'all' ? r?.allSql : r?.sql
    if (!r || !sql) {
      throw new DatabaseError({ message: 'Result set expired — run the query again before exporting.', code: 'EFORGE_SESSION_GONE' })
    }
    // the full result, read from the start: by a process of its own, so nothing
    // else waits for it; in the user's transaction by the process that has it
    await this.recovering
    const own = this.onSession || this.disposed ? null : new SqliteProcess(this.file, true, READER_BUSY_TIMEOUT_MS)
    const key = `export:${randomUUID()}`
    const stop = (): void => {
      if (own) own.stop(key)
      // never by ending the process: the user's transaction lives in it
      else this.session.remove(key)
    }
    hooks.signal?.addEventListener('abort', stop, { once: true })
    if (own) this.helpers.add(own)
    this.exporting++
    try {
      return await (own ?? this.session).run(
        async (c) => {
          if (hooks.signal?.aborted) throw exportStopped()
          const inTransaction = c.inTxn
          const columns = this.columnsOf(await c.ask<WorkerColumn[]>({ op: 'cursor-open', sql }))
          try {
            const res = await streamExport(
              {
                columns,
                fetchNextPage: async (max) => {
                  const got = await c.ask<{ rows: SqliteValue[][]; more: boolean }>({ op: 'cursor-next', rows: max })
                  return { rows: got.rows.map((row) => rowObject(row, columns)), hasMore: got.more }
                }
              },
              req,
              hooks
            )
            return inTransaction ? { ...res, inTransaction } : res
          } finally {
            await c.ask({ op: 'cursor-close' }).catch(() => undefined)
          }
        },
        { key }
      )
    } catch (err) {
      const lostTxn = err instanceof SqliteStopped && err.hadTxn
      throw hooks.signal?.aborted && !lostTxn ? exportStopped() : this.toError(err)
    } finally {
      hooks.signal?.removeEventListener('abort', stop)
      this.exporting--
      if (own) this.helpers.delete(own)
      await own?.close()
    }
  }

  /**
   * Several tables in one read transaction: by a process of its own, or by the
   * session when only that one knows the attached files.
   */
  async readTables(req: TableReadRequest, use: (reader: TableReader) => Promise<void>): Promise<void> {
    const { schema, signal } = req
    await this.recovering
    if (this.disposed) throw new DatabaseError({ message: 'The connection is closed.' })
    if (this.session.inTxn && !this.readingTables) throw refusedInOpenTransaction()
    const own = this.custom ? null : new SqliteProcess(this.file, true, READER_BUSY_TIMEOUT_MS)
    const key = `export:${randomUUID()}`
    const stop = (): void => {
      if (own) own.stop(key)
      // never by ending the process: attached files and temporary tables live in it
      else this.session.remove(key)
    }
    signal?.addEventListener('abort', stop, { once: true })
    if (own) this.helpers.add(own)
    this.exporting++
    try {
      await (own ?? this.session).run(
        async (c) => {
          if (signal?.aborted) throw exportStopped()
          if (c.inTxn) throw refusedInOpenTransaction()
          if (!own) this.readingTables = true
          let broken = false
          const driver = this
          try {
            await c.query('BEGIN')
            // BEGIN alone takes no snapshot: the first read does
            await c.query(`SELECT count(*) FROM ${quoteIdentIn('sqlite', schema)}.sqlite_schema`)
            await use({
              loose: [],
              get broken() {
                return broken || driver.disposed
              },
              read: async (table, consume) => {
                try {
                  const info = await sqliteTable(c, schema, table)
                  const terms = orderTerms(orderKey(info), null, true)
                  const sql =
                    `SELECT ${shownColumns(info)} FROM ${qualifiedName('sqlite', schema, table)}` +
                    (terms.length ? `\nORDER BY ${orderByClause(terms, 'sqlite')}` : '')
                  const columns = this.columnsOf(await c.ask<WorkerColumn[]>({ op: 'cursor-open', sql }))
                  return await consume({
                    columns,
                    fetchNextPage: async (max) => {
                      const got = await c.ask<{ rows: SqliteValue[][]; more: boolean }>({ op: 'cursor-next', rows: max })
                      return { rows: got.rows.map((row) => rowObject(row, columns)), hasMore: got.more }
                    }
                  })
                } catch (err) {
                  if (err instanceof SqliteStopped) broken = true
                  throw this.toError(err)
                } finally {
                  await c.ask({ op: 'cursor-close' }).catch(() => undefined)
                }
              }
            })
          } finally {
            await c.query('ROLLBACK').catch(() => undefined)
            if (!own) this.readingTables = false
          }
        },
        { key }
      )
    } catch (err) {
      throw signal?.aborted ? exportStopped() : this.toError(err)
    } finally {
      signal?.removeEventListener('abort', stop)
      this.exporting--
      if (own) this.helpers.delete(own)
      await own?.close()
    }
  }

  // -------------------------------------------------------------------------
  // Query plans
  // -------------------------------------------------------------------------

  /** which tables and indexes a statement would use; the statement itself does not run */
  async explain(sql: string, analyze: boolean): Promise<ExplainResult> {
    if (analyze) throw NOT_AVAILABLE('Explain Analyze')
    // some PRAGMAs take effect while they are prepared, even under EXPLAIN
    if (!['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(classifyStatement(sql, 'sqlite').kind)) {
      throw new DatabaseError({ message: 'Only SELECT, INSERT, UPDATE and DELETE statements have a query plan.' })
    }
    const startedAt = Date.now()
    const r = await this.read((c) => c.query(`EXPLAIN QUERY PLAN ${sql}`), { sql })
    if (r.rows.length === 0) {
      throw new DatabaseError({ message: 'SQLite has no plan for this statement: it reads no table.' })
    }
    const steps = r.rows.map(([id, parent, , detail]) => ({ id: Number(id), parent: Number(parent), detail: String(detail) }))
    return { rows: sqlitePlanLines(steps), analyzed: false, durationMs: Date.now() - startedAt }
  }

  // -------------------------------------------------------------------------
  // Import
  // -------------------------------------------------------------------------

  async importFile(
    importId: string,
    input: CopyFileInput,
    mode: 'append' | 'replace',
    onProgress: (rows: number, bytesRead: number, merging?: number) => void
  ): Promise<ImportResult> {
    if (this.readOnly) throw READ_ONLY('This connection is read-only — importing data is not allowed.')
    const createSql = createSqlFor('sqlite', input)
    const startedAt = Date.now()
    this.checkLostTxn()
    await this.recovering
    if (this.disposed) throw new DatabaseError({ message: 'The connection is closed.' })
    // a process of its own keeps other tabs working; the user's transaction is only in the session's
    const own = this.onSession ? null : new SqliteProcess(this.file, false, BUSY_TIMEOUT_MS)
    const job: ImportJob = { cancelled: false, finishing: false, own }
    this.imports.set(importId, job)
    if (own) this.helpers.add(own)
    const cancelled = (): DatabaseError => importCancelled(input)
    const check = (): void => {
      if (job.cancelled) throw cancelled()
    }
    const busy = (): 'export' | 'import' | undefined => this.busyWith(this.imports.size > 1)
    const q = (name: string): string => quoteIdentIn('sqlite', name)

    const work = async (c: SqliteConn): Promise<ImportResult> => {
      check()
      if (!createSql) return fill(c, c.inTxn, false)
      const inUserTxn = c.inTxn
      await c.query(inUserTxn ? 'SAVEPOINT odg_import' : 'BEGIN IMMEDIATE')
      try {
        await c.query(createSql)
      } catch (err) {
        if (c.inTxn) await c.query(inUserTxn ? 'ROLLBACK TO odg_import' : 'ROLLBACK')
        if (c.inTxn && inUserTxn) await c.query('RELEASE odg_import')
        if (err instanceof SqliteError && /already (?:exists|another table or index)|there is already/i.test(err.message)) throw nameTaken(input, toSqliteError(err))
        throw err
      }
      return fill(c, inUserTxn, true)
    }

    const fill = async (c: SqliteConn, inUserTxn: boolean, begun: boolean): Promise<ImportResult> => {
      const prepare = async (): Promise<{ info: SqliteTableInfo; key?: ImportKey }> => {
        const info = await sqliteTable(c, input.schema, input.table)
        if (info.columns.length === 0) throw new DatabaseError({ message: `Table ${input.schema}.${input.table} was not found.` })
        if (info.kind !== 'table') throw new DatabaseError({ message: `${input.table} is a view: import into a table.` })
        const targets = input.mapping.filter((x): x is string => x !== null)
        if (new Set(targets).size !== targets.length) {
          throw new DatabaseError({ message: 'Each table column can be filled from one file column only.' })
        }
        for (const name of targets) {
          const col = info.columns.find((x) => x.name === name)
          if (!col) throw new DatabaseError({ message: `Column "${name}" does not exist in ${input.schema}.${input.table}.` })
          if (col.generated) throw new DatabaseError({ message: `Column "${name}" is generated and cannot be imported into.` })
        }
        return { info, key: input.match && checkMatch(input, mode, await sqliteImportKeys(c, input.schema, input.table)) }
      }
      // before BEGIN there is nothing to undo; a table made for this has to go
      const early = begun ? null : await prepare()
      if (own) await c.query(`PRAGMA cache_size = ${IMPORT_CACHE}`)
      if (!begun) await c.query(inUserTxn ? 'SAVEPOINT odg_import' : 'BEGIN IMMEDIATE')
      try {
        const { info, key } = early ?? (await prepare())
        let deletedRows: number | undefined
        if (mode === 'replace') {
          try {
            deletedRows = (await c.query(`DELETE FROM ${q(input.schema)}.${q(input.table)}`, { drain: true })).changes
          } catch (err) {
            if (!(err instanceof SqliteError) || err.errcode !== FOREIGN_KEY) throw err
            throw new DatabaseError({
              ...toSqliteError(err),
              message: `The rows in ${input.table} can't be deleted: rows of other tables refer to them.`
            })
          }
        }
        const staging = key && stagingFor('temp.odg_import_rows', info.columns.map((x) => x.name))
        const columns = mappedColumns(input)
        if (staging) {
          // the affinity converts a value as the target would; ANY keeps it in a STRICT table
          const type = (name: string): string => {
            const declared = info.columns.find((x) => x.name === name)?.dataType ?? ''
            return /^any$/i.test(declared) ? '' : STAGED_TYPE[sqliteAffinity(declared)]
          }
          await c.query(
            `CREATE TABLE ${staging.ref} (${q(staging.line)} INTEGER PRIMARY KEY, ${q(staging.mask)} TEXT, ${columns.map((n) => `${q(n)} ${type(n)}`).join(', ')})`
          )
        }
        let read = 0
        let bytes = 0
        const { rows, warnings } = await importIntoSqlite(
          input,
          info.columns,
          {
            insert: (sql, batch) => c.ask({ op: 'insert', sql, rows: batch, ms: IMPORT_SLICE_MS }),
            check,
            onProgress: (r, b) => {
              read = r
              bytes = b
              onProgress(r, b)
            }
          },
          staging
        )
        let merged: ImportMerged | undefined
        if (key && staging) {
          onProgress(read, bytes, 0)
          const unit = input.format === 'json' ? 'Row' : 'Line'
          const read1 = async (sql: string, max = 1): Promise<unknown[][]> => {
            check()
            return (await c.query(sql, { rows: max })).rows
          }
          merged = await mergeStaged(
            {
              dialect: 'sqlite', target: `${q(input.schema)}.${q(input.table)}`, staging, columns, key, match: input.match!,
              json: input.format !== 'csv', unit
            },
            {
              exec: async (sql) => {
                check()
                return (await c.query(sql)).changes
              },
              rows: (sql) => read1(sql),
              // constraint, type mismatch, too big; RAISE(ROLLBACK) in a trigger ends the transaction
              canNarrow: (err) => err instanceof SqliteError && [1, 18, 19, 20].includes((err.errcode ?? 0) & 0xff) && c.inTxn && !job.cancelled,
              at: async (err, line) => {
                const row = (await read1(`SELECT ${columns.map(q).join(', ')} FROM ${staging.ref} WHERE ${q(staging.line)} = ${line}`))[0] ?? []
                return new SqliteRowError(err as SqliteError, `${unit} ${line}`, new Map(columns.map((n, i) => [n, row[i]])))
              },
              onProgress: (percent) => onProgress(read, bytes, percent)
            }
          )
          await c.query(`DROP TABLE ${staging.ref}`)
        }
        for (let n = 1; ; n++) {
          check()
          job.finishing = true
          try {
            await c.query(inUserTxn ? 'RELEASE odg_import' : 'COMMIT')
            break
          } catch (err) {
            job.finishing = false
            // someone still reads the file: a long import is worth waiting for
            if (err instanceof SqliteError && ((err.errcode ?? 0) & 0xff) === 5 && c.inTxn && n < IMPORT_COMMIT_TRIES) continue
            throw err
          }
        }
        return { rows, durationMs: Date.now() - startedAt, deletedRows, ...(merged ? { merged } : {}), sequencesAdjusted: [], inTransaction: inUserTxn, ...(warnings.length ? { warnings } : {}) }
      } catch (err) {
        if (err instanceof SqliteStopped) throw err
        const stillOpen = c.inTxn
        const e = await this.importError(err, c, input, busy()).catch((x: unknown) => x)
        if (stillOpen && inUserTxn) {
          await c.query('ROLLBACK TO odg_import')
          await c.query('RELEASE odg_import')
        } else if (stillOpen) {
          await c.query('ROLLBACK')
        } else if (inUserTxn && e instanceof DatabaseError) {
          throw new DatabaseError({
            ...e.info,
            message: `${e.info.message}\nSQLite rolled back the whole transaction: the earlier statements in it were undone.`,
            code: 'ODG_TXN_LOST'
          })
        }
        throw e
      }
    }

    try {
      const key = importKey(importId)
      return own ? await own.run(work, { key }) : await this.write(work, { key })
    } catch (err) {
      if (err instanceof SqliteStopped && own && !this.disposed) {
        // it ended while writing: the session, which may write, puts the file right before others read it
        this.recovering = this.session.run((c) => c.query('SELECT count(*) FROM sqlite_schema'), { first: true }).catch(() => undefined)
      }
      // stopped, but never hide that the user's transaction went with it
      const lostTxn = err instanceof SqliteStopped ? err.hadTxn && !own : err instanceof DatabaseError && LOST_TXN.has(err.info.code ?? '')
      if (job.cancelled && !lostTxn) throw cancelled()
      if (err instanceof SqliteError) throw new DatabaseError(toSqliteError(err, busy()))
      throw this.toError(err)
    } finally {
      this.imports.delete(importId)
      this.browseCounts.clear()
      if (createSql) this.forget()
      if (own) this.helpers.delete(own)
      await own?.close()
    }
  }

  /** what went wrong, with the line of the file and, for a missing parent row, which one */
  private async importError(err: unknown, c: SqliteConn, input: CopyFileInput, busyWith?: 'export' | 'import'): Promise<unknown> {
    if (err instanceof ImportParseError) return new DatabaseError({ message: err.message, code: 'ODG_IMPORT_PARSE' })
    if (err instanceof SqliteError) return new DatabaseError(toSqliteError(err, busyWith))
    if (!(err instanceof SqliteRowError)) return err
    const info = toSqliteError(err.error, busyWith)
    const code = err.error.errcode ?? 0
    // a locked file or a full disk has nothing to do with the row
    if (![18, 19, 20].includes(code & 0xff)) return new DatabaseError(info)
    let message = info.message
    if (code === 20) message = 'The value for the INTEGER PRIMARY KEY is not a whole number.'
    if (code === FOREIGN_KEY && c.inTxn) {
      for (const fk of await sqliteForeignKeys(c, input.schema, input.table).catch(() => [])) {
        const values = fk.columns.map((name) => err.values.get(name))
        if (values.some((v) => v === null || v === undefined)) continue
        const at = fk.refColumns.map((name) => `${quoteIdentIn('sqlite', name)} = ?`).join(' AND ')
        const found = await c
          .query(`SELECT 1 FROM ${qualifiedName('sqlite', input.schema, fk.refTable)} WHERE ${at}`, { params: values, rows: 1 })
          .catch(() => null)
        if (found?.rows.length === 0) {
          const pairs = fk.refColumns.map((name, i) => `${name} = ${String(values[i]).slice(0, 80)}`).join(', ')
          message = `${fk.columns.join(', ')} refers to a row that ${fk.refTable} doesn't have (${pairs}).`
          break
        }
      }
    }
    return new DatabaseError({ ...info, message: `${err.where}: ${message}` })
  }

  async importKeys(schema: string, table: string): Promise<ImportKey[]> {
    return this.read((c) => sqliteImportKeys(c, schema, table))
  }

  /** stops a running import between two rounds of inserts, or takes a waiting one out */
  async cancelImport(importId: string): Promise<void> {
    const job = this.imports.get(importId)
    if (!job || job.cancelled) return
    job.cancelled = true
    const key = importKey(importId)
    if (!job.own) {
      // never by ending the process: the user's transaction lives in it
      this.session.remove(key)
      return
    }
    setTimeout(() => {
      if (this.imports.get(importId) === job && !job.finishing) job.own?.stop(key)
    }, IMPORT_STOP_GRACE_MS).unref()
  }

  // -------------------------------------------------------------------------
  // Editing
  // -------------------------------------------------------------------------

  async planForSelect(sql: string, resultColumnNames: string[]): Promise<SafeEditPlan> {
    const isSelect = classifyStatement(sql, 'sqlite').kind === 'SELECT'
    try {
      return await this.read(async (c) => {
        const described = isSelect ? await c.describe(sql).catch(() => []) : []
        const names = uniqueNames(described.map((d) => d.name))
        const source = new Map(described.map((d, i) => [names[i], d]))
        let info: SqliteTableInfo | undefined
        let table = ''
        const plan = await planSafeEdit({
          sql,
          dialect: 'sqlite',
          isSelectish: isSelect,
          resultColumns: resultColumnNames
            // an alias or expression that only looks like a column of the table is not one
            .map((name) => {
              const d = source.get(name)
              return { name: d && d.column !== name ? `${name}\u0000` : name, dataType: d?.type ?? '', nullable: true }
            }),
          lookup: async (schema, name) => {
            const found = schema ?? described.find((d) => d.database)?.database ?? 'main'
            info = await this.table(c, found, name)
            if (info.columns.length === 0) return null
            table = name
            const pk = info.kind === 'table' ? info.pk : []
            const columns = info.columns.map((x) => ({
              name: x.name,
              dataType: x.dataType,
              pk: pk.includes(x.name),
              nullable: x.nullable,
              hasDefault: x.defaultValue !== null || x.identity === 'd',
              // binary values show as text the grid can't write back
              generatedAlways: x.generated === true || /blob/i.test(x.dataType)
            }))
            if (info.kind === 'table' && pk.length === 0 && info.rowidName) {
              columns.unshift({ name: info.rowidName, dataType: 'INTEGER', pk: true, nullable: false, hasDefault: true, generatedAlways: true })
            }
            return { schema: found, columns }
          }
        })
        for (const col of plan.columns) {
          if (!col.key.endsWith('\u0000')) continue
          col.key = col.key.slice(0, -1)
          col.column = col.key
        }
        // a joined table's column of the same name belongs to that table
        for (const col of plan.columns) {
          const from = source.get(col.key)?.table
          if (from && from.toLowerCase() !== table.toLowerCase()) {
            if (plan.pkColumns.includes(col.column)) return { editable: false, pkColumns: [], columns: [], reason: 'The result mixes several tables.' }
            Object.assign(col, { fromTable: false, editable: false, insertable: false })
          }
        }
        if (!plan.editable && plan.reason?.includes('missing primary-key') && info?.pk.length === 0) {
          plan.reason = `"${table}" has no primary key. Select its ${info.rowidName} too to edit these rows, or open the table in a tab.`
        }
        return plan
      })
    } catch {
      return { editable: false, pkColumns: [], columns: [], reason: 'Could not read the table behind this result.' }
    }
  }

  async saveEdits(plan: SafeEditPlan, changes: RowChanges): Promise<SaveEditsResult> {
    if (this.readOnly) throw READ_ONLY('This connection is read-only — data changes are not allowed.')
    if (!plan.editable || !plan.schema || !plan.table) {
      throw new DatabaseError({ message: 'Result is not safely editable: ' + (plan.reason ?? 'no plan') })
    }
    const schema = plan.schema
    const table = plan.table
    const executedStatements: string[] = []
    const none = { updated: 0, inserted: 0, deleted: 0, skipped: 0, insertedRows: [], executedStatements }
    const byKey = new Map(plan.columns.map((c) => [c.key, c]))
    let currentRowKey: number | undefined

    try {
      return await this.write(async (c) => {
        const info = await this.table(c, schema, table)
        const inUserTxn = c.inTxn
        const affinity = (column: string): string => info.affinity[column] ?? 'none'
        const keyOf = (values: Array<{ column: string; value: unknown }>): SqliteKeyValue[] | null => {
          const out: SqliteKeyValue[] = []
          for (const column of plan.pkColumns) {
            const v = values.find((x) => x.column === column)?.value
            if (v === null || v === undefined) return null
            out.push({ column, values: storedAs(v, column === info.rowidName ? 'integer' : affinity(column)) })
          }
          return out.length ? out : null
        }
        /** exactly one row, or none any more; more than one is never what was reviewed */
        const one = async (stmt: { sql: string; params: unknown[] } | null): Promise<boolean> => {
          if (!stmt) return false
          executedStatements.push(stmt.sql)
          const r = await c.query(stmt.sql, { params: stmt.params, drain: true })
          if (r.changes > 1) throw new DatabaseError({ message: `The key matches ${r.changes} rows, not one. Nothing was saved.` })
          return r.changes === 1
        }
        let updated = 0
        let inserted = 0
        let deleted = 0
        let skipped = 0
        const insertedRows: SaveEditsResult['insertedRows'] = []

        await c.query(inUserTxn ? 'SAVEPOINT odg_save_changes' : 'BEGIN IMMEDIATE')
        try {
          for (const del of changes.deletes) {
            currentRowKey = del.rowKey
            const key = keyOf(del.pkValues)
            if (await one(key && buildSqliteDelete(schema, table, key))) deleted++
            else skipped++
          }
          const deletedKeys = new Set(changes.deletes.map((d) => d.rowKey))
          const groups = new Map<number, PendingEdit[]>()
          for (const e of changes.updates) {
            if (deletedKeys.has(e.rowKey)) continue
            groups.set(e.rowKey, [...(groups.get(e.rowKey) ?? []), e])
          }
          for (const [rowKey, edits] of groups) {
            currentRowKey = rowKey
            const key = keyOf(edits[0].pkValues)
            const sets = edits.map((e) => {
              const column = byKey.get(e.column)?.column ?? e.column
              const value = bindable(e.newValue)
              // a column without a type keeps whatever it is given: a number stays a number
              const numeric = affinity(column) === 'none' && typeof value === 'string' && isPlainNumber(value) ? numberOf(value) : undefined
              return { column, value, numeric }
            })
            if (await one(key && buildSqliteUpdate(schema, table, sets, key))) updated++
            else skipped++
          }
          const readBack = plan.columns.filter((x) => x.fromTable === true).map((x) => ({ key: x.key, column: x.column }))
          for (const ins of changes.inserts) {
            currentRowKey = ins.rowKey
            const values = Object.entries(ins.values)
              .filter(([key]) => byKey.get(key)?.insertable === true)
              .map(([key, value]) => ({ column: byKey.get(key)?.column ?? key, value: bindable(value) }))
            const stmt = buildSqliteInsert(schema, table, values, info.rowidName ? [] : readBack)
            executedStatements.push(stmt.sql)
            const r = await c.query(stmt.sql, { params: stmt.params, drain: true })
            inserted += r.changes
            let got = r
            if (info.rowidName) {
              // read after the triggers ran, which RETURNING does not wait for
              got = await c.query(buildSqliteSelectRow(schema, table, readBack, info.rowidName), { params: [BigInt(r.lastRowid)] })
            }
            const row = got.rows[0]
            insertedRows.push({ rowKey: ins.rowKey, row: row ? Object.fromEntries(got.columns.map((col, i) => [col.name, row[i]])) : {} })
          }
          currentRowKey = undefined
          await c.query(inUserTxn ? 'RELEASE odg_save_changes' : 'COMMIT')
          this.browseCounts.clear()
        } catch (err) {
          if (err instanceof SqliteStopped) throw err
          const e = (await this.explainError(err, c)) as DatabaseError
          if (c.inTxn) {
            if (inUserTxn) {
              await c.query('ROLLBACK TO odg_save_changes')
              await c.query('RELEASE odg_save_changes')
            } else await c.query('ROLLBACK')
          } else if (inUserTxn && e instanceof DatabaseError) {
            throw new DatabaseError({ ...e.info, message: `${e.info.message}\nSQLite rolled back the whole transaction: the earlier statements in it were undone.` })
          }
          throw e
        }
        return { updated, inserted, deleted, skipped, insertedRows, executedStatements }
      })
    } catch (err) {
      const info = err instanceof DatabaseError ? err.info : { message: String((err as Error).message ?? err) }
      return { ...none, firstError: info, failedRowKey: currentRowKey }
    }
  }

  // -------------------------------------------------------------------------
  // Metadata
  // -------------------------------------------------------------------------

  async explore(source: ExploreSource, forceRefresh = false): Promise<ExplorerNode[]> {
    const key = JSON.stringify(source)
    const cached = this.metadataCache.get(key)
    if (!forceRefresh && cached && Date.now() - cached.ts < METADATA_TTL_MS) return cached.nodes
    if (forceRefresh) this.tables.clear()
    const nodes = await this.read((c) => exploreSqlite(c, source))
    this.metadataCache.set(key, { nodes, ts: Date.now() })
    return nodes
  }

  tableColumns(schema: string, table: string): Promise<TableColumnMeta[]> {
    return this.read(async (c) => (await sqliteTable(c, schema, table)).columns)
  }

  columnsInQuery(schema: string | undefined, table: string): Promise<TableColumnMeta[]> {
    return this.read(async (c) => {
      const all = await sqliteDatabases(c)
      // SQLite looks in temp, then main, then the attached files in their order
      const order = schema === undefined ? ['temp', ...all.filter((d) => d !== 'temp')] : all.filter((d) => d.toLowerCase() === schema.toLowerCase())
      for (const db of order) {
        const { columns } = await sqliteTable(c, db, table)
        if (columns.length > 0) return columns
      }
      return []
    })
  }

  tableStructure(schema: string, table: string): Promise<TableStructureInfo> {
    return this.read((c) => sqliteStructure(c, schema, table))
  }

  searchTables(query: string, loose = false): Promise<TableSearchResult[]> {
    return this.read((c) => sqliteSearchTables(c, query, loose))
  }

  async foreignKeysForTables(tableOids: number[]): Promise<RelationForeignKey[]> {
    return this.read(async (c) => {
      const out: RelationForeignKey[] = []
      for (const id of new Set(tableOids)) {
        const t = this.tableIds[id - 1]
        if (!t) continue
        for (const { onDelete: _d, onUpdate: _u, ...fk } of await sqliteForeignKeys(c, t.schema, t.table)) {
          // 0 for a column no result has shown: the link needs them all
          out.push({ ...fk, tableOid: id, columnAttnums: fk.columns.map((name) => t.columns.indexOf(name) + 1) })
        }
      }
      return out
    })
  }

  // -------------------------------------------------------------------------
  // Table designer
  // -------------------------------------------------------------------------

  tableDesign(schema: string, table: string): Promise<LoadedTableDesign | null> {
    return this.read((c) => loadSqliteTableDesign(c, schema, table))
  }

  /**
   * Runs exactly the reviewed statements, all or nothing: in a transaction of
   * their own, or behind a savepoint in the user's. Before anything is saved,
   * the rows are counted and foreign keys, views and triggers are compared
   * with what they were like before. The schema diff runs its statements the
   * same way, only on several tables, and never inside a transaction.
   */
  async applyTableDesign(req: ApplyDesignRequest): Promise<ApplyDesignResult> {
    if (this.readOnly) throw READ_ONLY('This connection is read-only — changing tables is not allowed.')
    const startedAt = Date.now()
    this.checkLostTxn()
    await this.recovering
    if (this.disposed) throw new DatabaseError({ message: 'The connection is closed.' })
    const lockMs = Math.min(600_000, Math.max(1000, Math.round(Number(req.lockTimeoutMs) || 0)))
    const own = this.onSession ? null : new SqliteProcess(this.file, false, lockMs)
    const job: ImportJob = { cancelled: false, finishing: false, own }
    this.designs.set(req.applyId, job)
    if (own) this.helpers.add(own)
    const ops = new Set(req.statements.map((s) => s.op))
    const diff = req.snapshotKey !== undefined
    // a DROP TABLE with foreign keys on would delete the rows that refer to it
    const rebuild = diff || ops.has('rebuild-create')
    const unchanged = diff ? 'Nothing was changed.' : 'The table was not changed.'
    const cancelled = (): DatabaseError => new DatabaseError({ message: `Cancelled. ${unchanged}`, code: 'ODG_DESIGN_CANCELLED' })
    const check = (): void => {
      if (job.cancelled) throw cancelled()
    }

    const work = async (c: SqliteConn): Promise<ApplyDesignResult> => {
      check()
      const inUserTxn = c.inTxn
      if (rebuild && inUserTxn) {
        throw new DatabaseError({
          message: diff
            ? 'A transaction is open on this connection. Commit or roll back first.'
            : 'A transaction is open on this connection. SQLite has to rebuild the table for this change, which it cannot do inside one: commit or roll back first.'
        })
      }
      const pragma = async (name: string): Promise<string> => String((await c.query(`PRAGMA ${name}`)).rows[0]?.[0] ?? '')
      const before = { foreign_keys: await pragma('foreign_keys'), legacy_alter_table: await pragma('legacy_alter_table'), busy_timeout: await pragma('busy_timeout') }
      // SQLite's name for the new table means nothing to the user
      const tempNames = new Map(req.statements.flatMap((st) => (st.temp && st.table ? [[st.temp, st.table] as const] : [])))
      const readable = (err: unknown): unknown => {
        if (!(err instanceof SqliteError)) return err
        const info = toSqliteError(err, this.busyWith())
        for (const [temp, name] of tempNames) info.message = info.message.split(temp).join(name)
        return new DatabaseError(info)
      }
      try {
        if (own) await c.query(`PRAGMA cache_size = ${IMPORT_CACHE}`)
        else await c.query(`PRAGMA busy_timeout = ${lockMs}`)
        await c.query('PRAGMA legacy_alter_table = OFF')
        if (rebuild) {
          if ((await pragma(`${quoteIdentIn('sqlite', req.schema)}.journal_mode`)) === 'off') {
            throw new DatabaseError({ message: 'journal_mode is OFF: a change that fails could not be undone, so nothing was changed. Set another journal_mode first.' })
          }
          await c.query('PRAGMA foreign_keys = OFF')
          // still on, dropping the old table would delete the rows that refer to it
          if ((await pragma('foreign_keys')) !== '0') throw new DatabaseError({ message: 'Foreign keys could not be switched off, so nothing was changed.' })
        }
        await c.query(inUserTxn ? 'SAVEPOINT odg_design' : 'BEGIN IMMEDIATE')
        try {
          if (req.table) {
            const now = await loadSqliteTableDesign(c, req.schema, req.table)
            if (!now || designFingerprint(now.design) !== req.fingerprint) {
              throw new DatabaseError({
                message: now
                  ? `${req.table} was changed since the designer opened it. Reload the designer to see its current state.`
                  : `${req.table} no longer exists. Reload the designer.`,
                code: 'ODG_DESIGN_STALE'
              })
            }
            if (!now.editable) throw new DatabaseError({ message: now.reason ?? 'This table cannot be edited here.' })
            if (now.design.sqlite) tempNames.set(now.design.sqlite.tempName, req.table)
          }
          if (diff) {
            if ((await sqliteCatalog(c, req.schema)) !== req.snapshotKey) {
              throw new DatabaseError({ message: 'The target was changed since it was compared. Compare again to see its current state.', code: 'ODG_DESIGN_STALE' })
            }
            for (const name of req.schema === 'temp' ? [] : new Set(tempNames.values())) {
              const lost = (await c.query("SELECT name FROM temp.sqlite_schema WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE", { params: [name] })).rows[0]
              if (lost) throw new DatabaseError({ message: `The temporary trigger ${String(lost[0])} would be lost when ${name} is rebuilt. Drop it first.` })
            }
          }
          const table = req.table ?? ''
          const touched = diff ? [...new Set(req.statements.flatMap((st) => (st.table ? [st.table] : [])))] : table ? [table] : []
          const watchKeys = diff || (!!table && (rebuild || ops.has('drop-index') || ops.has('add-column')))
          const watchObjects = diff || (!!table && (rebuild || ops.has('drop-column')))
          const keys = watchKeys ? await keyProblems(c, req.schema, touched) : null
          const objects = watchObjects ? await brokenObjects(c, req.schema) : null
          const tables = async (): Promise<string[]> =>
            (await c.query(`SELECT name FROM ${quoteIdentIn('sqlite', req.schema)}.sqlite_schema WHERE type = 'table'`)).rows.map((r) => String(r[0]))
          const known = !diff && ops.has('create-table') ? new Set(await tables()) : null
          const verify = async (): Promise<void> => {
            check()
            for (const name of known ? (await tables()).filter((t) => !known.has(t)) : []) {
              const why = (await keyProblems(c, req.schema, [name])).invalid.get(name)
              if (why) throw new DatabaseError({ message: `A foreign key of the new table can't work: ${why}. The columns it refers to must be a primary key or unique. Nothing was created.` })
            }
            if (objects) {
              for (const [what, why] of await brokenObjects(c, req.schema)) {
                if (objects.get(what) !== why) throw new DatabaseError({ message: `This would break ${what}: ${why}. ${unchanged} ${diff ? 'Leave out the difference that causes it, or include the one it needs.' : 'Change or drop it first.'}` })
              }
            }
            check()
            if (!keys) return
            const now = await keyProblems(c, req.schema, touched)
            for (const [child, why] of now.invalid) {
              if (!keys.invalid.has(child)) throw new DatabaseError({ message: `This would break a foreign key of ${child}: ${why}. ${unchanged}${diff ? ` Leave out ${child}, or include the table it refers to.` : ''}` })
            }
            for (const [link, n] of now.orphans) {
              const old = keys.orphans.get(link) ?? 0
              if (n <= old) continue
              const [child, parent] = link.split(' → ')
              throw new DatabaseError({ message: `${n - old} row${n - old === 1 ? '' : 's'} of ${child} would refer to a row ${parent} doesn't have. ${unchanged}` })
            }
          }

          let verified = false
          for (const [index, st] of req.statements.entries()) {
            check()
            // under its old name everything can still be compared
            if (st.op === 'rename-table' && !verified) {
              await verify()
              verified = true
            }
            try {
              const r = await c.query(st.sql)
              if (st.op === 'rebuild-copy') {
                const n = Number((await c.query(`SELECT count(*) FROM ${qualifiedName('sqlite', req.schema, st.table ?? table)}`)).rows[0][0])
                if (r.changes !== n) throw new DatabaseError({ message: `Only ${r.changes} of ${n} rows${diff ? ` of ${st.table}` : ''} could be copied. ${unchanged}` })
              }
            } catch (err) {
              const e = readable(err)
              throw e instanceof DatabaseError ? new DatabaseError({ ...e.info, statementIndex: index }) : e
            }
          }
          if (!verified) await verify()
          check()
          job.finishing = true
          await c.query(inUserTxn ? 'RELEASE odg_design' : 'COMMIT')
        } catch (err) {
          job.finishing = false
          if (err instanceof SqliteStopped) throw err
          const stillOpen = c.inTxn
          const e = readable(err)
          if (stillOpen && inUserTxn) {
            await c.query('ROLLBACK TO odg_design')
            await c.query('RELEASE odg_design')
          } else if (stillOpen) await c.query('ROLLBACK')
          else if (inUserTxn && e instanceof DatabaseError) {
            throw new DatabaseError({
              ...e.info,
              message: `${e.info.message}\nSQLite rolled back the whole transaction: the earlier statements in it were undone.`,
              code: 'ODG_TXN_LOST'
            })
          }
          throw e
        }
        return { durationMs: Date.now() - startedAt, inTransaction: inUserTxn, afterDone: 0 }
      } catch (err) {
        throw readable(err)
      } finally {
        // the user's own session goes on with the settings it had
        if (!own) for (const [name, value] of Object.entries(before)) await c.query(`PRAGMA ${name} = ${Number(value) || 0}`).catch(() => undefined)
      }
    }

    try {
      const key = designKey(req.applyId)
      return own ? await own.run(work, { key }) : await this.write(work, { key })
    } catch (err) {
      if (err instanceof SqliteStopped && own && !this.disposed) {
        // it ended while writing: the session, which may write, puts the file right before others read it
        this.recovering = this.session.run((c) => c.query('SELECT count(*) FROM sqlite_schema'), { first: true }).catch(() => undefined)
      }
      const lostTxn = err instanceof SqliteStopped ? err.hadTxn && !own : err instanceof DatabaseError && LOST_TXN.has(err.info.code ?? '')
      if (job.cancelled && !lostTxn) throw cancelled()
      throw this.toError(err)
    } finally {
      this.designs.delete(req.applyId)
      this.forget()
      if (own) this.helpers.delete(own)
      await own?.close()
    }
  }

  async cancelTableDesign(applyId: string): Promise<void> {
    const job = this.designs.get(applyId)
    if (!job || job.cancelled || job.finishing) return
    job.cancelled = true
    const key = designKey(applyId)
    // the user's session is never ended for this: it stops before the next statement
    if (job.own) job.own.stop(key)
    else this.session.remove(key)
  }

  // -------------------------------------------------------------------------
  // Schema diff
  // -------------------------------------------------------------------------

  async schemaSnapshot(schema: string): Promise<SchemaSnapshot> {
    if (schema === 'temp') throw new DatabaseError({ message: 'Temporary tables are not compared: they go away with the connection.' })
    const job = (c: SqliteConn): Promise<SchemaSnapshot> => loadSqliteSnapshot(c, this.file, schema)
    if (schema !== 'main') {
      // only the session knows an attached file, and it sees its own open transaction
      if (this.session.inTxn) throw new DatabaseError({ message: 'A transaction is open on this connection. Commit or roll back first, then compare.' })
      return this.read(job)
    }
    // the file as committed, whatever the session is doing
    this.checkLostTxn()
    await this.recovering
    if (this.disposed) throw new DatabaseError({ message: 'The connection is closed.' })
    const reader = this.readers.find((r) => r.load === 0) ?? (this.readers.length < MAX_READERS ? this.newReader() : this.readers[0])
    try {
      return await reader.run(job)
    } catch (err) {
      throw this.toError(err)
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    clearInterval(this.reaper)
    this.results.clear()
    await Promise.all([this.session, ...this.readers, ...this.helpers].map((p) => p.close()))
    this.readers = []
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** rows without a primary key are told apart, and edited, by their rowid */
const shownRowid = (info: SqliteTableInfo): string | null => (info.kind === 'table' && info.pk.length === 0 ? info.rowidName : null)

function shownColumns(info: SqliteTableInfo): string {
  const rowid = shownRowid(info)
  if (!rowid) return '*'
  const q = quoteIdentIn('sqlite', rowid)
  // SQLite calls it "rowid" whichever name reads it: a real column may have that one
  return `${q} AS ${q}, *`
}

/** the rowid never repeats and is never NULL; a primary key may be NULL in SQLite */
function orderKey(info: SqliteTableInfo): string[] {
  if (info.rowidName) return [info.rowidAlias ?? info.rowidName]
  const nullable = new Set(info.columns.filter((c) => c.nullable).map((c) => c.name))
  return info.pk.some((k) => nullable.has(k)) ? [] : info.pk
}

const importKey = (id: string): string => `import:${id}`
const designKey = (id: string): string => `design:${id}`

/** the file a connection names; ~ is the home folder */
export function sqlitePath(raw: string): string {
  const p = raw.trim()
  if (!p) throw new DatabaseError({ message: 'Choose a database file for this connection.' })
  const full = p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? join(homedir(), p.slice(1)) : p
  if (!isAbsolute(full)) {
    throw new DatabaseError({ message: `Use the full path of the file: "${p}" does not say which folder it is in.` })
  }
  return full
}

/** result columns are looked up by name: a repeated one gets a number */
export function uniqueNames(names: string[]): string[] {
  const used = new Set<string>()
  const all = new Set(names)
  return names.map((name) => {
    let out = name
    for (let n = 2; used.has(out) || (out !== name && all.has(out)); n++) out = `${name} (${n})`
    used.add(out)
    return out
  })
}

function rowObject(row: SqliteValue[], columns: QueryColumn[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (let i = 0; i < columns.length; i++) out[columns[i].name] = row[i]
  return out
}

function rowsOf(r: WorkerRows, columns: QueryColumn[], offset: number): ResultRow[] {
  return r.rows.map((row, i) => ({ ...rowObject(row, columns), __rowId: offset + i + 1 }))
}

async function countOf(c: SqliteConn, sql: string): Promise<number | undefined> {
  const n = Number((await c.query(sql)).rows[0]?.[0])
  return Number.isFinite(n) ? n : undefined
}

function numberOf(v: string): bigint | number {
  return /^-?\d+$/.test(v) ? BigInt(v) : Number(v)
}

/** a value from the grid as SQLite takes it: whole numbers as integers, not 5.0 */
function bindable(v: unknown): unknown {
  if (v === undefined || v === null) return null
  if (typeof v === 'boolean') return v ? 1n : 0n
  if (typeof v === 'number') return Number.isSafeInteger(v) ? BigInt(v) : v
  if (typeof v === 'object') return JSON.stringify(v)
  return v
}

/** what a key value shown in the grid may be stored as: a blob reads as 0x…, a big integer as text */
function storedAs(v: unknown, affinity: string): unknown[] {
  const out = [bindable(v)]
  if (typeof v !== 'string') return out
  if (/^0x(?:[0-9a-f]{2})*$/.test(v)) out.push(Uint8Array.from(Buffer.from(v.slice(2), 'hex')))
  if (affinity === 'none' && /^-?\d{16,19}$/.test(v)) {
    const n = BigInt(v)
    if (BigInt.asIntN(64, n) === n) out.push(n)
  }
  return out
}

function saneBounds(bounds: NonNullable<BrowseOptions['bounds']>, width: number): BrowseOptions['bounds'] | undefined {
  const ok = (m: Record<number, OrderValues>): boolean =>
    Object.values(m).every((v) => Array.isArray(v) && v.length === width && v.every((x) => x === null || isSqliteLiteral(x)))
  return ok(bounds.after) && ok(bounds.first) ? bounds : undefined
}

const ERROR_NAMES: Record<number, string> = {
  1: 'SQLITE_ERROR',
  3: 'SQLITE_PERM',
  5: 'SQLITE_BUSY',
  6: 'SQLITE_LOCKED',
  7: 'SQLITE_NOMEM',
  8: 'SQLITE_READONLY',
  10: 'SQLITE_IOERR',
  11: 'SQLITE_CORRUPT',
  13: 'SQLITE_FULL',
  14: 'SQLITE_CANTOPEN',
  17: 'SQLITE_SCHEMA',
  18: 'SQLITE_TOOBIG',
  19: 'SQLITE_CONSTRAINT',
  20: 'SQLITE_MISMATCH',
  26: 'SQLITE_NOTADB'
}
const READONLY_ROLLBACK = 776
const FOREIGN_KEY = 787
/** errors that also say the user's transaction is gone */
const LOST_TXN = new Set(['ODG_TXN_LOST', 'ODG_PROCESS_LOST'])

export function toSqliteError(err: SqliteError, busyWith?: 'export' | 'import'): QueryErrorInfo {
  const extended = err.errcode ?? 0
  const primary = extended & 0xff
  const code = ERROR_NAMES[primary] ?? 'SQLITE_ERROR'
  const detail = extended ? `SQLite error ${extended} (${code}): ${err.message}` : undefined
  if (primary === 5) {
    return {
      message: busyWith
        ? `The file is locked: ${busyWith === 'export' ? 'an export is still reading' : 'an import is still writing to'} it. This did not run. Try again when it is done.`
        : `The file is locked by another program (or another tab's query), so this did not run. Try again when it is free.`,
      code,
      detail
    }
  }
  if (primary === 26) {
    return { message: 'This file is not a SQLite database, or it is encrypted (encrypted files are not supported).', code, detail }
  }
  if (extended === READONLY_ROLLBACK) {
    return {
      message: 'A program ended in the middle of changing this file. Open it once without read-only, so SQLite can undo that change.',
      code,
      detail
    }
  }
  return { message: err.message, code, detail }
}

/**
 * Where a statement goes wrong, 1-based. SQLite names the token but not its
 * place: cut the statement after each place it could be, and the first cut
 * that fails the same way is the one.
 */
export async function locateSqliteError(
  sql: string,
  message: string,
  prepare: (sql: string) => Promise<unknown>
): Promise<number | undefined> {
  const tokens = sqliteTokens(sql).filter((t) => t.type !== 'comment')
  if (message === 'incomplete input') return sql.trimEnd().length + 1
  const near = /^near "([\s\S]*)": syntax error$/.exec(message)?.[1]
  if (near !== undefined) {
    const places = tokens.filter((t) => t.text === near)
    if (places.length === 1) return places[0].start + 1
    for (const t of places.slice(0, 50)) {
      const failed = await prepare(sql.slice(0, t.end)).then(
        () => null,
        (e: Error) => e.message
      )
      if (failed === message) return t.start + 1
    }
    return undefined
  }
  const bad = /^unrecognized token: "([\s\S]*)"$/.exec(message)?.[1]
  if (bad) {
    const t = tokens.find((x) => x.text.startsWith(bad) || (bad.startsWith(x.text) && x.text.length > 0 && x.type !== 'word'))
    return t ? t.start + 1 : undefined
  }
  const missing = /^(?:no such (?:column|table|function)|ambiguous column name): (.+?)(?: - should this be.*)?$/.exec(message)?.[1]
  if (missing) {
    const bare = missing.replace(/^"(.*)"$/, '$1')
    const last = bare.slice(bare.lastIndexOf('.') + 1).toLowerCase()
    const places = tokens.filter((t) => sqliteNameOf(t)?.toLowerCase() === last)
    if (places.length === 1) return places[0].start + 1
  }
  return undefined
}
