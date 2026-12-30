// MySQL driver session (mysql2).
//
// The shape follows PostgresDriver; what MySQL does differently:
//
// - Results stream on a connection of their own (MySQL has no cursors a
//   client can scroll), paused between pages. The connection is closed when
//   the result is let go of, idle, or needed by the pool; paging later re-runs
//   the query and skips to the rows asked for. Inside the user's transaction
//   there is one connection, so a result is read into memory, up to a cap.
// - Stop sends KILL QUERY from a separate connection.
// - The pool hands out connections that may have run `USE other_db`: the
//   database the user chose is tracked and set again on each connection
//   before use. A statement that changes other session state (SET, CALL,
//   LOCK TABLES, temporary tables) closes its connection afterwards instead
//   of handing that state to the next statement.
// - Read-only connections run `SET SESSION TRANSACTION READ ONLY` as each
//   connection opens; the server then refuses writes, DDL included.
// - DDL commits an open transaction by itself: the driver notices from the
//   server status and says so.

import { randomUUID } from 'node:crypto'
import mysql from 'mysql2'
import type { FieldPacket, Pool, PoolConnection, PoolOptions, QueryOptions, ResultSetHeader } from 'mysql2'
import type { DriverSession } from './DatabaseDriver'
import type { createSshTunnel } from './ssh'
import { DatabaseError, cleanErrorMessage } from './errors'
import { loadMysqlTableDesign, prepareDesignSession } from './mysqlDesign'
import { loadMysqlSnapshot } from './mysqlSnapshot'
import { mysqlSnapshotKey, withoutDefiner } from '@shared/diff/mysqlDiff'
import type { SchemaSnapshot } from '@shared/diff/snapshot'
import { designFingerprint } from '@shared/design/tableDesign'
import type { ApplyDesignRequest, ApplyDesignResult, LoadedTableDesign, StatementSession } from '@shared/design/tableDesign'
import { ImportCancelled, insertFileIntoTable } from './mysqlImport'
import { createSqlFor, importCancelled, nameTaken } from './createForImport'
import { checkMatch, mappedColumns, mergeStaged, stagingFor, type Staging } from './importMerge'
import type { CopyFileInput } from './postgresImport'
import { ImportParseError } from '@shared/import/parse'
import type { ImportKey, ImportMerged, ImportResult } from '@shared/models/importData'
import { classicExplainToTree } from '@shared/plan/mysqlPlan'
import { exportStopped, streamExport, type ExportHooks } from './postgresExport'
import { refusedInOpenTransaction, type TableReader, type TableReadRequest } from './exportTables'
import { mapResultKind } from './postgresHelpers'
import {
  exploreMysql,
  mysqlImportKeys,
  mysqlColumns,
  mysqlEstimateRows,
  mysqlForeignKeys,
  mysqlKeysetCast,
  mysqlSearchTables,
  mysqlStructure,
  mysqlTableKey,
  type MyQuery
} from './mysqlMetadata'
import type { DbConnection, SslMode } from '@shared/models/connection'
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
import type { TransactionStatus } from '@shared/models/transactions'
import { classifyStatement, transactionControl, type TransactionControl } from '@shared/sql/classifier'
import { buildBrowseSql, buildWhereClause, type FilterCondition } from '@shared/sql/filters'
import { mayEndMysqlTransaction, refusedInMysqlScript } from '@shared/sql/scriptTransaction'
import { qualifiedName, quoteIdentIn, quoteLiteralIn } from '@shared/sql/dialect'
import {
  afterPredicate,
  orderByClause,
  orderTerms,
  orderValueColumns,
  planPage,
  reversed,
  type OrderTerm,
  type OrderValues,
  type PagePlan
} from '@shared/sql/keyset'
import {
  buildMysqlDelete,
  buildMysqlInsert,
  buildMysqlSelectRow,
  buildMysqlUpdate,
  planSafeEdit
} from '@shared/sql/editplanner'

const DEFAULT_PAGE_SIZE = 500
const MAX_PAGE_SIZE = 5000
const METADATA_TTL_MS = 60_000
const RESULT_IDLE_TTL_MS = 120_000
const SWEEP_INTERVAL_MS = 30_000
/** connections kept free of open results, for everything else */
const POOL_RESERVE = 2
const QUERY_COUNT_TIMEOUT_MS = 3_000
const BROWSE_COUNT_TIMEOUT_MS = 2_000
const BROWSE_COUNT_TTL_MS = 30_000
const EXACT_COUNT_LIMIT = 200_000
const TABLE_KEY_TTL_MS = 60_000
const DISPOSE_TIMEOUT_MS = 3_000
/** inside a transaction a result is held in memory: this many rows at most */
const TXN_RESULT_ROW_CAP = 100_000
const ORDER_VALUE_PREFIX = '__odg_o'
/** a paused result connection: the server waits this long for us to read on */
const STREAM_WRITE_TIMEOUT_S = 900
/** server status bit: a transaction is open on this connection */
const SERVER_STATUS_IN_TRANS = 1
const ER_QUERY_INTERRUPTED = 1317

const ER_LOCK_DEADLOCK = 1213
/** SAVEPOINT … does not exist */
const ER_NO_SUCH_THING = 1305
/** changes to tables without transactions stay after a rollback */
const ER_WARNING_NOT_COMPLETE_ROLLBACK = 1196
/** so do temporary tables that were created or dropped */
const TEMP_TABLE_WARNINGS = new Set([1751, 1752])

/** statements MySQL runs after committing the open transaction, even if they then fail */
const IMPLICIT_COMMIT_KEYWORDS = new Set([
  'CREATE', 'ALTER', 'DROP', 'RENAME', 'TRUNCATE', 'GRANT', 'REVOKE', 'ANALYZE', 'OPTIMIZE',
  'REPAIR', 'CHECK', 'CACHE', 'FLUSH', 'LOCK', 'UNLOCK', 'INSTALL', 'UNINSTALL', 'LOAD', 'RESET'
])

const IMPLICIT_COMMIT =
  'MySQL committed the open transaction: this statement commits implicitly. A new statement runs outside any transaction.'

interface DesignJob {
  threadId: number
  /** a statement is on the server: cancelling has to kill it */
  running: boolean
  cancelled: boolean
  killing?: Promise<void>
}

/** Stop pressed: SLEEP and BENCHMARK end normally on KILL QUERY, so say it here */
interface ImportJob {
  /** a table is made for it: resolves once that is filled or gone again */
  cleaned?: Promise<void>
  cancelled: boolean
  /** committing or rolling back: a cancel no longer applies */
  finishing: boolean
  threadId?: number
  killing?: Promise<void>
}

/** "UPDATE", "DELETE"… for the classic-EXPLAIN tree's top line */
function classify(sql: string): string {
  return classifyStatement(sql, 'mysql').keyword || 'Statement'
}

const txnGone = (): DatabaseError =>
  new DatabaseError({ message: 'Your open transaction ended while this waited for it, so it was not run.', code: 'ODG_TRANSACTION_ENDED' })

const cancelledError = (): DatabaseError => new DatabaseError({ message: 'Query cancelled.', code: String(ER_QUERY_INTERRUPTED) })

interface Lease {
  conn: PoolConnection
  /** false: the user's transaction connection, which stays theirs */
  owned: boolean
  /** session state changed: close the connection instead of reusing it */
  dirty: boolean
  /** the user's transaction: how many are at work on it, and who waits for them to leave */
  users?: number
  left?: (() => void)[]
  release(destroy?: boolean): void
}

interface RunResult {
  /** rows of the result set shown, when there is one */
  rows?: Record<string, unknown>[]
  fields?: FieldPacket[]
  header?: ResultSetHeader
  /** result sets a CALL returned */
  resultSets: number
}

/** a running statement Stop can reach */
interface InFlight {
  threadId: number
  cancelled: boolean
  /** the KILL QUERY on its way */
  killing?: Promise<void>
}

interface ResultSession {
  sql: string
  columns: QueryColumn[]
  /** rows handed out so far from the open stream */
  position: number
  /** rows of the last "load more" (paging without a page number) */
  fetched: number
  totalRows?: number
  stream?: RowStream
  lease?: Lease
  /** inside a transaction: every row, read at once */
  memory?: Record<string, unknown>[]
  /** rows left out of `memory` */
  missing?: number
  /** a table tab: every row with its filters and sort, not only the page */
  allSql?: string
  lastAccessAt: number
}

interface CountJob {
  cancelled: boolean
  inFlight?: InFlight
  promise: Promise<number | undefined>
}

// ---------------------------------------------------------------------------
// A result read row by row, paused between pages
// ---------------------------------------------------------------------------

/** errors that are not about one row: lock waits, deadlocks, a killed query */
const NOT_A_ROW = new Set([1205, 1213, 1317, 3024])

/** how long a failed import waits for others to let go of the table it made */
const DROP_CREATED_WAIT_S = 5
const ER_TABLE_EXISTS = 1050
const CREATE_IN_TXN = (): DatabaseError =>
  new DatabaseError({
    message: 'A transaction is open on this connection, and creating a table in MySQL would commit it. Commit or roll back first.',
    code: 'ODG_CREATE_TXN'
  })

/** how long an export of several tables waits for one that is locked */
const EXPORT_LOCK_WAIT_S = 5

class RowStream {
  private buffer: Record<string, unknown>[] = []
  fields?: FieldPacket[]
  header?: ResultSetHeader
  ended = false
  error?: unknown
  private want = 0
  private wake?: () => void
  private ready: Promise<void>
  private readyResolve!: () => void

  constructor(
    private readonly conn: PoolConnection,
    sql: string,
    /** JSON values as the server's text instead of parsed */
    jsonStrings = false
  ) {
    this.ready = new Promise((resolve) => (this.readyResolve = resolve))
    const q = conn.query(jsonStrings ? ({ sql, jsonStrings } as QueryOptions) : { sql })
    q.on('fields', (fields?: FieldPacket[]) => {
      if (fields && !this.fields) this.fields = fields
      this.readyResolve()
    })
    q.on('result', (row: unknown) => {
      if (!this.fields) {
        // not a result set (SELECT … INTO): its OK packet
        this.header = row as ResultSetHeader
        return
      }
      this.buffer.push(row as Record<string, unknown>)
      if (this.buffer.length >= this.want) {
        this.conn.pause()
        this.notify()
      }
    })
    q.on('error', (err: unknown) => {
      this.error = err
      this.ended = true
      this.readyResolve()
      this.notify()
    })
    q.on('end', () => {
      this.ended = true
      this.readyResolve()
      this.notify()
    })
    this.conn.pause()
  }

  private notify(): void {
    const w = this.wake
    this.wake = undefined
    w?.()
  }

  /** waits until `n` rows are buffered or the result ends */
  async fill(n: number): Promise<void> {
    while (this.buffer.length < n && !this.ended) {
      this.want = n
      const woken = new Promise<void>((resolve) => (this.wake = resolve))
      this.conn.resume()
      await woken
    }
    if (this.error) throw this.error
  }

  /** the column list (the server sends it before any row) */
  async start(): Promise<void> {
    this.want = 1
    this.conn.resume()
    await this.ready
    if (this.error) throw this.error
    // never once it ended: nothing would resume the connection for the next statement
    if (this.buffer.length >= 1 && !this.ended) this.conn.pause()
  }

  async take(n: number): Promise<Record<string, unknown>[]> {
    await this.fill(n)
    return this.buffer.splice(0, n)
  }

  async skip(n: number): Promise<void> {
    let left = n
    while (left > 0) {
      const chunk = Math.min(left, 5000)
      const got = await this.take(chunk)
      left -= got.length
      if (got.length < chunk) return
    }
  }

  /** stop waiting: the connection is about to be closed */
  abandon(err: unknown): void {
    if (this.ended) return
    this.error = err
    this.ended = true
    this.readyResolve()
    this.notify()
  }

  /** reads the rest and throws it away, so the connection can go on */
  async drain(): Promise<void> {
    this.buffer = []
    try {
      while (!this.exhausted) await this.take(5000)
    } catch {
      // interrupted, which ends it too
    }
    this.buffer = []
    this.conn.resume()
  }

  /** at least one more row to come */
  async hasMore(): Promise<boolean> {
    await this.fill(1)
    return this.buffer.length > 0
  }

  get exhausted(): boolean {
    return this.ended && this.buffer.length === 0
  }
}

// ---------------------------------------------------------------------------

export class MysqlDriverSession implements DriverSession {
  readonly connectionId: string
  readonly engine = 'mysql' as const
  readonly readOnly: boolean
  readonly production: boolean

  private pool: Pool
  private options: PoolOptions
  private disposed = false
  private results = new Map<string, ResultSession>()
  private countJobs = new Map<string, CountJob>()
  private inFlight = new Map<string, InFlight>()
  private leases = new Set<Lease>()
  private txnLease: Lease | null = null
  /** an export or a script runs in the user's transaction: its other statements wait */
  private txnExport: Promise<void> | null = null
  /** Commit or Rollback is under way */
  private txnEnding: Promise<void> | null = null
  /** statements waiting for that, by run key: how Stop takes them out */
  private readonly waiting = new Map<string, () => void>()
  /** ends the running exports when the connection closes */
  private readonly exportStops = new Set<() => void>()
  private beginning = false
  private txnStartedAt: number | null = null
  private metadataCache = new Map<string, { nodes: ExplorerNode[]; ts: number }>()
  private browseCounts = new Map<string, { total?: number; estimated: boolean; at: number }>()
  private tableKeys = new Map<string, { info: Awaited<ReturnType<typeof mysqlTableKey>>; at: number }>()
  private sweeper?: NodeJS.Timeout
  /** the database statements run in: the configured one until a USE */
  private currentDb: string | null
  /** the database each pooled connection was last set to */
  private connDb = new WeakMap<PoolConnection, string | null>()
  private imports = new Map<string, ImportJob>()
  private designs = new Map<string, DesignJob>()

