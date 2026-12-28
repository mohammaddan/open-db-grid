// QueryService: orchestrates statement execution across the driver layer,
// tracks history, and exposes cursor paging / cancellation / export / edit-save.

import type {
  ExecuteRequest,
  ExecuteResult,
  ExplainRequest,
  ExplainResult,
  QueryPage,
  CancelResult,
  ExportRequest,
  ExportResult,
  ExportProgress,
  ExportTablesProgress,
  ExportTablesRequest,
  ExportTablesResult,
  QueryErrorInfo
} from '@shared/models/result'
import type { SafeEditPlan, RowChanges, SaveEditsResult } from '@shared/models/explorer'
import { splitSqlStatements } from '@shared/sql/splitter'
import { managesOwnTransaction } from '@shared/sql/scriptTransaction'
import { classifyStatement } from '@shared/sql/classifier'
import { isReadOnlyBlocked } from '@shared/sql/classifier'
import { ConnectionService } from './ConnectionService'
import { HistoryService } from './HistoryService'
import { DatabaseError, toQueryErrorInfo } from '@main/database/errors'
import { dialectOfEngine } from '@shared/sql/dialect'
import { openClipboard } from '@main/database/exportClipboard'
import { exportTables } from '@main/database/exportTables'

export class QueryService {
  /** running exports, for Stop */
  private readonly exports = new Map<string, AbortController>()

  constructor(
    private readonly connections: ConnectionService,
    private readonly history: HistoryService,
    private readonly onExportProgress: (p: ExportProgress) => void = () => undefined,
    private readonly putOnClipboard: (text: string) => void = () => {
      throw new DatabaseError({ message: 'The clipboard is not available.' })
    },
    private readonly onTablesProgress: (p: ExportTablesProgress) => void = () => undefined
  ) {}

  async execute(req: ExecuteRequest): Promise<ExecuteResult> {
    const session = await this.connections.ensureSession(req.connectionId)
    const blocked = isReadOnlyBlocked(req.sql, dialectOfEngine(session.engine))
    if (blocked.blocked && session.readOnly) {
      throw new DatabaseError({ message: blocked.reason ?? 'Execution blocked on read-only connection.', sqlState: '25006' })
    }
    try {
      const result = await session.execute(req.sql, { pageSize: req.pageSize, sessionKey: req.sessionKey })
      await this.record(req.connectionId, req.sql, result, undefined)
      return result
    } catch (err) {
      const info = toQueryErrorInfo(err)
      await this.record(req.connectionId, req.sql, undefined, info)
      throw new DatabaseError(info, info.code)
    }
  }

  /** Executes a script (multiple statements) sequentially, stopping on error. */
  async executeScript(req: ExecuteRequest): Promise<ExecuteResult> {
    const session = await this.connections.ensureSession(req.connectionId)
    const statements = req.statements
      ? req.statements
          .map((text, index) => ({ text: text.trim(), index }))
          .filter((s) => s.text.length > 0)
      : splitSqlStatements(req.sql, dialectOfEngine(session.engine))
    if (statements.length === 0) {
      return { kind: 'UTILITY', sql: req.sql, durationMs: 0, message: 'Nothing to execute.' }
    }
    // one transaction: unless the script begins or ends transactions itself
    if (req.transaction && !managesOwnTransaction(statements.map((s) => s.text), dialectOfEngine(session.engine))) {
      return session.executeScriptTransaction(
        statements.map((s) => s.text),
        {
          pageSize: req.pageSize,
          sessionKey: req.sessionKey,
          blocks: req.blocks,
          record: (sql, result, error) => this.record(req.connectionId, sql, result, error)
        }
      )
    }
    let lastResult: ExecuteResult | undefined
    // the grid shows the last statement that returned rows — a trailing
    // ROLLBACK/COMMIT shouldn't hide the SELECT before it
    let lastRows: ExecuteResult | undefined
    // what the server did besides the statements (MySQL: an implicit commit), kept to the end
    const warnings: string[] = []
    const startedAt = Date.now()
    for (const stmt of statements) {
      const classified = classifyStatement(stmt.text, dialectOfEngine(session.engine))
      if (session.readOnly && classified.isModifying) {
        throw new DatabaseError({
          message: `Statement ${stmt.index + 1} blocked: "${classified.kind}" modifies data/schema and this connection is read-only.`,
          sqlState: '25006',
          statementIndex: stmt.index
        })
      }
      try {
        const res = await session.execute(stmt.text, { pageSize: req.pageSize, sessionKey: req.sessionKey })
        // for SELECTs inside a script we keep only the first page (no session reuse)
        if (res.sessionId && res.kind === 'SELECT') {
          // wait: the next statement reuses this session key
          await session.closeSession(res.sessionId).catch(() => undefined)
          if (res.page) res.page = { ...res.page, hasMore: false }
          res.sessionId = undefined
        }
        lastResult = res
        if (res.warning && !warnings.includes(res.warning)) warnings.push(res.warning)
        if (res.page) lastRows = { ...res, resultStatementIndex: stmt.index }
        await this.record(req.connectionId, stmt.text, res, undefined)
      } catch (err) {
        const info = toQueryErrorInfo(err)
        await this.record(req.connectionId, stmt.text, undefined, info)
        throw new DatabaseError(
          { ...info, message: `Statement ${stmt.index + 1} failed: ${info.message}`, statementIndex: stmt.index },
          info.code
        )
      }
    }
    return {
      ...(lastRows ?? lastResult ?? { kind: 'UTILITY' as const, sql: req.sql, durationMs: 0 }),
      sql: req.sql,
      durationMs: Date.now() - startedAt,
      ...(warnings.length ? { warning: warnings.join(' ') } : {})
    }
  }

