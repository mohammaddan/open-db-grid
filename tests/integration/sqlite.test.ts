// SQLite driver on real files. Needs no server: every file is made here and
// its folder is removed afterwards.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { driverRegistry } from '@main/database/driverRegistry'
import type { DriverSession } from '@main/database/DatabaseDriver'
import { DatabaseError } from '@main/database/errors'
import { createSqliteFile } from '@main/services/sqliteFiles'
import type { DbConnection } from '@shared/models/connection'
import type { ExecuteResult, QueryErrorInfo } from '@shared/models/result'
import type { PendingEdit, RowChanges, SafeEditPlan } from '@shared/models/explorer'
import type { FilterCondition } from '@shared/sql/filters'
import type { BrowseSort, PageBounds } from '@shared/sql/keyset'

const SLOW = 'WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s) SELECT max(n) FROM s'
const BIG = 60_000

let dir: string
let file: string
const open: DriverSession[] = []

function connection(path: string, patch: Partial<DbConnection> = {}): DbConnection {
  return {
    id: 'sqlite-test',
    name: 'sqlite',
    driver: 'sqlite',
    config: { host: '', port: 0, database: path, username: '', ssl: { mode: 'disable' }, connectTimeoutMs: 5000, poolSize: 1 },
    accessMode: 'read-write',
    production: false,
    color: 'blue',
    tags: [],
    groupId: null,
    createdAt: 0,
    updatedAt: 0,
    ...patch
  }
}

async function connect(path = file, patch: Partial<DbConnection> = {}): Promise<DriverSession> {
  const s = await driverRegistry.forEngine('sqlite').connect({ connection: connection(path, patch), secretProvider: async () => null })
  open.push(s)
  return s
}

const failure = async (p: Promise<unknown>): Promise<QueryErrorInfo> => {
  const err = await p.then(
    () => null,
    (e: unknown) => e
  )
  expect(err).toBeInstanceOf(DatabaseError)
  return (err as DatabaseError).info
}
const column = (r: ExecuteResult, name: string): unknown[] => r.page!.rows.map((x) => x[name])
const value = async (s: DriverSession, sql: string): Promise<unknown> => Object.entries((await s.execute(sql)).page!.rows[0]).find(([k]) => k !== '__rowId')?.[1]
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
/** the file as another program sees it */
function outside<T>(fn: (db: DatabaseSync) => T, path = file): T {
  const db = new DatabaseSync(path, { timeout: 200 })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'odg-sqlite-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let n = 0
beforeEach(() => {
  file = join(dir, `t${++n} #%?.db`)
  outside((db) =>
    db.exec(`
      CREATE TABLE author (id INTEGER PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE, born INT);
      CREATE TABLE book (
        id INTEGER PRIMARY KEY, title TEXT NOT NULL DEFAULT 'untitled', author_id INT REFERENCES author ON DELETE CASCADE,
        price NUMERIC CHECK (price >= 0), cover BLOB, upper_title TEXT GENERATED ALWAYS AS (upper(title)) VIRTUAL,
        UNIQUE (title, author_id));
      CREATE INDEX book_price ON book(price DESC) WHERE price IS NOT NULL;
      CREATE VIEW cheap AS SELECT id AS book_id, title, price * 1 AS p FROM book WHERE price < 10;
      CREATE TABLE log (at, what);
      CREATE TRIGGER book_log AFTER INSERT ON book BEGIN INSERT INTO log VALUES (1, new.title); END;
      INSERT INTO author VALUES (1, 'Ann', 1970), (2, 'bob', NULL), (3, 'Cy', 1980);
      INSERT INTO book(id, title, author_id, price, cover) VALUES (1, 'One', 1, 5, x'00ff'), (2, 'Two', 2, 12.5, NULL);
    `)
  )
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.dispose()))
})

describe('opening files', () => {
  it('reports the version, and works with odd characters in the path', async () => {
    const s = await connect()
    expect((await s.probe()).serverVersion).toMatch(/^SQLite 3\.\d+/)
    expect(await value(s, 'SELECT count(*) FROM author')).toBe(3)
  })
  it('never creates a missing file', async () => {
    const path = join(dir, 'missing.db')
    const res = await driverRegistry.forEngine('sqlite').test({ connection: connection(path), secretProvider: async () => null })
    expect(res.ok).toBe(false)
    expect(res.error?.message).toContain('There is no file at')
    // and not either when it goes away between the check and the open
    const s = await connect()
    await s.execute('SELECT 1')
    expect(existsSync(path)).toBe(false)
  })
  it('refuses folders and files that are no database', async () => {
    const junk = join(dir, 'junk.db')
    writeFileSync(junk, 'just some text, long enough to be read as a header. '.repeat(40))
    expect((await failure(connect(junk))).message).toContain('not a SQLite database')
    expect((await failure(connect(dir))).message).toContain('is not a file')
    expect(readFileSync(junk, 'utf8')).toContain('just some text')
  })
  it('creates a new file once and never replaces one', async () => {
    const path = join(dir, `new${n}.db`)
    await createSqliteFile(path)
    const s = await connect(path)
    await s.execute('CREATE TABLE a(x)')
    expect((await failure(createSqliteFile(path))).message).toContain('left as it is')
    expect(statSync(path).size).toBeGreaterThan(0)
  })
})