  constructor(
    private readonly conn: DbConnection,
    password: string | null,
    private readonly tunnel?: Awaited<ReturnType<typeof createSshTunnel>>
  ) {
    this.connectionId = conn.id
    this.readOnly = conn.accessMode === 'read-only'
    this.production = Boolean(conn.production)
    this.currentDb = conn.config.database || null
    this.options = {
      host: tunnel ? tunnel.host : conn.config.host,
      port: tunnel ? tunnel.port : conn.config.port,
      user: conn.config.username,
      password: password ?? undefined,
      database: conn.config.database || undefined,
      connectTimeout: conn.config.connectTimeoutMs,
      connectionLimit: Math.max(2, conn.config.poolSize),
      maxIdle: Math.max(2, conn.config.poolSize),
      idleTimeout: 60_000,
      ssl: mysqlSsl(conn.config.ssl.mode),
      // MySQL 8's default login asks for the server's key when there is no TLS
      // and the password is not cached yet (after a restart, say)
      allowPublicKeyRetrieval: isLoopbackHost(conn.config.host),
      // values as the server prints them: dates without a time zone shift,
      // big integers and decimals without losing digits
      dateStrings: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      charset: 'utf8mb4',
      // never let the server ask for local files (LOAD DATA LOCAL)
      flags: ['-LOCAL_FILES'],
      multipleStatements: false,
      connectAttributes: { program_name: conn.config.applicationName || 'OpenDBGrid' }
    }
    this.pool = this.createPool()
    this.sweeper = setInterval(() => {
      void this.sweepExpiredSessions(RESULT_IDLE_TTL_MS).catch(() => undefined)
    }, SWEEP_INTERVAL_MS)
    this.sweeper.unref?.()
  }

  private createPool(): Pool {
    const pool = mysql.createPool(this.options)
    pool.on('connection', (c) => {
      c.on('error', () => undefined)
      if (this.readOnly) c.query('SET SESSION TRANSACTION READ ONLY', () => undefined)
      // a result kept paused between pages: the server would drop the connection
      // after net_write_timeout (60 s) otherwise
      c.query(`SET SESSION net_write_timeout = ${STREAM_WRITE_TIMEOUT_S}`, () => undefined)
      // row estimates for table tabs, fresh rather than cached for up to a day (MySQL 8)
      c.query('SET SESSION information_schema_stats_expiry = 0', () => undefined)
    })
    return pool
  }

  // -------------------------------------------------------------------------
  // Connections
  // -------------------------------------------------------------------------

  async probe(): Promise<{ ok: boolean; serverVersion?: string; latencyMs?: number; error?: QueryErrorInfo }> {
    const start = Date.now()
    try {
      const v = await this.probeOnce()
      return { ok: true, serverVersion: v, latencyMs: Date.now() - start }
    } catch (err) {
      // "prefer": a server without TLS is fine too
      if (this.conn.config.ssl.mode === 'prefer' && /secure connection|SSL|TLS/i.test(String((err as Error)?.message))) {
        await new Promise<void>((resolve) => this.pool.end(() => resolve()))
        this.options = { ...this.options, ssl: undefined }
        this.pool = this.createPool()
        try {
          const v = await this.probeOnce()
          return { ok: true, serverVersion: v, latencyMs: Date.now() - start }
        } catch (err2) {
          return { ok: false, error: toMysqlError(err2) }
        }
      }
      return { ok: false, error: toMysqlError(err) }
    }
  }

  private async probeOnce(): Promise<string> {
    const lease = await this.takePooled()
    try {
      const r = await run(lease.conn, 'SELECT VERSION() AS v, @@version_comment AS c')
      const row = r.rows?.[0] ?? {}
      return `MySQL ${String(row.v ?? '')}${row.c ? ` (${String(row.c)})` : ''}`
    } finally {
      lease.release()
    }
  }

  private takePooled(): Promise<Lease> {
    return new Promise((resolve, reject) => {
      if (this.disposed) {
        reject(new DatabaseError({ message: 'The connection is closed.' }))
        return
      }
      this.pool.getConnection((err, c) => {
        if (err) {
          reject(err)
          return
        }
        let released = false
        const lease: Lease = {
          conn: c,
          owned: true,
          dirty: false,
          release: (destroy = false) => {
            if (released) return
            released = true
            this.leases.delete(lease)
            if (destroy || lease.dirty) hangUp(c)
            else c.release()
          }
        }
        this.leases.add(lease)
        resolve(lease)
      })
    })
  }

  /** waits for something in the user's transaction; Stop (by `key`) takes a waiting statement out */
  private async waitFor(p: Promise<unknown>, key?: string): Promise<void> {
    const stopped = new Promise<never>((_, reject) => {
      if (key) this.waiting.set(key, () => reject(new DatabaseError({ message: 'Query cancelled.', code: '1317', sqlState: '70100' })))
    })
    try {
      await Promise.race([p, stopped])
    } finally {
      if (key) this.waiting.delete(key)
    }
  }

  /** until at most `others` are still at work on the transaction's connection */
  private async quiet(txn: Lease, others: number, key?: string): Promise<void> {
    while ((txn.users ?? 0) > others) {
      await this.waitFor(new Promise<void>((resolve) => (txn.left ??= []).push(resolve)), key)
    }
  }

  /**
   * The user's transaction connection when one is open, else a pooled one set
   * to the current database. What waited for the transaction and finds it gone
   * is not run: on another connection it would be saved at once, with nothing
   * left to roll back. `anywhere` is for reads that don't care.
   */
  private async checkout(key?: string, opts: { anywhere?: boolean; txn?: Lease } = {}): Promise<Lease> {
    // started after Commit or Rollback: runs after it
    if (!opts.txn) while (this.txnEnding) await this.waitFor(this.txnEnding, key)
    const before = opts.txn ?? this.txnLease
    while (this.txnExport) await this.waitFor(this.txnExport, key)
    if (before && this.txnLease !== before && !opts.anywhere) throw txnGone()
    if (this.txnLease) {
      const t = this.txnLease
      t.users = (t.users ?? 0) + 1
      let released = false
      return {
        conn: t.conn,
        owned: false,
        dirty: false,
        release: () => {
          if (released) return
          released = true
          t.users = (t.users ?? 1) - 1
          for (const wake of t.left?.splice(0) ?? []) wake()
        }
      }
    }
    const lease = await this.takePooled()
    try {
      await this.useCurrentDb(lease.conn)
    } catch (err) {
      lease.release(true)
      throw err
    }
    return lease
  }

  private async useCurrentDb(c: PoolConnection): Promise<void> {
    const has = this.connDb.has(c) ? this.connDb.get(c) : this.conn.config.database || null
    if (has === this.currentDb || !this.currentDb) return
    await run(c, `USE ${quoteIdentIn('mysql', this.currentDb)}`)
    this.connDb.set(c, this.currentDb)
  }

  /** a query helper for metadata on a leased connection */
  private q(lease: Lease): MyQuery {
    return { rows: async <T,>(sql: string, params?: unknown[]) => ((await run(lease.conn, sql, params)).rows ?? []) as T[] }
  }

  private async withLease<T>(fn: (lease: Lease) => Promise<T>): Promise<T> {
    const lease = await this.checkout(undefined, { anywhere: true })
    try {
      return await fn(lease)
    } catch (err) {
      throw new DatabaseError(toMysqlError(err))
    } finally {
      lease.release()
    }
  }

  // -------------------------------------------------------------------------
  // Execution
  // -------------------------------------------------------------------------

