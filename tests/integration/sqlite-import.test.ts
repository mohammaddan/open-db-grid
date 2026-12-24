// Importing CSV/JSON files into SQLite, on real files.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { createWriteStream, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { driverRegistry } from '@main/database/driverRegistry'
import type { DriverSession } from '@main/database/DatabaseDriver'
import type { CopyFileInput } from '@main/database/postgresImport'
import { DatabaseError } from '@main/database/errors'
import type { DbConnection } from '@shared/models/connection'
import type { QueryErrorInfo } from '@shared/models/result'

const BIG = 100_000
let dir: string
let file: string
let bigCsv: string
let n = 0
const open: DriverSession[] = []

function connection(accessMode: DbConnection['accessMode'] = 'read-write'): DbConnection {
  return {
    id: 'sqlite-import', name: 'sqlite', driver: 'sqlite',
    config: { host: '', port: 0, database: file, username: '', ssl: { mode: 'disable' }, connectTimeoutMs: 5000, poolSize: 1 },
    accessMode, production: false, color: 'blue', tags: [], groupId: null, createdAt: 0, updatedAt: 0
  }
}
async function connect(mode?: DbConnection['accessMode']): Promise<DriverSession> {
  const s = await driverRegistry.forEngine('sqlite').connect({ connection: connection(mode), secretProvider: async () => null })
  open.push(s)
  return s
}
const failure = async (p: Promise<unknown>): Promise<QueryErrorInfo> => {
  const err = await p.then(() => null, (e: unknown) => e)
  expect(err).toBeInstanceOf(DatabaseError)
  return (err as DatabaseError).info
}
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
function outside<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { timeout: 200 })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}
const rows = (sql: string): unknown[] => outside((db) => db.prepare(sql).all().map((r) => ({ ...r })))
const count = (table: string): number => (rows(`SELECT count(*) AS n FROM ${table}`)[0] as { n: number }).n

/** the input for a file whose columns have the names of the table's */
function input(text: string, table: string, columns: Array<string | null>, patch: Partial<CopyFileInput> = {}): CopyFileInput {
  const path = join(dir, `in${++n}`)
  writeFileSync(path, text)
  return {
    filePath: path, totalBytes: text.length, format: 'csv', csv: { delimiter: ',', header: true, emptyIsNull: true },
    schema: 'main', table, sourceColumns: columns.map((c, i) => c ?? `x${i}`), mapping: columns, ...patch
  }
}
const run = (s: DriverSession, i: CopyFileInput, mode: 'append' | 'replace' = 'append', id = 'i', onProgress = (): void => undefined): ReturnType<DriverSession['importFile']> =>
  s.importFile(id, i, mode, onProgress)
const big = (table = 'big'): CopyFileInput => ({ ...input('', table, ['id', 'name', 'amount', 'at']), filePath: bigCsv })

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'odg-sqimp-'))
  bigCsv = join(dir, 'big.csv')
  const out = createWriteStream(bigCsv)
  out.write('id,name,amount,at\n')
  for (let i = 1; i <= BIG; i++) out.write(`${i},"name, ${i}",${i / 4},2024-01-01\n`)
  out.end()
  await once(out, 'finish')
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))
beforeEach(() => {
  file = join(dir, `t${++n}.db`)
  outside((db) =>
    db.exec(`CREATE TABLE big(id INTEGER PRIMARY KEY, name TEXT NOT NULL, amount REAL, at DATE);
      CREATE TABLE slow(id INTEGER PRIMARY KEY, name TEXT, amount REAL, at DATE);
      CREATE TRIGGER slow_i AFTER INSERT ON slow BEGIN
        UPDATE slow SET name = (WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n < 3000) SELECT max(n) FROM s) WHERE id = new.id; END;
      CREATE TABLE team(code TEXT, no INT, PRIMARY KEY (code, no));
      CREATE TABLE person(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, age INT CHECK (age < 200), team_code TEXT, team_no INT,
        FOREIGN KEY (team_code, team_no) REFERENCES team);
      INSERT INTO team VALUES ('a', 1); INSERT INTO person VALUES (1, 'Ann', 30, 'a', 1);`)
  )
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.dispose()))
})

