// PostgreSQL driver implementation.
//
// Paging results use a dedicated client per cursor session:
//   BEGIN READ ONLY; DECLARE cur CURSOR FOR <sql>; FETCH FORWARD N
// so a 1M-row query never materializes in memory. Cursor sessions are a
// bounded resource: they are reclaimed after an idle timeout and whenever the
// user transaction they depend on ends, because an open cursor pins a
// snapshot (xmin horizon) and would block VACUUM on the server.
//
// Cancellation (protocol CancelRequest, see postgresCancel.ts) and all other
// PostgreSQL specifics stay inside this module — services only see the
// DriverSession interface.
//
// Read-only mode is enforced by the ENGINE (`default_transaction_read_only=on`
// startup option AND a SET on every pooled client). The shared SQL classifier
// is a UX aid only (friendly messages, confirm dialogs) — never a security
// boundary.

import { Client, Pool, types as pgTypes, type PoolClient } from 'pg'
import { randomUUID } from 'node:crypto'
import type { DbConnection } from '@shared/models/connection'
import type {
  CancelResult,
  ExecuteResult,
  ExplainResult,
  ExportRequest,
  ExportResult,
  QueryColumn,
  QueryErrorInfo,
  QueryPage,
  ResultRow,
  ForeignKeyRef,
  RelationForeignKey
} from '@shared/models/result'
import type {
  BrowseTarget,
  ExploreSource,
  ExplorerNode,
  PendingEdit,
  RowChanges,
  SafeEditPlan,
  SaveEditsResult,
  TableColumnMeta,
  TableStructureInfo,
  TableSearchResult
} from '@shared/models/explorer'
import type { TransactionStatus } from '@shared/models/transactions'
import { DatabaseError, toQueryErrorInfo } from './errors'
import { createSshTunnel } from './ssh'
import { classifyStatement, transactionControl } from '@shared/sql/classifier'
import type { TransactionControl } from '@shared/sql/classifier'
import {
  planSafeEdit,
  buildParameterizedUpdate,
  buildParameterizedInsert,
  buildParameterizedDelete
} from '@shared/sql/editplanner'
import {
  importKeysPostgres,
  explorePostgres,
  columnsForTable,
  resolveVisibleSchema,
  getTableStructure,
  searchTables,
  foreignKeysForTable,
  foreignKeysForRelations
} from './metadata'
import { exportStopped, streamExport, type ExportHooks } from './postgresExport'
import { refusedInOpenTransaction, type TableReader, type TableReadRequest } from './exportTables'
import { cancelRunningQuery } from './postgresCancel'
import { copyFileIntoTable, type CopyFileInput } from './postgresImport'
import { createSqlFor, importCancelled, nameTaken } from './createForImport'
import { checkMatch, mappedColumns, mergeStaged, stagingFor, type Staging } from './importMerge'
import { loadTableDesign } from './postgresDesign'
import { refusedInTransaction } from '@shared/sql/scriptTransaction'
import type { ScriptTransactionOutcome } from '@shared/models/result'
import { loadSchemaSnapshot } from './postgresSnapshot'
import type { SchemaSnapshot } from '@shared/diff/snapshot'
import {
  designFingerprint,
  type ApplyDesignRequest,
  type ApplyDesignResult,
  type LoadedTableDesign
} from '@shared/design/tableDesign'
import { quoteLiteral } from '@shared/sql/filters'
import { quoteIdent } from '@shared/import/parse'
import { formatPlanText, parsePlanJson } from '@shared/plan/plan'
import type { ImportKey, ImportMerged, ImportResult } from '@shared/models/importData'
import { buildPgSsl, mapResultKind } from './postgresHelpers'
import { buildBrowseSql, buildWhereClause, type FilterCondition } from '@shared/sql/filters'
import {
  afterPredicate,
  orderByClause,
  orderTerms,
  orderValueColumns,
  planPage,
  reversed,
  type OrderValues,
  type PageBounds,
  type PagePlan
} from '@shared/sql/keyset'
import type { BrowsePaging } from '@shared/models/result'
import type { BrowseOptions } from '@shared/models/explorer'

/** order values selected next to each browsed row (taken off before the rows leave) */
const ORDER_VALUE_PREFIX = '__odg_o'
/** a table's key is looked up again after this long (DDL from the editor clears it at once) */
const TABLE_KEY_TTL_MS = 60_000

interface TableKeyInfo {
  /** columns of the primary key (or unique NOT NULL index); empty when there is none */
  key: string[]
  /** every column of the table, and whether it is NOT NULL */
  notNull: Record<string, boolean>
  /** float columns whose text is not exact on this server (before PostgreSQL 12) */
  lossyText: string[]
}

/** remembered page bounds, without values of another width (from before the key changed) */
function saneBounds(bounds: PageBounds, width: number): PageBounds {
  const keep = (rec: Record<number, OrderValues> | undefined): Record<number, OrderValues> => {
    const out: Record<number, OrderValues> = {}
    for (const [k, v] of Object.entries(rec ?? {})) if (Array.isArray(v) && v.length === width) out[Number(k)] = v
    return out
  }
  return { after: keep(bounds.after), first: keep(bounds.first) }
}
import type { DriverSession } from './DatabaseDriver'

/**
 * A connection taken for one piece of work. Who gives it back is settled when
 * it is taken: a transaction may begin or end while the work runs.
 */
interface Lease {
  client: PoolClient
  /** false: borrowed from the open user transaction, release() leaves it alone */
  owned: boolean
  /** safe to call twice; `broken` closes the connection instead of reusing it */
  release(broken?: boolean): void
}

interface CursorSession {
  lease: Lease
  client: PoolClient
  cursorName: string
  sql: string
  columns: QueryColumn[]
  openedAt: number
  lastAccessAt: number
  closed: boolean
  fetched: number
  /** true when the cursor lives on the shared user-transaction client */
  onTxnClient: boolean
  totalRows?: number
}

interface ClosedSession {
  sql: string
  /** a table tab: every row with its filters and sort, not only the page */
  allSql?: string
  columns: QueryColumn[]
  /** rows handed out so far: "load more" continues from here after an eviction */
  fetched?: number
  totalRows?: number
}

interface CountJob {
  promise: Promise<number | undefined>
  /** connection running the count, for cancellation */
  client?: PoolClient
  cancelled: boolean
}

const DEFAULT_PAGE_SIZE = 500
const MAX_PAGE_SIZE = 5000
const METADATA_TTL_MS = 60_000
/** a cursor unused for this long is closed (it pins a server snapshot) */
const CURSOR_IDLE_TTL_MS = 120_000
/** above this many (estimated) rows a table browse shows the estimate instead of count(*) */
const EXACT_COUNT_LIMIT = 200_000
const BROWSE_COUNT_TIMEOUT_MS = 2_000
/** paging a table reuses its row count this long */
const BROWSE_COUNT_TTL_MS = 30_000
/** a query result's total is counted in the background, bounded by this */
const QUERY_COUNT_TIMEOUT_MS = 3_000
/** pool connections always left free of result cursors (counts, browse, explorer) */
const CURSOR_POOL_RESERVE = 2
const CURSOR_SWEEP_INTERVAL_MS = 30_000
/** disconnecting never waits longer than this for the server */
const DISPOSE_TIMEOUT_MS = 3_000
/** SQLSTATE too_many_connections: "sorry, too many clients already" */
const TOO_MANY_CONNECTIONS = '53300'
const FULL_SERVER_RETRY_MS = 200

interface ImportRun {
  controller: AbortController
  /** copy: abort the stream; statement: cancel the backend; prepare/finish: only the flag */
  phase: 'prepare' | 'statement' | 'copy' | 'finish'
  cancelled: boolean
  client?: PoolClient
  /** a cancel request in flight: wait for it before the next statement */
  cancelling?: Promise<unknown>
}

/**
 * pg leaves the socket open when it gives up on a login itself (a password is
 * needed but none is known). The server then holds a connection slot until its
 * login timeout, so a few retries would fill it.
 */
class LoginSafeClient extends Client {
  connect(): Promise<Client>
  connect(callback: ((err: Error) => void) | ((err: null, c: Client) => void)): void
  connect(callback?: ((err: Error) => void) | ((err: null, c: Client) => void)): Promise<Client> | void {
    // pg-pool always passes a callback
    if (!callback) return super.connect()
    super.connect((err: Error | null) => {
      if (err) {
        const { stream } = (this as unknown as { connection: { stream: { destroy(): void } } }).connection
        this.end(() => undefined)
        stream.destroy()
      }
      ;(callback as (err: Error | null, c: Client) => void)(err, this)
    })
  }
}

export class PostgresDriverSession implements DriverSession {
  readonly engine = 'postgresql' as const
  readonly connectionId: string
  readonly readOnly: boolean
  readonly production: boolean

  private pool: Pool
  private tunnel?: { host: string; port: number; close(): Promise<void> }
  private disposed = false
  private cursors = new Map<string, CursorSession>()
  /** retains the SQL of exhausted/closed sessions so export and paging can re-run it */
  private closedSessions = new Map<string, ClosedSession>()
  /** background counts of query results, by session id */
  private countJobs = new Map<string, CountJob>()
  /** running imports, by import id */
  private imports = new Map<string, ImportRun>()
  /** table designer runs; same cancel phases as an import (no 'copy') */
  private designs = new Map<string, ImportRun>()
  private inFlight = new Map<string, PoolClient>()
  /** every connection currently taken from the pool, so disconnecting can close them */
  private leases = new Set<Lease>()
  private txnLease: Lease | null = null
  /** an export is reading in the user's transaction: its other statements wait */
  private txnExport: Promise<void> | null = null
  /** statements waiting for that, by run key: how Stop takes them out */
  private readonly waiting = new Map<string, () => void>()
  /** a BEGIN on its way: a second one must not take another connection */
  private beginning = false
  private txnStartedAt: number | null = null
  private metadataCache = new Map<string, { nodes: ExplorerNode[]; ts: number }>()
  private sweeper?: NodeJS.Timeout
  /** row counts of recent table browses, keyed by their SQL (see browseRowCount) */
  private browseCounts = new Map<string, { total?: number; estimated: boolean; at: number }>()