describe('running statements', () => {
  it('keeps every kind of value', async () => {
    const s = await connect()
    const r = await s.execute(`SELECT 9007199254740993 AS big, 5 AS i, 1.5 AS f, 'x' AS t, x'0aFF' AS b, NULL AS n, 1e999 AS inf, 1 AS id, 2 AS id`)
    expect(r.page!.rows[0]).toEqual({ __rowId: 1, big: '9007199254740993', i: 5, f: 1.5, t: 'x', b: '0x0aff', n: null, inf: 'Inf', id: 1, 'id (2)': 2 })
    expect(r.columns!.map((c) => c.dataType)).toEqual(['INTEGER', 'INTEGER', 'REAL', 'TEXT', 'BLOB', '', 'REAL', 'INTEGER', 'INTEGER'])
    expect((await s.execute('SELECT price FROM book')).columns![0].dataType).toBe('NUMERIC')
  })
  it('counts changed rows for data changes only', async () => {
    const s = await connect()
    expect((await s.execute('UPDATE author SET born = 1')).rowsAffected).toBe(3)
    const ddl = await s.execute('CREATE TABLE z(a)')
    expect(ddl).toMatchObject({ kind: 'DDL', message: 'CREATE complete' })
    expect(ddl.rowsAffected).toBeUndefined()
    const ret = await s.execute('INSERT INTO z VALUES (1), (2) RETURNING a')
    expect(column(ret, 'a')).toEqual([1, 2])
    expect(ret).toMatchObject({ rowsAffected: 2, kind: 'DML' })
    expect(ret.sessionId).toBeUndefined()
    expect(await value(s, 'SELECT count(*) FROM z')).toBe(2)
    expect(await value(s, 'SELECT last_insert_rowid()')).toBe(2)
  })
  it('never drops a second statement silently', async () => {
    const s = await connect()
    expect((await failure(s.execute('SELECT 1; DELETE FROM book'))).message).toContain('one statement')
    expect((await s.execute('-- note\nSELECT 1 AS a; -- end')).page!.rows).toHaveLength(1)
  })
  it('marks where a statement goes wrong', async () => {
    const s = await connect()
    const pos = async (sql: string): Promise<string> => {
      const e = await failure(s.execute(sql))
      return sql.slice((e.position ?? 0) - 1)
    }
    expect(await pos(`SELECT ',', id FROM book WHERE , title`)).toBe(', title')
    expect(await pos('SELECT id, nope FROM book')).toBe('nope FROM book')
    expect(await pos('SELEC 1')).toBe('SELEC 1')
    expect(await pos('INSERT INTO nowhere VALUES (1)')).toBe('nowhere VALUES (1)')
    expect((await failure(s.execute('SELECT (1'))).position).toBe(10)
    expect((await failure(s.execute('INSERT INTO author VALUES (1, 1, 1)'))).code).toBe('SQLITE_CONSTRAINT')
  })
  it('pages a result, also past what came along with the first page', async () => {
    outside((db) => db.exec(`CREATE TABLE big(id INTEGER PRIMARY KEY, t TEXT); INSERT INTO big WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n < ${BIG}) SELECT n, 'text ' || n FROM s`))
    const s = await connect()
    const r = await s.execute('SELECT * FROM big -- all', { pageSize: 100, sessionKey: 'k' })
    expect(r.page).toMatchObject({ hasMore: true, fetched: 100 })
    expect(await s.totalRows('k')).toBe(BIG)
    const next = await s.fetchPage('k', 100)
    expect(next.rows[0]).toMatchObject({ __rowId: 101, id: 101 })
    expect(next.fetched).toBe(200)
    const deep = await s.fetchPage('k', 100, 500)
    expect(deep.rows[0]).toMatchObject({ __rowId: 49_901, id: 49_901 })
    const last = await s.fetchPage('k', 100, BIG / 100)
    expect(last).toMatchObject({ hasMore: false, totalRows: BIG })
    expect((await s.fetchPage('k', 100, 2)).rows[0].id).toBe(101)
    // nothing stays half read: another program can write
    outside((db) => db.exec('DELETE FROM big WHERE id > 50; DROP TABLE log'))
    await s.closeSession('k')
    expect((await failure(s.fetchPage('k'))).code).toBe('EFORGE_SESSION_GONE')
  })
  it('exports the whole result, and one read in a transaction', async () => {
    const s = await connect()
    const path = join(dir, 'out.csv')
    await s.execute('WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n < 25000) SELECT n, x\'01\' AS b FROM s', { pageSize: 10, sessionKey: 'e' })
    const res = await s.exportResult({ connectionId: 'x', sessionId: 'e', format: 'csv', filePath: path })
    expect(res.rows).toBe(25_000)
    expect(readFileSync(path, 'utf8').split('\n').slice(0, 2)).toEqual(['n,b', '1,0x01'])
    await s.begin()
    await s.execute(`INSERT INTO author VALUES (9, 'mine', 1)`)
    await s.execute('SELECT * FROM author', { sessionKey: 'e2' })
    expect((await s.exportResult({ connectionId: 'x', sessionId: 'e2', format: 'json', filePath: path })).rows).toBe(4)
    await s.rollback()
  })
  it('keeps ATTACH, temporary tables and PRAGMAs for later statements', async () => {
    const s = await connect()
    const other = join(dir, `other${n}.db`)
    outside((db) => db.exec('CREATE TABLE far(a); INSERT INTO far VALUES (7)'), other)
    await s.execute(`ATTACH '${other}' AS o`)
    expect(await value(s, 'SELECT a FROM o.far')).toBe(7)
    await s.execute('CREATE TEMP TABLE tt(a)')
    expect((await s.explore({ kind: 'schemas' })).map((x) => x.name)).toEqual(['main', 'temp', 'o'])
    expect((await s.browse({ schema: 'o', table: 'far' })).totalRows).toBe(1)
    await s.execute('PRAGMA foreign_keys = off')
    expect(await value(s, 'PRAGMA foreign_keys')).toBe(0)
  })
})

