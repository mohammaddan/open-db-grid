// The process that holds one SQLite file open.
//
// Node's built-in SQLite is synchronous: a long query blocks whatever runs it,
// and the only way to stop one is to end its process. So it never runs in the
// app's own process: SqliteProcess forks this file and asks it one thing at a
// time.
//
// Keep it self-contained (node: imports only, no aliases, no enums): the app
// forks the built .js, the tests fork this .ts as it is.

import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'

export type SqliteValue = string | number | null

export interface WorkerColumn {
  name: string
  /** declared type, or for an expression the kind of its first value */
  type: string
  /** the table column this comes from; null for expressions */
  database: string | null
  table: string | null
  column: string | null
}

export type WorkerRequest =
  | { op: 'open'; url: string; readOnly: boolean; timeoutMs: number }
  /**
   * Runs one statement. Rows `skip`… `skip + rows` come back, then as many more
   * as fit `ahead` (rows, bytes and time); `drain` reads to the end and counts.
   */
  | {
      op: 'query'
      sql: string
      params?: unknown[]
      skip?: number
      rows: number
      ahead?: { rows: number; bytes: number; ms: number }
      drain?: boolean
    }
  /**
   * Runs one statement once per row, in order, and stops at the first that
   * fails or after `ms`. Going on after a failure could add rows outside the
   * transaction: a trigger may have ended it.
   */
  | { op: 'insert'; sql: string; rows: unknown[][]; ms: number }
  | { op: 'describe'; sql: string }
  | { op: 'cursor-open'; sql: string }
  | { op: 'cursor-next'; rows: number }
  | { op: 'cursor-close' }
  | { op: 'close' }

export interface WorkerRows {
  columns: WorkerColumn[]
  rows: SqliteValue[][]
  /** rows are left after these */
  more: boolean
  /** drain: how many rows there were, sent or not */
  total?: number
  changes: number
  lastRowid: string
}

export interface WorkerState {
  /** a transaction is open on this connection */
  inTxn: boolean
  /** ending this process while it writes could damage the file (journal_mode OFF or MEMORY) */
  unsafe: boolean
}

export type WorkerReply =
  | { ok: true; value: unknown; state: WorkerState }
  /** row: which of an insert's rows failed */
  | { ok: false; error: { message: string; errcode?: number; row?: number }; state: WorkerState }

let db: DatabaseSync | null = null
let unsafe = false
let cursor: { it: Iterator<unknown>; columns: WorkerColumn[]; next: IteratorResult<unknown> } | null = null

/** values the app can show and send on: big integers as text, binary as 0x… */
function plain(v: unknown): SqliteValue {
  if (typeof v === 'bigint') return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v.toString()
  if (v instanceof Uint8Array) return '0x' + Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('hex')
  if (typeof v === 'number' && !Number.isFinite(v)) return v > 0 ? 'Inf' : '-Inf'
  return v as SqliteValue
}

function kindOf(v: unknown): string {
  if (typeof v === 'bigint') return 'INTEGER'
  if (typeof v === 'number') return 'REAL'
  if (typeof v === 'string') return 'TEXT'
  return v instanceof Uint8Array ? 'BLOB' : ''
}

function columnsOf(st: StatementSync): WorkerColumn[] {
  return st.columns().map((c) => ({
    name: c.name,
    type: c.type ?? '',
    database: c.database,
    table: c.table,
    column: c.column
  }))
}

function prepare(sql: string): StatementSync {
  if (!db) throw new Error('The database is not open.')
  const st = db.prepare(sql)
  st.setReadBigInts(true)
  st.setReturnArrays(true)
  return st
}

function endCursor(): void {
  cursor?.it.return?.()
  cursor = null
}

