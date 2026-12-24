// The table designer on SQLite, on real files: what a rebuild keeps, what is
// refused, and that nothing is left half done.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { driverRegistry } from '@main/database/driverRegistry'
import type { DriverSession } from '@main/database/DatabaseDriver'
import { DatabaseError } from '@main/database/errors'
import type { DbConnection } from '@shared/models/connection'
import type { QueryErrorInfo } from '@shared/models/result'
import { designFingerprint, emptyTable, newColumn, newConstraint, newIndex, type ApplyDesignResult, type DesignPlan, type TableDesign } from '@shared/design/tableDesign'
import { planSqliteDesign, sqlitePlanAsScript } from '@shared/design/sqliteDesign'

let dir: string
let file: string
let n = 0
const open: DriverSession[] = []

function connection(accessMode: DbConnection['accessMode'] = 'read-write'): DbConnection {
  return {
    id: 'sqlite-design', name: 'sqlite', driver: 'sqlite',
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
function outside<T>(fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { timeout: 200, enableForeignKeyConstraints: false })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}
const setup = (sql: string): void => outside((db) => db.exec(sql))
const rows = (sql: string): unknown[] => outside((db) => db.prepare(sql).all().map((r) => ({ ...r })))
const one = (sql: string): unknown => Object.values(rows(sql)[0] as object)[0]
const catalog = (): unknown[] => rows('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name')

let s: DriverSession

async function load(table: string, schema = 'main'): Promise<TableDesign> {
  const res = await s.tableDesign(schema, table)
  expect(res?.reason).toBeUndefined()
  expect(res?.editable).toBe(true)
  return res!.design
}
let applies = 0
const applyPlan = (original: TableDesign | null, plan: DesignPlan, applyId = `d${++applies}`): Promise<ApplyDesignResult> =>
  s.applyTableDesign({
    connectionId: 'x', applyId, schema: original?.schema ?? 'main', table: original?.originalName,
    fingerprint: original ? designFingerprint(original) : undefined,
    statements: plan.statements, after: plan.after, lockTimeoutMs: 1000
  })
/** loads the table, edits a copy of it, and applies the plan */
async function change(table: string, edit: (d: TableDesign) => void, schema = 'main'): Promise<DesignPlan> {
  const original = await load(table, schema)
  const draft = structuredClone(original)
  edit(draft)
  const plan = planSqliteDesign(original, draft)
  expect(plan.errors).toEqual([])
  await applyPlan(original, plan)
  return plan
}
const col = (d: TableDesign, name: string): TableDesign['columns'][number] => d.columns.find((c) => c.name === name)!
const addCheck = (d: TableDesign, check = '1'): void => void d.constraints.push({ ...newConstraint('n1', 'c'), check })
const ops = (p: DesignPlan): string[] => p.statements.map((x) => x.op)

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'odg-lite-design-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))
beforeEach(async () => {
  file = join(dir, `${++n}.db`)
  outside((db) => db.exec('PRAGMA user_version = 1'))
  s = await connect()
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((x) => x.dispose()))
})

const PARENT = `
  CREATE TABLE author(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, born INT);
  CREATE TABLE book(id INTEGER PRIMARY KEY, title TEXT, author_id INT REFERENCES author(id) ON DELETE CASCADE);
  CREATE INDEX author_name ON author(name COLLATE NOCASE DESC) WHERE born > 1900;
  CREATE TABLE log(what TEXT);
  CREATE TRIGGER author_log AFTER UPDATE OF name ON author BEGIN INSERT INTO log VALUES (old.name || ' → ' || new.name); END;
  CREATE VIEW living AS SELECT name, born FROM author;
  INSERT INTO author(id, name, born) VALUES (1, 'Ann', 1950), (2, 'Bob', 1960), (9, 'Zed', 1970);
  INSERT INTO book VALUES (1, 'One', 1), (2, 'Two', 2), (3, 'Three', 2);
  DELETE FROM author WHERE id = 9;`