describe('transactions', () => {
  it('begins, commits and rolls back, by button or by statement', async () => {
    const s = await connect()
    await s.begin()
    expect((await s.txnStatus()).state).toBe('open')
    await s.execute('DELETE FROM log')
    await s.execute('DROP TABLE log')
    // everything on this connection sees it, no one else does
    expect((await s.explore({ kind: 'schema-tables', schema: 'main' }, true)).map((x) => x.name)).toEqual(['author', 'book'])
    expect(outside((db) => db.prepare('SELECT count(*) AS n FROM log').get())).toEqual({ n: 2 })
    await s.rollback()
    expect(await value(s, 'SELECT count(*) FROM log')).toBe(2)
    await s.execute('BEGIN')
    await s.execute('DELETE FROM log')
    await s.execute('END')
    expect((await s.txnStatus()).state).toBe('none')
    expect(outside((db) => db.prepare('SELECT count(*) AS n FROM log').get())).toEqual({ n: 0 })
    expect((await failure(s.commit())).message).toContain('No transaction')
  })
  it('follows what SQLite does, not what the text says', async () => {
    const s = await connect()
    await s.execute('SAVEPOINT a')
    expect((await s.txnStatus()).state).toBe('open')
    await s.execute('RELEASE a')
    expect((await s.txnStatus()).state).toBe('none')
    await s.begin()
    await s.execute(`INSERT INTO author VALUES (8, 'x', 1)`)
    const e = await failure(s.execute(`INSERT OR ROLLBACK INTO author VALUES (8, 'x', 1)`))
    expect(e.message).toContain('rolled back the whole transaction')
    expect((await s.txnStatus()).state).toBe('none')
    expect(await value(s, 'SELECT count(*) FROM author')).toBe(3)
  })
  it('warns when a PRAGMA has no effect inside one', async () => {
    const s = await connect()
    await s.begin()
    expect((await s.execute('PRAGMA foreign_keys = off')).warning).toContain('no effect inside a transaction')
    expect(await value(s, 'PRAGMA foreign_keys')).toBe(1)
    await s.rollback()
  })
  it('runs a script as one, table changes included', async () => {
    const s = await connect()
    const ok = await s.executeScriptTransaction(['CREATE TABLE a(x)', 'INSERT INTO a VALUES (1)', 'SELECT x FROM a'], {})
    expect(ok.transaction).toEqual({ scope: 'own', state: 'committed' })
    expect(column(ok, 'x')).toEqual([1])
    const e = await failure(s.executeScriptTransaction(['DROP TABLE a', 'DELETE FROM log', 'SELECT nope'], {}))
    expect(e).toMatchObject({ statementIndex: 2, position: 8, transaction: { state: 'rolled-back' } })
    expect(await value(s, 'SELECT count(*) FROM a')).toBe(1)
    expect(await value(s, 'SELECT count(*) FROM log')).toBe(2)
  })
  it('refuses what would do nothing or fail in there, before anything runs', async () => {
    const s = await connect()
    // switching foreign keys off would be ignored, and DROP TABLE would then cascade
    const e = await failure(s.executeScriptTransaction(['DELETE FROM log', 'PRAGMA foreign_keys=off', 'DROP TABLE author'], {}))
    expect(e.message).toContain('Nothing was run')
    expect(await value(s, 'SELECT count(*) FROM log')).toBe(2)
    expect((await failure(s.executeScriptTransaction(['VACUUM'], {}))).statementIndex).toBe(0)
  })
  it('undoes only the failed block and leaves the rest open', async () => {
    const s = await connect()
    const e = await failure(
      s.executeScriptTransaction(['DELETE FROM log', 'DELETE FROM book', 'SELECT nope'], { blocks: [0, 1] })
    )
    expect(e.transaction).toEqual({ scope: 'own', state: 'partial', blocks: 2, blocksDone: 1 })
    expect((await s.txnStatus()).state).toBe('open')
    expect(await value(s, 'SELECT count(*) FROM log')).toBe(0)
    expect(await value(s, 'SELECT count(*) FROM book')).toBe(2)
    await s.rollback()
    expect(await value(s, 'SELECT count(*) FROM log')).toBe(2)
  })
  it('runs a script inside the open transaction as a savepoint', async () => {
    const s = await connect()
    await s.begin()
    await s.execute('DELETE FROM log')
    const e = await failure(s.executeScriptTransaction(['DELETE FROM book', 'SELECT nope'], {}))
    expect(e.transaction).toEqual({ scope: 'savepoint', state: 'rolled-back' })
    expect(await value(s, 'SELECT count(*) FROM book')).toBe(2)
    expect(await value(s, 'SELECT count(*) FROM log')).toBe(0)
    await s.commit()
  })
  it('undoes a script whose deferred foreign key fails at the end', async () => {
    outside((db) => db.exec('CREATE TABLE d(a INT REFERENCES author DEFERRABLE INITIALLY DEFERRED)'))
    const s = await connect()
    const e = await failure(s.executeScriptTransaction(['DELETE FROM log', 'INSERT INTO d VALUES (99)'], {}))
    expect(e.message).toContain('Commit failed')
    expect((await s.txnStatus()).state).toBe('none')
    expect(await value(s, 'SELECT count(*) FROM log')).toBe(2)
  })
})