  constructor(
    private readonly conn: DbConnection,
    private readonly password: string | null,
    private readonly tunnelHandle?: Awaited<ReturnType<typeof createSshTunnel>>
  ) {
    this.connectionId = conn.id
    this.readOnly = conn.accessMode === 'read-only'
    this.production = Boolean(conn.production)
    this.tunnel = tunnelHandle

    const host = tunnelHandle ? tunnelHandle.host : conn.config.host
    const port = tunnelHandle ? tunnelHandle.port : conn.config.port
    const ssl = buildPgSsl(conn.config.ssl)
    const appName = conn.config.applicationName || 'OpenDBGrid'
    const options: string[] = [`-c application_name=${appName}`]
    if (this.readOnly) options.push('-c default_transaction_read_only=on')

    this.pool = new Pool({
      host,
      port,
      database: conn.config.database,
      user: conn.config.username,
      password: password ?? undefined,
      ssl: ssl !== false ? ssl : undefined,
      connectionTimeoutMillis: conn.config.connectTimeoutMs,
      max: conn.config.poolSize,
      idleTimeoutMillis: 60_000,
      options: options.join(' '),
      types: RAW_TEMPORAL_TYPES,
      Client: LoginSafeClient
    })

    // A connection the server drops must not take the app down: queries on it
    // fail by themselves and the pool replaces it.
    this.pool.on('error', () => undefined)
    this.pool.on('connect', (client) => {
      client.on('error', () => undefined)
    })

    // Second, independent engine-level guarantee for read-only connections:
    // every pooled client runs SET default_transaction_read_only = on when it
    // connects (the startup option above already covers new sessions).
    if (this.readOnly) {
      this.pool.on('connect', (client) => {
        void client.query('SET default_transaction_read_only = on').catch(() => undefined)
      })
    }

    // Reclaim abandoned cursor sessions: an open cursor holds a transaction
    // snapshot and would pin the xmin horizon, blocking VACUUM server-side.
    this.sweeper = setInterval(() => {
      void this.sweepExpiredSessions(CURSOR_IDLE_TTL_MS).catch(() => undefined)
    }, CURSOR_SWEEP_INTERVAL_MS)
  }

  async probe(): Promise<{ ok: boolean; serverVersion?: string; latencyMs?: number; error?: QueryErrorInfo }> {
    const start = Date.now()
    try {
      const res = await this.pool.query<{ version: string }>('SELECT version() AS version')
      return { ok: true, serverVersion: res.rows[0]?.version, latencyMs: Date.now() - start }
    } catch (err) {
      return { ok: false, error: toQueryErrorInfo(err), latencyMs: Date.now() - start }
    }
  }

  // -------------------------------------------------------------------------
  // Connections
  // -------------------------------------------------------------------------

  private get txnClient(): PoolClient | null {
    return this.txnLease?.client ?? null
  }

  /** waits for an export in the user's transaction; Stop (by `key`) takes a waiting statement out */
  private async afterExport(key?: string): Promise<void> {
    while (this.txnExport) {
      const stopped = new Promise<never>((_, reject) => {
        if (key) this.waiting.set(key, () => reject(new DatabaseError({ message: 'Query cancelled.', code: '57014', sqlState: '57014' })))
      })
      try {
        await Promise.race([this.txnExport, stopped])
      } finally {
        if (key) this.waiting.delete(key)
      }
    }
  }

  /** the user transaction's connection when one is open, a pooled one otherwise */
  private async checkout(key?: string): Promise<Lease> {
    while (this.txnExport) await this.afterExport(key)
    if (this.txnLease) return { client: this.txnLease.client, owned: false, release: () => undefined }
    return this.takePooled()
  }

  private async takePooled(): Promise<Lease> {
    const client = await this.connectPooled()
    if (this.disposed) {
      client.release(true)
      throw new DatabaseError({ message: 'The connection was closed.' })
    }
    const lease: Lease = {
      client,
      owned: true,
      release: (broken) => {
        if (!this.leases.delete(lease)) return
        client.release(broken ? true : undefined)
      }
    }
    this.leases.add(lease)
    return lease
  }

  /**
   * A full server refuses new connections. While this session still holds some,
   * wait for one of those instead of failing.
   */
  private async connectPooled(): Promise<PoolClient> {
    const deadline = Date.now() + (this.conn.config.connectTimeoutMs || 10_000)
    for (;;) {
      try {
        return await this.pool.connect()
      } catch (err) {
        const full = (err as { code?: string }).code === TOO_MANY_CONNECTIONS
        if (!full || this.disposed || this.pool.totalCount === 0 || Date.now() >= deadline) throw err
        await this.evictCursors(Infinity)
        await new Promise((resolve) => setTimeout(resolve, FULL_SERVER_RETRY_MS))
      }
    }
  }

  private cancelOn(client: PoolClient): Promise<void> {
    return cancelRunningQuery(client, this.pool.options.host ?? 'localhost', this.pool.options.port ?? 5432)
  }

  // -------------------------------------------------------------------------
  // Execution
  // -------------------------------------------------------------------------

  async execute(sql: string, opts?: { pageSize?: number; sessionKey?: string }): Promise<ExecuteResult> {
    const pageSize = Math.min(opts?.pageSize ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
    const startedAt = Date.now()

    // BEGIN/COMMIT/ROLLBACK typed in the editor drive the session's
    // transaction client, so the statements between them share one connection.
    const txn = transactionControl(sql)
    if (txn) return this.runTransactionControl(txn, sql, startedAt)

    const classified = classifyStatement(sql)

    if (this.readOnly && classified.isModifying) {
      throw {
        message: `Execution blocked: "${classified.kind}" modifies data/schema and this connection is read-only.`,
        sqlState: '25006',
        code: '25006'
      }
    }

    if (classified.kind === 'SELECT' && classified.producesResult) {
      const sessionId = opts?.sessionKey ?? randomUUID()
      const page = await this.openCursor(sessionId, sql, pageSize, startedAt)
      return {
        kind: 'SELECT',
        sql,
        durationMs: Date.now() - startedAt,
        sessionId,
        columns: page.columns,
        page,
        totalRows: page.totalRows,
        rowsAffected: 0
      }
    }

    return this.runInline(sql, classified.kind, startedAt, opts?.sessionKey)
  }

  private async runTransactionControl(
    op: TransactionControl,
    sql: string,
    startedAt: number
  ): Promise<ExecuteResult> {
    const kind = op === 'begin' ? 'BEGIN' : op === 'commit' ? 'COMMIT' : 'ROLLBACK'
    const done = (message: string): ExecuteResult => ({
      kind: 'UTILITY',
      sql,
      durationMs: Date.now() - startedAt,
      message
    })
    // mirror PostgreSQL: redundant BEGIN / stray COMMIT only warn
    if (op === 'begin' && this.txnClient) {
      return done('WARNING: there is already a transaction in progress')
    }
    if (op !== 'begin' && !this.txnClient) {
      return done('WARNING: there is no transaction in progress')
    }
    let command: string | undefined
    if (op === 'begin') await this.begin(sql)
    else command = await this.endTxn(sql)
    // COMMIT of a failed transaction reports ROLLBACK, like psql does
    return done(`${command ?? kind} complete`)
  }

  private async runInline(
    sql: string,
    kind: string,
    startedAt: number,
    sessionKey?: string
  ): Promise<ExecuteResult> {
    const runKey = sessionKey ?? randomUUID()
    const lease = await this.checkout(runKey)
    const client = lease.client
    this.inFlight.set(runKey, client)
    try {
      const res = await client.query(sql)
      return this.inlineResult(res, sql, kind, startedAt)
    } catch (err) {
      throw toQueryErrorInfo(err)
    } finally {
      this.inFlight.delete(runKey)
      lease.release()
    }
  }

  private inlineResult(
    res: { rowCount: number | null; command: string; fields: import('pg').FieldDef[]; rows: unknown[] },
    sql: string,
    kind: string,
    startedAt: number
  ): ExecuteResult {
    {
      this.browseCounts.clear() // DML/DDL may change table row counts
      this.tableKeys.clear() // and keys
      const base: ExecuteResult = {
        kind: mapResultKind(kind),
        sql,
        durationMs: Date.now() - startedAt,
        rowsAffected: res.rowCount !== null ? res.rowCount : undefined,
        message: res.command ? `${res.command} complete` : undefined
      }
      // Utility commands that return a result set (SHOW, SET … RETURNING,
      // VALUES, TABLE, INFORMATION, EXPLAIN) surface their rows inline.
      if (res.fields.length > 0) {
        const columns = this.columnsFromRes(res)
        base.columns = columns
        base.page = {
          columns,
          rows: res.rows.map((r, i) => ({
            __rowId: i + 1,
            ...(r as Record<string, unknown>)
          })),
          hasMore: false,
          fetched: res.rows.length,
          totalRows: res.rows.length
        }
        base.totalRows = res.rows.length
      }
      return base
    }
  }

  private serverVersionNum = 0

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

    for (let i = 0; i < statements.length; i++) {
      const c = classifyStatement(statements[i])
      if (this.readOnly && c.isModifying) {
        throw new DatabaseError({
          message: `Statement ${i + 1} blocked: "${c.kind}" modifies data/schema and this connection is read-only.`,
          sqlState: '25006',
          statementIndex: i
        })
      }
    }
    // a statement PostgreSQL refuses in a transaction: say so before anything runs
    if (!this.serverVersionNum && statements.some((s) => /\bADD\s+VALUE\b/i.test(s))) {
      const lease = await this.checkout()
      try {
        const r = await lease.client.query<{ v: string }>(`SELECT current_setting('server_version_num') AS v`)
        this.serverVersionNum = Number(r.rows[0]?.v) || 0
      } finally {
        lease.release()
      }
    }
    statements.forEach((s, i) => {
      const what = refusedInTransaction(s, this.serverVersionNum)
      if (what) {
        throw new DatabaseError({
          message: `Statement ${i + 1} failed: ${what} cannot run inside a transaction. Turn off "One transaction" or run it on its own. Nothing was run.`,
          code: 'ODG_NOT_IN_TRANSACTION',
          statementIndex: i
        })
      }
    })

    const lease = await this.checkout()
    const client = lease.client
    const scope: ScriptTransactionOutcome['scope'] = lease.owned ? 'own' : 'savepoint'
    const outcome = (state: ScriptTransactionOutcome['state'], blocksDone?: number): ScriptTransactionOutcome =>
      blocks ? { scope, state, blocks, blocksDone } : { scope, state }
    let keep = false
    let broken = false
    this.inFlight.set(runKey, client)
    try {
      try {
        await client.query(lease.owned ? (this.readOnly ? 'BEGIN READ ONLY' : 'BEGIN') : 'SAVEPOINT odg_script')
      } catch (err) {
        const info = toQueryErrorInfo(err)
        throw new DatabaseError(
          info.sqlState === '25P02'
            ? { message: 'Your open transaction has already failed: roll it back first.', sqlState: '25P02' }
            : info
        )
      }
      let last: ExecuteResult | undefined
      let lastRows: ExecuteResult | undefined
      let block = -1
      let current = 0
      try {
        for (current = 0; current < statements.length; current++) {
          if (blockStarts.has(current)) {
            if (block >= 0) await client.query('RELEASE SAVEPOINT odg_block')
            await client.query('SAVEPOINT odg_block')
            block++
          }
          const sql = statements[current]
          const res = await this.runOnClient(client, sql, pageSize, current)
          last = res
          if (res.page) lastRows = { ...res, resultStatementIndex: current }
          await opts.record?.(sql, res)
        }
      } catch (err) {
        const info = { ...toQueryErrorInfo(err) }
        await opts.record?.(statements[current] ?? '', undefined, info)
        const failure = (transaction: ScriptTransactionOutcome): DatabaseError =>
          new DatabaseError({
            ...info,
            message: `Statement ${current + 1} failed: ${info.message}`,
            statementIndex: current,
            transaction
          })
        // a failed block is undone alone; the blocks before it stay for the user to decide.
        // Stop (57014) always undoes the whole script.
        if (block > 0 && info.sqlState !== '57014') {
          try {
            await client.query('ROLLBACK TO SAVEPOINT odg_block')
            await client.query('RELEASE SAVEPOINT odg_block')
          } catch {
            broken = true
          }
          if (!broken && !lease.owned) {
            await client.query('RELEASE SAVEPOINT odg_script').catch(() => (broken = true))
            if (!broken) throw failure(outcome('partial', block))
          }
          if (!broken && lease.owned && !this.txnLease && !this.beginning) {
            // the session's open transaction now: the In Txn chip commits or rolls it back
            this.txnLease = lease
            this.txnStartedAt = Date.now()
            keep = true
            throw failure(outcome('partial', block))
          }
        }
        await this.undoScript(lease).catch(() => (broken = true))
        throw failure(outcome('rolled-back', blocks ? block : undefined))
      }
      try {
        // deferred constraints and serialization conflicts only show up here
        if (lease.owned) await client.query('COMMIT')
        else await client.query('RELEASE SAVEPOINT odg_script')
      } catch (err) {
        const info = toQueryErrorInfo(err)
        await opts.record?.(lease.owned ? 'COMMIT' : 'RELEASE SAVEPOINT odg_script', undefined, info)
        // COMMIT that fails has already ended the transaction
        if (!lease.owned) await this.undoScript(lease).catch(() => (broken = true))
        throw new DatabaseError({ ...info, message: `Commit failed: ${info.message}`, transaction: outcome('rolled-back') })
      }
      const result = lastRows ?? last ?? { kind: 'UTILITY' as const, sql: '', durationMs: 0 }
      return { ...result, durationMs: Date.now() - startedAt, transaction: outcome('committed', blocks || undefined) }
    } catch (err) {
      if (err instanceof DatabaseError) throw err
      // BEGIN/COMMIT/savepoint trouble: never leave half a script behind
      await this.undoScript(lease).catch(() => (broken = true))
      throw new DatabaseError({ ...toQueryErrorInfo(err), transaction: outcome('rolled-back') })
    } finally {
      this.inFlight.delete(runKey)
      if (!keep) lease.release(broken)
    }
  }