describe('a rebuild', () => {
  // everything the table says about itself, apart from the text of the statement
  const facts = (t: string): unknown =>
    outside((db) => {
      const all = (sql: string): unknown[] => db.prepare(sql).all().map((r) => ({ ...r }))
      const indexes = all(`SELECT * FROM pragma_index_list('${t}') ORDER BY name`) as Array<{ name: string }>
      return {
        columns: all(`SELECT * FROM pragma_table_xinfo('${t}')`),
        list: all(`SELECT type, ncol, wr, strict FROM pragma_table_list WHERE name = '${t}'`),
        keys: all(`SELECT * FROM pragma_foreign_key_list('${t}')`),
        indexes: indexes.map(({ name, ...i }) => ({ ...i, seq: 0, name, parts: all(`SELECT * FROM pragma_index_xinfo('${name}')`) })),
        others: all(`SELECT type, name, sql FROM sqlite_schema WHERE type <> 'table' ORDER BY type, name`)
      }
    })

  it.each([
    ['plain', 'CREATE TABLE t(a, b INT, c "my type"(10, 2))'],
    ['comments', 'CREATE TABLE t( -- the table\n  a INT, -- about a\n  /* b is next */\n  b TEXT -- about b\n  , c /* inside */ REAL /* behind */\n  -- the end\n)'],
    ['quotes', 'CREATE TABLE "t"([a b] TEXT DEFAULT \'it\'\'s, (ok)\', `c``d` INT, "e""f" BLOB DEFAULT x\'00ff\', "select" INT)'],
    ['key and counter', 'CREATE TABLE t(id INTEGER CONSTRAINT pk PRIMARY KEY ON CONFLICT ABORT AUTOINCREMENT NOT NULL, v TEXT COLLATE NOCASE UNIQUE ON CONFLICT REPLACE)'],
    ['descending inline key', 'CREATE TABLE t(id INTEGER PRIMARY KEY DESC, v)'],
    ['descending table key', 'CREATE TABLE t(id INTEGER, v, PRIMARY KEY(id DESC))'],
    ['counter in a table key', 'CREATE TABLE t(id INTEGER, v, PRIMARY KEY(id AUTOINCREMENT))'],
    ['without rowid', 'CREATE TABLE t(a TEXT, b INT, v, PRIMARY KEY (a, b DESC)) WITHOUT ROWID'],
    ['strict', 'CREATE TABLE t(a INTEGER PRIMARY KEY, b ANY, c REAL) STRICT, WITHOUT ROWID'],
    ['generated', 'CREATE TABLE t(a INT, b INT GENERATED ALWAYS AS (a * 2) STORED, c AS (a || \')\') VIRTUAL, d TEXT AS (lower(a)))'],
    ['checks and defaults', "CREATE TABLE t(a INT DEFAULT -5 CHECK (a <> 3), b DEFAULT (1 + 2), c DEFAULT CURRENT_TIMESTAMP, d DEFAULT abc, e NULL, CONSTRAINT low CHECK (a < 1000 OR b IN (1, 2)))"],
    ['foreign keys', 'CREATE TABLE t(a INT REFERENCES p ON DELETE SET NULL ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED, b INT, c INT REFERENCES t(a), CONSTRAINT two FOREIGN KEY (a, b) REFERENCES q(x, y) MATCH FULL ON DELETE NO ACTION NOT DEFERRABLE)'],
    ['unique lists', 'CREATE TABLE t(a, b COLLATE RTRIM, CONSTRAINT u UNIQUE (a COLLATE NOCASE, b), UNIQUE (b))'],
    ['odd spacing', 'CREATE TABLE t(a\nINT\tNOT\n NULL,b VARCHAR ( 10 ),\n\n\nc)']
  ])('repeats a table exactly: %s', async (_name, sql) => {
    setup(`CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE q(x, y, UNIQUE(x, y)); ${sql}; CREATE TABLE other(z);
      CREATE UNIQUE INDEX "odd ""name" ON t(rowid_or_not) WHERE 1;`.replace(/CREATE UNIQUE INDEX.*;/, ''))
    const before = facts('t')
    const plan = await change('t', (d) => addCheck(d))
    expect(ops(plan)[0]).toBe('rebuild-create')
    expect(facts('t')).toEqual(before)
    // every comment and expression is still there
    const text = String(one("SELECT sql FROM sqlite_schema WHERE name = 't'")).replace(/\s+/g, '')
    for (const part of sql.slice(sql.indexOf('(') + 1).split(/[\s,()]+/)) expect(text).toContain(part)
  })

  it('keeps rows that refer to it, the counter, rowids, triggers, views and indexes', async () => {
    setup(PARENT)
    const before = catalog().filter((x) => (x as { name: string }).name !== 'author')
    const plan = await change('author', (d) => {
      col(d, 'born').nullable = true
      col(d, 'born').defaultExpr = '2000'
      addCheck(d, 'born > 0')
    })
    expect(plan.rebuild).toBe(true)
    // ON DELETE CASCADE would have emptied it, had foreign keys been on
    expect(one('SELECT count(*) FROM book')).toBe(3)
    expect(rows('SELECT id, name, born FROM author')).toEqual([{ id: 1, name: 'Ann', born: 1950 }, { id: 2, name: 'Bob', born: 1960 }])
    expect(catalog().filter((x) => (x as { name: string }).name !== 'author')).toEqual(before)
    // the deleted row's number is not given out again
    setup("INSERT INTO author(name) VALUES ('New'); UPDATE author SET name = 'Anna' WHERE id = 1")
    expect(rows('SELECT id, born FROM author WHERE id > 2')).toEqual([{ id: 10, born: 2000 }])
    expect(rows('SELECT * FROM log')).toEqual([{ what: 'Ann → Anna' }])
    expect(one('SELECT count(*) FROM living')).toBe(3)
    // the app's own connection still enforces foreign keys
    expect((await failure(s.execute("INSERT INTO book VALUES (4, 'x', 77)"))).message).toContain('FOREIGN KEY')
  })

  it('keeps rowids of a table without a key of its own', async () => {
    setup('CREATE TABLE t(rowid TEXT, v INT); INSERT INTO t(_rowid_, rowid, v) VALUES (5, \'x\', 1), (70, \'y\', 2)')
    await change('t', (d) => addCheck(d))
    expect(rows('SELECT _rowid_ AS r, rowid AS c, v FROM t')).toEqual([{ r: 5, c: 'x', v: 1 }, { r: 70, c: 'y', v: 2 }])
  })

  it('never loses a row to a key’s own ON CONFLICT', async () => {
    setup("CREATE TABLE t(a INT, b TEXT, UNIQUE (b) ON CONFLICT REPLACE); INSERT INTO t VALUES (1, '7'), (2, '07')")
    const original = await load('t')
    const draft = structuredClone(original)
    col(draft, 'b').type = 'INT'
    const err = await failure(applyPlan(original, planSqliteDesign(original, draft)))
    expect(err.message).toBe('UNIQUE constraint failed: t.b')
    expect(one('SELECT count(*) FROM t')).toBe(2)
  })

  it('renames, reorders, retypes, adds and drops at once', async () => {
    setup(PARENT)
    const plan = await change('author', (d) => {
      const [id, name, born] = d.columns
      name.name = 'born'
      born.name = 'name'
      born.type = 'TEXT'
      born.using = "'y' || name"
      d.columns = [{ ...newColumn('n5'), name: 'extra', type: 'INT', nullable: false, defaultExpr: '1 + 1' }, born, id, name]
      d.constraints.push({ ...newConstraint('n6', 'c'), name: 'has_y', check: "name LIKE 'y%' AND length(born) > 1" })
      d.indexes.push({ ...newIndex('n7'), name: 'by_extra', columns: ['n5', 'a2'], where: 'born IS NOT NULL' })
      d.indexes[0].name = 'author_idx'
      d.name = 'writer'
    })
    expect(ops(plan).slice(-2)).toEqual(['create-index', 'rename-table'])
    expect(rows('SELECT * FROM writer')).toEqual([{ extra: 2, name: 'y1950', id: 1, born: 'Ann' }, { extra: 2, name: 'y1960', id: 2, born: 'Bob' }])
    // SQLite carried the names on
    expect(one("SELECT sql FROM sqlite_schema WHERE name = 'book'")).toContain('REFERENCES "writer"(id)')
    expect(rows('SELECT * FROM living LIMIT 1')).toEqual([{ born: 'Ann', name: 'y1950' }])
    setup("UPDATE writer SET born = 'Bea' WHERE id = 2")
    expect(rows('SELECT * FROM log')).toEqual([{ what: 'Bob → Bea' }])
    expect(rows("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'writer' ORDER BY 1")).toEqual([{ name: 'author_idx' }, { name: 'by_extra' }])
    expect(() => setup("INSERT INTO writer(name, born) VALUES ('x', 'Long')")).toThrow('has_y')
  })

  it('changes keys: a new one, AUTOINCREMENT on and off, a reference to itself', async () => {
    setup('CREATE TABLE t(id INTEGER NOT NULL, v TEXT, up INT); INSERT INTO t VALUES (4, \'a\', NULL), (8, \'b\', 4)')
    await change('t', (d) => {
      col(d, 'id').identity = 'd'
      d.constraints.push({ ...newConstraint('n1', 'p'), columns: ['a1'] })
      d.constraints.push({ ...newConstraint('n2', 'f'), columns: ['a3'], refSchema: 'main', refTable: 'tree', refColumns: ['id'], onDelete: 'c' })
      d.name = 'tree'
    })
    expect(one("SELECT sql FROM sqlite_schema WHERE name = 'tree'")).toContain('REFERENCES "tree"')
    setup("DELETE FROM tree WHERE id = 8; INSERT INTO tree(v) VALUES ('c')")
    expect(one('SELECT max(id) FROM tree')).toBe(9)
    await change('tree', (d) => void (col(d, 'id').identity = ''))
    expect(one("SELECT sql FROM sqlite_schema WHERE name = 'tree'")).not.toContain('AUTOINCREMENT')
    expect(rows("SELECT * FROM sqlite_sequence WHERE name LIKE '%tree%' OR name LIKE 'odg%'")).toEqual([])
    await change('tree', (d) => void (col(d, 'id').identity = 'd'))
    expect(one("SELECT seq FROM sqlite_sequence WHERE name = 'tree'")).toBe(9)
  })

  it('handles 100,000 rows', async () => {
    setup("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); CREATE INDEX tv ON t(v); INSERT INTO t WITH RECURSIVE x(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM x WHERE i < 100000) SELECT i, 'v' || i FROM x")
    await change('t', (d) => void (col(d, 'v').nullable = false))
    expect(rows("SELECT count(*) AS n, sum(id) AS s, count(DISTINCT v) AS d FROM t")).toEqual([{ n: 100000, s: 5000050000, d: 100000 }])
    expect(one('PRAGMA integrity_check')).toBe('ok')
  })
})