describe('stopping', () => {
  it('stops a query and keeps an open transaction that has nothing to do with it', async () => {
    const s = await connect()
    const run = failure(s.execute(SLOW, { sessionKey: 'slow' }))
    await wait(400)
    // another tab is not held up
    expect(await value(s, 'SELECT count(*) FROM author')).toBe(3)
    await s.begin()
    await s.execute('DELETE FROM log')
    expect(await s.cancel('slow')).toEqual({ canceled: true, message: 'Query stopped.' })
    expect((await run).message).toBe('Query cancelled.')
    expect((await s.txnStatus()).state).toBe('open')
    await s.commit()
    expect(await value(s, 'SELECT count(*) FROM log')).toBe(0)
  })
  it('says so when a transaction goes with it, and runs nothing outside it', async () => {
    const s = await connect()
    await s.begin()
    await s.execute('DELETE FROM book')
    const run = failure(s.execute(SLOW, { sessionKey: 'slow' }))
    await wait(200)
    const queued = failure(s.execute('DELETE FROM log'))
    await wait(50)
    expect((await s.cancel('slow')).message).toContain('open transaction was rolled back')
    expect((await run).message).toContain('open transaction was rolled back')
    expect((await queued).message).toContain('It was not run')
    expect((await s.txnStatus()).state).toBe('none')
    expect(await value(s, 'SELECT count(*) FROM book')).toBe(2)
    expect(await value(s, 'SELECT count(*) FROM log')).toBe(2)
  })
  it('takes a waiting statement out without touching the running one', async () => {
    const s = await connect()
    await s.begin()
    const run = failure(s.execute(SLOW, { sessionKey: 'slow' }))
    await wait(150)
    const queued = failure(s.execute('DELETE FROM log', { sessionKey: 'later' }))
    await wait(50)
    expect((await s.cancel('later')).message).toContain('waiting')
    await queued
    expect((await s.txnStatus()).state).toBe('open')
    await s.cancel('slow')
    await run
  })
  it('leaves the file whole after stopping in the middle of a big change', async () => {
    const path = join(dir, 'half.db')
    outside((db) => db.exec(`CREATE TABLE t(a TEXT); INSERT INTO t WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n < 300000) SELECT hex(randomblob(100)) FROM s`), path)
    const s = await connect(path)
    await s.execute('PRAGMA cache_size = 10')
    const run = failure(s.execute(`UPDATE t SET a = 'x' || a || hex(randomblob(100))`, { sessionKey: 'upd' }))
    for (let i = 0; i < 200 && !(existsSync(path + '-journal') && statSync(path + '-journal').size > 500_000); i++) await wait(10)
    expect((await s.cancel('upd')).canceled).toBe(true)
    await run
    // reads right away: the writing process has put the file right first
    const [a, b] = await Promise.all([s.execute(`SELECT count(*) AS n FROM t WHERE a LIKE 'x%'`), s.browse({ schema: 'main', table: 't' })])
    expect(column(a, 'n')).toEqual([0])
    expect(b.page!.rows).toHaveLength(500)
    expect(await value(s, 'PRAGMA integrity_check')).toBe('ok')
  })
  it('undoes a script that is stopped', async () => {
    const s = await connect()
    const run = failure(s.executeScriptTransaction(['DELETE FROM log', SLOW], { sessionKey: 'scr' }))
    await wait(300)
    await s.cancel('scr')
    expect(await run).toMatchObject({ statementIndex: 1, transaction: { state: 'rolled-back' } })
    expect(await value(s, 'SELECT count(*) FROM log')).toBe(2)
  })
  it('does not stop where that could damage the file', async () => {
    const s = await connect()
    await s.execute('PRAGMA journal_mode = memory')
    const run = s.execute(`UPDATE author SET born = (WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n < 3000000) SELECT max(n) FROM s)`, { sessionKey: 'u' })
    await wait(150)
    expect(await s.cancel('u')).toMatchObject({ canceled: false, message: expect.stringContaining('could damage the file') })
    expect((await run).rowsAffected).toBe(3)
  })
  it('closes while a query runs', async () => {
    const s = await connect()
    const run = failure(s.execute(SLOW))
    await wait(200)
    const t = Date.now()
    await s.dispose()
    expect(Date.now() - t).toBeLessThan(1500)
    await run
    await failure(s.execute('SELECT 1'))
  })
  it('ends a running export with the connection', async () => {
    const s = await connect()
    // the first page comes at once, the rest never ends
    await s.execute('WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM s) SELECT n FROM s', { pageSize: 10, sessionKey: 'e' })
    const run = failure(s.exportResult({ connectionId: 'x', sessionId: 'e', format: 'csv', filePath: join(dir, 'endless.csv') }))
    await wait(400)
    await s.dispose()
    await run
    const size = statSync(join(dir, 'endless.csv'), { throwIfNoEntry: false })?.size
    await wait(200)
    expect(statSync(join(dir, 'endless.csv'), { throwIfNoEntry: false })?.size).toBe(size)
  })
})