  private async undoScript(lease: Lease): Promise<void> {
    if (lease.owned) {
      await lease.client.query('ROLLBACK')
    } else {
      await lease.client.query('ROLLBACK TO SAVEPOINT odg_script')
      await lease.client.query('RELEASE SAVEPOINT odg_script')
    }
  }

  /** one statement of a script transaction; a SELECT shows its first page */
  private async runOnClient(client: PoolClient, sql: string, pageSize: number, index: number): Promise<ExecuteResult> {
    const startedAt = Date.now()
    const c = classifyStatement(sql)
    if (c.kind === 'SELECT' && c.producesResult) {
      const cursor = `odg_script_${index}`
      const declare = `DECLARE "${cursor}" NO SCROLL CURSOR FOR `
      try {
        await client.query(declare + sql)
      } catch (err) {
        // positions count the DECLARE prefix; report them against the user's SQL
        throw shiftPosition(toQueryErrorInfo(err), declare.length)
      }
      const fetched = await this.fetchRows(client, cursor, pageSize)
      await client.query(`CLOSE "${cursor}"`)
      const columns = this.columnsFromRes(fetched)
      const rows = fetched.rows.map((r, i) => ({ __rowId: i + 1, ...(r as Record<string, unknown>) }))
      const full = rows.length === pageSize
      return {
        kind: 'SELECT',
        sql,
        durationMs: Date.now() - startedAt,
        columns,
        page: { columns, rows, hasMore: false, fetched: rows.length, totalRows: full ? undefined : rows.length },
        totalRows: full ? undefined : rows.length,
        rowsAffected: 0
      }
    }
    return this.inlineResult(await client.query(sql), sql, c.kind, startedAt)
  }

  private async fetchRows(
    client: PoolClient,
    cursorName: string,
    n: number
  ): Promise<{ rows: unknown[]; fields: import('pg').FieldDef[] }> {
    const res = await client.query(`FETCH FORWARD ${n} FROM "${cursorName}"`)
    return { rows: res.rows, fields: res.fields }
  }

  private columnsFromRes(res: { fields: import('pg').FieldDef[] }): QueryColumn[] {
    return res.fields.map((f) => ({
      name: f.name,
      dataType: `oid:${f.dataTypeID}`,
      nullable: true,
      typeOid: f.dataTypeID,
      tableOid: f.tableID || undefined,
      columnAttnum: f.columnID || undefined
    }))
  }

  /** the result is no longer shown: release its cursor and stop its count */
  async closeSession(sessionId: string): Promise<void> {
    await this.cancelCount(sessionId)
    await this.releaseCursor(sessionId)
  }

  /**
   * Frees the cursor's connection but keeps what is needed to export or keep
   * paging the result by re-running it (exhausted, idle or evicted cursors).
   */
  private async releaseCursor(sessionId: string): Promise<void> {
    const session = this.cursors.get(sessionId)
    if (!session || session.closed) return
    this.cursors.delete(sessionId)
    session.closed = true
    this.closedSessions.set(sessionId, {
      sql: session.sql,
      columns: session.columns,
      fetched: session.fetched,
      totalRows: session.totalRows
    })
    // close only OUR cursor — CLOSE ALL would also kill cursors opened by
    // someone else on the shared transaction client
    await session.client.query(`CLOSE "${session.cursorName}"`).catch(() => undefined)
    if (!session.onTxnClient) {
      // dedicated client: release the snapshot transaction and the client
      await this.rollbackAndRelease(session.lease)
    }
    // txn-bound cursors share the user transaction's client; the client stays
    // under transaction control (commit/rollback will release it)
  }

  /** Closes sessions idle longer than maxIdleMs. Returns closed session ids. */
  async sweepExpiredSessions(maxIdleMs: number): Promise<string[]> {
    const now = Date.now()
    const expired: string[] = []
    for (const [id, s] of [...this.cursors]) {
      if (s.closed || now - s.lastAccessAt > maxIdleMs) {
        expired.push(id)
        await this.releaseCursor(id).catch(() => undefined)
      }
    }
    return expired
  }

  // -------------------------------------------------------------------------
  // Cancellation
  // -------------------------------------------------------------------------

  async cancel(sessionId: string): Promise<CancelResult> {
    const leave = this.waiting.get(sessionId)
    if (leave) {
      leave()
      return { canceled: true, message: 'The query was waiting and will not run.' }
    }
    const client = this.inFlight.get(sessionId)
    if (!client) return { canceled: false, message: 'No running query for this session.' }
    try {
      await this.cancelOn(client)
      return { canceled: true, message: 'Cancellation request sent to the server.' }
    } catch (err) {
      return { canceled: false, message: `Could not cancel: ${toQueryErrorInfo(err).message}` }
    }
  }

  /** ends a connection's own transaction and gives it back */
  private async rollbackAndRelease(lease: Lease): Promise<void> {
    try {
      await lease.client.query('ROLLBACK')
      lease.release()
    } catch {
      lease.release(true)
    }
  }

  // -------------------------------------------------------------------------
  // EXPLAIN / EXPORT
  // -------------------------------------------------------------------------