describe('importing into SQLite', () => {
  it('adds 100k typed rows and reports progress', async () => {
    const s = await connect()
    const seen: number[] = []
    const res = await s.importFile('i', big(), 'append', (r) => seen.push(r))
    expect(res).toMatchObject({ rows: BIG, inTransaction: false, sequencesAdjusted: [] })
    expect(res.warnings).toBeUndefined()
    expect(seen.at(-1)).toBe(BIG)
    expect(rows('SELECT count(*) AS n, sum(amount) AS a, max(typeof(id) || typeof(amount) || typeof(at)) AS t FROM big')).toEqual([
      { n: BIG, a: (BIG * (BIG + 1)) / 8, t: 'integerrealtext' }
    ])
    // no statistics tables were added to the user's file
    expect(rows(`SELECT name FROM sqlite_schema WHERE name LIKE 'sqlite_stat%'`)).toEqual([])
    expect((await s.browse({ schema: 'main', table: 'big' })).totalRows).toBe(BIG)
  })

  it('stores values as the column expects, and says which did not fit', async () => {
    outside((db) => db.exec('CREATE TABLE v(any, i INT, b BOOLEAN, x BLOB, t TEXT, d DECIMAL(9,2), r REAL)'))
    const s = await connect()
    const text = 'any,i,b,x,t,d,r\n007,true,yes,0x00ff,42,1.50,Inf\n42,abc,false,plain,007,x,2\n1.5,99999999999999999999,,,"",,\n'
    const res = await run(s, input(text, 'v', ['any', 'i', 'b', 'x', 't', 'd', 'r']))
    expect(rows('SELECT quote(any) AS a, quote(i) AS i, quote(b) AS b, quote(x) AS x, quote(t) AS t, quote(d) AS d, r = 9e999 AS r FROM v')).toEqual([
      { a: "'007'", i: '1', b: '1', x: "X'00FF'", t: "'42'", d: '1.5', r: 1 },
      { a: '42', i: "'abc'", b: '0', x: "'plain'", t: "'007'", d: "'x'", r: 0 },
      { a: '1.5', i: expect.stringMatching(/e\+?19|e\+?20/), b: 'NULL', x: 'NULL', t: "''", d: 'NULL', r: null }
    ])
    expect(res.warnings).toEqual([
      'i (INT): 1 value stored as text, not a number. First at line 3.',
      "i (INT): 1 value too large for SQLite's integers, stored rounded. First at line 4.",
      'd (DECIMAL(9,2)): 1 value stored as text, not a number. First at line 3.'
    ])
  })

  it('reads JSON and JSON Lines, other delimiters, skipped columns and generated ids', async () => {
    const s = await connect()
    await run(s, input('[{"name":"J","age":5},\n{"name":"K"}]', 'person', ['name', 'age'], { format: 'json' }))
    await run(s, input('{"name":"L"}\n', 'person', ['name', 'age'], { format: 'jsonl' }))
    await run(s, input('\uFEFFM;ignored\n', 'person', ['name', null], { csv: { delimiter: ';', header: false, emptyIsNull: true } }))
    expect(rows('SELECT id, name, age FROM person')).toEqual([
      { id: 1, name: 'Ann', age: 30 },
      { id: 2, name: 'J', age: 5 },
      { id: 3, name: 'K', age: null },
      { id: 4, name: 'L', age: null },
      { id: 5, name: 'M', age: null }
    ])
  })

  it('names the line and the reason, and adds nothing', async () => {
    const s = await connect()
    const cols = ['id', 'name', 'age', 'team_code', 'team_no']
    const head = 'id,name,age,team_code,team_no\n10,"two\nlines",1,a,1\n'
    const bad = async (line: string, format: Partial<CopyFileInput> = {}): Promise<string> => (await failure(run(s, input(head + line, 'person', cols, format)))).message
    expect(await bad('11,Ann,1,,\n')).toBe('Line 4: UNIQUE constraint failed: person.name')
    expect(await bad('11,,1,,\n')).toBe('Line 4: NOT NULL constraint failed: person.name')
    expect(await bad('11,B,500,,\n')).toBe('Line 4: CHECK constraint failed: age < 200')
    expect(await bad('x1,B,5,,\n')).toBe('Line 4: The value for the INTEGER PRIMARY KEY is not a whole number.')
    expect(await bad('11,B,5,a,7\n')).toBe("Line 4: team_code, team_no refers to a row that team doesn't have (code = a, no = 7).")
    expect(await bad('11,B,5\n')).toContain('Line 4 has 3 values')
    expect((await failure(run(s, input('[{"name":"a"},{"name":null}]', 'person', ['name'], { format: 'json' })))).message).toMatch(/^Row 2: NOT NULL/)
    expect((await failure(run(s, input('name\nx\n', 'person', ['nope'])))).message).toContain('does not exist')
    expect(count('person')).toBe(1)
    expect((await s.txnStatus()).state).toBe('none')
  })

  it('finds the line in the middle of a large file', async () => {
    outside((db) => db.exec(`INSERT INTO big VALUES (77777, 'taken', 1, NULL)`))
    const s = await connect()
    expect((await failure(run(s, big()))).message).toBe('Line 77778: UNIQUE constraint failed: big.id')
    expect(count('big')).toBe(1)
  })

  it('replaces the rows, or keeps them all when it fails', async () => {
    const s = await connect()
    const res = await run(s, input('id,name\n5,Eve\n', 'person', ['id', 'name']), 'replace')
    expect(res).toMatchObject({ rows: 1, deletedRows: 1 })
    expect(rows('SELECT id, name FROM person')).toEqual([{ id: 5, name: 'Eve' }])
    await failure(run(s, input('id,name\n6,F\n6,G\n', 'person', ['id', 'name']), 'replace'))
    expect(rows('SELECT id FROM person')).toEqual([{ id: 5 }])
    outside((db) => db.exec(`UPDATE person SET team_code = 'a', team_no = 1`))
    expect((await failure(run(s, input('code,no\nb,1\n', 'team', ['code', 'no']), 'replace'))).message).toContain("rows of other tables refer to them")
    expect(count('team')).toBe(1)
  })

  it('brings an exported table back as it was', async () => {
    outside((db) => db.exec(`CREATE TABLE e(id INTEGER PRIMARY KEY, big INT, data BLOB, t TEXT, r REAL);
      INSERT INTO e VALUES (7, 9007199254740993, x'00ff10', 'a,"b"' || char(10) || 'c', 0.1), (3, -9223372036854775808, x'', '', -1.5e300), (900, NULL, NULL, NULL, NULL),
      (901, 1, x'22', 'NULL', 1), (902, 1, x'09', '"q', 1), (903, 1, x'0a', char(9) || 'tab', 1), (904, 1, x'0d', 'a' || char(13) || 'b' || char(13, 10) || '\\N', 1), (905, 1, x'30', '0x41', 1), (906, 1, x'31', ' x ', 1)`))
    const s = await connect()
    const before = rows('SELECT quote(id) || quote(big) || quote(data) || quote(t) || quote(r) AS x FROM e ORDER BY id')
    const res = await s.execute('SELECT * FROM e', { sessionKey: 'k' })
    const cols = res.columns!.map((c) => c.name)
    expect(cols).toEqual(['id', 'big', 'data', 't', 'r'])
    for (const [format, delimiter] of [['csv', ','], ['tsv', '\t'], ['json', ',']] as const) {
      const path = join(dir, 'e.' + format)
      await s.execute('SELECT * FROM e', { sessionKey: 'k' })
      await s.exportResult({ connectionId: 'x', sessionId: 'k', format, filePath: path })
      const over = { format: format === 'json' ? format : ('csv' as const), csv: { delimiter, header: true, emptyIsNull: true } }
      await run(s, { ...input('', 'e', cols, over), filePath: path }, 'replace')
      expect([format, rows('SELECT quote(id) || quote(big) || quote(data) || quote(t) || quote(r) AS x FROM e ORDER BY id')]).toEqual([format, before])
    }
  })

  it('leaves other tabs working while it runs', async () => {
    const s = await connect()
    const job = run(s, big('slow'))
    void job.catch(() => undefined)
    await wait(500)
    const t = Date.now()
    expect((await s.execute('SELECT count(*) AS n FROM person')).page!.rows[0].n).toBe(1)
    expect(Date.now() - t).toBeLessThan(400)
    expect((await s.txnStatus()).state).toBe('none')
    expect((await failure(s.execute('DELETE FROM person'))).message).toContain('an import is still writing')
    await s.cancelImport('i')
    expect((await failure(job)).code).toBe('ODG_IMPORT_CANCELLED')
    expect(count('slow')).toBe(0)
    expect((await s.execute('DELETE FROM person')).rowsAffected).toBe(1)
  }, 20_000)

  it('does not lock readers out while it writes more than SQLite caches by default', async () => {
    const s = await connect()
    let done = false
    const job = run(s, big()).finally(() => (done = true))
    let slowest = 0
    let reads = 0
    while (!done) {
      const t = Date.now()
      // the import ends with a moment in which nobody can read
      expect((await s.execute('SELECT count(*) AS n FROM person')).page!.rows[0].n).toBe(1)
      slowest = Math.max(slowest, Date.now() - t)
      reads++
      await wait(5)
    }
    expect((await job).rows).toBe(BIG)
    expect(reads).toBeGreaterThan(10)
    expect(slowest).toBeLessThan(1000)
  })

  it('stops a long DELETE by ending its process, and the file is put right', async () => {
    outside((db) => db.exec(`INSERT INTO big WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n < 3000) SELECT n, n, n, n FROM s;
      CREATE TRIGGER big_d BEFORE DELETE ON big BEGIN SELECT (WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n < 50000) SELECT max(n) FROM s); END`))
    const s = await connect()
    const job = failure(run(s, input('id,name\n1,a\n', 'big', ['id', 'name']), 'replace'))
    await wait(400)
    await s.cancelImport('i')
    const t = Date.now()
    expect((await job).code).toBe('ODG_IMPORT_CANCELLED')
    expect(Date.now() - t).toBeLessThan(3000)
    expect((await s.execute('SELECT count(*) AS n FROM big')).page!.rows[0].n).toBe(3000)
  })

  it('joins the open transaction and undoes only itself', async () => {
    const s = await connect()
    await s.begin()
    await s.execute(`INSERT INTO person(id, name) VALUES (2, 'Bob')`)
    expect((await run(s, input('id,name\n3,Cy\n', 'person', ['id', 'name']))).inTransaction).toBe(true)
    await failure(run(s, input('id,name\n4,D\n3,E\n', 'person', ['id', 'name'])))
    const job = failure(run(s, big('slow'), 'append', 'j'))
    await wait(400)
    await s.cancelImport('j')
    expect((await job).code).toBe('ODG_IMPORT_CANCELLED')
    expect((await s.txnStatus()).state).toBe('open')
    expect(count('person')).toBe(1)
    await s.commit()
    expect(rows('SELECT id FROM person')).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
    expect(count('slow')).toBe(0)
  })

  it('takes a waiting import out without touching the transaction', async () => {
    const s = await connect()
    await s.begin()
    const busy = s.execute('WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n < 4000000) SELECT max(n) AS n FROM s')
    await wait(50)
    const job = failure(run(s, big()))
    await wait(50)
    await s.cancelImport('i')
    expect((await job).code).toBe('ODG_IMPORT_CANCELLED')
    expect((await busy).page!.rows[0].n).toBe(4_000_000)
    expect((await s.txnStatus()).state).toBe('open')
    await s.rollback()
  })

  it('adds nothing after a trigger ended the transaction', async () => {
    outside((db) => db.exec(`CREATE TABLE rb(a INT); CREATE TRIGGER rb_i BEFORE INSERT ON rb WHEN new.a = 3 BEGIN SELECT RAISE(ROLLBACK, 'no threes'); END`))
    const s = await connect()
    const csv = 'a\n1\n2\n3\n4\n5\n'
    expect((await failure(run(s, input(csv, 'rb', ['a'])))).message).toBe('Line 4: no threes')
    expect(count('rb')).toBe(0)
    await s.begin()
    await s.execute('DELETE FROM person')
    expect((await failure(run(s, input(csv, 'rb', ['a'])))).message).toContain('rolled back the whole transaction')
    expect((await s.txnStatus()).state).toBe('none')
    expect(count('rb')).toBe(0)
    expect(count('person')).toBe(1)
  })

  it('counts the rows that were really added', async () => {
    outside((db) => db.exec('CREATE TABLE ig(a INT UNIQUE ON CONFLICT IGNORE)'))
    const s = await connect()
    expect((await run(s, input('a\n1\n1\n2\n', 'ig', ['a']))).rows).toBe(2)
  })

  it('leaves no transaction open when the end fails', async () => {
    outside((db) => db.exec('CREATE TABLE df(a INT REFERENCES big DEFERRABLE INITIALLY DEFERRED)'))
    const s = await connect()
    expect((await failure(run(s, input('a\n5\n', 'df', ['a'])))).message).toContain('FOREIGN KEY')
    expect(count('df')).toBe(0)
    await s.execute('DELETE FROM person')
  })

  it('waits for a reader to finish before it gives up the work', async () => {
    const s = await connect()
    const other = new DatabaseSync(file)
    const it_ = other.prepare('SELECT * FROM team UNION ALL SELECT * FROM team').iterate()
    it_.next()
    const job = run(s, input('id,name\n8,H\n', 'person', ['id', 'name']))
    await wait(6500)
    it_.return?.()
    other.close()
    expect((await job).rows).toBe(1)
  }, 20_000)

  it('is refused on read-only connections and for views', async () => {
    outside((db) => db.exec('CREATE VIEW vw AS SELECT id FROM person'))
    const s = await connect()
    expect((await failure(run(s, input('id\n1\n', 'vw', ['id'])))).message).toContain('is a view')
    const ro = await connect('read-only')
    expect((await failure(run(ro, input('id\n9\n', 'team', ['no'])))).message).toContain('read-only')
  })

  it('ends with the connection and leaves the file whole', async () => {
    const s = await connect()
    const job = failure(run(s, big('slow')))
    await wait(500)
    await s.dispose()
    await job
    const again = await connect()
    expect((await again.execute('SELECT count(*) AS n FROM slow')).page!.rows[0].n).toBe(0)
    expect(rows('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }])
  })
})