  async execute(sql: string, opts?: { pageSize?: number; sessionKey?: string }): Promise<ExecuteResult> {
    const pageSize = Math.min(opts?.pageSize ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
    const startedAt = Date.now()

    const txn = transactionControl(sql)
    if (txn) return this.runTransactionControl(txn, sql, startedAt)

    const classified = classifyStatement(sql, 'mysql')
    const blocked = this.blockedReadOnly(sql)
    if (blocked) throw { message: blocked, sqlState: '25006', code: '25006' }
    if (classified.kind === 'SET' && /\bautocommit\b/i.test(sql)) {
      throw new DatabaseError({
        message:
          'SET autocommit is not supported here: statements run on pooled connections, so it would not last. Use Begin Txn (or START TRANSACTION) to group statements, then Commit or Rollback.',
        code: 'ODG_AUTOCOMMIT'
      })
    }

    if (classified.kind === 'SELECT' && classified.producesResult) {
      const sessionId = opts?.sessionKey ?? randomUUID()
      const { page, warning } = await this.openResult(sessionId, sql, pageSize)
      if (page === null) {
        // SELECT … INTO: no rows, only an outcome
        return { kind: 'UTILITY', sql, durationMs: Date.now() - startedAt, message: 'SELECT complete' }
      }
      return {
        kind: 'SELECT',
        sql,
        durationMs: Date.now() - startedAt,
        sessionId,
        columns: page.columns,
        page,
        totalRows: page.totalRows,
        rowsAffected: 0,
        warning
      }
    }
    // DO only evaluates expressions in MySQL (DO SLEEP(n) is the usual one)
    const mayChange = classified.isModifying && classified.keyword !== 'DO'
    return this.runInline(sql, classified.kind, classified.keyword, startedAt, opts?.sessionKey, mayChange)
  }

  /** why a read-only connection won't run this; null when it will */
  private blockedReadOnly(sql: string, what = 'Execution'): string | null {
    if (!this.readOnly) return null
    const c = classifyStatement(sql, 'mysql')
    if (c.isModifying) return `${what} blocked: "${c.kind}" modifies data/schema and this connection is read-only.`
    if (c.kind === 'SET' && /\bREAD\s+WRITE\b|\b(transaction_read_only|tx_read_only)\b/i.test(sql)) {
      return `${what} blocked: this connection is read-only and stays that way.`
    }
    return null
  }

  private async runTransactionControl(op: TransactionControl, sql: string, startedAt: number): Promise<ExecuteResult> {
    const done = (message: string): ExecuteResult => ({ kind: 'UTILITY', sql, durationMs: Date.now() - startedAt, message })
    if (op === 'begin' && this.txnLease) {
      // MySQL itself would commit the open transaction and start another: too quiet
      return done('WARNING: a transaction is already open. Commit or roll it back first.')
    }
    if (op !== 'begin' && !this.txnLease) return done('WARNING: there is no transaction in progress')
    if (op === 'begin') {
      await this.begin(/^\s*(BEGIN|START)\b/i.test(sql) ? sql : 'START TRANSACTION')
      return done('START TRANSACTION complete')
    }
    await this.endTxn(op === 'commit' ? 'COMMIT' : 'ROLLBACK')
    return done(`${op === 'commit' ? 'COMMIT' : 'ROLLBACK'} complete`)
  }

  private async runInline(
    sql: string,
    kind: string,
    keyword: string,
    startedAt: number,
    sessionKey?: string,
    mayChange = true
  ): Promise<ExecuteResult> {
    const runKey = sessionKey ?? randomUUID()
    const lease = await this.checkout(runKey)
    const flight: InFlight = { threadId: lease.conn.threadId ?? 0, cancelled: false }
    this.inFlight.set(runKey, flight)
    const inTxn = !lease.owned
    let warning: string | undefined
    try {
      const res = await run(lease.conn, sql)
      await this.noteSession(lease, keyword, sql)
      // DDL commits the open transaction on its own
      if (inTxn && this.txnLease && res.header && (res.header.serverStatus & SERVER_STATUS_IN_TRANS) === 0) {
        warning = IMPLICIT_COMMIT
        this.dropTxn()
      }
      if (flight.cancelled) {
        // KILL QUERY lets SLEEP and BENCHMARK end normally: say they were stopped.
        // A change that finished as Stop arrived did happen: say that instead.
        if (!mayChange) throw cancelledError()
        warning = [warning, 'Stop arrived after the statement finished: its changes were made.'].filter(Boolean).join('\n')
      }
      return { ...this.inlineResult(res, sql, kind, startedAt), ...(warning ? { warning } : {}) }
    } catch (err) {
      if (err instanceof DatabaseError) throw err
      if (inTxn && isFatal(err)) this.dropTxn(true)
      else if (inTxn) await this.noticeTxnEnd(lease.conn, err, keyword, flight.cancelled, sql)
      throw new DatabaseError(toMysqlError(err, sql, flight.cancelled))
    } finally {
      this.inFlight.delete(runKey)
      lease.release()
    }
  }

  /** what a statement left on its connection: session state, another database */
  private async noteSession(lease: Lease, keyword: string, sql: string): Promise<void> {
    if (changesSession(keyword, sql)) {
      if (lease.owned) lease.dirty = true
      else if (this.txnLease) this.txnLease.dirty = true
    }
    if (keyword === 'USE') {
      const db = await run(lease.conn, 'SELECT DATABASE() AS db')
      this.currentDb = (db.rows?.[0]?.db as string | null) ?? null
      this.connDb.set(lease.conn, this.currentDb)
      this.metadataCache.clear()
    }
  }

  private inlineResult(res: RunResult, sql: string, kind: string, startedAt: number): ExecuteResult {
    this.browseCounts.clear()
    this.tableKeys.clear()
    const base: ExecuteResult = {
      kind: mapResultKind(kind),
      sql,
      durationMs: Date.now() - startedAt,
      rowsAffected: res.header ? res.header.affectedRows : undefined,
      message: `${kind === 'UNKNOWN' ? 'Statement' : kind} complete${res.header?.info ? ` (${res.header.info.trim()})` : ''}`
    }
    if (res.fields && res.rows) {
      const columns = columnsOf(res.fields)
      const rows = res.rows.map((r, i) => ({ __rowId: i + 1, ...plainRow(r, res.fields!) }))
      base.columns = columns
      base.page = { columns, rows, hasMore: false, fetched: rows.length, totalRows: rows.length }
      base.totalRows = rows.length
      if (res.resultSets > 1) base.warning = `The procedure returned ${res.resultSets} result sets: showing the last one.`
    }
    return base
  }

  /**
   * A script as one transaction: committed together, or undone. Inside the
   * user's transaction it runs under a savepoint. MySQL can end a transaction
   * on its own (a procedure that commits, a deadlock): `odg_script` is the
   * test for that, as it goes with the transaction it was set in.
   */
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
    const runKey = opts.sessionKey ?? randomUUID()
    const blockStarts = new Set(opts.blocks && opts.blocks.length > 1 ? opts.blocks : [])
    const blocks = blockStarts.size
    statements.forEach((sql, i) => {
      const blocked = this.blockedReadOnly(sql, `Statement ${i + 1}`)
      if (blocked) throw new DatabaseError({ message: blocked, sqlState: '25006', code: '25006', statementIndex: i })
    })
    const refused = refusedInMysqlScript(statements, [...blockStarts])
    if (refused) {
      throw new DatabaseError({
        message: `Statement ${refused.index + 1}: ${refused.reason}. Turn off "One transaction" or run it on its own. Nothing was run.`,
        code: 'ODG_NOT_IN_TRANSACTION',
        statementIndex: refused.index
      })
    }

    const { lease, letOthersIn } = await this.checkoutForScript(runKey)
    const own = lease.owned
    const scope: ScriptTransactionOutcome['scope'] = own ? 'own' : 'savepoint'
    const flight: InFlight = { threadId: lease.conn.threadId ?? 0, cancelled: false }
    this.inFlight.set(runKey, flight)
    /** past this point Stop no longer applies, and one on its way has arrived */
    const settled = async (): Promise<void> => {
      this.inFlight.delete(runKey)
      await flight.killing
    }
    const kept = new Set<string>()
    const outcome = (state: ScriptTransactionOutcome['state'], blocksDone?: number): ScriptTransactionOutcome => ({
      scope,
      state,
      ...(blocks ? { blocks, blocksDone } : {}),
      ...(kept.size ? { notUndone: [...kept].join(' and ') } : {})
    })
    /** the last statement's warnings: what a rollback had to leave as it is */
    const noteKept = async (): Promise<void> => {
      const r = await run(lease.conn, 'SHOW WARNINGS').catch(() => undefined)
      for (const w of r?.rows ?? []) {
        if (Number(w.Code) === ER_WARNING_NOT_COMPLETE_ROLLBACK) kept.add('changes to tables without transactions (MyISAM, for example)')
        // on a connection of its own they are gone with it
        else if (!own && TEMP_TABLE_WARNINGS.has(Number(w.Code))) kept.add('temporary tables created or dropped')
      }
    }
    const back = async (sql: string): Promise<void> => {
      const r = await run(lease.conn, sql)
      if (r.header?.warningStatus) await noteKept()
    }
    let keep = false
    let broken = false
    try {
      try {
        if (own) await run(lease.conn, this.readOnly ? 'START TRANSACTION READ ONLY' : 'START TRANSACTION')
        await run(lease.conn, 'SAVEPOINT odg_script')
      } catch (err) {
        broken = own || isFatal(err)
        throw new DatabaseError({ ...toMysqlError(err), transaction: outcome(broken && !own ? 'all-undone' : 'rolled-back') })
      }
      let last: ExecuteResult | undefined
      let lastRows: ExecuteResult | undefined
      let block = -1
      let current = 0
      /** a statement runs that could end the transaction itself */
      let guarded = false
      try {
        for (current = 0; current < statements.length; current++) {
          if (flight.cancelled) throw cancelledError()
          if (blockStarts.has(current)) {
            if (block >= 0) await run(lease.conn, 'RELEASE SAVEPOINT odg_block')
            await run(lease.conn, 'SAVEPOINT odg_block')
            block++
          }
          const sql = statements[current]
          if (mayEndMysqlTransaction(sql)) {
            await run(lease.conn, 'SAVEPOINT odg_guard')
            guarded = true
          }
          const res = await this.runInScript(lease, flight, sql, pageSize)
          if (guarded) {
            await run(lease.conn, 'RELEASE SAVEPOINT odg_guard').catch((err) => {
              if ((err as MysqlErrorLike).errno !== ER_NO_SUCH_THING) throw err
              throw new DatabaseError({
                message: 'The statement ended the transaction from inside (a procedure with its own COMMIT or ROLLBACK, for example), so the script stopped here.',
                code: 'ODG_TRANSACTION_ENDED'
              })
            })
            guarded = false
          }
          last = res
          if (res.page) lastRows = { ...res, resultStatementIndex: current }
          await opts.record?.(sql, res)
        }
        await settled()
        if (flight.cancelled) throw cancelledError()
      } catch (err) {
        await settled()
        const index = Math.min(current, statements.length - 1)
        const lost = isFatal(err)
        // before anything else runs: a deadlock's own rollback says here what it left
        if (!lost && !(err instanceof DatabaseError)) await noteKept()
        const info = { ...toMysqlError(err, statements[index], flight.cancelled) }
        await opts.record?.(statements[index] ?? '', undefined, info)
        const failure = (transaction: ScriptTransactionOutcome): DatabaseError =>
          new DatabaseError({ ...info, message: `Statement ${index + 1} failed: ${info.message}`, statementIndex: index, transaction })
        // a failed block is undone alone; the blocks before it stay for the user to decide.
        // Stop always undoes the whole script.
        const canKeep = own ? !this.txnLease && !this.beginning && !this.disposed : true
        if (block > 0 && !flight.cancelled && !lost && canKeep) {
          const undone = await back('ROLLBACK TO SAVEPOINT odg_block')
            .then(() => run(lease.conn, 'RELEASE SAVEPOINT odg_script'))
            .then(() => true, () => false)
          if (undone) {
            if (own && !this.txnLease && !this.beginning) {
              // the session's open transaction now: the In Txn chip commits or rolls it back
              this.txnLease = lease
              this.txnStartedAt = Date.now()
              keep = true
            }
            if (!own || keep) throw failure(outcome('partial', block))
          }
        }
        let state: ScriptTransactionOutcome['state'] = 'rolled-back'
        try {
          await back('ROLLBACK TO SAVEPOINT odg_script')
          await run(lease.conn, own ? 'ROLLBACK' : 'RELEASE SAVEPOINT odg_script')
        } catch {
          // the savepoint is gone, and with it the transaction. A plain statement can only
          // lose it to a rollback (deadlock, lost connection); inside a procedure who knows
          broken = true
          state = guarded ? 'ended' : own ? 'rolled-back' : 'all-undone'
        }
        throw failure(outcome(state, blocks && state === 'rolled-back' ? Math.max(0, block) : undefined))
      }
      try {
        await run(lease.conn, own ? 'COMMIT' : 'RELEASE SAVEPOINT odg_script')
      } catch (err) {
        const info = toMysqlError(err)
        await opts.record?.(own ? 'COMMIT' : 'RELEASE SAVEPOINT odg_script', undefined, info)
        broken = true
        // a connection lost during COMMIT: nobody can say whether it arrived
        const state = isFatal(err) ? (own ? 'ended' : 'all-undone') : own ? 'rolled-back' : 'ended'
        throw new DatabaseError({ ...info, message: `Commit failed: ${info.message}`, transaction: outcome(state) })
      }
      const result = lastRows ?? last ?? { kind: 'UTILITY' as const, sql: '', durationMs: 0 }
      return { ...result, durationMs: Date.now() - startedAt, transaction: outcome('committed', blocks || undefined) }
    } finally {
      await settled()
      this.browseCounts.clear()
      this.tableKeys.clear()
      // never back to the pool: a procedure may have left a transaction of its own open
      if (!own && broken) this.dropTxn(true)
      letOthersIn()
      if (!keep) lease.release(broken)
    }
  }

  /**
   * The connection for a script. In the user's transaction their other tabs
   * wait until the script ends: a statement of theirs in between would be
   * undone with it, and a Commit would cut it in half.
   */
  private async checkoutForScript(key: string): Promise<{ lease: Lease; letOthersIn: () => void }> {
    let txn: Lease | undefined
    for (;;) {
      const lease = await this.checkout(key, { txn })
      if (lease.owned) return { lease, letOthersIn: () => undefined }
      txn = this.txnLease!
      if (this.txnExport) {
        // another one got in first
        lease.release()
        continue
      }
      let done!: () => void
      const gate = new Promise<void>((resolve) => (done = resolve))
      this.txnExport = gate
      const letOthersIn = (): void => {
        if (this.txnExport === gate) this.txnExport = null
        done()
      }
      try {
        // an import or a save already at work ends first: its savepoint and the script's would mix
        await this.quiet(txn, 1, key)
        if (this.txnLease !== txn) throw txnGone()
        return { lease, letOthersIn }
      } catch (err) {
        lease.release()
        letOthersIn()
        throw err
      }
    }
  }

  /** one statement of a script transaction; a SELECT is read to its end and shows its first page */
  private async runInScript(lease: Lease, flight: InFlight, sql: string, pageSize: number): Promise<ExecuteResult> {
    const startedAt = Date.now()
    const c = classifyStatement(sql, 'mysql')
    if (c.kind !== 'SELECT' || !c.producesResult) {
      const res = await run(lease.conn, sql)
      await this.noteSession(lease, c.keyword, sql)
      return this.inlineResult(res, sql, c.kind, startedAt)
    }
    const stream = new RowStream(lease.conn, sql)
    await stream.start()
    const fields = stream.fields
    // SELECT … INTO
    if (!fields) return { kind: 'UTILITY', sql, durationMs: Date.now() - startedAt, message: 'SELECT complete' }
    const first = await stream.take(pageSize)
    let total = first.length
    while (!stream.exhausted) {
      const chunk = await stream.take(5000)
      if (chunk.length === 0) break
      total += chunk.length
    }
    // SLEEP ends normally on KILL QUERY
    if (flight.cancelled) throw cancelledError()
    const columns = columnsOf(fields)
    const rows = first.map((r, i) => ({ __rowId: i + 1, ...plainRow(r, fields) }))
    return {
      kind: 'SELECT',
      sql,
      durationMs: Date.now() - startedAt,
      columns,
      page: { columns, rows, hasMore: false, fetched: rows.length, totalRows: total },
      totalRows: total,
      rowsAffected: 0
    }
  }

  // -------------------------------------------------------------------------
  // Results
  // -------------------------------------------------------------------------

  /** the connections open results may hold */
  private resultLimit(): number {
    return Math.max(1, Number(this.options.connectionLimit) - POOL_RESERVE)
  }

  private async evictResults(incoming = 1): Promise<void> {
    const open = [...this.results.entries()]
      .filter(([id, r]) => r.stream && r.lease?.owned && !this.inFlight.has(id))
      .sort((a, b) => a[1].lastAccessAt - b[1].lastAccessAt)
    const count = [...this.results.values()].filter((r) => r.stream && r.lease?.owned).length
    let excess = count + incoming - this.resultLimit()
    for (const [, r] of open) {
      if (excess <= 0) break
      this.stopStream(r)
      excess--
    }
  }

  /** closes a result's connection; the result can still re-run to page on */
  private stopStream(r: ResultSession): void {
    if (!r.stream) return
    r.stream = undefined
    const lease = r.lease
    r.lease = undefined
    // mid-result: closing the connection is the only way to stop the server sending
    lease?.release(true)
  }

  /** a stream on a connection of its own, past its column list */
  private async startStream(sql: string): Promise<{ stream: RowStream; lease: Lease }> {
    const lease = await this.checkout()
    if (!lease.owned) {
      lease.release()
      throw new DatabaseError({
        message: 'This result came from outside the open transaction — run the query again to page it.',
        code: 'EFORGE_SESSION_GONE'
      })
    }
    const stream = new RowStream(lease.conn, sql)
    try {
      await stream.start()
    } catch (err) {
      lease.release(true)
      throw err
    }
    return { stream, lease }
  }

  private async openResult(
    sessionId: string,
    sql: string,
    pageSize: number
  ): Promise<{ page: QueryPage | null; warning?: string }> {
    await this.closeSession(sessionId)

    if (this.txnLease) return this.openInTransaction(sessionId, sql, pageSize)

    await this.evictResults()
    const lease = await this.checkout()
    if (!lease.owned) {
      // a transaction was opened in the meantime
      lease.release()
      return this.openInTransaction(sessionId, sql, pageSize)
    }
    const flight: InFlight = { threadId: lease.conn.threadId ?? 0, cancelled: false }
    this.inFlight.set(sessionId, flight)
    let stream: RowStream | undefined
    try {
      stream = new RowStream(lease.conn, sql)
      await stream.start()
      if (!stream.fields) {
        lease.release()
        return { page: null }
      }
      const columns = columnsOf(stream.fields)
      const raw = await stream.take(pageSize)
      const rows = raw.map((r, i) => ({ __rowId: i + 1, ...plainRow(r, stream!.fields!) }))
      const more = await stream.hasMore()
      if (flight.cancelled) throw cancelledError()
      const session: ResultSession = {
        sql,
        columns,
        position: rows.length,
        fetched: rows.length,
        lastAccessAt: Date.now()
      }
      if (more) {
        session.stream = stream
        session.lease = lease
      } else {
        session.totalRows = rows.length
        lease.release()
      }
      this.results.set(sessionId, session)
      if (more) {
        void this.evictResults(0)
        this.startCount(sessionId, sql)
      }
      return { page: { columns, rows, hasMore: more, fetched: rows.length, totalRows: session.totalRows } }
    } catch (err) {
      lease.release(true)
      throw new DatabaseError(toMysqlError(err, sql, flight.cancelled))
    } finally {
      this.inFlight.delete(sessionId)
    }
  }