describe('changes in place', () => {
  it('adds, renames and drops without a rebuild', async () => {
    setup(PARENT)
    const plan = await change('book', (d) => {
      col(d, 'title').name = 'Title'
      d.columns.push({ ...newColumn('n1'), name: 'pages', type: 'INT', nullable: false, defaultExpr: '-1' })
      d.columns.push({ ...newColumn('n2'), name: 'editor', type: 'INT' })
      d.constraints.push({ ...newConstraint('n3', 'f'), name: 'edited', columns: ['n2'], refSchema: 'main', refTable: 'author', refColumns: ['id'], onDelete: 'n' })
      d.indexes.push({ ...newIndex('n4'), name: 'by_title', columns: ['a2'], unique: true })
      d.name = 'Book'
    })
    expect(plan.rebuild).toBe(false)
    expect(ops(plan)).toEqual(['rename-column', 'add-column', 'add-column', 'create-index', 'rename-table', 'rename-table'])
    expect(rows('SELECT * FROM Book WHERE id = 1')).toEqual([{ id: 1, Title: 'One', author_id: 1, pages: -1, editor: null }])
    expect(rows('SELECT "table", on_delete FROM pragma_foreign_key_list(\'Book\') ORDER BY id')).toEqual([{ table: 'author', on_delete: 'SET NULL' }, { table: 'author', on_delete: 'CASCADE' }])
    const drop = await change('Book', (d) => {
      col(d, 'editor').dropped = true
      d.indexes[0].name = 'titles'
    })
    expect(drop.rebuild).toBe(false)
    expect(rows("SELECT name FROM sqlite_schema WHERE type = 'index'  AND tbl_name = 'Book'")).toEqual([{ name: 'titles' }])
  })

  it('creates a table', async () => {
    const d = emptyTable('main')
    d.name = 'new one'
    d.columns = [
      { ...newColumn('n1'), name: 'id', type: 'INTEGER', identity: 'd', nullable: false },
      { ...newColumn('n2'), name: 'at', type: 'TEXT', defaultExpr: "datetime('now')" },
      { ...newColumn('n3'), name: 'any', type: '' }
    ]
    d.constraints = [{ ...newConstraint('n4', 'p'), columns: ['n1'], name: 'pk' }, { ...newConstraint('n5', 'c'), check: 'any > 1' }]
    d.indexes = [{ ...newIndex('n6'), name: 'ix', columns: ['n3', 'n2'], where: 'any IS NOT NULL' }]
    const plan = planSqliteDesign(null, d)
    expect(plan.errors).toEqual([])
    await applyPlan(null, plan)
    setup('INSERT INTO "new one"("any") VALUES (5)')
    expect(rows('SELECT id, length(at) AS l FROM "new one"')).toEqual([{ id: 1, l: 19 }])
    expect((await load('new one')).indexes[0].columns).toEqual(['a3', 'a2'].sort())
    // a second time it is there already, and nothing changes
    expect((await failure(applyPlan(null, plan))).message).toContain('already exists')
  })

  it('joins an open transaction, and leaves the rest of it alone when it fails', async () => {
    setup(PARENT)
    await s.begin()
    await s.execute("INSERT INTO log VALUES ('mine')")
    const res = await change('author', (d) => void d.columns.push({ ...newColumn('n1'), name: 'note', type: 'TEXT' }))
    expect(res.rebuild).toBe(false)
    const original = await load('author')
    const draft = structuredClone(original)
    col(draft, 'note').name = 'memo'
    draft.indexes.push({ ...newIndex('n2'), name: 'author_name', columns: ['a1'] })
    const bad = planSqliteDesign(original, { ...draft, indexes: draft.indexes.slice(1) })
    expect((await failure(applyPlan(original, bad))).message).toContain('already exists')
    // a rebuild can't run in here: foreign keys can't be switched off
    const again = structuredClone(original)
    addCheck(again)
    expect((await failure(applyPlan(original, planSqliteDesign(original, again)))).message).toContain('commit or roll back first')
    await s.commit()
    expect(rows("SELECT name FROM pragma_table_info('author')").at(-1)).toEqual({ name: 'note' })
    expect(rows('SELECT * FROM log')).toEqual([{ what: 'mine' }])
  })
})