describe('files other programs use', () => {
  it('says the file is locked after a short wait, and a commit can be tried again', async () => {
    const s = await connect()
    const other = new DatabaseSync(file)
    try {
      await s.begin()
      await s.execute('DELETE FROM log')
      other.exec('BEGIN; SELECT count(*) FROM author')
      const held = other.prepare('SELECT * FROM author').iterate()
      held.next()
      const e = await failure(s.commit())
      expect(e).toMatchObject({ code: 'SQLITE_BUSY', message: expect.stringContaining('still open') })
      expect((await s.txnStatus()).state).toBe('open')
      held.return?.()
      other.exec('COMMIT')
      await s.commit()
      other.exec('BEGIN EXCLUSIVE')
      expect((await failure(s.execute('SELECT * FROM author'))).message).toContain('locked by another program')
      other.exec('ROLLBACK')
    } finally {
      other.close()
    }
  }, 40_000)
  it('reads while another program writes in WAL mode', async () => {
    outside((db) => db.exec('PRAGMA journal_mode = wal'))
    const s = await connect()
    const other = new DatabaseSync(file)
    other.exec('BEGIN IMMEDIATE; DELETE FROM log')
    expect(await value(s, 'SELECT count(*) FROM log')).toBe(2)
    other.exec('COMMIT')
    expect(await value(s, 'SELECT count(*) FROM log')).toBe(0)
    other.close()
  })
})

describe('read-only connections', () => {
  it('are refused by SQLite itself, not only by the check before it', async () => {
    const s = await connect(file, { accessMode: 'read-only' })
    expect(await value(s, 'SELECT count(*) FROM author')).toBe(3)
    for (const sql of ['DELETE FROM log', `VACUUM INTO '${join(dir, 'copy.db')}'`, 'CREATE TEMP TABLE x(a)']) {
      expect((await failure(s.execute(sql))).sqlState).toBe('25006')
    }
    expect(existsSync(join(dir, 'copy.db'))).toBe(false)
    // these get past the check: the file is open for reading only
    expect((await failure(s.execute('PRAGMA user_version = 9'))).code).toBe('SQLITE_READONLY')
    await failure(s.execute(`ATTACH 'file:${join(dir, 'esc.db')}?mode=rwc' AS e`))
    expect(existsSync(join(dir, 'esc.db'))).toBe(false)
    const plan = await s.planForSelect('SELECT * FROM author', ['id', 'name', 'born'])
    await failure(s.saveEdits(plan, { updates: [], inserts: [], deletes: [] }))
    await failure(s.executeScriptTransaction(['DELETE FROM log'], {}))
  })
})

describe('explorer', () => {
  it('lists tables, views, indexes, triggers and keys', async () => {
    outside((db) => db.exec('CREATE VIRTUAL TABLE docs USING fts5(body); ANALYZE'))
    const s = await connect()
    const names = async (source: Parameters<DriverSession['explore']>[0]): Promise<string[]> => (await s.explore(source)).map((x) => x.name)
    const t = { schema: 'main', table: 'book' }
    expect(await names({ kind: 'schemas' })).toEqual(['main'])
    expect(await names({ kind: 'schema-tables', schema: 'main' })).toEqual(['author', 'book', 'docs', 'log'])
    expect(await names({ kind: 'schema-views', schema: 'main' })).toEqual(['cheap'])
    expect(await names({ kind: 'table-columns', ...t })).toEqual(['id', 'title', 'author_id', 'price', 'cover', 'upper_title'])
    expect(await names({ kind: 'table-triggers', ...t })).toEqual(['book_log'])
    expect(await names({ kind: 'table-fks', ...t })).toEqual(['author_id'])
    expect(await names({ kind: 'table-indexes', ...t })).toEqual(['book_price', 'sqlite_autoindex_book_1'])
    expect(await s.searchTables('BOO')).toEqual([{ schema: 'main', name: 'book', kind: 'table' }])
  })
  it('describes a table', async () => {
    const s = await connect()
    const st = await s.tableStructure('main', 'book')
    expect(st.columns.find((c) => c.name === 'id')).toMatchObject({ isPk: true, nullable: false })
    expect(st.columns.find((c) => c.name === 'upper_title')).toMatchObject({ generated: true })
    expect(st.constraints.map((c) => c.type)).toEqual(['PRIMARY KEY', 'UNIQUE', 'CHECK', 'FOREIGN KEY'])
    expect(st.foreignKeys[0].definition).toBe('FOREIGN KEY ("author_id") REFERENCES "author" ("id") ON DELETE CASCADE')
    expect(st.ddl).toContain('CREATE TABLE book')
    expect(st.ddl).toContain('CREATE INDEX book_price')
    expect(st.ddl).toContain('CREATE TRIGGER book_log')
    expect((await s.tableStructure('main', 'cheap')).kind).toBe('view')
    await failure(s.tableStructure('main', 'nope'))
  })
  it('links query results to the tables they refer to', async () => {
    const s = await connect()
    const r = await s.execute('SELECT b.title, b.author_id FROM book b')
    const col = r.columns!.find((c) => c.name === 'author_id')!
    const fks = await s.foreignKeysForTables([col.tableOid!])
    expect(fks[0]).toMatchObject({ refTable: 'author', refColumns: ['id'], columnAttnums: [col.columnAttnum] })
  })
})