  /** inside the user's transaction: read the whole result into memory, up to a cap */
  private async openInTransaction(
    sessionId: string,
    sql: string,
    pageSize: number
  ): Promise<{ page: QueryPage | null; warning?: string }> {
    const lease = await this.checkout(sessionId)
    if (lease.owned) {
      // it was committed or rolled back in the meantime
      lease.release()
      return this.openResult(sessionId, sql, pageSize)
    }
    const flight: InFlight = { threadId: lease.conn.threadId ?? 0, cancelled: false }
    this.inFlight.set(sessionId, flight)
    try {
      const stream = new RowStream(lease.conn, sql)
      await stream.start()
      if (!stream.fields) return { page: null }
      const fields = stream.fields
      const all: Record<string, unknown>[] = []
      let total = 0
      while (!stream.exhausted) {
        const chunk = await stream.take(5000)
        total += chunk.length
        for (const r of chunk) if (all.length < TXN_RESULT_ROW_CAP) all.push(plainRow(r, fields))
        if (chunk.length === 0) break
      }
      const columns = columnsOf(fields)
      this.results.set(sessionId, {
        sql,
        columns,
        position: 0,
        fetched: Math.min(pageSize, all.length),
        totalRows: all.length,
        memory: all,
        missing: total - all.length,
        lastAccessAt: Date.now()
      })
      const rows = all.slice(0, pageSize).map((r, i) => ({ __rowId: i + 1, ...r }))
      const warning =
        total > all.length
          ? `Inside a transaction results are held in memory: showing the first ${all.length.toLocaleString()} of ${total.toLocaleString()} rows.`
          : undefined
      return {
        page: { columns, rows, hasMore: all.length > rows.length, fetched: rows.length, totalRows: all.length },
        warning
      }
    } catch (err) {
      if (isFatal(err)) this.dropTxn(true)
      else await this.noticeTxnEnd(lease.conn, err, 'SELECT', flight.cancelled, sql)
      throw new DatabaseError(toMysqlError(err, sql, flight.cancelled))
    } finally {
      this.inFlight.delete(sessionId)
      lease.release()
    }
  }

  /**
   * After a failed statement inside the user's transaction: the server may
   * have ended the transaction anyway (a DDL commits before it runs; a
   * deadlock rolls everything back). Then the app's transaction ends too and
   * the error says what happened; otherwise this returns and the caller
   * reports the plain error.
   */
  private async noticeTxnEnd(
    conn: PoolConnection,
    err: unknown,
    keyword: string,
    cancelled: boolean,
    sql: string
  ): Promise<void> {
    if (!this.txnLease || this.txnLease.conn !== conn) return
    const ended = await run(conn, 'DO 0')
      .then((r) => r.header !== undefined && (r.header.serverStatus & SERVER_STATUS_IN_TRANS) === 0)
      .catch(() => false)
    if (!ended) return
    this.dropTxn()
    const info = toMysqlError(err, sql, cancelled)
    const errno = (err as { errno?: number }).errno
    const note =
      errno === ER_LOCK_DEADLOCK
        ? 'MySQL rolled back the whole transaction (deadlock): the earlier statements in it were undone.'
        : IMPLICIT_COMMIT_KEYWORDS.has(keyword.toUpperCase())
          ? IMPLICIT_COMMIT
          : 'The transaction ended on the server. A new statement runs outside any transaction.'
    throw new DatabaseError({ ...info, message: `${info.message}\n${note}` })
  }

  async fetchPage(sessionId: string, pageSize?: number, pageNumber?: number): Promise<QueryPage> {
    const n = Math.min(pageSize ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
    const r = this.results.get(sessionId)
    if (!r) {
      throw new DatabaseError({ message: 'Result set expired — run the query again to continue browsing.', code: 'EFORGE_SESSION_GONE' })
    }
    r.lastAccessAt = Date.now()
    const offset = pageNumber !== undefined ? (pageNumber - 1) * n : r.fetched

    if (r.memory) {
      const rows = r.memory.slice(offset, offset + n).map((row, i) => ({ __rowId: offset + i + 1, ...row }))
      if (pageNumber === undefined) r.fetched = offset + rows.length
      return {
        columns: r.columns,
        rows,
        hasMore: offset + rows.length < r.memory.length,
        fetched: pageNumber === undefined ? r.fetched : rows.length,
        totalRows: r.memory.length
      }
    }

    const flight: InFlight = { threadId: 0, cancelled: false }
    this.inFlight.set(sessionId, flight)
    try {
      // rows behind the stream, or no stream: read again from the start
      if (!r.stream || offset < r.position) {
        this.stopStream(r)
        if (this.txnLease) {
          throw new DatabaseError({
            message: 'This result came from outside the open transaction — run the query again to page it.',
            code: 'EFORGE_SESSION_GONE'
          })
        }
        await this.evictResults()
        const started = await this.startStream(r.sql)
        r.stream = started.stream
        r.lease = started.lease
        r.position = 0
      }
      flight.threadId = r.lease?.conn.threadId ?? 0
      const stream = r.stream!
      const fields = stream.fields ?? []
      await stream.skip(offset - r.position)
      const raw = await stream.take(n)
      r.position = offset + raw.length
      const rows: ResultRow[] = raw.map((row, i) => ({ __rowId: offset + i + 1, ...plainRow(row, fields) }))
      const more = await stream.hasMore()
      if (!more) {
        r.totalRows = r.position
        this.stopStream(r)
      }
      if (pageNumber === undefined) r.fetched = r.position
      return {
        columns: r.columns,
        rows,
        hasMore: r.totalRows !== undefined ? offset + rows.length < r.totalRows : more,
        fetched: pageNumber === undefined ? r.fetched : rows.length,
        totalRows: r.totalRows
      }
    } catch (err) {
      this.stopStream(r)
      throw new DatabaseError(toMysqlError(err, r.sql, flight.cancelled))
    } finally {
      this.inFlight.delete(sessionId)
    }
  }

  async totalRows(sessionId: string): Promise<number | undefined> {
    const job = this.countJobs.get(sessionId)
    if (job) return job.promise
    return this.results.get(sessionId)?.totalRows
  }

  private startCount(sessionId: string, sql: string): void {
    if (this.countJobs.has(sessionId)) return
    const job: CountJob = { cancelled: false, promise: Promise.resolve(undefined) }
    job.promise = (async () => {
      if (!this.poolHasFree()) return undefined
      const total = await this.countRows(sql, QUERY_COUNT_TIMEOUT_MS, (f) => {
        if (f && job.cancelled) throw new Error('count cancelled')
        job.inFlight = f
      })
      if (job.cancelled) return undefined
      const r = this.results.get(sessionId)
      if (r && total !== undefined) r.totalRows = total
      return total
    })()
      .catch(() => undefined)
      .finally(() => {
        if (this.countJobs.get(sessionId) === job) this.countJobs.delete(sessionId)
      })
    this.countJobs.set(sessionId, job)
  }

  private async cancelCount(sessionId: string): Promise<void> {
    const job = this.countJobs.get(sessionId)
    if (!job) return
    job.cancelled = true
    this.countJobs.delete(sessionId)
    if (job.inFlight) await this.kill(job.inFlight.threadId).catch(() => undefined)
  }

  private poolHasFree(): boolean {
    const p = this.pool as unknown as { _allConnections?: { length: number }; _freeConnections?: { length: number } }
    const all = p._allConnections?.length ?? 0
    const free = p._freeConnections?.length ?? 0
    return free > 0 || all < Number(this.options.connectionLimit)
  }

  /** exact row count of a query, or undefined past `timeoutMs` */
  private async countRows(sql: string, timeoutMs: number, onFlight?: (f: InFlight | undefined) => void): Promise<number | undefined> {
    try {
      const body = sql.trim().replace(/;+\s*$/, '')
      const lease = await this.checkout(undefined, { anywhere: true })
      try {
        onFlight?.({ threadId: lease.conn.threadId ?? 0, cancelled: false })
        const r = await run(
          lease.conn,
          `SELECT /*+ MAX_EXECUTION_TIME(${Math.max(1, Math.round(timeoutMs))}) */ COUNT(*) AS n FROM (${body}) AS _odg_count`
        )
        const n = Number(r.rows?.[0]?.n)
        return Number.isFinite(n) ? n : undefined
      } finally {
        onFlight?.(undefined)
        lease.release()
      }
    } catch {
      return undefined
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.cancelCount(sessionId)
    const r = this.results.get(sessionId)
    if (!r) return
    this.stopStream(r)
    this.results.delete(sessionId)
  }

  /** results idle too long give back their connection (they can re-run later) */
  async sweepExpiredSessions(maxIdleMs: number): Promise<string[]> {
    const now = Date.now()
    const swept: string[] = []
    for (const [id, r] of this.results) {
      if (r.stream && now - r.lastAccessAt > maxIdleMs && !this.inFlight.has(id)) {
        this.stopStream(r)
        swept.push(id)
      }
    }
    // keep the SQL of old results for paging and export, within reason
    if (this.results.size > 300) {
      const old = [...this.results.entries()].sort((a, b) => a[1].lastAccessAt - b[1].lastAccessAt).slice(0, 100)
      for (const [id] of old) await this.closeSession(id)
    }
    return swept
  }

  // -------------------------------------------------------------------------
  // Cancel
  // -------------------------------------------------------------------------

  async cancel(sessionId: string): Promise<CancelResult> {
    const leave = this.waiting.get(sessionId)
    if (leave) {
      leave()
      return { canceled: true, message: 'The query was waiting and will not run.' }
    }
    const flight = this.inFlight.get(sessionId)
    if (!flight || !flight.threadId) return { canceled: false, message: 'No running query for this session.' }
    flight.cancelled = true
    try {
      const kill = this.kill(flight.threadId)
      flight.killing = kill.catch(() => undefined)
      await kill
      return { canceled: true, message: 'Cancellation request sent to the server.' }
    } catch (err) {
      return { canceled: false, message: `Could not cancel: ${toMysqlError(err).message}` }
    }
  }

  /** KILL QUERY from a connection of its own: the pool may be full */
  private kill(threadId: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const c = mysql.createConnection({ ...this.options, connectionLimit: undefined, maxIdle: undefined, idleTimeout: undefined } as never)
      c.on('error', () => undefined)
      c.query(`KILL QUERY ${Number(threadId)}`, (err) => {
        c.end(() => undefined)
        if (err) reject(err)
        else resolve()
      })
    })
  }

  // -------------------------------------------------------------------------
  // Transactions
  // -------------------------------------------------------------------------

  async txnStatus(): Promise<TransactionStatus> {
    return { connectionId: this.connectionId, state: this.txnLease ? 'open' : 'none', startedAt: this.txnStartedAt ?? undefined }
  }

  async begin(sql = 'START TRANSACTION'): Promise<void> {
    if (this.txnLease || this.beginning) throw new DatabaseError({ message: 'A transaction is already open.' })
    this.beginning = true
    try {
      const lease = await this.takePooled()
      try {
        await this.useCurrentDb(lease.conn)
        await run(lease.conn, this.readOnly ? 'START TRANSACTION READ ONLY' : sql)
      } catch (err) {
        lease.release(true)
        throw new DatabaseError(toMysqlError(err))
      }
      this.txnLease = lease
      this.txnStartedAt = Date.now()
      // results read before the transaction must not page on its connection
      for (const r of this.results.values()) if (r.lease && !r.lease.owned) this.stopStream(r)
    } finally {
      this.beginning = false
    }
  }

  async commit(): Promise<void> {
    await this.endTxn('COMMIT')
  }

  async rollback(): Promise<void> {
    await this.endTxn('ROLLBACK')
  }

  private async endTxn(sql: 'COMMIT' | 'ROLLBACK'): Promise<void> {
    while (this.txnEnding) await this.txnEnding
    const lease = this.txnLease
    if (!lease) throw new DatabaseError({ message: 'No transaction is open.' })
    let ended!: () => void
    this.txnEnding = new Promise<void>((resolve) => (ended = resolve))
    let broken = false
    let mine = false
    try {
      // what was started before belongs to the transaction. The connection must not go
      // back to the pool with a statement still on its way: its answer would never come
      do {
        while (this.txnExport) {
          await this.txnExport
          // those that waited too get in first
          await new Promise((resolve) => setImmediate(resolve))
        }
        await this.quiet(lease, 0)
      } while (this.txnExport)
      if (this.txnLease !== lease) throw new DatabaseError({ message: 'The transaction had already ended.' })
      mine = true
      this.txnLease = null
      this.txnStartedAt = null
      await run(lease.conn, sql)
    } catch (err) {
      broken = true
      throw new DatabaseError(toMysqlError(err))
    } finally {
      if (mine) lease.release(broken)
      this.txnEnding = null
      ended()
    }
  }

  /** the transaction ended by itself (implicit commit, lost connection) */
  private dropTxn(broken = false): void {
    const lease = this.txnLease
    this.txnLease = null
    this.txnStartedAt = null
    lease?.release(broken)
  }

  // -------------------------------------------------------------------------
  // Table browse
  // -------------------------------------------------------------------------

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
    const table = target.table
    const schema = target.schema
    const startedAt = Date.now()
    const baseSql = buildBrowseSql(schema, table, filters, 'mysql')
    const where = buildWhereClause(filters, 'mysql')
    const from = `FROM ${qualifiedName('mysql', schema, table)}`
    let sort = options?.sort ?? null
    const filtered = (filters ?? []).some((f) => f.enabled)
    const sessionId = randomUUID()
    let allSql = baseSql
    let sql = `${baseSql}\nLIMIT ${size} OFFSET ${offset}`
    let paging: BrowsePaging = { key: [], how: page > 1 ? 'offset' : 'start', sort: sort ?? undefined }

    const count = (): Promise<{ total?: number; estimated: boolean }> =>
      this.browseRowCount(schema, table, baseSql, filtered, page > 1)
    const toEnd = Boolean(options?.toEnd && page > 1)
    const endCount = toEnd ? await count() : undefined