describe('what is refused leaves everything as it was', () => {
  const refused = async (table: string, edit: (d: TableDesign) => void): Promise<string> => {
    const original = await load(table)
    const draft = structuredClone(original)
    edit(draft)
    const plan = planSqliteDesign(original, draft)
    const before = [catalog(), rows(`SELECT * FROM ${table}`)]
    if (plan.errors.length) return plan.errors[0]
    const err = await failure(applyPlan(original, plan))
    expect([catalog(), rows(`SELECT * FROM ${table}`)]).toEqual(before)
    return err.message
  }

  it('a dropped column something else uses', async () => {
    setup(PARENT + `CREATE TRIGGER bump AFTER INSERT ON book BEGIN UPDATE author SET born = 1; END; CREATE VIEW v2 AS SELECT * FROM living;
      CREATE TABLE t(a, b, g AS (b + 1)); INSERT INTO t VALUES (1, 2)`)
    expect(await refused('author', (d) => void (col(d, 'name').dropped = true))).toContain('author_log')
    setup('DROP VIEW v2; DROP VIEW living; DROP INDEX author_name')
    // SQLite itself doesn't notice this one
    expect(await refused('author', (d) => void (col(d, 'born').dropped = true))).toMatch(/break a trigger that runs on INSERT into book: no such column: born/)
    expect(await refused('t', (d) => void (col(d, 'b').dropped = true))).toContain('generated column "g"')
    setup('CREATE VIEW v3 AS SELECT a FROM t')
    // the same in a rebuild
    expect(await refused('t', (d) => {
      col(d, 'a').dropped = true
      addCheck(d)
    })).toContain('break the view v3')
  })

  it('a key other tables need, and rows that don’t fit', async () => {
    setup(PARENT)
    expect(await refused('author', (d) => {
      d.constraints = d.constraints.map((c) => ({ ...c, dropped: true }))
      col(d, 'id').identity = ''
    })).toContain('break a foreign key of book')
    expect(await refused('book', (d) => {
      d.constraints.push({ ...newConstraint('n1', 'f'), columns: ['a1'], refSchema: 'main', refTable: 'author', refColumns: ['id'] })
    })).toBe("1 row of book would refer to a row author doesn't have. The table was not changed.")
    expect(await refused('author', (d) => addCheck(d, 'born > 1955'))).toContain('CHECK constraint failed')
    setup('UPDATE author SET born = NULL')
    expect(await refused('author', (d) => void (col(d, 'born').nullable = false))).toBe('NOT NULL constraint failed: author.born')
  })

  it('a key to columns that are not unique, on a new column and a new table', async () => {
    setup(PARENT)
    const fk = (refColumns: string[], refTable = 'author') => ({ ...newConstraint('n2', 'f'), columns: ['n1'], refSchema: 'main', refTable, refColumns })
    expect(await refused('book', (d) => {
      d.columns.push({ ...newColumn('n1'), name: 'by' })
      d.constraints.push(fk(['name']))
    })).toContain('break a foreign key of book: foreign key mismatch')
    const create = (key: ReturnType<typeof fk>): Promise<ApplyDesignResult> =>
      applyPlan(null, planSqliteDesign(null, { ...emptyTable('main'), name: 'fresh', columns: [{ ...newColumn('n1'), name: 'x' }], constraints: [key] }))
    expect((await failure(create(fk(['name'])))).message).toContain('must be a primary key or unique')
    expect(one("SELECT count(*) FROM sqlite_schema WHERE name = 'fresh'")).toBe(0)
    // the parent may come later
    await create(fk(['id'], 'later'))
  })

  it('old problems don’t stand in the way', async () => {
    setup(PARENT + "CREATE VIEW dead AS SELECT id FROM gone_table; CREATE TRIGGER dead_t INSTEAD OF INSERT ON dead BEGIN SELECT 1; END; INSERT INTO book VALUES (7, 'lost', 99); CREATE VIEW broken AS SELECT gone FROM author; CREATE TABLE k(x REFERENCES nowhere(y)); INSERT INTO k VALUES (1)")
    await change('book', (d) => addCheck(d))
    await change('author', (d) => addCheck(d))
    expect(one('SELECT count(*) FROM book')).toBe(4)
  })

  it('a table someone changed meanwhile, its triggers too', async () => {
    setup(PARENT)
    const original = await load('author')
    const draft = structuredClone(original)
    addCheck(draft)
    setup('CREATE TRIGGER late AFTER DELETE ON author BEGIN SELECT 1; END')
    expect((await failure(applyPlan(original, planSqliteDesign(original, draft)))).code).toBe('ODG_DESIGN_STALE')
    expect(one("SELECT count(*) FROM sqlite_schema WHERE name = 'late'")).toBe(1)
  })

  it('a locked file, and a reader at the end', async () => {
    setup(PARENT)
    const original = await load('author')
    const draft = structuredClone(original)
    addCheck(draft)
    const plan = planSqliteDesign(original, draft)
    for (const hold of ['BEGIN IMMEDIATE', 'BEGIN; SELECT * FROM book']) {
      const other = new DatabaseSync(file)
      const it = hold.includes(';') ? (other.exec('BEGIN'), other.prepare('SELECT * FROM book').iterate()) : null
      if (it) it.next()
      else other.exec(hold)
      expect((await failure(applyPlan(original, plan))).code).toBe('SQLITE_BUSY')
      it?.return?.()
      other.exec('ROLLBACK')
      other.close()
    }
    await applyPlan(original, plan)
  })

  it('views, virtual tables and SQLite’s own; and any change on a read-only connection', async () => {
    setup(PARENT + 'CREATE VIRTUAL TABLE f USING fts5(x)')
    for (const [t, why] of [['living', 'a view'], ['f', 'virtual table'], ['f_data', 'virtual table'], ['sqlite_sequence', 'SQLite itself']]) {
      const r = await s.tableDesign('main', t)
      expect(r?.editable).toBe(false)
      expect(r?.reason).toContain(why)
    }
    expect(await s.tableDesign('main', 'nope')).toBeNull()
    const original = await load('author')
    s = await connect('read-only')
    const draft = structuredClone(original)
    addCheck(draft)
    expect((await failure(applyPlan(original, planSqliteDesign(original, draft)))).message).toContain('read-only')
  })

  it('stops while the rows are copied', async () => {
    setup("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t WITH RECURSIVE x(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM x WHERE i < 300000) SELECT i, 'v' || i FROM x")
    const original = await load('t')
    const draft = structuredClone(original)
    // slow enough to be caught in the middle
    addCheck(draft, "length(replace(hex(zeroblob(2000)), '00', v)) > 0")
    const run = failure(applyPlan(original, planSqliteDesign(original, draft), 'slow'))
    await new Promise((r) => setTimeout(r, 400))
    await s.cancelTableDesign('slow')
    expect((await run).message).toBe('Cancelled. The table was not changed.')
    expect((await s.execute('SELECT count(*) AS n FROM t')).page?.rows[0]).toMatchObject({ n: 300000 })
    expect(rows("SELECT name FROM sqlite_schema WHERE name LIKE 'odg%'")).toEqual([])
    expect(one('PRAGMA integrity_check')).toBe('ok')
  })
})