describe('table tabs', () => {
  /** every page forward, then back, as the grid does it */
  async function walk(s: DriverSession, table: string, size: number, key: string, sort?: BrowseSort): Promise<{ fwd: unknown[]; back: unknown[]; how: Set<string> }> {
    const bounds: PageBounds = { after: {}, first: {} }
    const target = { schema: 'main', table }
    const how = new Set<string>()
    const read = async (page: number): Promise<unknown[]> => {
      const r = await s.browse(target, size, page, [], { sort, bounds })
      how.add(r.paging!.how)
      if (r.paging!.first) bounds.first[page] = r.paging!.first
      if (r.paging!.last) bounds.after[page + 1] = r.paging!.last
      return column(r, key)
    }
    const total = (await s.browse(target, size, 1)).totalRows!
    const pages = Math.ceil(total / size)
    const fwd: unknown[] = []
    for (let p = 1; p <= pages; p++) fwd.push(...(await read(p)))
    bounds.after = {}
    const back: unknown[][] = []
    for (let p = pages; p >= 1; p--) back.unshift(await read(p))
    return { fwd, back: back.flat(), how }
  }

  it('pages through mixed values, equal values and NULLs without losing a row', async () => {
    outside((db) =>
      db.exec(`CREATE TABLE mix(v, t TEXT COLLATE NOCASE);
        INSERT INTO mix VALUES (1,'a'),('1','A'),(1.5,'b'),(NULL,'B'),('x','it''s'),(x'01','new
line'),(NULL,NULL),(9007199254740993,'c'),(9007199254740992,'C'),(0.1+0.2,''),(-5,'d'),(1e999,'e'),('','E'),(NULL,'f')`)
    )
    const s = await connect()
    for (const sort of [undefined, 'v', 't'] as const) {
      for (const direction of ['asc', 'desc'] as const) {
        const { fwd, back, how } = await walk(s, 'mix', 3, 'rowid', sort ? { column: sort, direction } : undefined)
        const nulls = direction === 'asc' ? 'LAST' : 'FIRST'
        const want = outside((db) => db.prepare(`SELECT rowid AS r FROM mix ORDER BY ${sort ? `${sort} ${direction} NULLS ${nulls}, ` : ''}rowid`).all()).map((x) => (x as { r: number }).r)
        expect(fwd).toEqual(want)
        expect(back).toEqual(want)
        expect(how.has('after')).toBe(true)
        expect(how.has('before')).toBe(true)
      }
    }
  })
  it('works for tables without rowid, with a column named rowid, and for views', async () => {
    outside((db) =>
      db.exec(`CREATE TABLE w(a TEXT, b INT, PRIMARY KEY (b, a)) WITHOUT ROWID; INSERT INTO w VALUES ('x',1),('y',1),('x',2),('z',0);
        CREATE TABLE odd(rowid TEXT, v); INSERT INTO odd VALUES ('p',1),('q',2),('r',3);
        CREATE TABLE none(rowid, _rowid_, oid); INSERT INTO none VALUES (1,2,3),(4,5,6)`)
    )
    const s = await connect()
    const w = await s.browse({ schema: 'main', table: 'w' }, 2, 1)
    expect(w.paging!.key).toEqual(['b', 'a'])
    expect((await walk(s, 'w', 2, 'a')).fwd).toEqual(['z', 'x', 'y', 'x'])
    const odd = await s.browse({ schema: 'main', table: 'odd' })
    expect(odd.columns!.map((c) => c.name)).toEqual(['_rowid_', 'rowid', 'v'])
    expect((await s.browse({ schema: 'main', table: 'none' }, 1, 2)).page!.rows[0]).toMatchObject({ rowid: 4 })
    const v = await s.browse({ schema: 'main', table: 'cheap' })
    expect(v.page!.rows).toEqual([{ __rowId: 1, book_id: 1, title: 'One', p: 5 }])
  })
  it('filters numbers in any column, and text whatever its case', async () => {
    outside((db) => db.exec(`CREATE TABLE f(a, b TEXT); INSERT INTO f VALUES (5,'5'),('5','007'),(6,'50%'),(NULL,'Été'),(10,'7')`))
    const s = await connect()
    const run = async (column_: string, operator: FilterCondition['operator'], v = ''): Promise<unknown[]> =>
      column(await s.browse({ schema: 'main', table: 'f' }, 100, 1, [{ id: '1', connector: 'AND', column: column_, operator, value: v, enabled: true }]), 'rowid')
    expect(await run('a', '=', '5')).toEqual([1, 2])
    expect(await run('a', '!=', '5')).toEqual([3, 5])
    expect(await run('a', '<', '10')).toEqual([1, 3])
    expect(await run('b', '=', '007')).toEqual([2])
    expect(await run('b', '=', '7')).toEqual([5])
    expect(await run('b', 'contains', '0%')).toEqual([3])
    expect(await run('b', 'ends_with', 'té')).toEqual([4])
    expect(await run('a', 'is_null')).toEqual([4])
    const cheap = await s.browse({ schema: 'main', table: 'cheap' }, 10, 1, [{ id: '1', connector: 'AND', column: 'p', operator: '=', value: '5', enabled: true }])
    expect(cheap.totalRows).toBe(1)
  })
  it('jumps to the last page', async () => {
    outside((db) => db.exec(`CREATE TABLE many(id INTEGER PRIMARY KEY); INSERT INTO many WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n < 1050) SELECT n FROM s`))
    const s = await connect()
    const r = await s.browse({ schema: 'main', table: 'many' }, 100, 11, [], { toEnd: true })
    expect(column(r, 'id')[0]).toBe(1001)
    expect(r.page).toMatchObject({ hasMore: false, totalRows: 1050 })
    expect(r.page!.rows).toHaveLength(50)
  })
})

