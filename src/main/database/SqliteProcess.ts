// Runs sqliteWorker in a process of its own and gives it one job at a time.
//
// A job is a function that may ask the worker several things in a row; no
// other job gets in between (saving edits, a script run as one transaction).
// Stopping the running job ends the process: that is the only way to interrupt
// built-in SQLite. The file is not harmed (the next open rolls back what was
// half written), but an open transaction is lost, so jobs still waiting for
// that transaction are refused rather than run outside it.

import { fork, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { WorkerReply, WorkerRequest, WorkerRows, WorkerColumn, WorkerState } from './sqliteWorker'

/** an error SQLite reported */
export class SqliteError extends Error {
  constructor(
    message: string,
    readonly errcode?: number,
    /** which row of a batch failed */
    readonly row?: number
  ) {
    super(message)
    this.name = 'SqliteError'
  }
}

/** the process ended under a job (or before it could run) */
export class SqliteStopped extends Error {
  constructor(
    /** cancelled: Stop; timeout: its time was up; lost: it ended by itself; not-run: waited for a lost transaction */
    readonly why: 'cancelled' | 'timeout' | 'lost' | 'not-run' | 'closed',
    /** an open transaction went with it */
    readonly hadTxn: boolean
  ) {
    super('The SQLite process was stopped.')
    this.name = 'SqliteStopped'
  }
}

/** what a job asks the worker */
export interface SqliteConn {
  query(sql: string, opts?: { params?: unknown[]; skip?: number; rows?: number; ahead?: { rows: number; bytes: number; ms: number }; drain?: boolean }): Promise<WorkerRows>
  describe(sql: string): Promise<WorkerColumn[]>
  ask<T>(req: WorkerRequest): Promise<T>
  readonly inTxn: boolean
}

interface Job {
  key?: string
  fn: (c: SqliteConn) => Promise<unknown>
  resolve: (v: unknown) => void
  reject: (e: unknown) => void
  timeoutMs?: number
  stopped?: 'cancelled' | 'timeout'
}

export type StopResult = 'stopped' | 'removed' | 'unsafe' | 'none'

const CLOSE_TIMEOUT_MS = 2000

/** the built worker sits next to the app's main file; the tests use the source */
function workerPath(): string {
  const built = join(__dirname, 'sqliteWorker.js')
  return existsSync(built) ? built : join(__dirname, 'sqliteWorker.ts')
}

export class SqliteProcess {
  private child: ChildProcess | null = null
  private exited: Promise<void> = Promise.resolve()
  private pending: { resolve: (r: WorkerReply) => void; reject: (e: unknown) => void } | null = null
  private readonly queue: Job[] = []
  private running: Job | null = null
  private closed = false
  private state: WorkerState = { inTxn: false, unsafe: false }
  /** an open transaction ended with the process and nobody was told yet */
  private lostTxn = false
  /** this process opened the file: if it ends now, it is worth starting another */
  private opened = false
  version = ''
  lastUsedAt = Date.now()

  constructor(
    private readonly file: string,
    readonly readOnly: boolean,
    private readonly timeoutMs: number,
    /** the process ended without being asked to finish */
    private readonly onDied?: () => void
  ) {}

  get inTxn(): boolean {
    return this.state.inTxn
  }

  get load(): number {
    return this.queue.length + (this.running ? 1 : 0)
  }

  /** once: the open transaction was lost while no job ran */
  takeLostTxn(): boolean {
    const lost = this.lostTxn
    this.lostTxn = false
    return lost
  }

  run<T>(fn: (c: SqliteConn) => Promise<T>, opts: { key?: string; timeoutMs?: number; first?: boolean } = {}): Promise<T> {
    if (this.closed) return Promise.reject(new SqliteStopped('closed', false))
    return new Promise<T>((resolve, reject) => {
      const job: Job = { key: opts.key, timeoutMs: opts.timeoutMs, fn, resolve: resolve as (v: unknown) => void, reject }
      if (opts.first) this.queue.unshift(job)
      else this.queue.push(job)
      void this.pump()
    })
  }

  private async pump(): Promise<void> {
    if (this.running || this.queue.length === 0) return
    const job = this.queue.shift()!
    this.running = job
    this.lastUsedAt = Date.now()
    let timer: NodeJS.Timeout | undefined
    try {
      const child = await this.ensureOpen()
      if (job.stopped) throw new SqliteStopped(job.stopped, false)
      if (job.timeoutMs) timer = setTimeout(() => this.stopRunning(job, 'timeout'), job.timeoutMs)
      job.resolve(await job.fn(this.connFor(child)))
    } catch (err) {
      job.reject(err)
    } finally {
      if (timer) clearTimeout(timer)
      this.running = null
      this.lastUsedAt = Date.now()
      void this.pump()
    }
  }

  /** bound to one process: after it ended, a job can't go on in the next one */
  private connFor(child: ChildProcess): SqliteConn {
    const self = this
    const ask = <T>(req: WorkerRequest): Promise<T> => this.ask<T>(child, req)
    return {
      ask,
      query: (sql, opts = {}) =>
        ask<WorkerRows>({ op: 'query', sql, params: opts.params, skip: opts.skip, rows: opts.rows ?? 1_000_000, ahead: opts.ahead, drain: opts.drain }),
      describe: (sql) => ask<WorkerColumn[]>({ op: 'describe', sql }),
      get inTxn() {
        return self.state.inTxn
      }
    }
  }

  private async ask<T>(child: ChildProcess, req: WorkerRequest): Promise<T> {
    if (this.child !== child || !child.connected) throw new SqliteStopped(this.running?.stopped ?? 'lost', false)
    const reply = await new Promise<WorkerReply>((resolve, reject) => {
      this.pending = { resolve, reject }
      child.send(req, (err) => {
        if (err) this.settle((p) => p.reject(new SqliteStopped(this.running?.stopped ?? 'lost', false)))
      })
    })
    this.state = reply.state
    if (!reply.ok) throw new SqliteError(reply.error.message, reply.error.errcode, reply.error.row)
    return reply.value as T
  }

  private settle(fn: (p: NonNullable<SqliteProcess['pending']>) => void): void {
    const p = this.pending
    this.pending = null
    if (p) fn(p)
  }

  private async ensureOpen(): Promise<ChildProcess> {
    if (this.child) return this.child
    // a process being ended still holds the file until it is gone
    await this.exited
    await this.open()
    if (!this.child) throw new SqliteStopped(this.running?.stopped ?? 'lost', false)
    return this.child
  }

  private async open(): Promise<void> {
    const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    // the test runner's options don't belong in here
    delete env.NODE_OPTIONS
    const child = fork(workerPath(), [], {
      env,
      execArgv: ['--no-warnings'],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    })
    this.child = child
    this.state = { inTxn: false, unsafe: false }
    this.opened = false
    child.on('message', (m) => this.settle((p) => p.resolve(m as WorkerReply)))
    this.exited = new Promise<void>((resolve) => {
      const gone = (): void => {
        resolve()
        if (this.child !== child) return
        this.onExit()
      }
      child.once('exit', gone)
      // every one of them: an unheard error event would end the app
      child.on('error', gone)
    })
    const url = pathToFileURL(this.file)
    url.searchParams.set('mode', this.readOnly ? 'ro' : 'rw')
    try {
      this.version = await this.ask<string>(child, { op: 'open', url: url.href, readOnly: this.readOnly, timeoutMs: this.timeoutMs })
      this.opened = true
    } catch (err) {
      if (this.child === child) {
        this.child = null
        child.kill('SIGKILL')
      }
      throw err
    }
  }

  private onExit(): void {
    const hadTxn = this.state.inTxn
    const job = this.running
    this.child = null
    this.state = { inTxn: false, unsafe: false }
    const why = job?.stopped ?? 'lost'
    if (hadTxn) {
      // what waited was meant for the transaction: never run it outside
      for (const j of this.queue.splice(0)) j.reject(new SqliteStopped('not-run', true))
      if (!this.pending && !this.closed) this.lostTxn = true
    }
    this.settle((p) => p.reject(new SqliteStopped(why, hadTxn)))
    // one that can't even start must not be started over and over
    if (this.opened && !this.closed) this.onDied?.()
  }

  private stopRunning(job: Job, why: 'cancelled' | 'timeout'): StopResult {
    if (this.running !== job) return 'none'
    if (this.state.unsafe) return 'unsafe'
    job.stopped = why
    this.child?.kill('SIGKILL')
    return 'stopped'
  }

  /** takes a waiting job out; one that already runs goes on */
  remove(key: string): boolean {
    const at = this.queue.findIndex((j) => j.key === key)
    if (at < 0) return false
    const [job] = this.queue.splice(at, 1)
    job.reject(new SqliteStopped('cancelled', false))
    return true
  }

  /** stops the job with this key: a waiting one is taken out, a running one ends the process */
  stop(key: string): StopResult {
    if (this.remove(key)) return 'removed'
    if (this.running?.key === key) return this.stopRunning(this.running, 'cancelled')
    return 'none'
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const j of this.queue.splice(0)) j.reject(new SqliteStopped('closed', false))
    const child = this.child
    if (!child) return
    if (this.running && this.state.unsafe) {
      // it closes the file and exits by itself once the statement is done
      child.disconnect()
      child.unref()
      return
    }
    if (this.running) {
      this.running.stopped = 'cancelled'
      child.kill('SIGKILL')
    } else {
      child.disconnect()
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), CLOSE_TIMEOUT_MS)
    await this.exited
    clearTimeout(timer)
  }
}