    const loadPage = async (): Promise<RunResult> => {
      const lease = await this.checkout(undefined, { anywhere: true })
      const flight: InFlight = { threadId: lease.conn.threadId ?? 0, cancelled: false }
      this.inFlight.set(sessionId, flight)
      try {
        const info = await this.tableKey(lease, schema, table)
        if (sort && !(sort.column in info.notNull)) sort = null
        const key = info.key
        const terms: OrderTerm[] = orderTerms(key, sort, sort ? !info.notNull[sort.column] : true).map((t) => {
          const cast = mysqlKeysetCast(info.types[t.column] ?? '')
          return cast ? { ...t, cast } : t
        })
        // a column whose values can't be compared as they read back pages by OFFSET
        const exact = terms.every((t) => mysqlKeysetCast(info.types[t.column] ?? '') !== null)
        const bounds = options?.bounds && saneBounds(options.bounds, terms.length)
        const plan: PagePlan | { how: 'end' } =
          !key.length || !exact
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
        let params: string[] = []
        if (plan.how === 'after') {
          const p = afterPredicate(terms, plan.values, 1, 'mysql')
          conds.push(p.sql)
          params = p.params
          skip = plan.offset
        } else if (plan.how === 'before') {
          order = reversed(terms)
          const p = afterPredicate(order, plan.values, 1, 'mysql')
          conds.push(p.sql)
          params = p.params
        } else if (plan.how === 'end') {
          order = reversed(terms)
          if (endCount?.total !== undefined && !endCount.estimated) {
            limit = Math.max(1, Math.min(size, endCount.total - offset))
          }
        } else if (plan.how === 'offset') {
          skip = plan.offset
        }
        const orderSql = terms.length ? `\nORDER BY ${orderByClause(order, 'mysql')}` : ''
        const keyset = key.length > 0 && exact
        const values = keyset ? `, ${orderValueColumns(terms, ORDER_VALUE_PREFIX, 'mysql')}` : ''
        const whereSql = conds.length ? `\nWHERE ${conds.join(' AND ')}` : ''
        // MySQL keyset values come inline as literals (see afterPredicate): no params
        const res = await run(
          lease.conn,
          `SELECT *${values} ${from}${whereSql}${orderSql}\nLIMIT ${limit}${skip ? ` OFFSET ${skip}` : ''}`
        )
        const rows = res.rows ?? []
        if (plan.how === 'before' || plan.how === 'end') rows.reverse()
        allSql = `${baseSql}${terms.length ? `\nORDER BY ${orderByClause(terms, 'mysql')}` : ''}`
        sql = `${allSql}\nLIMIT ${size} OFFSET ${offset}`
        paging = { key: keyset ? key : [], how: plan.how, sort: sort ?? undefined }
        if (keyset) {
          const valuesOf = (row: Record<string, unknown>): OrderValues =>
            terms.map((_, i) => {
              const v = row[ORDER_VALUE_PREFIX + i]
              return v === null || v === undefined ? null : String(v)
            })
          paging = {
            key,
            sort: sort ?? undefined,
            how: plan.how,
            first: rows.length ? valuesOf(rows[0]) : undefined,
            last: rows.length ? valuesOf(rows[rows.length - 1]) : undefined
          }
          for (const row of rows) for (let i = 0; i < terms.length; i++) delete row[ORDER_VALUE_PREFIX + i]
          res.fields = res.fields?.filter((f) => !f.name.startsWith(ORDER_VALUE_PREFIX))
        }
        res.rows = rows
        return res
      } catch (err) {
        throw new DatabaseError(toMysqlError(err, undefined, flight.cancelled))
      } finally {
        this.inFlight.delete(sessionId)
        lease.release()
      }
    }
    const fks = (): Promise<ForeignKeyRef[]> =>
      this.withLease((l) => mysqlForeignKeys(this.q(l), schema, table)).catch(() => [] as ForeignKeyRef[])

    let res: RunResult
    let counted: { total?: number; estimated: boolean }
    let foreignKeys: ForeignKeyRef[]
    if (this.txnLease) {
      res = await loadPage()
      counted = await count()
      foreignKeys = await fks()
    } else {
      ;[res, counted, foreignKeys] = await Promise.all([loadPage(), count(), fks()])
    }
    const fields = res.fields ?? []
    const columns = columnsOf(fields)
    const rows: ResultRow[] = (res.rows ?? []).map((r, i) => ({ ...plainRow(r, fields), __rowId: offset + i + 1 }))
    const totalRows = counted.total
    const hasMore = totalRows !== undefined && !counted.estimated ? offset + rows.length < totalRows : rows.length === size
    // kept so the page, or the whole table, can be exported
    this.results.set(sessionId, { sql, allSql, columns, position: 0, fetched: rows.length, lastAccessAt: Date.now() })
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