describe('editing rows', () => {
  const none: RowChanges = { updates: [], inserts: [], deletes: [] }
  const upd = (plan: SafeEditPlan, row: Record<string, unknown>, col: string, newValue: unknown): PendingEdit => ({
    rowKey: Number(row.__rowId),
    column: col,
    oldValue: row[col],
    newValue,
    pkValues: plan.pkColumns.map((c) => ({ column: c, value: row[c] }))
  })
  async function browsePlan(s: DriverSession, table: string): Promise<{ plan: SafeEditPlan; rows: Record<string, unknown>[] }> {
    const r = await s.browse({ schema: 'main', table })
    const plan = await s.planForSelect(`SELECT * FROM "main"."${table}"`, r.columns!.map((c) => c.name))
    return { plan, rows: r.page!.rows }
  }

  it('updates, inserts and deletes in one transaction', async () => {
    const s = await connect()
    const { plan, rows } = await browsePlan(s, 'book')
    expect(plan).toMatchObject({ editable: true, pkColumns: ['id'] })
    expect(plan.columns.find((c) => c.key === 'upper_title')).toMatchObject({ editable: false, insertable: false })
    expect(plan.columns.find((c) => c.key === 'cover')).toMatchObject({ editable: false })
    const res = await s.saveEdits(plan, {
      updates: [upd(plan, rows[0], 'title', `it's`), upd(plan, rows[0], 'price', '7')],
      inserts: [{ rowKey: -1, values: { author_id: '3' } }],
      deletes: [{ rowKey: 2, pkValues: [{ column: 'id', value: 2 }] }]
    })
    expect(res).toMatchObject({ updated: 1, inserted: 1, deleted: 1, skipped: 0 })
    expect(res.insertedRows[0].row).toMatchObject({ id: 2, title: 'untitled', author_id: 3, upper_title: 'UNTITLED' })
    const seen = outside((db) => db.prepare('SELECT title, price, typeof(price) AS t FROM book WHERE id = 1').get())
    expect(seen).toEqual({ title: `it's`, price: 7, t: 'integer' })
  })
  it('rolls everything back when one row fails', async () => {
    const s = await connect()
    const { plan, rows } = await browsePlan(s, 'book')
    const res = await s.saveEdits(plan, { ...none, updates: [upd(plan, rows[0], 'title', 'new'), upd(plan, rows[1], 'price', '-1')] })
    expect(res).toMatchObject({ updated: 0, failedRowKey: 2, firstError: { code: 'SQLITE_CONSTRAINT' } })
    expect(await value(s, 'SELECT title FROM book WHERE id = 1')).toBe('One')
    expect((await s.txnStatus()).state).toBe('none')
  })
  it('stays inside the open transaction', async () => {
    const s = await connect()
    await s.begin()
    await s.execute('DELETE FROM log')
    const { plan, rows } = await browsePlan(s, 'author')
    expect((await s.saveEdits(plan, { ...none, updates: [upd(plan, rows[0], 'name', 'Zed')] })).updated).toBe(1)
    const bad = await s.saveEdits(plan, { ...none, updates: [upd(plan, rows[1], 'name', null)] })
    expect(bad.firstError?.message).toContain('NOT NULL')
    expect(await value(s, 'SELECT name FROM author WHERE id = 1')).toBe('Zed')
    await s.rollback()
    expect(await value(s, 'SELECT name FROM author WHERE id = 1')).toBe('Ann')
  })
  it('edits tables without a primary key by rowid, and keeps numbers numbers', async () => {
    outside((db) => db.exec(`INSERT INTO log VALUES ('5', 'text five')`))
    const s = await connect()
    const { plan, rows } = await browsePlan(s, 'log')
    expect(plan).toMatchObject({ editable: true, pkColumns: ['rowid'] })
    expect(plan.columns[0]).toMatchObject({ key: 'rowid', editable: false, insertable: false })
    const res = await s.saveEdits(plan, {
      updates: [upd(plan, rows[0], 'at', '42'), upd(plan, rows[2], 'at', '43')],
      inserts: [{ rowKey: -1, values: { what: 'x' } }],
      deletes: [{ rowKey: 2, pkValues: [{ column: 'rowid', value: 2 }] }]
    })
    expect(res).toMatchObject({ updated: 2, inserted: 1, deleted: 1 })
    expect(res.insertedRows[0].row).toEqual({ rowid: 4, at: null, what: 'x' })
    expect(outside((db) => db.prepare('SELECT rowid AS r, typeof(at) AS t FROM log').all())).toEqual([
      { r: 1, t: 'integer' },
      { r: 3, t: 'text' },
      { r: 4, t: 'null' }
    ])
  })
  it('finds rows by binary, large and composite keys', async () => {
    outside((db) =>
      db.exec(`CREATE TABLE bk(id BLOB PRIMARY KEY, v); INSERT INTO bk VALUES (x'0102','a'),(x'0103','b');
        CREATE TABLE lk(id PRIMARY KEY, v); INSERT INTO lk VALUES (9007199254740993,'a'),('9007199254740992','b');
        CREATE TABLE ck(a TEXT, b INT, v, PRIMARY KEY (a, b)) WITHOUT ROWID; INSERT INTO ck VALUES ('x',1,'a'),('x',2,'b')`)
    )
    const s = await connect()
    for (const table of ['bk', 'lk', 'ck']) {
      const { plan, rows } = await browsePlan(s, table)
      const res = await s.saveEdits(plan, { ...none, updates: rows.map((r) => upd(plan, r, 'v', `new ${r.v}`)) })
      expect(res).toMatchObject({ updated: 2, skipped: 0 })
      expect(column(await s.execute(`SELECT v FROM ${table} ORDER BY v`), 'v')).toEqual(['new a', 'new b'])
    }
    const { plan } = await browsePlan(s, 'ck')
    const ins = await s.saveEdits(plan, { ...none, inserts: [{ rowKey: -1, values: { a: 'n', b: '7' } }] })
    expect(ins.insertedRows[0].row).toEqual({ a: 'n', b: 7, v: null })
  })
  it('counts a row that is gone as skipped', async () => {
    const s = await connect()
    const { plan, rows } = await browsePlan(s, 'author')
    outside((db) => db.exec('DELETE FROM author WHERE id = 1'))
    expect(await s.saveEdits(plan, { ...none, updates: [upd(plan, rows[0], 'name', 'x')] })).toMatchObject({ updated: 0, skipped: 1 })
  })
  it('never takes an alias or another table for the column to change', async () => {
    const s = await connect()
    const plan = async (sql: string): Promise<SafeEditPlan> => s.planForSelect(sql, (await s.execute(sql)).columns!.map((c) => c.name))
    expect((await plan('SELECT born AS id, name FROM author')).editable).toBe(false)
    const swapped = await plan('SELECT id, born AS name, name AS born FROM author')
    expect(swapped.editable).toBe(true)
    expect(swapped.columns.filter((c) => c.editable)).toEqual([])
    expect((await plan('SELECT title FROM book')).reason).toContain('missing primary-key')
    expect((await plan('SELECT * FROM cheap')).editable).toBe(false)
    expect((await plan('SELECT * FROM log')).reason).toContain('Select its rowid too')
    expect((await plan('SELECT rowid, * FROM log')).editable).toBe(true)
    expect((await plan('SELECT id, name FROM [author] WHERE id = 1')).editable).toBe(true)
  })
})