  async explain(sql: string, analyze: boolean): Promise<ExplainResult> {
    const startedAt = Date.now()
    const body = analyze ? 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)' : 'EXPLAIN (FORMAT JSON)'
    const lease = await this.checkout()
    const client = lease.client
    const key = randomUUID()
    this.inFlight.set(key, client)
    // EXPLAIN ANALYZE really executes the statement: undo it afterwards so
    // profiling an UPDATE/DELETE never changes data (a savepoint inside the
    // user's own transaction, a throwaway transaction otherwise)
    const inUserTxn = !lease.owned
    const guard = analyze ? (inUserTxn ? 'SAVEPOINT dbg_explain' : 'BEGIN') : null
    const undo = inUserTxn ? 'ROLLBACK TO SAVEPOINT dbg_explain' : 'ROLLBACK'
    try {
      if (guard) await client.query(guard)
      const res = await client.query<{ 'QUERY PLAN': unknown }>(`${body}\n${sql}`)
      const raw = res.rows[0]?.['QUERY PLAN']
      const json = typeof raw === 'string' ? raw : JSON.stringify(raw)
      return { rows: formatPlanText(parsePlanJson(json)), json, analyzed: analyze, durationMs: Date.now() - startedAt }
    } catch (err) {
      throw shiftPosition(toQueryErrorInfo(err), body.length + 1)
    } finally {
      if (guard) {
        await client.query(undo).catch(() => undefined)
        if (inUserTxn) await client.query('RELEASE SAVEPOINT dbg_explain').catch(() => undefined)
      }
      this.inFlight.delete(key)
      lease.release()
    }
  }

  async exportResult(req: ExportRequest, hooks: ExportHooks = {}): Promise<ExportResult> {
    const session = this.cursors.get(req.sessionId)
    const closed = this.closedSessions.get(req.sessionId)
    const sql = req.scope === 'all' ? closed?.allSql : (session?.sql ?? closed?.sql)
    const columns = session?.columns ?? closed?.columns
    if (!sql || !columns) {
      throw new DatabaseError({
        message: 'Result set expired — run the query again before exporting.',
        code: 'EFORGE_SESSION_GONE'
      })
    }
    // Always the FULL result, from a cursor of its own: the one on screen may
    // already be partly read. One cursor is one snapshot, so changes made
    // meanwhile neither repeat nor skip rows.
    while (this.txnExport) await this.afterExport()
    return this.txnLease ? this.exportInTxn(this.txnLease, sql, columns, req, hooks) : this.exportAlone(sql, columns, req, hooks)
  }

  private exportPage(res: import('pg').QueryResult, max: number): { rows: Record<string, unknown>[]; hasMore: boolean; columns: QueryColumn[] } {
    return { rows: res.rows as Record<string, unknown>[], hasMore: res.rows.length === max, columns: this.columnsFromRes(res) }
  }

  /** on a connection of its own */
  private async exportAlone(sql: string, columns: QueryColumn[], req: ExportRequest, hooks: ExportHooks): Promise<ExportResult> {
    const lease = await this.takePooled()
    const client = lease.client
    const cursor = `exp_${randomUUID().replace(/-/g, '')}`
    let cancelling: Promise<unknown> | undefined
    const stop = (): void => {
      cancelling = this.cancelOn(client).catch(() => undefined)
    }
    try {
      if (hooks.signal?.aborted) throw exportStopped()
      hooks.signal?.addEventListener('abort', stop, { once: true })
      await client.query('BEGIN READ ONLY')
      await client.query(`DECLARE "${cursor}" NO SCROLL CURSOR FOR ${sql}`)
      return await streamExport(
        {
          columns,
          fetchNextPage: async (max) => {
            const text = `FETCH FORWARD ${max} FROM "${cursor}"`
            return this.exportPage(await client.query(req.format === 'json' ? text : { text, types: SERVER_TEXT_TYPES }), max)
          }
        },
        req,
        hooks
      )
    } catch (err) {
      throw hooks.signal?.aborted ? exportStopped() : err
    } finally {
      hooks.signal?.removeEventListener('abort', stop)
      if (cancelling) {
        // a late cancel must not reach the connection's next query
        await cancelling
        lease.release(true)
      } else await this.rollbackAndRelease(lease)
    }
  }

  /**
   * In the user's open transaction, on its connection: only there are its
   * uncommitted rows, and another connection could wait for its locks. Every
   * read is in a savepoint that is always rolled back, so an error doesn't
   * break the transaction and a query can't change anything (cursors survive
   * that, and keep their place). Other statements wait meanwhile (checkout).
   */
  private async exportInTxn(lease: Lease, sql: string, columns: QueryColumn[], req: ExportRequest, hooks: ExportHooks): Promise<ExportResult> {
    let done = (): void => undefined
    this.txnExport = new Promise<void>((resolve) => {
      done = () => {
        this.txnExport = null
        resolve()
      }
    })
    const client = lease.client
    const cursor = `exp_${randomUUID().replace(/-/g, '')}`
    const undo = async (): Promise<void> => {
      await client.query('ROLLBACK TO SAVEPOINT odg_export; RELEASE SAVEPOINT odg_export').catch(() => undefined)
    }
    let reading = false
    let cancelling: Promise<unknown> | undefined
    const stop = (): void => {
      if (reading) cancelling = this.cancelOn(client).catch(() => undefined)
    }
    let declared = false
    hooks.signal?.addEventListener('abort', stop, { once: true })
    try {
      if (hooks.signal?.aborted) throw exportStopped()
      try {
        await client.query(`SAVEPOINT odg_export; DECLARE "${cursor}" NO SCROLL CURSOR FOR ${sql}\n; RELEASE SAVEPOINT odg_export`)
        declared = true
      } catch (err) {
        await undo()
        throw err
      }
      const res = await streamExport(
        {
          columns,
          fetchNextPage: async (max) => {
            const text =
              `SAVEPOINT odg_export; SET LOCAL transaction_read_only = on; FETCH FORWARD ${max} FROM "${cursor}"; ` +
              'ROLLBACK TO SAVEPOINT odg_export; RELEASE SAVEPOINT odg_export'
            reading = true
            try {
              const all = (await client.query(req.format === 'json' ? text : { text, types: SERVER_TEXT_TYPES })) as unknown as import('pg').QueryResult[]
              return this.exportPage(all[2], max)
            } catch (err) {
              await cancelling
              await undo()
              throw err
            } finally {
              reading = false
            }
          }
        },
        req,
        hooks
      )
      return { ...res, inTransaction: true }
    } catch (err) {
      throw hooks.signal?.aborted ? exportStopped() : err
    } finally {
      hooks.signal?.removeEventListener('abort', stop)
      await cancelling
      if (declared) await client.query(`CLOSE "${cursor}"`).catch(() => undefined)
      done()
    }
  }

  /**
   * Several tables from one snapshot, on a connection of its own. The tables
   * are locked against TRUNCATE and changes of structure before the snapshot
   * is taken, as pg_dump does: a table emptied after it would read as empty.
   */
  async readTables(req: TableReadRequest, use: (reader: TableReader) => Promise<void>): Promise<void> {
    if (this.txnLease || this.beginning) throw refusedInOpenTransaction()
    const { schema, signal } = req
    const lease = await this.takePooled()
    const client = lease.client
    let cancelling: Promise<unknown> | undefined
    const stop = (): void => {
      cancelling = this.cancelOn(client).catch(() => undefined)
    }
    let broken = false
    /** ends a savepoint; what was locked before it stays locked */
    const undo = async (): Promise<void> => {
      await client.query('ROLLBACK TO SAVEPOINT odg_table; RELEASE SAVEPOINT odg_table').catch(() => (broken = true))
    }
    signal?.addEventListener('abort', stop, { once: true })
    try {
      if (signal?.aborted) throw exportStopped()
      // before BEGIN: a query inside would already take the snapshot
      const views = await client.query<{ name: string }>(
        `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relkind IN ('v', 'm')`,
        [schema]
      )
      const unlockable = new Set(views.rows.map((r) => r.name))
      await client.query(`BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL lock_timeout = '${EXPORT_LOCK_WAIT_S}s'`)
      const refused = new Map<string, unknown>()
      for (const table of req.tables) {
        if (unlockable.has(table)) continue
        if (signal?.aborted) throw exportStopped()
        try {
          await client.query(
            `SAVEPOINT odg_table; LOCK TABLE ${quoteIdent(schema)}.${quoteIdent(table)} IN ACCESS SHARE MODE; RELEASE SAVEPOINT odg_table`
          )
        } catch (err) {
          if ((err as { code?: string }).code !== '55P03') refused.set(table, err)
          else {
            refused.set(
              table,
              new DatabaseError({ message: `Another session has this table locked. Waited ${EXPORT_LOCK_WAIT_S} seconds for it.`, code: '55P03' })
            )
          }
          await undo()
          if (broken) throw err
        }
      }
      // the moment every table is read at
      await client.query('SELECT 1')
      const driver = this
      await use({
        loose: [],
        get broken() {
          return broken || driver.disposed
        },
        read: async (table, consume) => {
          if (refused.has(table)) throw refused.get(table)
          try {
            await client.query('SAVEPOINT odg_table')
            const { key } = await this.tableKey(client, schema, table)
            const order = key.length ? `\nORDER BY ${orderByClause(orderTerms(key, null, true))}` : ''
            const cursor = `exp_${randomUUID().replace(/-/g, '')}`
            await client.query(`DECLARE "${cursor}" NO SCROLL CURSOR FOR ${buildBrowseSql(schema, table)}${order}`)
            return await consume({
              columns: [],
              fetchNextPage: async (max) => {
                const text = `FETCH FORWARD ${max} FROM "${cursor}"`
                return this.exportPage(await client.query(req.text ? { text, types: SERVER_TEXT_TYPES } : text), max)
              }
            })
          } finally {
            // also closes the cursor
            if (!signal?.aborted) await undo()
          }
        }
      })
    } catch (err) {
      throw signal?.aborted ? exportStopped() : err
    } finally {
      signal?.removeEventListener('abort', stop)
      if (cancelling) {
        await cancelling
        lease.release(true)
      } else await this.rollbackAndRelease(lease)
    }
  }

  // -------------------------------------------------------------------------
  // Cursor sessions (paged SELECT results)
  // -------------------------------------------------------------------------

  private async openCursor(
    sessionId: string,
    sql: string,
    pageSize: number,
    startedAt: number
  ): Promise<QueryPage> {
    // a key used again (the statements of a script share one) replaces its
    // result: let go of the old cursor first, nothing could reach it later
    await this.closeSession(sessionId)
    // a new result cursor never takes the pool's last free connections
    if (!this.txnClient) await this.evictCursors()
    const lease = await this.checkout(sessionId)
    const client = lease.client
    const cursorName = `cur_${sessionId.replace(/-/g, '')}`
    const declare = `DECLARE "${cursorName}" SCROLL CURSOR FOR `
    this.inFlight.set(sessionId, client)
    try {
      if (lease.owned) await client.query('BEGIN READ ONLY')
      await client.query(declare + sql)
      const fetched = await this.fetchRows(client, cursorName, pageSize)
      const columns = this.columnsFromRes(fetched)

      const session: CursorSession = {
        lease,
        client,
        cursorName,
        sql,
        columns,
        openedAt: Date.now(),
        lastAccessAt: Date.now(),
        closed: false,
        fetched: 0,
        onTxnClient: !lease.owned
      }
      // two runs under one key at the same time: the later one wins
      await this.releaseCursor(sessionId)
      this.cursors.set(sessionId, session)
      // queries opened side by side can overshoot the limit together
      if (lease.owned) void this.evictCursors(0)

      const rows = fetched.rows.map((r, i) => ({
        __rowId: i + 1,
        ...(r as Record<string, unknown>)
      }))
      session.fetched = rows.length
      const hasMore = rows.length === pageSize
      // the first page is shown at once; a full one is counted in the background
      let totalRows: number | undefined
      if (!hasMore) {
        totalRows = rows.length
        session.totalRows = totalRows
        void this.releaseCursor(sessionId)
      } else {
        this.startCount(sessionId, sql)
      }
      return { columns, rows, hasMore, fetched: rows.length, totalRows }
    } catch (err) {
      // inside the user's transaction the failure is theirs to roll back
      if (lease.owned) await this.rollbackAndRelease(lease)
      // positions count the DECLARE prefix; report them against the user's SQL
      throw shiftPosition(toQueryErrorInfo(err), declare.length)
    } finally {
      this.inFlight.delete(sessionId)
    }
  }

  async fetchPage(sessionId: string, pageSize?: number, pageNumber?: number): Promise<QueryPage> {
    const session = this.cursors.get(sessionId)
    const n = Math.min(pageSize ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE)
    if (!session || session.closed) {
      const closed = this.closedSessions.get(sessionId)
      // a page number, or "load more" after the cursor was released: re-run with OFFSET
      if (closed && (pageNumber !== undefined || closed.fetched !== undefined)) {
        const offset = pageNumber !== undefined ? (pageNumber - 1) * n : (closed.fetched ?? 0)
        const lease = await this.checkout()
        const client = lease.client
        try {
          const res = await client.query(
            `SELECT * FROM (${closed.sql.trim().replace(/;+\s*$/, '')}) AS _paged_sub LIMIT ${n} OFFSET ${offset}`
          )
          const rows = res.rows.map((r, i) => ({
            __rowId: offset + i + 1,
            ...(r as Record<string, unknown>)
          }))
          const totalRows = closed.totalRows ?? this.cursors.get(sessionId)?.totalRows
          if (pageNumber === undefined) closed.fetched = offset + rows.length
          return {
            columns: closed.columns,
            rows,
            hasMore: totalRows !== undefined ? offset + rows.length < totalRows : rows.length === n,
            fetched: pageNumber === undefined ? offset + rows.length : rows.length,
            totalRows
          }
        } finally {
          lease.release()
        }
      }
      throw new DatabaseError({
        message: 'Result set expired — run the query again to continue browsing.',
        code: 'EFORGE_SESSION_GONE'
      })
    }
    this.inFlight.set(sessionId, session.client)
    try {
      let rows: ResultRow[]
      let offset: number
      if (pageNumber !== undefined) {
        offset = (pageNumber - 1) * n
        await session.client.query(`MOVE ABSOLUTE ${offset} FROM "${session.cursorName}"`)
        const res = await this.fetchRows(session.client, session.cursorName, n)
        rows = res.rows.map((r, i) => ({
          __rowId: offset + i + 1,
          ...(r as Record<string, unknown>)
        }))
        session.fetched = offset + rows.length
      } else {
        offset = session.fetched
        const res = await this.fetchRows(session.client, session.cursorName, n)
        rows = res.rows.map((r, i) => ({
          __rowId: session.fetched + i + 1,
          ...(r as Record<string, unknown>)
        }))
        session.fetched += rows.length
      }
      session.lastAccessAt = Date.now()
      const hasMore =
        session.totalRows !== undefined
          ? offset + rows.length < session.totalRows
          : rows.length === n
      if (!hasMore && pageNumber === undefined) void this.releaseCursor(sessionId)
      return {
        columns: session.columns,
        rows,
        hasMore,
        fetched: session.fetched,
        totalRows: session.totalRows
      }
    } catch (err) {
      throw toQueryErrorInfo(err)
    } finally {
      this.inFlight.delete(sessionId)
    }
  }

  /** the result's total: waits for its background count (bounded by its timeout) */
  async totalRows(sessionId: string): Promise<number | undefined> {
    const job = this.countJobs.get(sessionId)
    if (job) return job.promise
    return this.cursors.get(sessionId)?.totalRows ?? this.closedSessions.get(sessionId)?.totalRows
  }

  private startCount(sessionId: string, sql: string): void {
    if (this.countJobs.has(sessionId)) return
    const job: CountJob = { cancelled: false, promise: Promise.resolve(undefined) }
    job.promise = (async () => {
      // never queue behind busy cursors for a number nobody is waiting on
      if (!this.poolHasFreeConnection()) return undefined
      const total = await this.countQueryRows(sql, QUERY_COUNT_TIMEOUT_MS, (client) => {
        // closed before the count got its connection: don't start it
        if (client && job.cancelled) throw new Error('count cancelled')
        job.client = client
      })
      if (job.cancelled) return undefined
      const open = this.cursors.get(sessionId)
      if (open) open.totalRows = total
      const closed = this.closedSessions.get(sessionId)
      if (closed) closed.totalRows = total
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
    if (!job.client) return
    try {
      await this.cancelOn(job.client)
    } catch {
      /* the count ends at its own timeout */
    }
  }

  private poolHasFreeConnection(): boolean {
    return this.pool.idleCount > 0 || this.pool.totalCount < this.conn.config.poolSize
  }

  /** result cursors one connection may hold, leaving room for everything else */
  private cursorLimit(): number {
    return Math.max(1, this.conn.config.poolSize - CURSOR_POOL_RESERVE)
  }

  /**
   * Makes room for one more pooled result cursor by releasing the least
   * recently used ones. Their results stay usable: paging and "load more"
   * re-run the query from where it stopped.
   */
  private async evictCursors(incoming = 1): Promise<void> {
    const pooled = [...this.cursors.entries()]
      .filter(([id, c]) => !c.closed && !c.onTxnClient && !this.inFlight.has(id))
      .sort((a, b) => a[1].lastAccessAt - b[1].lastAccessAt)
    const open = [...this.cursors.values()].filter((c) => !c.closed && !c.onTxnClient).length
    let excess = open + incoming - this.cursorLimit()
    for (const [id] of pooled) {
      if (excess <= 0) break
      await this.releaseCursor(id).catch(() => undefined)
      excess--
    }
  }

  /** exact row count of a query, or undefined when it takes longer than `timeoutMs` */
  private async countQueryRows(
    sql: string,
    timeoutMs = 3000,
    onConnection?: (client: PoolClient | undefined) => void
  ): Promise<number | undefined> {
    try {
      const cleanSql = sql.trim().replace(/;+\s*$/, '')
      const countSql = `SELECT count(*)::text AS total FROM (${cleanSql}) AS _total_count_sub`
      const lease = await this.takePooled()
      const client = lease.client
      try {
        onConnection?.(client)
        // SET LOCAL: the timeout ends with this transaction instead of
        // overwriting the connection's own statement_timeout
        await client.query('BEGIN READ ONLY')
        await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.round(timeoutMs))}`)
        const res = await client.query(countSql)
        const total = Number(res.rows[0]?.total)
        return Number.isFinite(total) ? total : undefined
      } finally {
        // the connection goes back to other work: no cancel may reach it now
        onConnection?.(undefined)
        await this.rollbackAndRelease(lease)
      }
    } catch {
      return undefined
    }
  }

  /** planner statistics: cheap, approximate; undefined when never analyzed */
  private async estimateTableRows(schema: string, table: string): Promise<number | undefined> {
    const lease = await this.takePooled()
    const client = lease.client
    try {
      const res = await client.query<{ n: string | null }>(
        `SELECT CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint::text END AS n
           FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
          WHERE ns.nspname = $1 AND c.relname = $2`,
        [schema, table]
      )
      const n = res.rows[0]?.n
      return n === null || n === undefined ? undefined : Number(n)
    } catch {
      return undefined
    } finally {
      lease.release()
    }
  }

  /**
   * Total rows of a table browse. Large unfiltered tables use the planner
   * estimate (an exact count(*) scans the whole table on every open); paging
   * reuses the count from the first page for a short while.
   */
  private async browseRowCount(
    schema: string,
    table: string,
    baseSql: string,
    filtered: boolean,
    reuse: boolean
  ): Promise<{ total?: number; estimated: boolean }> {
    const cached = this.browseCounts.get(baseSql)
    if (reuse && cached && Date.now() - cached.at < BROWSE_COUNT_TTL_MS) {
      return { total: cached.total, estimated: cached.estimated }
    }
    let result: { total?: number; estimated: boolean }
    const estimate = filtered ? undefined : await this.estimateTableRows(schema, table)
    if (estimate !== undefined && estimate >= EXACT_COUNT_LIMIT) {
      result = { total: estimate, estimated: true }
    } else {
      const exact = await this.countQueryRows(baseSql, BROWSE_COUNT_TIMEOUT_MS)
      result =
        exact !== undefined
          ? { total: exact, estimated: false }
          : { total: estimate, estimated: estimate !== undefined }
    }
    if (this.browseCounts.size > 200) this.browseCounts.clear()
    this.browseCounts.set(baseSql, { ...result, at: Date.now() })
    return result
  }
// -------------------------------------------------------------------------
  // Transactions
  // -------------------------------------------------------------------------

  async txnStatus(): Promise<TransactionStatus> {
    return {
      connectionId: this.connectionId,
      state: this.txnClient ? 'open' : 'none',
      startedAt: this.txnStartedAt ?? undefined
    }
  }

  /** `sql` lets an editor BEGIN keep its options (e.g. ISOLATION LEVEL). */
  async begin(sql = 'BEGIN'): Promise<void> {
    if (this.txnLease || this.beginning) throw new DatabaseError({ message: 'A transaction is already open.' })
    this.beginning = true
    try {
      const lease = await this.takePooled()
      try {
        // Read-only connections get an explicitly read-only transaction: useful
        // for stable-snapshot reads; the engine still rejects every write.
        await lease.client.query(this.readOnly ? 'BEGIN READ ONLY' : sql)
      } catch (err) {
        lease.release()
        throw toQueryErrorInfo(err)
      }
      this.txnLease = lease
      this.txnStartedAt = Date.now()
    } finally {
      this.beginning = false
    }
  }

  /** Closes cursors bound to the user transaction before it ends. */
  private async closeTxnBoundCursors(): Promise<void> {
    for (const id of [...this.cursors.keys()]) {
      const s = this.cursors.get(id)
      if (!s?.onTxnClient) continue
      await this.closeSession(id).catch(() => undefined)
      // its rows came from the transaction's view; don't continue them outside it
      const closed = this.closedSessions.get(id)
      if (closed) closed.fetched = undefined
    }
  }

  async commit(): Promise<void> {
    await this.endTxn('COMMIT')
  }

  async rollback(): Promise<void> {
    await this.endTxn('ROLLBACK')
  }

  /** Ends the user transaction with `sql`; returns the server's command tag. */
  private async endTxn(sql: string): Promise<string | undefined> {
    while (this.txnExport) await this.afterExport()
    if (!this.txnLease) throw new DatabaseError({ message: 'No transaction is open.' })
    const lease = this.txnLease
    this.txnLease = null
    this.txnStartedAt = null
    await this.closeTxnBoundCursors()
    try {
      const res = await lease.client.query(sql)
      return res.command || undefined
    } catch (err) {
      throw toQueryErrorInfo(err)
    } finally {
      lease.release()
    }
  }

  // -------------------------------------------------------------------------
  // Safe result editing: parameterized UPDATE/INSERT/DELETE, PK-verified
  // -------------------------------------------------------------------------

  async saveEdits(plan: SafeEditPlan, changes: RowChanges): Promise<SaveEditsResult> {
    if (this.readOnly) {
      throw {
        message: 'This connection is read-only — data changes are not allowed.',
        sqlState: '25006',
        code: '25006'
      }
    }
    if (!plan.editable || !plan.schema || !plan.table) {
      throw new DatabaseError({ message: 'Result is not safely editable: ' + (plan.reason ?? 'no plan') })
    }

    const schema = plan.schema
    const table = plan.table
    const usedPk = new Set(plan.pkColumns)
    const fullPk = (
      pkValues: Array<{ column: string; value: unknown }>
    ): Array<{ column: string; value: unknown }> | null => {
      const vals = pkValues.filter(
        (pv) => usedPk.has(pv.column) && pv.value !== null && pv.value !== undefined
      )
      return vals.length === usedPk.size ? vals : null
    }

    const deletedKeys = new Set(changes.deletes.map((d) => d.rowKey))
    const groups = new Map<number, PendingEdit[]>()
    for (const edit of changes.updates) {
      if (deletedKeys.has(edit.rowKey)) continue // the row goes away anyway
      const arr = groups.get(edit.rowKey) ?? []
      arr.push(edit)
      groups.set(edit.rowKey, arr)
    }
    const returning = plan.columns
      .filter((c) => c.fromTable === true)
      .map((c) => ({ key: c.key, column: c.column }))
    const insertableByKey = new Map(plan.columns.map((c) => [c.key, c]))

    const executedStatements: string[] = []
    const insertedRows: SaveEditsResult['insertedRows'] = []
    let updated = 0
    let inserted = 0
    let deleted = 0
    let skipped = 0
    let currentRowKey: number | undefined

    // One unit of work: all of it lands or none of it does. Inside the user's
    // own transaction a savepoint keeps a failed save from aborting it.
    const lease = await this.checkout()
    const client = lease.client
    const inUserTxn = !lease.owned
    try {
      await client.query(inUserTxn ? 'SAVEPOINT odg_save_changes' : 'BEGIN')
      try {
        // deletes first: they can free unique values the other changes reuse
        for (const del of changes.deletes) {
          currentRowKey = del.rowKey
          const pk = fullPk(del.pkValues)
          const stmt = pk ? buildParameterizedDelete(schema, table, pk) : null
          if (!stmt) {
            skipped++
            continue
          }
          executedStatements.push(stmt.sql)
          const res = await client.query(stmt.sql, stmt.params)
          if (res.rowCount === 1) deleted++
          else skipped++
        }

        for (const [rowKey, rowEdits] of groups) {
          currentRowKey = rowKey
          const pk = fullPk(rowEdits[0].pkValues)
          const setCols = rowEdits.map((e) => ({
            column: planResolveColumn(plan, e.column),
            newValue: toParam(plan, e.column, e.newValue)
          }))
          const stmt = pk ? buildParameterizedUpdate(schema, table, setCols, pk) : null
          if (!stmt) {
            skipped++
            continue
          }
          executedStatements.push(stmt.sql)
          const res = await client.query(stmt.sql, stmt.params)
          if (res.rowCount === 1) updated++
          else skipped++
        }

        for (const ins of changes.inserts) {
          currentRowKey = ins.rowKey
          const values = Object.entries(ins.values)
            .filter(([key]) => insertableByKey.get(key)?.insertable === true)
            .map(([key, value]) => ({ column: planResolveColumn(plan, key), value: toParam(plan, key, value) }))
          const stmt = buildParameterizedInsert(schema, table, values, returning)
          executedStatements.push(stmt.sql)
          const res = await client.query(stmt.sql, stmt.params)
          inserted += res.rowCount ?? 0
          insertedRows.push({ rowKey: ins.rowKey, row: res.rows[0] ?? {} })
        }
        currentRowKey = undefined

        await client.query(inUserTxn ? 'RELEASE SAVEPOINT odg_save_changes' : 'COMMIT')
        this.browseCounts.clear() // rows were added or removed
        this.tableKeys.clear()
      } catch (err) {
        if (inUserTxn) {
          await client.query('ROLLBACK TO SAVEPOINT odg_save_changes').catch(() => undefined)
          await client.query('RELEASE SAVEPOINT odg_save_changes').catch(() => undefined)
        } else {
          await client.query('ROLLBACK').catch(() => undefined)
        }
        return {
          updated: 0,
          inserted: 0,
          deleted: 0,
          skipped: 0,
          insertedRows: [],
          executedStatements,
          firstError: toQueryErrorInfo(err),
          failedRowKey: currentRowKey
        }
      }
    } catch (err) {
      // SAVEPOINT / BEGIN itself failed (e.g. the user's transaction is aborted)
      return {
        updated: 0,
        inserted: 0,
        deleted: 0,
        skipped: 0,
        insertedRows: [],
        executedStatements,
        firstError: toQueryErrorInfo(err)
      }
    } finally {
      lease.release()
    }

    return { updated, inserted, deleted, skipped, insertedRows, executedStatements }
  }

  // -------------------------------------------------------------------------
  // Metadata
  // -------------------------------------------------------------------------

  async explore(source: ExploreSource, forceRefresh = false): Promise<ExplorerNode[]> {
    const key = JSON.stringify(source)
    const cached = this.metadataCache.get(key)
    if (!forceRefresh && cached && Date.now() - cached.ts < METADATA_TTL_MS) {
      return cached.nodes
    }
    const lease = await this.checkout()
    const client = lease.client
    try {
      const nodes = await explorePostgres(client, source)
      this.metadataCache.set(key, { nodes, ts: Date.now() })
      return nodes
    } catch (err) {
      throw toQueryErrorInfo(err)
    } finally {
      lease.release()
    }
  }
async tableColumns(schema: string, table: string): Promise<TableColumnMeta[]> {
    const lease = await this.checkout()
    const client = lease.client
    try {
      return await columnsForTable(client, schema, table, true)
    } catch (err) {
      throw toQueryErrorInfo(err)
    } finally {
      lease.release()
    }
  }

  async columnsInQuery(schema: string | undefined, table: string): Promise<TableColumnMeta[]> {
    const lease = await this.checkout()
    try {
      // as written first, then as an unquoted name is read: in lower case
      const lower = [schema?.toLowerCase(), table.toLowerCase()] as const
      const spellings = lower[0] === schema && lower[1] === table ? [lower] : [[schema, table] as const, lower]
      for (const [inSchema, name] of spellings) {
        const found = inSchema ?? (await resolveVisibleSchema(lease.client, name))
        const columns = found === null ? [] : await columnsForTable(lease.client, found, name)
        if (columns.length > 0) return columns
      }
      return []
    } catch (err) {
      throw toQueryErrorInfo(err)
    } finally {
      lease.release()
    }
  }

  async planForSelect(sql: string, resultColumnNames: string[]): Promise<SafeEditPlan> {
    const classified = classifyStatement(sql)
    const resultColumns = resultColumnNames.map((name) => ({
      name,
      dataType: 'text',
      nullable: true
    }))
    return planSafeEdit({
      sql,
      isSelectish: classified.kind === 'SELECT',
      resultColumns,
      lookup: async (schema, table) => {
        const lease = await this.checkout()
        const client = lease.client
        try {
          let resolved = schema
          if (!resolved) {
            // Unqualified table name: resolve against the session search_path
            // so `SELECT id FROM users` is editable like a qualified query.
            resolved = await resolveVisibleSchema(client, table)
            if (!resolved) return null
          }
          const cols = await columnsForTable(client, resolved, table, true)
          return {
            schema: resolved,
            columns: cols.map((c) => ({
              name: c.name,
              dataType: c.dataType,
              pk: c.isPk,
              nullable: c.nullable,
              hasDefault: (c.defaultValue ?? null) !== null || c.identity === 'd',
              generatedAlways: c.identity === 'a' || c.generated === true
            }))
          }
        } catch {
          return null
        } finally {
          lease.release()
        }
      }
    })
  }

  async tableDesign(schema: string, table: string): Promise<LoadedTableDesign | null> {
    const lease = await this.checkout()
    try {
      return await loadTableDesign(lease.client, schema, table)
    } catch (err) {
      throw toQueryErrorInfo(err)
    } finally {
      lease.release()
    }
  }

  /** On a connection of its own: the user's open transaction keeps its search_path. */
  async schemaSnapshot(schema: string): Promise<SchemaSnapshot> {
    const lease = await this.takePooled()
    try {
      await lease.client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      return await loadSchemaSnapshot(lease.client, schema)
    } catch (err) {
      throw err instanceof DatabaseError ? err : toQueryErrorInfo(err)
    } finally {
      await this.rollbackAndRelease(lease)
    }
  }

  /**
   * Runs exactly the statements the user reviewed, in one transaction (a
   * savepoint inside the user's own), after checking the table is still the
   * one the plan was built from. Steps that cannot run in a transaction
   * (CREATE INDEX CONCURRENTLY, VALIDATE CONSTRAINT) follow the commit.
   */
  async applyTableDesign(req: ApplyDesignRequest): Promise<ApplyDesignResult> {
    if (this.readOnly) {
      throw new DatabaseError({ message: 'This connection is read-only — changing tables is not allowed.', sqlState: '25006' })
    }
    const startedAt = Date.now()
    const run: ImportRun = { controller: new AbortController(), phase: 'prepare', cancelled: false }
    this.designs.set(req.applyId, run)
    const cancelledError = (): DatabaseError =>
      new DatabaseError({ message: 'Cancelled. The table was not changed.', code: 'ODG_DESIGN_CANCELLED' })
    const step = async (phase: ImportRun['phase']): Promise<void> => {
      await run.cancelling
      if (run.cancelled) throw cancelledError()
      run.phase = phase
    }
    // never 0: in PostgreSQL that means wait forever
    const lockMs = Math.max(1000, Math.round(Number(req.lockTimeoutMs) || 0))
    const lease = await this.checkout()
    const client = lease.client
    const inUserTxn = !lease.owned
    let begun = false
    let broken = false
    let current = -1
    try {
      if (inUserTxn && req.after.length) {
        throw new DatabaseError({
          message:
            'Building an index concurrently and checking a foreign key later run after a commit, so they cannot run inside your open transaction. Turn them off, or commit first.'
        })
      }
      await step('prepare')
      await client.query(inUserTxn ? 'SAVEPOINT odg_design' : 'BEGIN')
      begun = true
      run.client = client
      const previousLock = inUserTxn
        ? (await client.query<{ v: string }>(`SELECT current_setting('lock_timeout') AS v`)).rows[0]?.v
        : undefined
      // an ALTER queued behind a long query would block every reader of the table
      await client.query(`SET LOCAL lock_timeout = ${lockMs}`)

      if (req.table) {
        const now = await loadTableDesign(client, req.schema, req.table)
        if (!now || designFingerprint(now.design) !== req.fingerprint) {
          throw new DatabaseError({
            message: now
              ? `${req.schema}.${req.table} was changed since the designer opened it. Reload the designer to see its current state.`
              : `${req.schema}.${req.table} no longer exists. Reload the designer.`,
            code: 'ODG_DESIGN_STALE'
          })
        }
      }
      for (let i = 0; i < req.statements.length; i++) {
        await step('statement')
        current = i
        await client.query(req.statements[i].sql)
      }
      current = -1
      await step('finish')
      if (inUserTxn) {
        await client.query(`SET LOCAL lock_timeout = ${quoteLiteral(previousLock ?? '0')}`)
        await client.query('RELEASE SAVEPOINT odg_design')
      } else {
        await client.query('COMMIT')
      }
      begun = false
      this.metadataCache.clear()
      this.browseCounts.clear()
      this.tableKeys.clear()

      // after the commit: one statement at a time, each in its own implicit transaction
      let afterDone = 0
      let afterError: ApplyDesignResult['afterError']
      if (req.after.length) {
        // no lock timeout here: CREATE INDEX CONCURRENTLY waits for every open
        // transaction to finish, and these steps never block reads or writes
        try {
          for (const st of req.after) {
            try {
              await step('statement')
              await client.query(st.sql)
              afterDone++
            } catch (err) {
              run.phase = 'finish'
              await run.cancelling
              const message = run.cancelled ? 'Cancelled.' : toQueryErrorInfo(err).message
              afterError = { sql: st.sql, message }
              // a failed CONCURRENTLY build leaves an invalid index behind
              if (st.op === 'create-index-concurrently' && st.indexName) {
                await client
                  .query(
                    `SELECT format('DROP INDEX %I.%I', n.nspname, c.relname) AS stmt
                       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_index x ON x.indexrelid = c.oid
                      WHERE n.nspname = $1 AND c.relname = $2 AND NOT x.indisvalid`,
                    [req.schema, st.indexName]
                  )
                  .then(async (r) => {
                    if (r.rows[0]) await client.query(String((r.rows[0] as { stmt: string }).stmt))
                  })
                  .catch(() => undefined)
              }
              break
            }
          }
        } finally {
          this.metadataCache.clear()
        }
      }
      return { durationMs: Date.now() - startedAt, inTransaction: inUserTxn, afterDone, afterError }
    } catch (err) {
      run.phase = 'finish'
      await run.cancelling
      if (begun) {
        try {
          if (inUserTxn) {
            await client.query('ROLLBACK TO SAVEPOINT odg_design')
            await client.query('RELEASE SAVEPOINT odg_design')
          } else {
            await client.query('ROLLBACK')
          }
        } catch {
          broken = true
        }
      }
      if (run.cancelled) throw cancelledError()
      const info = err instanceof DatabaseError ? err.info : describeDesignError(toQueryErrorInfo(err))
      throw new DatabaseError(current >= 0 ? { ...info, statementIndex: current } : info)
    } finally {
      this.designs.delete(req.applyId)
      lease.release(broken)
    }
  }

  async cancelTableDesign(applyId: string): Promise<void> {
    const run = this.designs.get(applyId)
    if (!run || run.cancelled || run.phase === 'finish') return
    run.cancelled = true
    if (run.phase === 'statement' && run.client) {
      run.cancelling = this.cancelOn(run.client).catch(() => undefined)
      await run.cancelling
    }
  }

  async tableStructure(schema: string, table: string): Promise<TableStructureInfo> {
    const lease = await this.checkout()
    const client = lease.client
    try {
      return await getTableStructure(client, schema, table)
    } catch (err) {
      throw toQueryErrorInfo(err)
    } finally {
      lease.release()
    }
  }

  /** outgoing FKs of a table; metadata is best-effort and never fails a browse */
  private async foreignKeys(schema: string, table: string): Promise<ForeignKeyRef[]> {
    const lease = await this.checkout()
    const client = lease.client
    try {
      return await foreignKeysForTable(client, schema, table)
    } catch {
      return []
    } finally {
      lease.release()
    }
  }

  async foreignKeysForTables(tableOids: number[]): Promise<RelationForeignKey[]> {
    const oids = [...new Set(tableOids.filter((o) => Number.isInteger(o) && o > 0))]
    if (oids.length === 0) return []
    const lease = await this.checkout()
    const client = lease.client
    try {
      return await foreignKeysForRelations(client, oids)
    } catch {
      return []
    } finally {
      lease.release()
    }
  }

  async searchTables(query: string, loose = false): Promise<TableSearchResult[]> {
    const lease = await this.checkout()
    const client = lease.client
    try {
      return await searchTables(client, query, loose)
    } catch (err) {
      throw toQueryErrorInfo(err)
    } finally {
      lease.release()
    }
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
    const table = target.table ?? (target as unknown as { name?: string }).name ?? ''
    const startedAt = Date.now()
    const baseSql = buildBrowseSql(target.schema, table, filters)
    const where = buildWhereClause(filters)
    const from = `FROM ${quoteIdent(target.schema)}.${quoteIdent(table)}`
    let sort = options?.sort ?? null
    const filtered = (filters ?? []).some((f) => f.enabled)
    const sessionId = randomUUID()
    let allSql = baseSql
    let sql = `${baseSql}\nLIMIT ${size} OFFSET ${offset}`
    let paging: BrowsePaging = { key: [], how: page > 1 ? 'offset' : 'start', sort: sort ?? undefined }

    const count = (): Promise<{ total?: number; estimated: boolean }> =>
      this.browseRowCount(target.schema, table, baseSql, filtered, page > 1)

    // A page is already bounded by LIMIT: run it and give the connection back.
    // (Through a cursor it stayed pinned until the idle sweep, and a handful
    // of open table tabs starved the pool.)
    // the last page's size comes from the count: counted before this page takes
    // a connection, so the two never wait on each other in a small pool
    const toEnd = Boolean(options?.toEnd && page > 1)
    const endCount = toEnd ? await count() : undefined

    const loadPage = async (): Promise<import('pg').QueryResult> => {
      const lease = await this.checkout()
      const client = lease.client
      this.inFlight.set(sessionId, client)
      try {
        const info = await this.tableKey(client, target.schema, table)
        // a sort column that is gone (renamed, dropped): back to key order
        if (sort && !(sort.column in info.notNull)) sort = null
        const key = info.key
        // ordered by the sort column, then the key: the same rows on the same page every time
        const terms = orderTerms(key, sort, sort ? !info.notNull[sort.column] : true)
        // before PostgreSQL 12, float text loses digits: such orders page by OFFSET
        const exact = !terms.some((t) => info.lossyText.includes(t.column))
        // remembered values from another order (the key changed): not usable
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
          const p = afterPredicate(terms, plan.values)
          conds.push(p.sql)
          params = p.params
          skip = plan.offset
        } else if (plan.how === 'before') {
          order = reversed(terms)
          const p = afterPredicate(order, plan.values)
          conds.push(p.sql)
          params = p.params
        } else if (plan.how === 'end') {
          // the last page holds what is left after the full pages
          order = reversed(terms)
          if (endCount?.total !== undefined && !endCount.estimated) {
            limit = Math.max(1, Math.min(size, endCount.total - offset))
          }
        } else if (plan.how === 'offset') {
          skip = plan.offset
        }
        const orderSql = terms.length ? `\nORDER BY ${orderByClause(order)}` : ''
        const keyset = key.length > 0 && exact
        const values = keyset ? `, ${orderValueColumns(terms, ORDER_VALUE_PREFIX)}` : ''
        const whereSql = conds.length ? `\nWHERE ${conds.join(' AND ')}` : ''
        const res = await client.query(
          `SELECT *${values} ${from}${whereSql}${orderSql}\nLIMIT ${limit}${skip ? ` OFFSET ${skip}` : ''}`,
          params
        )
        if (plan.how === 'before' || plan.how === 'end') res.rows.reverse()
        // the page as one plain query, for export and the SQL shown
        allSql = `${baseSql}${terms.length ? `\nORDER BY ${orderByClause(terms)}` : ''}`
        sql = `${allSql}\nLIMIT ${size} OFFSET ${offset}`
        paging = { key: keyset ? key : [], how: plan.how, sort: sort ?? undefined }
        if (keyset) {
          const valuesOf = (row: Record<string, unknown>): OrderValues =>
            terms.map((_, i) => (row[ORDER_VALUE_PREFIX + i] ?? null) as string | null)
          const rows = res.rows as Record<string, unknown>[]
          paging = {
            key,
            sort: sort ?? undefined,
            how: plan.how,
            first: rows.length ? valuesOf(rows[0]) : undefined,
            last: rows.length ? valuesOf(rows[rows.length - 1]) : undefined
          }
          for (const row of rows) for (let i = 0; i < terms.length; i++) delete row[ORDER_VALUE_PREFIX + i]
          res.fields = res.fields.filter((f) => !f.name.startsWith(ORDER_VALUE_PREFIX))
        }
        return res
      } catch (err) {
        throw toQueryErrorInfo(err)
      } finally {
        this.inFlight.delete(sessionId)
        lease.release()
      }
    }
    const fks = (): Promise<ForeignKeyRef[]> => this.foreignKeys(target.schema, table)

    let res: import('pg').QueryResult
    let counted: { total?: number; estimated: boolean }
    let foreignKeys: ForeignKeyRef[]
    if (this.txnClient) {
      // one shared transaction connection: one query at a time
      res = await loadPage()
      counted = await count()
      foreignKeys = await fks()
    } else {
      ;[res, counted, foreignKeys] = await Promise.all([loadPage(), count(), fks()])
    }

    const columns = this.columnsFromRes(res)
    const rows: ResultRow[] = res.rows.map((r, i) => ({
      ...(r as Record<string, unknown>),
      __rowId: offset + i + 1
    }))
    const totalRows = counted.total
    const hasMore =
      totalRows !== undefined && !counted.estimated
        ? offset + rows.length < totalRows
        : rows.length === size
    // keep the page's SQL so the result can still be exported
    this.closedSessions.set(sessionId, { sql, allSql, columns })
    return {
      kind: 'SELECT',
      sql,
      durationMs: Date.now() - startedAt,
      sessionId,
      columns,
      page: {
        columns,
        rows,
        hasMore,
        fetched: rows.length,
        totalRows,
        totalRowsEstimated: counted.estimated || undefined
      },
      totalRows,
      totalRowsEstimated: counted.estimated || undefined,
      rowsAffected: 0,
      foreignKeys,
      paging
    }
  }

  /** the columns that identify a row, for keyset paging: the primary key, else a unique index on NOT NULL columns */
  private tableKeys = new Map<string, { info: TableKeyInfo; at: number }>()

  private async tableKey(client: PoolClient, schema: string, table: string): Promise<TableKeyInfo> {
    const id = JSON.stringify([schema, table])
    const hit = this.tableKeys.get(id)
    if (hit && Date.now() - hit.at < TABLE_KEY_TTL_MS) return hit.info
    if (!this.serverVersionNum) {
      const v = await client.query<{ v: string }>(`SELECT current_setting('server_version_num') AS v`)
      this.serverVersionNum = Number(v.rows[0]?.v) || 0
    }
    // INCLUDE columns (PG11+) are not part of the key
    const keyAtts = this.serverVersionNum >= 110000 ? 'i.indnkeyatts' : 'i.indnatts'
    const res = await client.query<{ cols: string[] }>(
      `SELECT array_agg(a.attname::text ORDER BY k.ord) AS cols
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
        WHERE n.nspname = $1 AND c.relname = $2
          AND (i.indisprimary OR i.indisunique) AND i.indisvalid AND i.indimmediate
          AND i.indpred IS NULL AND i.indexprs IS NULL
          AND k.ord <= ${keyAtts}
        GROUP BY i.indexrelid, i.indisprimary
       HAVING bool_and(a.attnotnull)
        ORDER BY i.indisprimary DESC, count(*), i.indexrelid
        LIMIT 1`,
      [schema, table]
    )
    const cols = await client.query<{ name: string; notnull: boolean; typ: number }>(
      `SELECT a.attname::text AS name, a.attnotnull AS notnull, a.atttypid::int AS typ
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped`,
      [schema, table]
    )
    const notNull: Record<string, boolean> = {}
    for (const r of cols.rows) notNull[r.name] = r.notnull
    // float4/float8 print every digit only from PostgreSQL 12 (extra_float_digits = 1)
    const lossyText =
      this.serverVersionNum >= 120000 ? [] : cols.rows.filter((r) => r.typ === 700 || r.typ === 701).map((r) => r.name)
    const info: TableKeyInfo = { key: res.rows[0]?.cols ?? [], notNull, lossyText }
    if (this.tableKeys.size > 200) this.tableKeys.clear()
    this.tableKeys.set(id, { info, at: Date.now() })
    return info
  }

  // -------------------------------------------------------------------------
  // Import
  // -------------------------------------------------------------------------

  /**
   * COPYs a file into a table in one transaction (a savepoint inside the
   * user's open transaction): any failure or cancel leaves the table as it was.
   */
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
    const createSql = createSqlFor('postgresql', input)
    const controller = new AbortController()
    const run: ImportRun = { controller, phase: 'prepare', cancelled: false }
    this.imports.set(importId, run)
    const cancelledError = (): DatabaseError => importCancelled(input)
    const step = async (phase: ImportRun['phase']): Promise<void> => {
      await run.cancelling
      if (run.cancelled) throw cancelledError()
      run.phase = phase
    }
    const lease = await this.checkout()
    const client = lease.client
    const inUserTxn = !lease.owned
    let begun = false
    let broken = false
    try {
      if (createSql) {
        await step('prepare')
        await client.query(inUserTxn ? 'SAVEPOINT odg_import' : 'BEGIN')
        begun = true
        run.client = client
        await step('statement')
        try {
          await client.query(createSql)
        } catch (err) {
          const info = toQueryErrorInfo(err)
          // a table, view or index with that name, or a type
          throw info.sqlState === '42P07' || info.sqlState === '42710' ? nameTaken(input, info) : err
        }
      }
      const columns = await columnsForTable(client, input.schema, input.table, false)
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

      const key = input.match && checkMatch(input, mode, await importKeysPostgres(client, input.schema, input.table))
      const always = targets.filter((name) => byName.get(name)?.identity === 'a')
      const fixed = always.filter((name) => !key?.columns.includes(name))
      if (input.match?.existing === 'update' && fixed.length) {
        throw new DatabaseError({ message: `PostgreSQL sets ${fixed.join(', ')} itself (GENERATED ALWAYS), so it can't be updated. Skip that column.` })
      }

      if (!begun) {
        await step('prepare')
        await client.query(inUserTxn ? 'SAVEPOINT odg_import' : 'BEGIN')
        begun = true
        run.client = client
      }

      const qualified = `${quoteIdent(input.schema)}.${quoteIdent(input.table)}`
      let deletedRows: number | undefined
      if (mode === 'replace') {
        // DELETE, not TRUNCATE: works on tables other tables reference
        await step('statement')
        deletedRows = (await client.query(`DELETE FROM ${qualified}`)).rowCount ?? 0
      }
      let staging: Staging | undefined
      if (key) {
        staging = stagingFor('pg_temp.odg_import_rows', columns.map((c) => c.name))
        await step('statement')
        await client.query(
          `CREATE TEMP TABLE odg_import_rows AS SELECT NULL::bigint AS ${quoteIdent(staging.line)}, NULL::text AS ${quoteIdent(staging.mask)}, ` +
            `${targets.map((c) => `t.${quoteIdent(c)}`).join(', ')} FROM ${qualified} t WITH NO DATA`
        )
      }
      await step('copy')
      let read = 0
      let bytes = 0
      const rows = await copyFileIntoTable(
        client,
        input,
        {
          signal: controller.signal,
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
        const exec = async (sql: string): Promise<number> => {
          await step('statement')
          return (await client.query(sql)).rowCount ?? 0
        }
        const unit = input.format === 'json' ? 'Row' : 'Line'
        onProgress(read, bytes, 0)
        await exec(`CREATE UNIQUE INDEX ON ${staging.ref} (${quoteIdent(staging.line)})`)
        await exec(`ANALYZE ${staging.ref}`)
        merged = await mergeStaged(
          {
            dialect: 'postgresql', target: qualified, staging, columns: mappedColumns(input), key, match: input.match!,
            json: input.format !== 'csv', unit, overriding: always.length > 0
          },
          {
            exec,
            rows: async (sql) => {
              await step('statement')
              return (await client.query({ text: sql, rowMode: 'array' })).rows as unknown[][]
            },
            // bad values, constraints and errors raised by triggers belong to a row
            canNarrow: (err) => !run.cancelled && /^(?:2[123]|P0|44)/.test(toQueryErrorInfo(err).sqlState ?? ''),
            at: (err, line) => {
              const info = toQueryErrorInfo(err)
              return new DatabaseError({ ...info, message: `${unit} ${line}: ${info.message}` })
            },
            onProgress: (percent) => onProgress(read, bytes, percent)
          }
        )
        await exec(`DROP TABLE ${staging.ref}`)
      }
      await step('statement')
      const sequencesAdjusted = await this.raiseSequences(client, input.schema, input.table, targets)

      // past this point a cancel no longer applies
      await step('finish')
      await client.query(inUserTxn ? 'RELEASE SAVEPOINT odg_import' : 'COMMIT')
      begun = false
      this.browseCounts.clear()
      this.tableKeys.clear()
      if (createSql) this.metadataCache.clear()
      if (!inUserTxn) {
        // fresh statistics so the table's ≈ estimate is right; best effort
        await client.query(`ANALYZE ${qualified}`).catch(() => undefined)
      }
      return { rows, durationMs: Date.now() - startedAt, deletedRows, merged, sequencesAdjusted, inTransaction: inUserTxn }
    } catch (err) {
      // no cancel may reach the rollback below or the statements after it
      run.phase = 'finish'
      await run.cancelling
      if (begun) {
        try {
          if (inUserTxn) {
            await client.query('ROLLBACK TO SAVEPOINT odg_import')
            await client.query('RELEASE SAVEPOINT odg_import')
          } else {
            await client.query('ROLLBACK')
          }
        } catch {
          // a connection stuck mid-COPY must not go back to the pool
          broken = true
        }
      }
      if (run.cancelled) throw cancelledError()
      throw err instanceof DatabaseError ? err : new DatabaseError(toQueryErrorInfo(err))
    } finally {
      this.imports.delete(importId)
      lease.release(broken)
    }
  }

  async importKeys(schema: string, table: string): Promise<ImportKey[]> {
    const lease = await this.checkout()
    try {
      return await importKeysPostgres(lease.client, schema, table)
    } catch (err) {
      throw toQueryErrorInfo(err)
    } finally {
      lease.release()
    }
  }

  /** stops a running import; the server side is cancelled too */
  async cancelImport(importId: string): Promise<void> {
    const run = this.imports.get(importId)
    if (!run || run.cancelled || run.phase === 'finish') return
    run.cancelled = true
    if (run.phase === 'copy') {
      // ends the COPY with CopyFail; nothing else runs on the server
      run.controller.abort()
    } else if (run.phase === 'statement' && run.client) {
      run.cancelling = this.cancelOn(run.client).catch(() => undefined)
      await run.cancelling
    }
  }

  /**
   * COPY with explicit ids leaves serial/identity sequences behind; the next
   * plain INSERT would then hit a duplicate key. Move each one up to max(id).
   */
  private async raiseSequences(client: PoolClient, schema: string, table: string, columns: string[]): Promise<string[]> {
    const qualified = `${quoteIdent(schema)}.${quoteIdent(table)}`
    const adjusted: string[] = []
    for (const column of columns) {
      const seqRes = await client.query<{ seq: string | null }>('SELECT pg_get_serial_sequence($1, $2) AS seq', [
        qualified,
        column
      ])
      const seq = seqRes.rows[0]?.seq
      if (!seq) continue
      const maxRes = await client.query<{ m: string | null }>(`SELECT max(${quoteIdent(column)})::text AS m FROM ${qualified}`)
      const max = maxRes.rows[0]?.m
      if (max === null || max === undefined || !/^-?\d+$/.test(max)) continue
      const cur = await client.query<{ last_value: string; is_called: boolean }>(
        `SELECT last_value::text AS last_value, is_called FROM ${seq}`
      )
      const last = BigInt(cur.rows[0].last_value)
      const nextWouldBe = cur.rows[0].is_called ? last + 1n : last
      if (BigInt(max) >= nextWouldBe) {
        await client.query('SELECT setval($1::regclass, $2::bigint, true)', [seq, max])
        adjusted.push(seq)
      }
    }
    return adjusted
  }

  // -------------------------------------------------------------------------
  // Disposal
  // -------------------------------------------------------------------------

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.sweeper) {
      clearInterval(this.sweeper)
      this.sweeper = undefined
    }
    for (const run of this.imports.values()) run.controller.abort()
    for (const job of this.countJobs.values()) job.cancelled = true
    this.countJobs.clear()
    // pool.end() waits for every connection still in use, so a long query would
    // keep the whole pool on the server. Stop what runs, then close them all;
    // the server rolls back whatever was open.
    const open = [...this.leases]
    await Promise.all(open.map((l) => within(this.cancelOn(l.client), DISPOSE_TIMEOUT_MS)))
    for (const lease of open) lease.release(true)
    this.txnLease = null
    this.txnStartedAt = null
    this.cursors.clear()
    this.closedSessions.clear()
    await within(this.pool.end(), DISPOSE_TIMEOUT_MS)
    if (this.tunnel) await this.tunnel.close().catch(() => undefined)
  }
}