  private async tableKey(lease: Lease, schema: string, table: string): Promise<Awaited<ReturnType<typeof mysqlTableKey>>> {
    const id = JSON.stringify([schema, table])
    const hit = this.tableKeys.get(id)
    if (hit && Date.now() - hit.at < TABLE_KEY_TTL_MS) return hit.info
    const info = await mysqlTableKey(this.q(lease), schema, table)
    if (this.tableKeys.size > 200) this.tableKeys.clear()
    this.tableKeys.set(id, { info, at: Date.now() })
    return info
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
    const estimate = filtered
      ? undefined
      : await this.withLease((l) => mysqlEstimateRows(this.q(l), schema, table)).catch(() => undefined)
    let result: { total?: number; estimated: boolean }
    if (estimate !== undefined && estimate >= EXACT_COUNT_LIMIT) {
      result = { total: estimate, estimated: true }
    } else {
      const exact = await this.countRows(baseSql, BROWSE_COUNT_TIMEOUT_MS)
      result = exact !== undefined ? { total: exact, estimated: false } : { total: estimate, estimated: estimate !== undefined }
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
    const asText = req.format !== 'json'
    if (r.memory) {
      // these were parsed when they were read: JSON text again, a string in its quotes
      const json = asText ? r.columns.filter((c) => /^json$/i.test(c.dataType)).map((c) => c.name) : []
      const rows = json.length
        ? r.memory.map((row) => ({ ...row, ...Object.fromEntries(json.map((k) => [k, row[k] == null ? null : JSON.stringify(row[k])])) }))
        : r.memory
      let at = 0
      const res = await streamExport(
        {
          columns: r.columns,
          fetchNextPage: async (max) => {
            const page = rows.slice(at, at + max)
            at += page.length
            return { rows: page, hasMore: at < rows.length }
          }
        },
        req,
        hooks
      )
      return r.missing ? { ...res, missingRows: r.missing } : res
    }
    return this.exportStream(sql, req, hooks)
  }

  /**
   * The full result, read again from the start: on a connection of its own, or
   * in the user's open transaction, where its uncommitted rows are. A stream
   * keeps its connection busy, so the transaction's other statements wait
   * (checkout). One SELECT is one snapshot.
   */
  private async exportStream(sql: string, req: ExportRequest, hooks: ExportHooks): Promise<ExportResult> {
    while (this.txnEnding || this.txnExport) await (this.txnEnding ?? this.txnExport)
    let done = (): void => undefined
    const txn = this.txnLease
    if (txn) {
      this.txnExport = new Promise<void>((resolve) => {
        done = () => {
          this.txnExport = null
          resolve()
        }
      })
    }
    let lease: Lease | undefined
    let stream: RowStream | undefined
    let killing: Promise<unknown> | undefined
    const interrupt = (): void => {
      if (stream && !stream.ended && !killing) killing = this.kill(lease?.conn.threadId ?? 0).catch(() => undefined)
      // a connection of its own is closed anyway: don't wait for the server
      if (!txn) stream?.abandon(exportStopped())
    }
    hooks.signal?.addEventListener('abort', interrupt, { once: true })
    // the connection is closed under it: nothing more will arrive
    const closed = (): void => stream?.abandon(new DatabaseError({ message: 'The connection was closed.' }))
    this.exportStops.add(closed)
    try {
      lease = txn ?? (await this.checkout())
      // statements sent earlier in the transaction end first: Stop must not hit one of them
      if (txn) await run(lease.conn, 'DO 0')
      if (hooks.signal?.aborted) throw exportStopped()
      stream = new RowStream(lease.conn, sql, req.format !== 'json')
      await stream.start()
      const fields = stream.fields ?? []
      const columns = columnsOf(fields)
      const reading = stream
      const res = await streamExport(
        {
          columns,
          fetchNextPage: async (max) => {
            const raw = await reading.take(max)
            return { rows: raw.map((row) => plainRow(row, fields)), hasMore: !reading.exhausted }
          }
        },
        req,
        hooks
      )
      return txn ? { ...res, inTransaction: true } : res
    } catch (err) {
      if (txn && stream) {
        // what is left of the result must be out of the way before the next statement
        interrupt()
        await killing
        await stream.drain()
        const e = stream.error
        if (e && isFatal(e)) this.dropTxn(true)
        else if (e) await this.noticeTxnEnd(txn.conn, e, 'SELECT', Boolean(killing), sql)
      }
      if (hooks.signal?.aborted) throw exportStopped()
      throw err instanceof DatabaseError ? err : new DatabaseError(toMysqlError(err, sql))
    } finally {
      hooks.signal?.removeEventListener('abort', interrupt)
      this.exportStops.delete(closed)
      await killing
      if (!txn) lease?.release(true)
      done()
    }
  }

  /**
   * Several tables from one snapshot, on a connection of its own that is closed
   * afterwards. Only engines with transactions have snapshots; the others are named.
   */
  async readTables(req: TableReadRequest, use: (reader: TableReader) => Promise<void>): Promise<void> {
    if (this.txnLease || this.beginning) throw refusedInOpenTransaction()
    const { schema, signal } = req
    const lease = await this.takePooled()
    const conn = lease.conn
    let stream: RowStream | undefined
    let killing: Promise<unknown> | undefined
    let broken = false
    const interrupt = (): void => {
      if (!killing) killing = this.kill(conn.threadId ?? 0).catch(() => undefined)
      stream?.abandon(exportStopped())
    }
    const closed = (): void => {
      broken = true
      stream?.abandon(new DatabaseError({ message: 'The connection was closed.' }))
    }
    signal?.addEventListener('abort', interrupt, { once: true })
    this.exportStops.add(closed)
    try {
      if (signal?.aborted) throw exportStopped()
      const engines = await run(
        conn,
        `SELECT t.TABLE_NAME AS name FROM information_schema.TABLES t JOIN information_schema.ENGINES e ON e.ENGINE = t.ENGINE
          WHERE t.TABLE_SCHEMA = ? AND t.TABLE_TYPE <> 'VIEW' AND COALESCE(e.TRANSACTIONS, 'NO') <> 'YES'`,
        [schema]
      )
      await run(conn, `SET SESSION lock_wait_timeout = ${EXPORT_LOCK_WAIT_S}`)
      // READ COMMITTED as the server's default would ignore the snapshot
      await run(conn, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
      await run(conn, 'START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
      const driver = this
      await use({
        loose: (engines.rows ?? []).map((r) => String(r.name)),
        get broken() {
          return broken || driver.disposed
        },
        read: async (table, consume) => {
          try {
            await run(conn, 'SAVEPOINT odg_table')
            const info = await this.tableKey(lease, schema, table)
            const terms = orderTerms(info.key, null, true).map((t) => {
              const cast = mysqlKeysetCast(info.types[t.column] ?? '')
              return cast ? { ...t, cast } : t
            })
            const order = terms.length ? `\nORDER BY ${orderByClause(terms, 'mysql')}` : ''
            if (signal?.aborted) throw exportStopped()
            const reading = new RowStream(conn, buildBrowseSql(schema, table, undefined, 'mysql') + order, req.text)
            stream = reading
            await reading.start()
            const fields = reading.fields ?? []
            return await consume({
              columns: columnsOf(fields),
              fetchNextPage: async (max) => {
                const raw = await reading.take(max)
                return { rows: raw.map((row) => plainRow(row, fields)), hasMore: !reading.exhausted }
              }
            })
          } catch (err) {
            if (err instanceof DatabaseError) throw err
            const info = toMysqlError(err)
            if (info.code === '1205') {
              throw new DatabaseError({ ...info, message: `Another session has this table locked. Waited ${EXPORT_LOCK_WAIT_S} seconds for it.` })
            }
            throw new DatabaseError(info)
          } finally {
            const left = stream
            stream = undefined
            if (!signal?.aborted && !broken) {
              if (left && !left.ended) {
                // what is left of the rows must be out of the way of the next table
                await this.kill(conn.threadId ?? 0).catch(() => undefined)
                await left.drain()
              }
              // lets go of the table: nobody waits for it until the last one is done
              await run(conn, 'ROLLBACK TO SAVEPOINT odg_table').catch(() => (broken = true))
            }
          }
        }
      })
    } catch (err) {
      if (signal?.aborted) throw exportStopped()
      throw err instanceof DatabaseError ? err : new DatabaseError(toMysqlError(err))
    } finally {
      signal?.removeEventListener('abort', interrupt)
      this.exportStops.delete(closed)
      await killing
      lease.release(true)
    }
  }

  // -------------------------------------------------------------------------
  // Editing
  // -------------------------------------------------------------------------

  async planForSelect(sql: string, resultColumnNames: string[]): Promise<SafeEditPlan> {
    const classified = classifyStatement(sql, 'mysql')
    return planSafeEdit({
      sql,
      dialect: 'mysql',
      isSelectish: classified.kind === 'SELECT',
      resultColumns: resultColumnNames.map((name) => ({ name, dataType: 'text', nullable: true })),
      lookup: async (schema, table) => {
        const resolved = schema ?? this.currentDb
        if (!resolved) return null
        try {
          const cols = await this.withLease((l) => mysqlColumns(this.q(l), resolved, table))
          if (cols.length === 0) return null
          return {
            schema: resolved,
            columns: cols.map((c) => ({
              name: c.name,
              dataType: c.dataType,
              pk: c.isPk,
              nullable: c.nullable,
              hasDefault: c.defaultValue !== null || c.identity === 'd',
              // binary and bit values show as text the grid can't write back
              generatedAlways: c.generated === true || isBinaryType(c.dataType)
            }))
          }
        } catch {
          return null
        }
      }
    })
  }

  async saveEdits(plan: SafeEditPlan, changes: RowChanges): Promise<SaveEditsResult> {
    if (this.readOnly) {
      throw { message: 'This connection is read-only — data changes are not allowed.', sqlState: '25006', code: '25006' }
    }
    if (!plan.editable || !plan.schema || !plan.table) {
      throw new DatabaseError({ message: 'Result is not safely editable: ' + (plan.reason ?? 'no plan') })
    }
    const schema = plan.schema
    const table = plan.table
    const usedPk = new Set(plan.pkColumns)
    const fullPk = (pkValues: Array<{ column: string; value: unknown }>): Array<{ column: string; value: unknown }> | null => {
      const vals = pkValues.filter((pv) => usedPk.has(pv.column) && pv.value !== null && pv.value !== undefined)
      return vals.length === usedPk.size ? vals : null
    }
    const deletedKeys = new Set(changes.deletes.map((d) => d.rowKey))
    const groups = new Map<number, PendingEdit[]>()
    for (const edit of changes.updates) {
      if (deletedKeys.has(edit.rowKey)) continue
      const arr = groups.get(edit.rowKey) ?? []
      arr.push(edit)
      groups.set(edit.rowKey, arr)
    }
    const readBack = plan.columns.filter((c) => c.fromTable === true).map((c) => ({ key: c.key, column: c.column }))
    const insertableByKey = new Map(plan.columns.map((c) => [c.key, c]))

    const executedStatements: string[] = []
    const insertedRows: SaveEditsResult['insertedRows'] = []
    let updated = 0
    let inserted = 0
    let deleted = 0
    let skipped = 0
    let currentRowKey: number | undefined

    const lease = await this.checkout()
    const inUserTxn = !lease.owned
    let broken = false
    try {
      await run(lease.conn, inUserTxn ? 'SAVEPOINT odg_save_changes' : 'START TRANSACTION')
      try {
        for (const del of changes.deletes) {
          currentRowKey = del.rowKey
          const pk = fullPk(del.pkValues)
          const stmt = pk ? buildMysqlDelete(schema, table, pk) : null
          if (!stmt) {
            skipped++
            continue
          }
          executedStatements.push(stmt.sql)
          const res = await runPrepared(lease.conn, stmt.sql, stmt.params)
          if (res.header?.affectedRows === 1) deleted++
          else skipped++
        }
        for (const [rowKey, rowEdits] of groups) {
          currentRowKey = rowKey
          const pk = fullPk(rowEdits[0].pkValues)
          const setCols = rowEdits.map((e) => ({ column: resolveColumn(plan, e.column), newValue: toParam(plan, e.column, e.newValue) }))
          const stmt = pk ? buildMysqlUpdate(schema, table, setCols, pk) : null
          if (!stmt) {
            skipped++
            continue
          }
          executedStatements.push(stmt.sql)
          // FOUND_ROWS: affectedRows counts matched rows, changed or not
          const res = await runPrepared(lease.conn, stmt.sql, stmt.params)
          if (res.header?.affectedRows === 1) updated++
          else skipped++
        }
        const pkCols = await this.withPkInfo(lease, schema, table)
        for (const ins of changes.inserts) {
          currentRowKey = ins.rowKey
          const values = Object.entries(ins.values)
            .filter(([key]) => insertableByKey.get(key)?.insertable === true)
            .map(([key, value]) => ({ column: resolveColumn(plan, key), value: toParam(plan, key, value) }))
          const stmt = buildMysqlInsert(schema, table, values)
          executedStatements.push(stmt.sql)
          const res = await runPrepared(lease.conn, stmt.sql, stmt.params)
          inserted += res.header?.affectedRows ?? 0
          // no RETURNING: read the row back by its key (AUTO_INCREMENT from insertId)
          const given = new Map(values.map((v) => [v.column, v.value]))
          const pk = pkCols.columns.map((column) => ({
            column,
            value: given.get(column) ?? (column === pkCols.autoIncrement && res.header?.insertId ? String(res.header.insertId) : undefined)
          }))
          let row: Record<string, unknown> = {}
          if (pk.length && pk.every((p) => p.value !== undefined && p.value !== null)) {
            const sel = buildMysqlSelectRow(schema, table, readBack, pk)
            const got = await runPrepared(lease.conn, sel.sql, sel.params)
            if (got.rows?.[0] && got.fields) row = plainRow(got.rows[0], got.fields)
          }
          insertedRows.push({ rowKey: ins.rowKey, row })
        }
        currentRowKey = undefined
        await run(lease.conn, inUserTxn ? 'RELEASE SAVEPOINT odg_save_changes' : 'COMMIT')
        this.browseCounts.clear()
        this.tableKeys.clear()
      } catch (err) {
        if (inUserTxn) {
          await run(lease.conn, 'ROLLBACK TO SAVEPOINT odg_save_changes').catch(() => undefined)
          await run(lease.conn, 'RELEASE SAVEPOINT odg_save_changes').catch(() => undefined)
        } else {
          await run(lease.conn, 'ROLLBACK').catch(() => {
            broken = true
          })
        }
        return {
          updated: 0,
          inserted: 0,
          deleted: 0,
          skipped: 0,
          insertedRows: [],
          executedStatements,
          firstError: toMysqlError(err),
          failedRowKey: currentRowKey
        }
      }
    } catch (err) {
      return { updated: 0, inserted: 0, deleted: 0, skipped: 0, insertedRows: [], executedStatements, firstError: toMysqlError(err) }
    } finally {
      lease.release(broken)
    }
    return { updated, inserted, deleted, skipped, insertedRows, executedStatements }
  }

  private async withPkInfo(lease: Lease, schema: string, table: string): Promise<{ columns: string[]; autoIncrement?: string }> {
    const rows = (
      await run(
        lease.conn,
        `SELECT COLUMN_NAME AS name, EXTRA AS extra FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_KEY = 'PRI' ORDER BY ORDINAL_POSITION`,
        [schema, table]
      )
    ).rows as { name: string; extra: string }[]
    return {
      columns: rows.map((r) => r.name),
      autoIncrement: rows.find((r) => /auto_increment/i.test(r.extra))?.name
    }
  }

  // -------------------------------------------------------------------------
  // Metadata
  // -------------------------------------------------------------------------

  async explore(source: ExploreSource, forceRefresh = false): Promise<ExplorerNode[]> {
    const key = JSON.stringify(source)
    const cached = this.metadataCache.get(key)
    if (!forceRefresh && cached && Date.now() - cached.ts < METADATA_TTL_MS) return cached.nodes
    const nodes = await this.withLease((l) => exploreMysql(this.q(l), source))
    this.metadataCache.set(key, { nodes, ts: Date.now() })
    return nodes
  }

  tableColumns(schema: string, table: string): Promise<TableColumnMeta[]> {
    return this.withLease((l) => mysqlColumns(this.q(l), schema, table))
  }

  async columnsInQuery(schema: string | undefined, table: string): Promise<TableColumnMeta[]> {
    const database = schema ?? this.currentDb
    return database ? this.tableColumns(database, table) : []
  }

  tableStructure(schema: string, table: string): Promise<TableStructureInfo> {
    return this.withLease((l) => mysqlStructure(this.q(l), schema, table))
  }

  searchTables(query: string, loose = false): Promise<TableSearchResult[]> {
    return this.withLease((l) => mysqlSearchTables(this.q(l), query, loose))
  }

  /** result columns carry no table ids on MySQL */
  async foreignKeysForTables(): Promise<RelationForeignKey[]> {
    return []
  }

  // -------------------------------------------------------------------------
  // Not in MySQL phase 1 (the UI hides these)
  // -------------------------------------------------------------------------

  async importFile(
    importId: string,
    input: CopyFileInput,
    mode: 'append' | 'replace',
    onProgress: (rows: number, bytesRead: number, merging?: number) => void
  ): Promise<ImportResult> {
    if (this.readOnly) {
      throw new DatabaseError({ message: 'This connection is read-only — importing data is not allowed.', sqlState: '25006' })
    }
    const startedAt = Date.now()
    const createSql = createSqlFor('mysql', input)
    if (createSql && (this.txnLease || this.beginning)) throw CREATE_IN_TXN()
    const job: ImportJob = { cancelled: false, finishing: false }
    this.imports.set(importId, job)
    let ended = (): void => undefined
    if (createSql) job.cleaned = new Promise<void>((resolve) => (ended = resolve))
    let lease: Lease
    try {
      lease = await this.checkout()
    } catch (err) {
      this.imports.delete(importId)
      ended()
      throw err
    }
    const inUserTxn = !lease.owned
    /** this import made the table, and nothing is saved in it yet */
    let created = false
    let begun = false
    let broken = false
    let restoreMode: string | undefined
    /** the temporary table, which a rollback leaves behind */
    let staged: Staging | undefined
    const cancelled = (): DatabaseError => importCancelled(input)
    try {
      if (createSql) {
        // one was opened while this waited: CREATE TABLE would commit it
        if (inUserTxn) throw CREATE_IN_TXN()
        if (job.cancelled) throw cancelled()
        try {
          await run(lease.conn, createSql)
        } catch (err) {
          throw (err as { errno?: number }).errno === ER_TABLE_EXISTS ? nameTaken(input, toMysqlError(err)) : err
        }
        created = true
      }
      const columns = await mysqlColumns(this.q(lease), input.schema, input.table)
      if (columns.length === 0) throw new DatabaseError({ message: `Table ${input.schema}.${input.table} was not found.` })
      const byName = new Map(columns.map((c) => [c.name, c]))
      const targets = input.mapping.filter((c): c is string => c !== null)
      if (new Set(targets).size !== targets.length) {
        throw new DatabaseError({ message: 'Each table column can be filled from one file column only.' })
      }
      for (const name of targets) {
        const col = byName.get(name)
        if (!col) throw new DatabaseError({ message: `Column "${name}" does not exist in ${input.schema}.${input.table}.` })
        if (col.generated) throw new DatabaseError({ message: `Column "${name}" is generated and cannot be imported into.` })
      }
      const key = input.match && checkMatch(input, mode, await mysqlImportKeys(this.q(lease), input.schema, input.table))
      if (key) {
        const engine = (
          await run(
            lease.conn,
            `SELECT t.ENGINE AS engine, e.TRANSACTIONS AS safe FROM information_schema.TABLES t LEFT JOIN information_schema.ENGINES e ON e.ENGINE = t.ENGINE
              WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ?`,
            [input.schema, input.table]
          )
        ).rows?.[0]
        if (engine?.safe !== 'YES') {
          throw new DatabaseError({
            message: `${input.table} is a ${String(engine?.engine ?? 'special')} table, which has no transactions: overwritten values could not be brought back if a row fails. Only adding or replacing rows is possible.`
          })
        }
      }
      if (job.cancelled) throw cancelled()

      // a value that doesn't fit is an error, not a warning and a 0, whatever the server's sql_mode
      const mode0 = String((await run(lease.conn, 'SELECT @@SESSION.sql_mode AS m')).rows?.[0]?.m ?? '')
      if (!/\bSTRICT_ALL_TABLES\b/.test(mode0)) {
        await run(lease.conn, `SET SESSION sql_mode = ${quoteLiteralIn('mysql', mode0 ? `${mode0},STRICT_ALL_TABLES` : 'STRICT_ALL_TABLES')}`)
        restoreMode = mode0
      }

      const qualified = qualifiedName('mysql', input.schema, input.table)
      const staging = key && stagingFor(qualifiedName('mysql', input.schema, 'odg_import_rows'), columns.map((c) => c.name))
      const stage = async (): Promise<void> => {
        if (!staging) return
        const q = (n: string): string => quoteIdentIn('mysql', n)
        // the outer join gives the columns' own types without NOT NULL
        await run(
          lease.conn,
          `CREATE TEMPORARY TABLE ${staging.ref} (${q(staging.line)} BIGINT NOT NULL DEFAULT 0 PRIMARY KEY, ${q(staging.mask)} TEXT) ENGINE=InnoDB ` +
            `SELECT ${targets.map((c) => `t.${q(c)}`).join(', ')} FROM (SELECT 1 AS one) o LEFT JOIN ${qualified} t ON FALSE LIMIT 0`
        )
        staged = staging
      }
      // some servers (GTID) refuse to make it inside a transaction
      if (!inUserTxn) await stage()
      await run(lease.conn, inUserTxn ? 'SAVEPOINT odg_import' : 'START TRANSACTION')
      begun = true
      // KILL QUERY needs the connection's thread
      job.threadId = lease.conn.threadId ?? undefined
      if (inUserTxn) await stage()

      let deletedRows: number | undefined
      if (mode === 'replace') {
        // DELETE, not TRUNCATE: TRUNCATE commits, and fails on referenced tables
        deletedRows = (await run(lease.conn, `DELETE FROM ${qualified}`)).header?.affectedRows ?? 0
      }
      if (job.cancelled) throw cancelled()
      let read = 0
      let bytes = 0
      const inTransaction = (): Promise<boolean> =>
        run(lease.conn, 'DO 0')
          .then((r) => r.header !== undefined && (r.header.serverStatus & SERVER_STATUS_IN_TRANS) !== 0)
          .catch(() => false)
      const rows = await insertFileIntoTable(input, columns, {
        run: async (sql) => ({ affectedRows: (await run(lease.conn, sql)).header?.affectedRows ?? 0 }),
        cancelled: () => job.cancelled,
        onProgress: (r, b) => {
          read = r
          bytes = b
          onProgress(r, b)
        },
        inTransaction
      }, staging)
      let merged: ImportMerged | undefined
      if (key && staging) {
        onProgress(read, bytes, 0)
        const check = (): void => {
          if (job.cancelled) throw cancelled()
        }
        merged = await mergeStaged(
          {
            dialect: 'mysql', target: qualified, staging, columns: mappedColumns(input), key, match: input.match!,
            json: input.format !== 'csv', unit: input.format === 'json' ? 'Row' : 'Line'
          },
          {
            exec: async (sql) => {
              check()
              const { header } = await run(lease.conn, sql)
              // an UPDATE's affectedRows also counts rows that stayed the same
              return (sql.startsWith('UPDATE') ? header?.changedRows : header?.affectedRows) ?? 0
            },
            rows: async (sql) => {
              check()
              return ((await run(lease.conn, sql)).rows ?? []).map((r) => Object.values(r))
            },
            canNarrow: async (err) => {
              const no = (err as { errno?: number }).errno
              return typeof no === 'number' && !NOT_A_ROW.has(no) && !job.cancelled && (await inTransaction())
            },
            at: (err, line) => Object.assign(err as Error, { where: `${input.format === 'json' ? 'Row' : 'Line'} ${line}` }),
            onProgress: (percent) => onProgress(read, bytes, percent)
          }
        )
      }

      // past this point a cancel no longer applies
      job.finishing = true
      if (job.cancelled) throw cancelled()
      await run(lease.conn, inUserTxn ? 'RELEASE SAVEPOINT odg_import' : 'COMMIT')
      begun = false
      created = false
      this.browseCounts.clear()
      this.tableKeys.clear()
      if (createSql) this.metadataCache.clear()
      if (!inUserTxn) {
        // fresh row estimates for the table tab; ANALYZE TABLE commits, so only here
        await run(lease.conn, `ANALYZE TABLE ${qualified}`).catch(() => undefined)
      }
      // InnoDB moves AUTO_INCREMENT past explicit ids itself: nothing to adjust
      return { rows, durationMs: Date.now() - startedAt, deletedRows, merged, sequencesAdjusted: [], inTransaction: inUserTxn }
    } catch (err) {
      job.finishing = true
      await job.killing
      if (begun) {
        try {
          if (inUserTxn) {
            await run(lease.conn, 'ROLLBACK TO SAVEPOINT odg_import')
            await run(lease.conn, 'RELEASE SAVEPOINT odg_import')
          } else {
            await run(lease.conn, 'ROLLBACK')
          }
        } catch {
          broken = true
        }
      }
      if (created && !(await this.dropCreated(lease, broken, input))) {
        const why = job.cancelled ? 'Stopped' : err instanceof Error ? err.message : toMysqlError(err).message
        throw new DatabaseError({
          message: `${why}\nThe table ${input.schema}.${input.table} was created for this import and could not be removed again. Delete it yourself.`,
          code: 'ODG_IMPORT_LEFT_TABLE'
        })
      }
      if (job.cancelled || err instanceof ImportCancelled) throw cancelled()
      if (err instanceof DatabaseError) throw err
      if (err instanceof ImportParseError) throw new DatabaseError({ message: err.message, code: 'ODG_IMPORT_PARSE' })
      const info = toMysqlError(err)
      const where = (err as { where?: string }).where
      let message = where ? `${where}: ${info.message}` : info.message
      if ((err as { errno?: number }).errno === ER_LOCK_DEADLOCK) {
        message += inUserTxn
          ? '\nMySQL rolled back the whole transaction (deadlock): the earlier statements in it were undone. Nothing was imported.'
          : '\nMySQL rolled back the import (deadlock). Nothing was changed.'
      }
      throw new DatabaseError({ ...info, message })
    } finally {
      this.imports.delete(importId)
      if (staged && !broken) {
        // without TEMPORARY this would commit
        await run(lease.conn, `DROP TEMPORARY TABLE IF EXISTS ${staged.ref}`).catch(() => {
          if (lease.owned) lease.dirty = true
          else if (this.txnLease) this.txnLease.dirty = true
        })
      }
      // a dirty connection is thrown away, and may be closed already
      if (restoreMode !== undefined && !broken && !(lease.owned && lease.dirty)) {
        await run(lease.conn, `SET SESSION sql_mode = ${quoteLiteralIn('mysql', restoreMode)}`).catch(() => {
          // a connection left in another mode must not be reused as it is
          if (lease.owned) lease.dirty = true
          else if (this.txnLease) this.txnLease.dirty = true
        })
      }
      if (inUserTxn && broken) this.dropTxn(true)
      lease.release(broken)
      ended()
    }
  }

  async importKeys(schema: string, table: string): Promise<ImportKey[]> {
    return this.withLease((lease) => mysqlImportKeys(this.q(lease), schema, table))
  }

  /**
   * MySQL saves CREATE TABLE at once, so a failed import takes its table away
   * again: only called for one that this import made itself.
   */
  private async dropCreated(lease: Lease, broken: boolean, input: CopyFileInput): Promise<boolean> {
    const sql = `DROP TABLE IF EXISTS ${qualifiedName('mysql', input.schema, input.table)}`
    const drop = async (c: PoolConnection): Promise<void> => {
      await run(c, `SET SESSION lock_wait_timeout = ${DROP_CREATED_WAIT_S}`)
      await run(c, sql)
    }
    this.metadataCache.clear()
    if (!broken) {
      lease.dirty = true
      const done = await drop(lease.conn).then(
        () => true,
        () => false
      )
      if (done) return true
    }
    // the connection is gone, and with it what it held of the table
    lease.release(true)
    const c = mysql.createConnection({ ...this.options, connectionLimit: undefined, maxIdle: undefined, idleTimeout: undefined } as never) as unknown as PoolConnection
    c.on('error', () => undefined)
    try {
      await drop(c)
      return true
    } catch {
      return false
    } finally {
      hangUp(c)
    }
  }

  /** stops a running import: between batches, or the INSERT running now */
  async cancelImport(importId: string): Promise<void> {
    const job = this.imports.get(importId)
    if (!job || job.cancelled || job.finishing) return
    job.cancelled = true
    if (job.threadId) {
      job.killing = this.kill(job.threadId).catch(() => undefined)
      await job.killing
    }
  }
  // -------------------------------------------------------------------------
  // Table designer
  // -------------------------------------------------------------------------

  /**
   * A connection of its own, closed afterwards: the designer sets the SQL mode
   * and the lock timeout, and neither may leak into the user's session.
   */
  private async withDesignConnection<T>(fn: (c: PoolConnection, q: MyQuery) => Promise<T>): Promise<T> {
    if (this.disposed) throw new DatabaseError({ message: 'The connection is closed.' })
    const c = mysql.createConnection({
      ...this.options,
      connectionLimit: undefined,
      maxIdle: undefined,
      idleTimeout: undefined
    } as never) as unknown as PoolConnection
    // a lost connection also fails the statement that was running
    c.on('error', () => undefined)
    try {
      const q: MyQuery = { rows: async <T,>(sql: string, params?: unknown[]) => ((await run(c, sql, params)).rows ?? []) as T[] }
      await prepareDesignSession(q)
      await q.rows('SET SESSION information_schema_stats_expiry = 0').catch(() => undefined)
      return await fn(c, q)
    } finally {
      hangUp(c)
    }
  }

  async tableDesign(schema: string, table: string): Promise<LoadedTableDesign | null> {
    try {
      return await this.withDesignConnection((_c, q) => loadMysqlTableDesign(q, schema, table))
    } catch (err) {
      throw toDesignError(err)
    }
  }

  /**
   * Runs exactly the statements the user reviewed. One ALTER TABLE is all or
   * nothing, but MySQL commits each statement by itself: when a later one fails
   * the error says what stays.
   */
  async applyTableDesign(req: ApplyDesignRequest): Promise<ApplyDesignResult> {
    if (this.readOnly) {
      throw new DatabaseError({ message: 'This connection is read-only — changing tables is not allowed.', sqlState: '25006' })
    }
    // it could wait on the locks of the user's own transaction, which it can't join
    if (this.txnLease || this.beginning) {
      throw new DatabaseError({
        message: 'A transaction is open on this connection. MySQL cannot change a table inside one: commit or roll back first.'
      })
    }
    const startedAt = Date.now()
    const job: DesignJob = { threadId: 0, running: false, cancelled: false }
    this.designs.set(req.applyId, job)
    const lockSeconds = Math.min(31_536_000, Math.max(1, Math.round((Number(req.lockTimeoutMs) || 0) / 1000)))
    const statements = [...req.statements, ...req.after]
    let done = 0
    // differs from `done` when what a failed statement replaced was put back
    let failedAt: number | undefined
    const step = async (): Promise<void> => {
      await job.killing
      if (job.cancelled) throw new DatabaseError({ message: 'Cancelled.', code: 'ODG_DESIGN_CANCELLED' })
    }
    try {
      await this.withDesignConnection(async (c, q) => {
        await step()
        job.threadId = c.threadId ?? 0
        await q.rows(`SET SESSION lock_wait_timeout = ${lockSeconds}`)
        if (req.table) {
          const now = await loadMysqlTableDesign(q, req.schema, req.table)
          if (!now || designFingerprint(now.design) !== req.fingerprint) {
            throw new DatabaseError({
              message: now
                ? `${req.schema}.${req.table} was changed since the designer opened it. Reload the designer to see its current state.`
                : `${req.schema}.${req.table} no longer exists. Reload the designer.`,
              code: 'ODG_DESIGN_STALE'
            })
          }
          if (!now.editable) throw new DatabaseError({ message: now.reason ?? 'This table cannot be edited here.' })
        }
        if (req.snapshotKey !== undefined && mysqlSnapshotKey(await loadMysqlSnapshot(q, req.schema)) !== req.snapshotKey) {
          throw new DatabaseError({
            message: `The database ${req.schema} was changed since it was compared, so nothing was applied. Compare again.`,
            code: 'ODG_DESIGN_STALE'
          })
        }
        await q.rows(`USE ${quoteIdentIn('mysql', req.schema)}`)
        // a routine keeps the sql_mode it was created under: set its own, then go back
        const base = (await q.rows<{ m: string; c: string; z: string }>(
          'SELECT @@SESSION.sql_mode AS m, @@SESSION.collation_connection AS c, @@SESSION.time_zone AS z'
        ))[0]
        const lit = (v: string): string => quoteLiteralIn('mysql', v)
        const setSession = (s: StatementSession): Promise<unknown> =>
          q.rows(`SET SESSION sql_mode = ${lit(s.sqlMode ?? base.m)}, collation_connection = ${lit(s.collation)}, time_zone = ${lit(s.timeZone ?? base.z)}`)
        const runIn = async (sql: string, s?: StatementSession): Promise<void> => {
          if (!s) return void (await run(c, sql))
          await setSession(s)
          try {
            await run(c, sql)
          } finally {
            await setSession({ sqlMode: base.m, collation: base.c }).catch(() => undefined)
          }
        }
        for (const st of statements) {
          try {
            await step()
            job.running = true
            await runIn(st.sql, st.session)
            done++
          } catch (err) {
            const info = job.cancelled ? { message: 'Cancelled.', code: 'ODG_DESIGN_CANCELLED' } : toDesignError(err, st.sql, lockSeconds).info
            // cancelled right after a drop, or the new version was refused: the old one comes back
            if (st.restore) {
              job.running = false
              await job.killing
              const { sql, session: own } = st.restore
              const attempt = (text: string): Promise<boolean> => runIn(text, own).then(() => true, () => false)
              const asBefore = await attempt(sql)
              // someone else's name takes a privilege of its own
              const back = asBefore || (await attempt(withoutDefiner(sql)))
              failedAt = done
              if (back) {
                done--
                info.hint = asBefore ? 'The old version was put back.' : 'The old version was put back, with you as its definer.'
              } else info.message += ` The old version could not be put back; its code was: ${st.restore.sql}`
              throw new DatabaseError({ ...info, statementIndex: failedAt })
            }
            failedAt = done
            throw new DatabaseError({ ...info, statementIndex: done })
          } finally {
            job.running = false
          }
        }
      })
      return { durationMs: Date.now() - startedAt, inTransaction: false, afterDone: req.after.length }
    } catch (err) {
      const info = toDesignError(err).info
      if (done > 0) {
        const kept = done === 1 ? 'The first statement was' : `The first ${done} statements were`
        throw new DatabaseError({
          ...info,
          message: `${kept} applied and cannot be undone; the rest was not. ${info.message}`,
          detail: statements[failedAt ?? done]?.sql,
          code: 'ODG_DESIGN_PARTIAL',
          // the designer reloads the table; the schema diff lists what ran
          statementIndex: req.snapshotKey === undefined ? undefined : failedAt
        })
      }
      if (info.code === 'ODG_DESIGN_CANCELLED')
        throw new DatabaseError({ message: `Cancelled. ${req.snapshotKey === undefined ? 'The table' : 'The database'} was not changed.`, code: 'ODG_DESIGN_CANCELLED' })
      throw new DatabaseError(info)
    } finally {
      this.designs.delete(req.applyId)
      // whatever happened, the table may look different now
      this.metadataCache.clear()
      this.browseCounts.clear()
      this.tableKeys.clear()
    }
  }

  async cancelTableDesign(applyId: string): Promise<void> {
    const job = this.designs.get(applyId)
    if (!job || job.cancelled) return
    job.cancelled = true
    if (job.running && job.threadId) {
      job.killing = this.kill(job.threadId).catch(() => undefined)
      await job.killing
    }
  }

  async schemaSnapshot(schema: string): Promise<SchemaSnapshot> {
    try {
      return await this.withDesignConnection((_c, q) => loadMysqlSnapshot(q, schema))
    } catch (err) {
      throw toDesignError(err)
    }
  }
  /**
   * The plan as MySQL's tree (EXPLAIN FORMAT=TREE; EXPLAIN ANALYZE prints the
   * same tree with actual times). Statements the tree can't show (a
   * single-table UPDATE or DELETE) come from the classic EXPLAIN instead.
   */
  async explain(sql: string, analyze: boolean): Promise<ExplainResult> {
    const startedAt = Date.now()
    const lease = await this.checkout(undefined, { anywhere: true })
    const key = randomUUID()
    const flight: InFlight = { threadId: lease.conn.threadId ?? 0, cancelled: false }
    this.inFlight.set(key, flight)
    // EXPLAIN ANALYZE runs the statement: undo it afterwards, so profiling a
    // multi-table UPDATE or DELETE never changes data
    const inUserTxn = !lease.owned
    const guard = analyze ? (inUserTxn ? 'SAVEPOINT odg_explain' : 'START TRANSACTION') : null
    try {
      if (guard) await run(lease.conn, guard)
      // on one line with the statement, so error line numbers still match it
      const tree = await run(lease.conn, `${analyze ? 'EXPLAIN ANALYZE' : 'EXPLAIN FORMAT=TREE'} ${sql}`)
      let text = String(Object.values(tree.rows?.[0] ?? {})[0] ?? '')
      let analyzed = analyze
      if (/^->\s*<not executable by iterator executor>\s*$/.test(text.trim())) {
        const classic = await run(lease.conn, `EXPLAIN ${sql}`)
        text = classicExplainToTree(classify(sql), (classic.rows ?? []) as Record<string, unknown>[])
        analyzed = false
      }
      const rows = text.split('\n').filter((l) => l.trim() !== '')
      return { rows, analyzed, durationMs: Date.now() - startedAt }
    } catch (err) {
      throw new DatabaseError(toMysqlError(err, sql))
    } finally {
      if (guard) {
        await run(lease.conn, inUserTxn ? 'ROLLBACK TO SAVEPOINT odg_explain' : 'ROLLBACK').catch(() => undefined)
        if (inUserTxn) await run(lease.conn, 'RELEASE SAVEPOINT odg_explain').catch(() => undefined)
      }
      this.inFlight.delete(key)
      lease.release()
    }
  }


  // -------------------------------------------------------------------------

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.sweeper) clearInterval(this.sweeper)
    for (const job of this.countJobs.values()) job.cancelled = true
    this.countJobs.clear()
    // a table made for an import that now ends has to go before the connections do
    const creating = [...this.imports].filter(([, job]) => job.cleaned)
    await Promise.all(
      creating.map(([id, job]) => within(this.cancelImport(id).then(() => job.cleaned), DISPOSE_TIMEOUT_MS + DROP_CREATED_WAIT_S * 1000))
    )
    // stop what runs, then close every connection: the server rolls back what was open
    const running = [...this.inFlight.values()].filter((f) => f.threadId)
    await Promise.all(running.map((f) => within(this.kill(f.threadId), DISPOSE_TIMEOUT_MS)))
    for (const stop of [...this.exportStops]) stop()
    for (const lease of [...this.leases]) lease.release(true)
    this.txnLease = null
    this.txnStartedAt = null
    this.results.clear()
    await within(new Promise<void>((resolve) => this.pool.end(() => resolve())), DISPOSE_TIMEOUT_MS)
    if (this.tunnel) await this.tunnel.close().catch(() => undefined)
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** an error of the designer, with what a lock timeout or a lost connection means here */
function toDesignError(err: unknown, sql?: string, lockSeconds?: number): DatabaseError {
  if (err instanceof DatabaseError) return err
  const info = toMysqlError(err, sql)
  if (info.code === '1205') {
    return new DatabaseError({
      ...info,
      message: `The table is busy: another session is using it, so nothing was changed${lockSeconds ? ` after waiting ${lockSeconds} s` : ''}. Try again when it is free. A query tab whose result is not fully loaded also holds the table.`,
      detail: info.message
    })
  }
  if (sql && (info.code === 'PROTOCOL_CONNECTION_LOST' || info.code === 'ECONNRESET')) {
    return new DatabaseError({
      ...info,
      message: `The connection was lost while the change ran, so it may or may not have finished. Reload the designer to see the table. (${info.message})`
    })
  }
  return new DatabaseError(info)
}

/**
 * The database runs on the machine that connects to it (this one, or the far
 * end of the SSH tunnel). Only then is it safe to accept the server's login key
 * without TLS: over a network, someone in between could send their own key and
 * read the password.
 */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h)
}

function mysqlSsl(mode: SslMode): PoolOptions['ssl'] {
  switch (mode) {
    case 'disable':
      return undefined
    case 'prefer':
    case 'require':
      return { rejectUnauthorized: false }
    case 'verify-ca':
    case 'verify-full':
      return { rejectUnauthorized: true }
    default:
      return undefined
  }
}

/**
 * A statement with values, prepared on the server: it reads ? itself, so a
 * ? in a table or column name stays what it is.
 */
function runPrepared(c: PoolConnection, sql: string, params: unknown[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    c.execute({ sql, values: params.map((v) => (v === undefined ? null : v)) }, (err, results, fields) => {
      if (err) {
        reject(err)
        return
      }
      resolve(shapeResult(results, fields as FieldPacket[] | undefined))
    })
  })
}