describe('a session with settings of its own', () => {
  it('changes attached and temporary tables, and puts the settings back', async () => {
    setup(PARENT)
    const second = join(dir, `x${n}.db`)
    await s.execute(`ATTACH '${second}' AS "o t"`)
    await s.execute('CREATE TABLE "o t".author(id INTEGER PRIMARY KEY, v)')
    await s.execute('CREATE INDEX "o t".ov ON author(v)')
    await s.execute('CREATE TRIGGER "o t".tr AFTER INSERT ON author BEGIN DELETE FROM author WHERE v = 0; END')
    await s.execute('INSERT INTO "o t".author VALUES (1, 5)')
    await change('author', (d) => addCheck(d, 'v <> 9'), 'o t')
    expect((await s.execute('SELECT group_concat(name) AS n FROM (SELECT name FROM "o t".sqlite_schema ORDER BY name)')).page?.rows[0]).toMatchObject({ n: 'author,ov,tr' })
    // the table of the same name in the file is untouched
    expect(one("SELECT sql FROM sqlite_schema WHERE name = 'author'")).not.toContain('v <> 9')
    expect((await s.execute('PRAGMA foreign_keys')).page?.rows[0]).toMatchObject({ foreign_keys: 1 })
    expect((await s.execute('PRAGMA busy_timeout')).page?.rows[0]).toMatchObject({ timeout: 5000 })

    await s.execute('CREATE TEMP TABLE tt(a)')
    await s.execute('INSERT INTO tt VALUES (3)')
    await change('tt', (d) => addCheck(d, 'a > 1'), 'temp')
    expect((await s.execute('SELECT a FROM tt')).page?.rows[0]).toMatchObject({ a: 3 })

    await s.execute('CREATE TEMP TRIGGER mine AFTER INSERT ON main.author BEGIN SELECT 1; END')
    const original = await load('author')
    const draft = structuredClone(original)
    addCheck(draft)
    expect(planSqliteDesign(original, draft).errors[0]).toContain('temporary trigger mine')
  })
})

describe('the script for the editor', () => {
  it('does the same when it is run as it is', async () => {
    setup(PARENT)
    const original = await load('author')
    const draft = structuredClone(original)
    addCheck(draft, 'born > 0')
    outside((db) => db.exec(sqlitePlanAsScript(planSqliteDesign(original, draft))))
    expect(one('SELECT count(*) FROM book')).toBe(3)
    expect((await load('author')).constraints).toHaveLength(2)
  })
})