  async explain(req: ExplainRequest): Promise<ExplainResult> {
    const session = await this.connections.ensureSession(req.connectionId)
    const stmt = splitSqlStatements(req.sql, dialectOfEngine(session.engine))[0]
    if (!stmt) throw new DatabaseError({ message: 'Nothing to explain.' })
    try {
      return await session.explain(stmt.text, req.analyze)
    } catch (err) {
      throw new DatabaseError(toQueryErrorInfo(err))
    }
  }

  /** Fetches the page of an open cursor. Requires the original session —
   * auto-opening a fresh one would lose the cursor, so fail with clear guidance. */
  async page(connectionId: string, sessionId: string, pageSize?: number, pageNumber?: number): Promise<QueryPage> {
    try {
      const s = this.connections.getSession(connectionId)
      return await s.fetchPage(sessionId, pageSize, pageNumber)
    } catch (err) {
      if (err instanceof DatabaseError && err.info.code === 'EFORGE_NOT_CONNECTED') {
        throw new DatabaseError({
          message: 'The connection was closed — re-run the query to load more rows.',
          code: 'EFORGE_NOT_CONNECTED'
        })
      }
      throw err
    }
  }

  /** Cancels a running query. Nothing to cancel when the connection is closed. */
  async cancel(connectionId: string, sessionId: string): Promise<CancelResult> {
    if (!this.connections.isOpen(connectionId)) {
      return { canceled: false, message: 'Connection is not open — nothing to cancel.' }
    }
    const s = this.connections.getSession(connectionId)
    return s.cancel(sessionId)
  }

  /** total of a result counted in the background; undefined when unknown */
  async totalRows(connectionId: string, sessionId: string): Promise<number | undefined> {
    if (!this.connections.isOpen(connectionId)) return undefined
    return this.connections.getSession(connectionId).totalRows(sessionId)
  }

  async close(connectionId: string, sessionId: string): Promise<void> {
    if (!this.connections.isOpen(connectionId)) return
    const s = this.connections.getSession(connectionId)
    await s.closeSession(sessionId)
  }

  async exportResult(req: ExportRequest): Promise<ExportResult> {
    const id = req.exportId
    const stop = new AbortController()
    if (id) this.exports.set(id, stop)
    try {
      const s = await this.connections.ensureSession(req.connectionId)
      return await s.exportResult(req, {
        signal: stop.signal,
        onProgress: (rows) => {
          if (id) this.onExportProgress({ exportId: id, rows })
        },
        ...(req.to === 'clipboard' ? { openFile: async () => openClipboard(this.putOnClipboard) } : {})
      })
    } catch (err) {
      if (req.to === 'clipboard' && stop.signal.aborted && err instanceof DatabaseError && err.info.code === 'ODG_EXPORT_CANCELLED') {
        throw new DatabaseError({ ...err.info, message: 'Stopped. The clipboard was not changed.' })
      }
      throw err
    } finally {
      if (id) this.exports.delete(id)
    }
  }

  /** one file per table; Stop is cancelExport with the same id */
  async exportTables(req: ExportTablesRequest): Promise<ExportTablesResult> {
    const stop = new AbortController()
    this.exports.set(req.exportId, stop)
    try {
      const s = await this.connections.ensureSession(req.connectionId)
      return await exportTables((r, use) => s.readTables(r, use), req, {
        signal: stop.signal,
        onProgress: (p) => this.onTablesProgress({ exportId: req.exportId, ...p })
      })
    } finally {
      this.exports.delete(req.exportId)
    }
  }

  cancelExport(exportId: string): void {
    this.exports.get(exportId)?.abort()
  }

  async saveEdits(
    connectionId: string,
    plan: SafeEditPlan,
    changes: RowChanges
  ): Promise<SaveEditsResult> {
    const s = await this.connections.ensureSession(connectionId)
    return s.saveEdits(plan, changes)
  }

  private async record(
    connectionId: string,
    sql: string,
    result: ExecuteResult | undefined,
    error: QueryErrorInfo | undefined
  ): Promise<void> {
    try {
      await this.history.add({
        connectionId,
        sql,
        success: !error,
        kind: result?.kind ?? 'UNKNOWN',
        durationMs: error ? undefined : result?.durationMs,
        resultCount: result?.totalRows ?? result?.page?.fetched ?? result?.rowsAffected,
        errorMessage: error?.message
      })
    } catch {
      /* history must never break query execution */
    }
  }
}