/** waits for cleanup work, but neither fails nor hangs with it */
async function within(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  await Promise.race([work.then(() => undefined, () => undefined), timeout])
  clearTimeout(timer)
}

/**
 * Date/time values stay the exact text PostgreSQL sent. JS Date objects would
 * shift them into the app's timezone, drop microseconds and turn `date` into
 * a midnight timestamp, and an edited row could then miss its own primary key.
 */
const TEMPORAL_OIDS = new Set([1082, 1083, 1114, 1184, 1266]) // date, time, timestamp, timestamptz, timetz
const TEMPORAL_ARRAY_OIDS = new Set([1182, 1183, 1115, 1185, 1270])
const TEXT_ARRAY_OID = 1009
const RAW_TEMPORAL_TYPES = {
  getTypeParser: (oid: number, format?: 'text' | 'binary'): ((value: string) => unknown) => {
    if (format !== 'binary') {
      if (TEMPORAL_OIDS.has(oid)) return (value: string) => value
      if (TEMPORAL_ARRAY_OIDS.has(oid)) {
        // parse like text[]: an array of the raw element strings
        return pgTypes.getTypeParser(TEXT_ARRAY_OID as never, 'text')
      }
    }
    return pgTypes.getTypeParser(oid, format)
  }
}

/** CSV and TSV: every value as PostgreSQL writes it, so an import reads arrays, bytea, json… back */
/** how long an export of several tables waits for one that is locked */
const EXPORT_LOCK_WAIT_S = 5