/** one statement; a CALL's last result set is the one shown */
/**
 * Closes a connection at once. mysql2's destroy() only says goodbye: with part
 * of a result still unread, the server would go on trying to send it, and keep
 * the table locked against changes.
 */
function hangUp(c: PoolConnection): void {
  c.destroy()
  ;(c as unknown as { stream?: { destroy(): void } }).stream?.destroy()
}

function run(c: PoolConnection, sql: string, params?: unknown[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // mysql2 fills ? on the client and would also fill one inside a literal or
    // a name: only the catalog queries, whose SQL is fixed, pass values here
    c.query(params && params.length ? { sql, values: params } : { sql }, (err, results, fields) => {
      if (err) {
        reject(err)
        return
      }
      resolve(shapeResult(results, fields as FieldPacket[] | FieldPacket[][] | undefined))
    })
  })
}

function shapeResult(results: unknown, fields: FieldPacket[] | FieldPacket[][] | undefined): RunResult {
  if (!Array.isArray(results)) return { header: results as ResultSetHeader, resultSets: 0 }
  // several result sets (CALL): [rows, rows, …, header]
  if (Array.isArray(fields) && fields.length > 0 && Array.isArray(fields[0])) {
    const sets: { rows: Record<string, unknown>[]; fields: FieldPacket[] }[] = []
    let header: ResultSetHeader | undefined
    ;(results as unknown[]).forEach((part, i) => {
      const f = (fields as unknown[])[i]
      if (Array.isArray(part) && Array.isArray(f)) sets.push({ rows: part as Record<string, unknown>[], fields: f as FieldPacket[] })
      else if (part && !Array.isArray(part)) header = part as ResultSetHeader
    })
    const last = sets[sets.length - 1]
    return { rows: last?.rows, fields: last?.fields, header, resultSets: sets.length }
  }
  if (fields && fields.length > 0) return { rows: results as Record<string, unknown>[], fields: fields as FieldPacket[], resultSets: 1 }
  // a CALL without result sets: [header]
  const header = (results as unknown[]).find((p) => p && !Array.isArray(p)) as ResultSetHeader | undefined
  return { header, resultSets: 0 }
}