describe('query plans', () => {
  it('shows the steps without running the statement', async () => {
    const s = await connect()
    const plan = async (sql: string): Promise<string[]> => (await s.explain(sql, false)).rows
    expect(await plan('SELECT * FROM book b JOIN author a ON a.id = b.author_id ORDER BY b.cover')).toEqual([
      'QUERY PLAN',
      '|--SCAN b',
      '|--SEARCH a USING INTEGER PRIMARY KEY (rowid=?)',
      '`--USE TEMP B-TREE FOR ORDER BY'
    ])
    expect((await plan('DELETE FROM book WHERE title = ?'))[1]).toContain('SEARCH book USING')
    expect(await value(s, 'SELECT count(*) FROM book')).toBe(2)
    expect((await failure(s.explain('SELECT nope FROM book', false))).position).toBe(8)
    expect((await failure(s.explain('INSERT INTO log VALUES (1, 2)', false))).message).toContain('reads no table')
    // this one would take effect while it is only prepared
    expect((await failure(s.explain('PRAGMA foreign_keys = off', false))).message).toContain('have a query plan')
    expect(await value(s, 'PRAGMA foreign_keys')).toBe(1)
  })
  it('works on read-only connections and sees the open transaction', async () => {
    const ro = await connect(file, { accessMode: 'read-only' })
    expect((await ro.explain('UPDATE book SET price = 1', false)).rows).toContain('`--SCAN book')
    const s = await connect()
    await s.begin()
    await s.execute('CREATE TABLE fresh(a)')
    expect((await s.explain('SELECT * FROM fresh', false)).rows).toEqual(['QUERY PLAN', '`--SCAN fresh'])
    await s.rollback()
  })
})

describe('what SQLite connections do not offer yet', () => {
  it('says so', async () => {
    const s = await connect()
    for (const p of [s.explain('SELECT 1', true)]) {
      expect((await failure(p)).code).toBe('ODG_NOT_SUPPORTED')
    }
  })
})

describe('columns for the suggestion menu', () => {
  it('finds tables by letters in their order when asked, closer names first', async () => {
    const path = join(dir, 'loose.db')
    outside((db) => db.exec('CREATE TABLE walletorder_shipment (a); CREATE TABLE walletorder (a); CREATE TABLE big_wallet (a)'), path)
    const s = await connect(path)
    const find = async (text: string, loose?: boolean): Promise<string[]> => (await s.searchTables(text, loose)).map((t) => t.name)
    expect(await find('walletshipm', true)).toEqual(['walletorder_shipment'])
    expect(await find('WalletShipm', true)).toEqual(['walletorder_shipment'])
    expect(await find('walletshipm')).toEqual([])
    expect(await find('wallet', true)).toEqual(['walletorder', 'walletorder_shipment', 'big_wallet'])
    expect(await find('shipwallet', true)).toEqual([])
  })

  it('looks where SQLite does: temp, main, then attached files', async () => {
    const path = join(dir, 'suggest.db')
    const other = join(dir, 'suggest-other.db')
    outside((db) => db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a); CREATE VIEW v AS SELECT a FROM t'), path)
    outside((db) => db.exec('CREATE TABLE t (b); CREATE TABLE far (c)'), other)
    const s = await connect(path)
    const names = async (schema: string | undefined, table: string): Promise<string[]> =>
      (await s.columnsInQuery(schema, table)).map((c) => c.name)
    await s.execute(`ATTACH '${other}' AS o`)
    expect(await names(undefined, 'T')).toEqual(['id', 'a'])
    expect(await names(undefined, 'v')).toEqual(['a'])
    expect(await names('O', 't')).toEqual(['b'])
    expect(await names(undefined, 'far')).toEqual(['c'])
    expect(await names(undefined, 'nowhere')).toEqual([])
    expect(await names('nowhere', 't')).toEqual([])
    await s.execute('CREATE TEMP TABLE t (z)')
    expect(await names(undefined, 't')).toEqual(['z'])
  })
})