function query(req: Extract<WorkerRequest, { op: 'query' }>): WorkerRows {
  const st = prepare(req.sql)
  const params = (req.params ?? []) as SQLInputValue[]
  let columns = columnsOf(st)
  if (columns.length === 0) {
    const r = st.run(...params)
    noteJournal(req.sql)
    return { columns, rows: [], more: false, changes: Number(r.changes), lastRowid: String(r.lastInsertRowid) }
  }
  const rows: SqliteValue[][] = []
  const skip = req.skip ?? 0
  let seen = 0
  let bytes = 0
  let more = false
  let aheadUntil = 0
  const it = st.iterate(...params) as unknown as Iterator<unknown[]>
  try {
    let r = it.next()
    // only the first step notices that another process changed the table
    columns = columnsOf(st)
    for (; !r.done; r = it.next()) {
      seen++
      if (seen <= skip) continue
      if (rows.length >= req.rows) {
        if (!req.ahead) {
          if (req.drain) continue
          more = true
          break
        }
        if (aheadUntil === 0) aheadUntil = Date.now() + req.ahead.ms
        if (rows.length >= req.rows + req.ahead.rows || bytes > req.ahead.bytes || Date.now() > aheadUntil) {
          more = true
          break
        }
      }
      const out: SqliteValue[] = new Array(columns.length)
      for (let i = 0; i < columns.length; i++) {
        const v = r.value[i]
        if (columns[i].type === '' && v !== null) columns[i].type = kindOf(v)
        const p = plain(v)
        out[i] = p
        bytes += typeof p === 'string' ? p.length * 2 + 16 : 16
      }
      rows.push(out)
    }
  } finally {
    // an iterator left open keeps the file locked for everyone else
    it.return?.()
  }
  noteJournal(req.sql)
  let changes = 0
  if (req.drain) {
    const c = db!.prepare('SELECT changes() AS c').get() as { c: number }
    changes = Number(c.c)
  }
  return { columns, rows, more, total: more ? undefined : seen, changes, lastRowid: '0' }
}

function insert(req: Extract<WorkerRequest, { op: 'insert' }>): { done: number; changes: number } {
  const st = prepare(req.sql)
  const until = Date.now() + req.ms
  let done = 0
  let changes = 0
  try {
    while (done < req.rows.length) {
      // counted, not assumed: ON CONFLICT IGNORE in the table skips rows
      changes += Number(st.run(...(req.rows[done] as SQLInputValue[])).changes)
      done++
      if (done % 50 === 0 && Date.now() > until) break
    }
  } catch (err) {
    throw Object.assign(err as Error, { row: done })
  }
  return { done, changes }
}

/** with these journals a half-written file can't be put right again */
function noteJournal(sql: string): void {
  if (!db || !/journal_mode|\battach\b/i.test(sql)) return
  const files = db.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string | null }>
  unsafe = files.some((f) => {
    if (!f.file) return false
    const m = db!.prepare(`PRAGMA "${f.name.replace(/"/g, '""')}".journal_mode`).get() as { journal_mode: string } | undefined
    return m?.journal_mode === 'off' || m?.journal_mode === 'memory'
  })
}

function handle(req: WorkerRequest): unknown {
  switch (req.op) {
    case 'open': {
      // mode=ro / mode=rw in the URL: a missing file is an error, never created
      db = new DatabaseSync(req.url, { readOnly: req.readOnly, timeout: req.timeoutMs })
      // the first read finds out whether this is a database at all, and puts
      // right what a process that died in the middle of a write left behind
      db.prepare('SELECT count(*) AS n FROM sqlite_schema').get()
      return process.versions.sqlite ?? ''
    }
    case 'query':
      return query(req)
    case 'insert':
      return insert(req)
    case 'describe':
      return columnsOf(prepare(req.sql))
    case 'cursor-open': {
      endCursor()
      const st = prepare(req.sql)
      const it = st.iterate() as unknown as Iterator<unknown>
      const next = it.next()
      cursor = { it, columns: columnsOf(st), next }
      return cursor.columns
    }
    case 'cursor-next': {
      if (!cursor) throw new Error('The export was interrupted.')
      const rows: SqliteValue[][] = []
      while (!cursor.next.done && rows.length < req.rows) {
        rows.push((cursor.next.value as unknown[]).map(plain))
        cursor.next = cursor.it.next()
      }
      const more = !cursor.next.done
      if (!more) endCursor()
      return { rows, more }
    }
    case 'cursor-close':
      endCursor()
      return null
    case 'close':
      endCursor()
      db?.close()
      db = null
      return null
  }
}

function state(): WorkerState {
  return { inTxn: db?.isOpen ? db.isTransaction : false, unsafe }
}

process.on('message', (req: WorkerRequest) => {
  let reply: WorkerReply
  try {
    const value = handle(req)
    reply = { ok: true, value, state: state() }
  } catch (err) {
    const e = err as { message?: string; errcode?: number; row?: number }
    reply = { ok: false, error: { message: e.message ?? String(err), errcode: e.errcode, row: e.row }, state: state() }
  }
  process.send?.(reply)
})

// the app is gone, or let this process finish on its own: close the file properly
process.on('disconnect', () => {
  try {
    db?.close()
  } catch {
    /* it is closed by exiting */
  }
  process.exit(0)
})