const TYPE_NAMES: Record<number, string> = {
  0: 'DECIMAL',
  1: 'TINYINT',
  2: 'SMALLINT',
  3: 'INT',
  4: 'FLOAT',
  5: 'DOUBLE',
  6: 'NULL',
  7: 'TIMESTAMP',
  8: 'BIGINT',
  9: 'MEDIUMINT',
  10: 'DATE',
  11: 'TIME',
  12: 'DATETIME',
  13: 'YEAR',
  14: 'DATE',
  15: 'VARCHAR',
  16: 'BIT',
  245: 'JSON',
  246: 'DECIMAL',
  247: 'ENUM',
  248: 'SET',
  249: 'TINYBLOB',
  250: 'MEDIUMBLOB',
  251: 'LONGBLOB',
  252: 'BLOB',
  253: 'VARCHAR',
  254: 'CHAR',
  255: 'GEOMETRY'
}
const BINARY_CHARSET = 63
const FLAG_NOT_NULL = 1
const FLAG_UNSIGNED = 32
const FLAG_ENUM = 256
const FLAG_SET = 2048
const NUMERIC_TYPES = new Set([0, 1, 2, 3, 4, 5, 8, 9, 13, 246])
const STRING_TYPES = new Set([15, 249, 250, 251, 252, 253, 254])

function typeName(f: FieldPacket): string {
  const t = f.columnType ?? f.type ?? -1
  const flags = Number(f.flags ?? 0)
  if (t === 254 && flags & FLAG_ENUM) return 'ENUM'
  if (t === 254 && flags & FLAG_SET) return 'SET'
  if (STRING_TYPES.has(t) && f.characterSet === BINARY_CHARSET) {
    if (t === 253 || t === 15) return 'VARBINARY'
    if (t === 254) return 'BINARY'
    return TYPE_NAMES[t] ?? 'BLOB'
  }
  if (t === 252) return 'TEXT'
  if (t === 249) return 'TINYTEXT'
  if (t === 250) return 'MEDIUMTEXT'
  if (t === 251) return 'LONGTEXT'
  const name = TYPE_NAMES[t] ?? `type:${t}`
  return NUMERIC_TYPES.has(t) && flags & FLAG_UNSIGNED ? `${name} UNSIGNED` : name
}

function columnsOf(fields: FieldPacket[]): QueryColumn[] {
  return fields.map((f) => ({
    name: f.name,
    dataType: typeName(f),
    nullable: (Number(f.flags ?? 0) & FLAG_NOT_NULL) === 0
  }))
}

/** values IPC and the grid can carry: binary as 0x… hex, BIT as its number */
function plainRow(row: Record<string, unknown>, fields: FieldPacket[]): Record<string, unknown> {
  let copy: Record<string, unknown> | undefined
  for (const f of fields) {
    const v = row[f.name]
    if (!Buffer.isBuffer(v)) continue
    copy ??= { ...row }
    const t = f.columnType ?? f.type
    copy[f.name] = t === 16 ? BigInt('0x' + (v.toString('hex') || '0')).toString() : '0x' + v.toString('hex')
  }
  return copy ?? row
}

function isBinaryType(columnType: string): boolean {
  return /^(binary|varbinary|tinyblob|blob|mediumblob|longblob|bit|geometry|point|linestring|polygon|multi|geometrycollection)/i.test(columnType)
}

function resolveColumn(plan: SafeEditPlan, key: string): string {
  return plan.columns.find((c) => c.key === key)?.column ?? key
}

function toParam(plan: SafeEditPlan, key: string, value: unknown): unknown {
  if (value === null || value === undefined) return value
  const dataType = plan.columns.find((c) => c.key === key)?.dataType ?? ''
  if (/^json$/i.test(dataType)) return typeof value === 'string' ? value : JSON.stringify(value)
  if (typeof value === 'object') return JSON.stringify(value)
  return value
}

/** statements whose effect lasts on the connection beyond themselves */
function changesSession(keyword: string, sql: string): boolean {
  if (['SET', 'CALL', 'LOCK', 'UNLOCK', 'PREPARE', 'EXECUTE', 'DEALLOCATE', 'HANDLER', 'DO'].includes(keyword)) return true
  return /^\s*(CREATE|DROP)\s+TEMPORARY\b/i.test(sql)
}

function isFatal(err: unknown): boolean {
  return Boolean((err as { fatal?: boolean })?.fatal)
}

function saneBounds(bounds: NonNullable<BrowseOptions['bounds']>, width: number): BrowseOptions['bounds'] | undefined {
  const ok = (m: Record<number, OrderValues>): boolean => Object.values(m).every((v) => Array.isArray(v) && v.length === width)
  return ok(bounds.after) && ok(bounds.first) ? bounds : undefined
}

async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  await Promise.race([p.catch(() => undefined), new Promise((resolve) => (timer = setTimeout(resolve, ms)))])
  if (timer) clearTimeout(timer)
}

interface MysqlErrorLike {
  message?: string
  sqlMessage?: string
  sqlState?: string
  errno?: number
  code?: string
}

/**
 * mysql2 errors as the UI shows them. MySQL gives no character position,
 * only "near '…' at line N": the snippet is looked up in that line.
 */
export function toMysqlError(err: unknown, sql?: string, cancelled = false): QueryErrorInfo {
  if (err instanceof DatabaseError) return err.info
  const e = err as MysqlErrorLike
  if (e && typeof e === 'object' && 'message' in e && !('errno' in e) && 'sqlState' in e) return e as QueryErrorInfo
  if (cancelled && e?.errno === ER_QUERY_INTERRUPTED) {
    return { message: 'Query cancelled.', sqlState: e.sqlState, code: String(e.errno) }
  }
  if (e?.errno) {
    const text = e.sqlMessage ?? e.message ?? 'MySQL error'
    // as the mysql client prints it: ERROR 1064 (42000): …
    const message = `ERROR ${e.errno}${e.sqlState ? ` (${e.sqlState})` : ''}: ${text}`
    return {
      message,
      sqlState: e.sqlState,
      code: String(e.errno),
      detail: `MySQL error ${e.errno}${e.code ? ` (${e.code})` : ''}`,
      position: sql ? errorPosition(sql, text) : undefined
    }
  }
  if (e?.code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') {
    return {
      message:
        'This MySQL server needs an encrypted connection to log in safely. Set SSL mode to "require" for this connection (and turn on TLS on the server if it is off).',
      code: e.code
    }
  }
  if (e?.code === 'ECONNREFUSED' || e?.code === 'ETIMEDOUT' || e?.code === 'ENOTFOUND') {
    return { message: cleanErrorMessage(e.message ?? String(e.code)), code: e.code }
  }
  if (err instanceof Error) return { message: cleanErrorMessage(err.message), code: (err as { code?: string }).code }
  if (e && typeof e === 'object' && typeof e.message === 'string') return e as QueryErrorInfo
  return { message: cleanErrorMessage(String(err)) }
}

export function errorPosition(sql: string, message: string): number | undefined {
  const m = /near '([\s\S]*)' at line (\d+)$/.exec(message)
  if (!m) return undefined
  const line = Number(m[2])
  let start = 0
  for (let i = 1; i < line; i++) {
    const nl = sql.indexOf('\n', start)
    if (nl < 0) return undefined
    start = nl + 1
  }
  const near = m[1]
  if (near === '') return sql.trimEnd().length + 1
  // MySQL cuts the snippet at 80 characters
  const probe = near.slice(0, 40)
  const at = sql.indexOf(probe, start)
  return (at >= 0 ? at : start) + 1
}