const SERVER_TEXT_TYPES = {
  getTypeParser: (oid: number): ((value: string) => unknown) =>
    oid === 16 ? (value) => (value === 't' ? 'true' : 'false') : (value) => value
}

/** json/jsonb parameters go over the wire as JSON text: node-postgres would
 *  otherwise send a JS array as a PostgreSQL array literal */
function toParam(plan: SafeEditPlan, key: string, value: unknown): unknown {
  if (value === null || value === undefined) return value
  const dataType = plan.columns.find((c) => c.key === key)?.dataType ?? ''
  return /^jsonb?$/i.test(dataType) ? JSON.stringify(value) : value
}

function planResolveColumn(plan: SafeEditPlan, key: string): string {
  const col = plan.columns.find((c) => c.key === key)
  return col?.column ?? key
}

/** Re-bases a server error position after `prefixLength` wrapper characters. */
function shiftPosition(info: QueryErrorInfo, prefixLength: number): QueryErrorInfo {
  if (info.position === undefined) return info
  const position = info.position - prefixLength
  return { ...info, position: position > 0 ? position : undefined }
}

/** a lock timeout reads as a busy table, not as a raw error */
function describeDesignError(info: QueryErrorInfo): QueryErrorInfo {
  if (info.sqlState === '55P03') {
    return {
      ...info,
      message: 'The table is busy: another session holds a lock on it, so nothing was changed. Try again when it is free.',
      detail: info.message
    }
  }
  return info
}
