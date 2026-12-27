// The SQLite schema diff on real files. The proof is the round trip: apply the
// plan to the target, read it again, and nothing (or only what was deliberately
// left alone) differs.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { driverRegistry } from '@main/database/driverRegistry'
import type { DriverSession } from '@main/database/DatabaseDriver'
import { DatabaseError } from '@main/database/errors'
import type { QueryErrorInfo } from '@shared/models/result'
import type { ApplyDesignResult } from '@shared/design/tableDesign'
import { diffSqlite, planSqliteMigration, sqliteMigrationScript, type SqliteMigration } from '@shared/diff/sqliteDiff'
import type { DiffEntry } from '@shared/diff/schemaDiff'
import type { SchemaSnapshot } from '@shared/diff/snapshot'

let dir: string
let S: string
let T: string
let n = 0
let source: DriverSession
let target: DriverSession
const open: DriverSession[] = []

async function connect(file: string, accessMode: 'read-write' | 'read-only' = 'read-write'): Promise<DriverSession> {
  const s = await driverRegistry.forEngine('sqlite').connect({
    connection: {
      id: 'lite-diff', name: 'sqlite', driver: 'sqlite',
      config: { host: '', port: 0, database: file, username: '', ssl: { mode: 'disable' }, connectTimeoutMs: 5000, poolSize: 1 },
      accessMode, production: false, color: 'blue', tags: [], groupId: null, createdAt: 0, updatedAt: 0
    },
    secretProvider: async () => null
  })
  open.push(s)
  return s
}
function outside<R>(file: string, fn: (db: DatabaseSync) => R): R {
  const db = new DatabaseSync(file, { timeout: 200, enableForeignKeyConstraints: false })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}
const rows = (sql: string, file = T): unknown[] => outside(file, (db) => db.prepare(sql).all().map((r) => ({ ...r })))
const catalog = (): unknown[] => rows('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name')
/** `base` goes into both files */
const setup = (base: string, src: string, tgt = ''): void => {
  outside(S, (db) => db.exec(base + src))
  outside(T, (db) => db.exec(base + tgt))
}
const failure = async (p: Promise<unknown>): Promise<QueryErrorInfo> => {
  const err = await p.then(() => null, (e: unknown) => e)
  expect(err).toBeInstanceOf(DatabaseError)
  return (err as DatabaseError).info
}

interface Compared {
  source: SchemaSnapshot
  target: SchemaSnapshot
  entries: DiffEntry[]
  changed: string[]
  plan: SqliteMigration
}
async function compare(includeDrops = false, skip: string[] = []): Promise<Compared> {
  const t = await target.schemaSnapshot('main')
  const s = await source.schemaSnapshot('main')
  const entries = diffSqlite(s, t)
  return {
    source: s, target: t, entries,
    changed: entries.filter((e) => e.status !== 'same').map((e) => `${e.status} ${e.key}`),
    plan: planSqliteMigration(s, t, { includeDrops, skip: new Set(skip) })
  }
}
let applies = 0
const apply = (c: Compared, applyId = `a${++applies}`): Promise<ApplyDesignResult> =>
  target.applyTableDesign({
    connectionId: 'x', applyId, schema: 'main', statements: c.plan.statements, after: [], lockTimeoutMs: 1000, snapshotKey: c.target.sqlite!.catalog
  })
const ops = (p: SqliteMigration): string[] => p.statements.map((x) => x.op)
/** apply everything, drops included, and find nothing left */
async function converge(): Promise<Compared> {
  const c = await compare(true)
  expect(c.plan.byHand).toEqual([])
  await apply(c)
  const again = await compare(true)
  expect(again.changed).toEqual([])
  expect(again.plan.statements).toEqual([])
  expect(rows('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }])
  return c
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'odg-lite-diff-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))
beforeEach(async () => {
  n++
  S = join(dir, `${n}-source.db`)
  T = join(dir, `${n}-target.db`)
  for (const f of [S, T]) outside(f, (db) => db.exec('PRAGMA user_version = 1'))
  source = await connect(S, 'read-only')
  target = await connect(T)
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((x) => x.dispose()))
})

describe('the round trip', () => {
  const T0 = 'CREATE TABLE t(id INTEGER PRIMARY KEY, a TEXT, b INT);'
  it.each([
    ['a new table with everything', '', `CREATE TABLE p(id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT COLLATE NOCASE NOT NULL UNIQUE ON CONFLICT IGNORE, n INT DEFAULT (1+1) CHECK(n > 0),
        up INT REFERENCES p(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED, twice AS (n * 2) STORED, CONSTRAINT pair UNIQUE(code, n)); CREATE INDEX pi ON p(lower(code) DESC) WHERE n > 1;
        CREATE TRIGGER pt AFTER INSERT ON p BEGIN UPDATE p SET n = n; END; CREATE VIEW pv(x) AS SELECT code FROM p;
        CREATE TRIGGER pvt INSTEAD OF INSERT ON pv BEGIN INSERT INTO p(code) VALUES (new.x); END;`, ''],
    ['a column added at the end', '', T0.replace('b INT', "b INT, c TEXT NOT NULL DEFAULT 'x' CHECK(c <> '') -- why\n"), T0],
    ['a column added in the middle', '', T0.replace('b INT', 'z REAL, b INT'), T0],
    ['a column with a default of now', '', T0.replace('b INT', 'b INT, at TEXT DEFAULT CURRENT_TIMESTAMP'), T0 + 'INSERT INTO t VALUES (1, 1, 1);'],
    ['generated columns', '', T0.replace('b INT', 'b INT, v AS (b+1), s INT GENERATED ALWAYS AS (b*2) STORED'), T0 + 'INSERT INTO t VALUES (1, 1, 1);'],
    ['a column dropped', '', T0, T0.replace('b INT', 'b INT, c')],
    ['a dropped column in an index, a check and a trigger', '', T0, T0.replace('b INT', 'b INT, c INT CHECK(c > b)') + 'CREATE INDEX tc ON t(c); CREATE TRIGGER tg AFTER INSERT ON t BEGIN SELECT new.c; END;'],
    ['types, defaults, NOT NULL and collation', '', "CREATE TABLE t(id INTEGER PRIMARY KEY, a VARCHAR(9) NOT NULL DEFAULT 'q' COLLATE NOCASE, b REAL);", T0],
    ['STRICT and WITHOUT ROWID', '', 'CREATE TABLE t(id INTEGER PRIMARY KEY, a TEXT, b INT) STRICT, WITHOUT ROWID;', T0 + "INSERT INTO t VALUES (3, 'x', 1);"],
    ['WITHOUT ROWID taken off', '', 'CREATE TABLE t(k TEXT PRIMARY KEY, v);', "CREATE TABLE t(k TEXT PRIMARY KEY, v) WITHOUT ROWID; INSERT INTO t VALUES ('a', 1);"],
    ['keys', '', 'CREATE TABLE t(id INT, a TEXT, b INT, PRIMARY KEY(a, b DESC), UNIQUE(id) ON CONFLICT REPLACE, FOREIGN KEY(b) REFERENCES t(id) MATCH FULL);', T0],
    ['AUTOINCREMENT put on', '', T0.replace('PRIMARY KEY', 'PRIMARY KEY AUTOINCREMENT'), T0 + "INSERT INTO t VALUES (7, 'x', 1);"],
    ['indexes changed, renamed and dropped', T0, 'CREATE INDEX i1 ON t(a); CREATE INDEX i2 ON t(b);', 'CREATE UNIQUE INDEX i1 ON t(a); CREATE INDEX other ON t(b); CREATE INDEX i3 ON t(a, b);'],
    ['an index and a trigger that moved to another table', T0 + 'CREATE TABLE u(a);', 'CREATE INDEX i ON u(a); CREATE TRIGGER g AFTER INSERT ON u BEGIN SELECT 1; END;', 'CREATE INDEX i ON t(a); CREATE TRIGGER g AFTER INSERT ON t BEGIN SELECT 1; END;'],
    ['a view changed under its triggers', T0, 'CREATE VIEW v AS SELECT a, b FROM t; CREATE TRIGGER g INSTEAD OF DELETE ON v BEGIN SELECT 1; END;', 'CREATE VIEW v AS SELECT a FROM t; CREATE TRIGGER g INSTEAD OF DELETE ON v BEGIN SELECT 1; END;'],
    ['a table that is a view in the source', T0, 'CREATE VIEW x AS SELECT a FROM t;', 'CREATE TABLE x(a); INSERT INTO x VALUES (1);'],
    ['a view that is a table in the source', T0, 'CREATE TABLE x(a);', 'CREATE VIEW x AS SELECT a FROM t;'],
    ['an index named like a table that goes', T0, 'CREATE INDEX x ON t(a);', 'CREATE TABLE x(a);'],
    ['tables that refer to each other', '', 'CREATE TABLE a(id INTEGER PRIMARY KEY, b INT REFERENCES b(id)); CREATE TABLE b(id INTEGER PRIMARY KEY, a INT REFERENCES a(id));', ''],
    ['tables that refer to each other, dropped', '', '', 'CREATE TABLE a(id INTEGER PRIMARY KEY, b INT REFERENCES b(id)); CREATE TABLE b(id INTEGER PRIMARY KEY, a INT REFERENCES a(id)); INSERT INTO a VALUES (1, 1); INSERT INTO b VALUES (1, 1);'],
    ['odd names', '', 'CREATE TABLE "a ""b"([x y] INT, `select` TEXT, "ü" INT DEFAULT 5); CREATE INDEX "i -- j" ON "a ""b"("select"); CREATE VIEW [v;w] AS SELECT "x y" FROM [a "b];', 'CREATE TABLE "a ""b"([x y] TEXT, gone);'],
    ['a comment at the very end', T0, 'CREATE INDEX i ON t(a) -- first\n; CREATE VIEW v AS SELECT a FROM t -- last\n;', '']
  ])('%s', async (_name, base, src, tgt) => {
    setup(base, src, tgt)
    await converge()
  })

  it('does the same as a script', async () => {
    setup('', `CREATE TABLE t(id INTEGER PRIMARY KEY, a TEXT NOT NULL); CREATE INDEX i ON t(a) -- c\n; CREATE VIEW v AS SELECT a FROM t -- d\n;`,
      "CREATE TABLE t(id INTEGER PRIMARY KEY, a INT, b); CREATE TABLE gone(x); INSERT INTO t VALUES (4, 'x', 1);")
    const c = await compare(true)
    outside(T, (db) => db.exec(sqliteMigrationScript(c.plan, { label: 'a\nb' }, { label: 'c' })))
    expect((await compare()).changed).toEqual([])
    expect(rows('SELECT * FROM t')).toEqual([{ id: 4, a: 'x' }])
  })
})

describe('what is no difference', () => {
  it('spelling, order, comments and where a key is written', async () => {
    setup('',
      `CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, a VARCHAR(10) DEFAULT NULL, b INT CONSTRAINT pos CHECK(b > 0) UNIQUE REFERENCES t(id));
       CREATE INDEX i ON t(a, b) WHERE b > 1; CREATE VIEW v AS SELECT a FROM t;`,
      `create table "t" (b int, -- the b
         [a] varchar (10), "id" integer, primary key("id" autoincrement), unique(b), check ("b">0), foreign key(b) references "t"("id"));
       create index I on "t"("a",b) where b>1; create view v as /* all */ select "a" from t;`)
    expect((await compare()).changed).toEqual([])
  })
  it('but text in another case is one', async () => {
    setup('', `CREATE TABLE t(a DEFAULT Abc); CREATE TABLE u(a CHECK(a <> 'X')); CREATE VIEW v AS SELECT 1 AS Total;`, `CREATE TABLE t(a DEFAULT abc); CREATE TABLE u(a CHECK(a <> 'x')); CREATE VIEW v AS SELECT 1 AS total;`)
    expect((await compare()).changed).toEqual(['changed table:t', 'changed table:u', 'changed view:v'])
    await converge()
  })
})

const SHOP = `
  CREATE TABLE author(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
  CREATE TABLE book(id INTEGER PRIMARY KEY, title TEXT, author_id INT REFERENCES author(id) ON DELETE CASCADE);
  CREATE TABLE plain(v TEXT);
  CREATE VIEW titles AS SELECT title FROM book;`
const DATA = `
  INSERT INTO author VALUES (1, 'Ann'), (2, 'Bob'), (9, 'Zed'); DELETE FROM author WHERE id = 9;
  INSERT INTO book VALUES (1, 'One', 1), (5, 'Five', 2);
  INSERT INTO plain(rowid, v) VALUES (3, 'c'), (8, 'h');`

describe('data', () => {
  it('keeps rows, rowids, the counter and the rows of other tables', async () => {
    setup('', SHOP.replace('name TEXT NOT NULL', 'name TEXT NOT NULL, born INT CHECK(born > 0)').replace('id INTEGER PRIMARY KEY AUTOINCREMENT', 'nick TEXT UNIQUE, id INTEGER PRIMARY KEY AUTOINCREMENT').replace('v TEXT', 'v BLOB'), SHOP + DATA)
    await converge()
    expect(rows('SELECT id, name FROM author')).toEqual([{ id: 1, name: 'Ann' }, { id: 2, name: 'Bob' }])
    expect(rows('SELECT * FROM book')).toEqual([{ id: 1, title: 'One', author_id: 1 }, { id: 5, title: 'Five', author_id: 2 }])
    expect(rows('SELECT rowid, v FROM plain')).toEqual([{ rowid: 3, v: 'c' }, { rowid: 8, v: 'h' }])
    expect(rows("SELECT seq FROM sqlite_sequence WHERE name = 'author'")).toEqual([{ seq: 9 }])
  })

  it('leaves what only the target has, and says how to drop it', async () => {
    setup('', 'CREATE TABLE t(id INTEGER PRIMARY KEY, a REAL, n INT);',
      `CREATE TABLE t(id INTEGER PRIMARY KEY, a TEXT, extra TEXT DEFAULT 'e' CHECK(extra <> ''), UNIQUE(a, extra)); CREATE INDEX ie ON t(extra); CREATE TABLE mine(x); CREATE VIEW mv AS SELECT x FROM mine;
       CREATE TRIGGER tt AFTER INSERT ON t BEGIN SELECT 1; END; INSERT INTO t VALUES (1, 2.5, 'keep');`)
    const c = await compare()
    await apply(c)
    expect(rows('SELECT * FROM t')).toEqual([{ id: 1, a: 2.5, n: null, extra: 'keep' }])
    expect(catalog().map((x) => (x as { name: string }).name)).toEqual(expect.arrayContaining(['ie', 'mine', 'mv', 'tt']))
    const again = await compare()
    expect(again.plan.statements).toEqual([])
    expect(again.changed).toEqual(['removed table:mine', 'changed table:t', 'removed view:mv'])
    expect(again.plan.removals.join('\n')).toBe(c.plan.removals.join('\n'))
    expect(again.plan.removals).toEqual(expect.arrayContaining([
      'ALTER TABLE "main"."t" DROP COLUMN "extra"', 't: UNIQUE(a, extra)', 'DROP INDEX "main"."ie"', 'DROP TRIGGER "main"."tt"', 'DROP TABLE "main"."mine"', 'DROP VIEW "main"."mv"'
    ]))
    // and with drops they go
    await converge()
    expect(rows('SELECT * FROM t')).toEqual([{ id: 1, a: 2.5, n: null }])
  })

  it('leaves columns in their place, for code that inserts by position', async () => {
    const log = 'CREATE TABLE src(x); CREATE TRIGGER g AFTER INSERT ON src BEGIN INSERT INTO t VALUES (new.x, 1.5, 2); END;'
    setup('', 'CREATE TABLE t(id, a REAL, b, c DEFAULT 9);' + log.replace('2);', '2, 3);'), 'CREATE TABLE t(id, b, a);' + log)
    const c = await compare()
    await apply(c)
    expect((await compare()).changed).toEqual([])
    outside(T, (db) => db.exec('INSERT INTO src VALUES (7)'))
    expect(rows('SELECT * FROM t')).toEqual([{ id: 7, b: 1.5, a: 2, c: 3 }])
  })

  it('says which rule of the target gives way to one of the source', async () => {
    setup('', 'CREATE TABLE t(price INT CHECK(price > 0), n INT);', 'CREATE TABLE t(price INT CHECK(price < 1000), n INT CHECK(n < 5));')
    for (const drops of [false, true]) {
      const { plan } = await compare(drops)
      expect(plan.warnings).toContain('t: CHECK(price < 1000) becomes CHECK(price > 0).')
      expect(drops ? plan.statements[0].reasons : plan.removals).toEqual([drops ? 'drops t: CHECK(n < 5)' : 't: CHECK(n < 5)'])
    }
  })

  it('a changed check replaces the old one, a primary key too', async () => {
    setup('', 'CREATE TABLE t(a INT PRIMARY KEY, b INT CHECK(b >= 0));', 'CREATE TABLE t(a INT, b INT PRIMARY KEY CHECK(b > 0)); INSERT INTO t VALUES (1, 2);')
    await apply(await compare())
    expect((await compare()).changed).toEqual([])
  })

  it('adds a simple column in place and leaves the rest of the file alone', async () => {
    setup('', SHOP.replace('v TEXT', 'v TEXT, w INT DEFAULT 3'), SHOP + DATA + 'CREATE VIEW dead AS SELECT * FROM nowhere;')
    const c = await compare()
    expect(ops(c.plan)).toEqual(['add-column'])
    await apply(c)
    expect(rows('SELECT w FROM plain')).toEqual([{ w: 3 }, { w: 3 }])
  })
})

describe('what is refused, with nothing changed', () => {
  const refused = async (c: Compared): Promise<QueryErrorInfo> => {
    const before = catalog()
    const info = await failure(apply(c))
    expect(catalog()).toEqual(before)
    return info
  }

  it('rows that break a new rule, also in the second table', async () => {
    setup('', 'CREATE TABLE a(x REAL); CREATE TABLE b(x INT NOT NULL);', 'CREATE TABLE a(x); CREATE TABLE b(x INT); INSERT INTO a VALUES (1); INSERT INTO b VALUES (NULL);')
    const c = await compare()
    const info = await refused(c)
    expect(info.message).toContain('NOT NULL constraint failed: b.x')
    expect(c.plan.statements[info.statementIndex!].sql).toMatch(/^INSERT OR ABORT/)
    expect(rows('SELECT * FROM a')).toEqual([{ x: 1 }])
  })

  it('rows without their parent under a new foreign key', async () => {
    setup('CREATE TABLE p(id INTEGER PRIMARY KEY);', 'CREATE TABLE c(p INT REFERENCES p(id));', 'CREATE TABLE c(p INT); INSERT INTO c VALUES (1), (2);')
    expect((await refused(await compare())).message).toBe("2 rows of c would refer to a row p doesn't have. Nothing was changed.")
  })

  it('a view that needs a table left out', async () => {
    setup('', 'CREATE TABLE t(a); CREATE VIEW v AS SELECT a FROM t;', '')
    expect((await refused(await compare(false, ['table:t']))).message).toMatch(/^This would break the view v: no such table.*Leave out the difference/)
  })

  it('a drop that a view of the target needs', async () => {
    setup('', '', 'CREATE TABLE t(a); CREATE VIEW v AS SELECT a FROM t;')
    expect((await refused(await compare(true, ['view:v']))).message).toContain('This would break the view v')
  })

  it('a target that changed since, but not one with new rows', async () => {
    setup('', 'CREATE TABLE t(a, b);', 'CREATE TABLE t(a);')
    const c = await compare()
    outside(T, (db) => db.exec('CREATE TABLE other(x)'))
    expect((await refused(c)).code).toBe('ODG_DESIGN_STALE')
    const again = await compare()
    outside(T, (db) => db.exec('INSERT INTO t VALUES (1)'))
    await apply(again)
    expect(rows('SELECT * FROM t')).toEqual([{ a: 1, b: null }])
  })

  it('an open transaction on the target, which the comparison does not see', async () => {
    setup('', 'CREATE TABLE t(a, b);', 'CREATE TABLE t(a);')
    await target.begin()
    await target.execute('CREATE TABLE uncommitted(x)')
    const c = await compare()
    expect(c.changed).toEqual(['changed table:t'])
    expect((await failure(apply(c))).message).toContain('A transaction is open')
    await target.rollback()
    await apply(c)
    expect((await compare()).changed).toEqual([])
  })

  it('a locked file, a read-only connection, temp', async () => {
    setup('', 'CREATE TABLE t(a, b);', 'CREATE TABLE t(a);')
    const c = await compare()
    const db = new DatabaseSync(T)
    db.exec('BEGIN IMMEDIATE')
    expect((await failure(apply(c))).message).toMatch(/lock|busy/i)
    db.exec('ROLLBACK')
    db.close()
    target = await connect(T, 'read-only')
    expect((await failure(apply(c))).message).toContain('read-only')
    await expect(target.schemaSnapshot('temp')).rejects.toThrow('not compared')
  })

  it('stops on request', async () => {
    setup('CREATE TABLE t(a, b);', '', 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400000) INSERT INTO t SELECT i, hex(randomblob(20)) FROM n;')
    outside(S, (db) => db.exec('DROP TABLE t; CREATE TABLE t(a UNIQUE, b UNIQUE)'))
    const c = await compare()
    const before = catalog()
    const running = failure(apply(c, 'stop'))
    await new Promise((r) => setTimeout(r, 150))
    await target.cancelTableDesign('stop')
    expect(await running).toMatchObject({ code: 'ODG_DESIGN_CANCELLED', message: 'Cancelled. Nothing was changed.' })
    expect(catalog()).toEqual(before)
    expect(rows('SELECT count(*) AS n FROM t')).toEqual([{ n: 400000 }])
  })
})

describe('what stays or is left to the user', () => {
  it('a table that a remaining one refers to', async () => {
    setup('', '', 'CREATE TABLE p(id INTEGER PRIMARY KEY); CREATE TABLE c(p REFERENCES P(id)); CREATE TABLE other(x);')
    const c = await compare(true, ['table:c'])
    expect(c.plan.byHand).toEqual(['P is not dropped: c, which stays, has a foreign key to it.'])
    expect(c.plan.statements.map((s) => s.sql)).toEqual(['DROP TABLE "main"."other"'])
  })

  it('names that are taken', async () => {
    setup('CREATE TABLE t(a);', 'CREATE VIEW x AS SELECT 1; CREATE INDEX y ON t(a); CREATE TABLE i(a);', 'CREATE TABLE x(a); CREATE TABLE y(a); CREATE INDEX i ON t(a, a);')
    const c = await compare()
    expect(c.plan.byHand).toHaveLength(3)
    expect(c.plan.statements).toEqual([])
    await converge()
  })

  it('views that are broken in the source; broken ones of the target do not stand in the way', async () => {
    setup('CREATE TABLE t(a);', 'CREATE VIEW bad AS SELECT * FROM nowhere;', 'CREATE VIEW dead AS SELECT * FROM gone; CREATE TRIGGER dt INSTEAD OF INSERT ON dead BEGIN SELECT 1; END;')
    outside(S, (db) => db.exec('DROP TABLE t; CREATE TABLE t(a INT NOT NULL)'))
    const c = await compare()
    expect(c.plan.byHand).toEqual([expect.stringContaining("The view bad is left as it is: it doesn't work in the source")])
    await apply(c)
    expect((await compare()).changed).toEqual(['added view:bad', 'removed view:dead'])
  })

  it('full-text tables and what they are made of', async () => {
    const docs = 'CREATE TABLE docs(id INTEGER PRIMARY KEY, body TEXT);'
    const fts = `CREATE VIRTUAL TABLE docs_fts USING fts5(body, content='docs', content_rowid='id'); CREATE TRIGGER docs_ai AFTER INSERT ON docs BEGIN INSERT INTO docs_fts(rowid, body) VALUES (new.id, new.body); END;`
    setup('', docs.replace('body TEXT', 'body TEXT NOT NULL') + fts, docs + fts + "INSERT INTO docs(body) VALUES ('hello world');")
    const c = await compare(true)
    expect(c.changed).toEqual(['changed table:docs'])
    expect(c.plan.limits).toEqual(['Not compared in the source: docs_fts (virtual table).', 'Not compared in the target: docs_fts (virtual table).'])
    await converge()
    outside(T, (db) => db.exec("INSERT INTO docs(body) VALUES ('hello again')"))
    expect(rows("SELECT rowid FROM docs_fts WHERE docs_fts MATCH 'hello'")).toEqual([{ rowid: 1 }, { rowid: 2 }])
  })

  it('names an ordinary table that only looks like part of a full-text one', async () => {
    setup('', 'CREATE VIRTUAL TABLE docs USING fts5(body); CREATE TABLE docs_stat(x);')
    const c = await compare()
    expect(c.changed).toEqual([])
    expect(c.plan.limits).toEqual(expect.arrayContaining(['Not compared in the source: docs_stat (named like a part of a virtual table).']))
  })

  it('changes an attached file, where a view can not name main', async () => {
    outside(S, (db) => db.exec("CREATE TABLE t(a); INSERT INTO t VALUES (1)"))
    outside(T, (db) => db.exec(`CREATE TABLE t(a, b DEFAULT CURRENT_TIMESTAMP); CREATE VIEW v AS SELECT a FROM main.t WHERE a <> 'main.t';
      CREATE TRIGGER g AFTER INSERT ON t BEGIN UPDATE t SET b = (SELECT count(*) FROM main.t); END`))
    await target.execute(`ATTACH '${S}' AS other`)
    const from = await target.schemaSnapshot('main')
    const to = await target.schemaSnapshot('other')
    const plan = planSqliteMigration(from, to, { includeDrops: false })
    await target.applyTableDesign({ connectionId: 'x', applyId: 'at', schema: 'other', statements: plan.statements, after: [], lockTimeoutMs: 1000, snapshotKey: to.sqlite!.catalog })
    const now = await target.schemaSnapshot('other')
    expect(diffSqlite(from, now).map((e) => e.status)).toEqual(['same', 'same'])
    expect(now.sqlite!.views[0].sql).toBe("CREATE VIEW v AS SELECT a FROM t WHERE a <> 'main.t'")
    // opened alone, the file knows nothing of the name it had here
    outside(S, (db) => db.exec('INSERT INTO t(a) VALUES (2)'))
    expect(rows('SELECT a FROM v', S)).toEqual([{ a: 1 }, { a: 2 }])
    expect(rows('SELECT b FROM t WHERE a = 2', S)).toEqual([{ b: 2 }])
    expect((await target.execute('PRAGMA foreign_keys')).page!.rows[0]).toMatchObject({ foreign_keys: 1 })
  })
})

// ODG_FUZZ=500 for a longer run
const PAIRS = Number(process.env.ODG_FUZZ) || 25
it(`random pairs of files end up alike (${PAIRS})`, { timeout: 600_000 }, async () => {
  let seed = Number(process.env.ODG_SEED) || 1
  const rand = (max: number): number => {
    seed = (seed * 48271) % 2147483647
    return seed % max
  }
  const pick = <X>(list: X[]): X => list[rand(list.length)]
  const some = <X>(list: X[], max: number): X[] => [...list].sort(() => rand(3) - 1).slice(0, rand(max + 1))
  const COLUMNS = ['k', 'x', 'Y', 'z w', 'u']
  const q = (name: string): string => (/ /.test(name) || rand(4) === 0 ? pick([`"${name}"`, `[${name}]`]) : rand(4) === 0 ? name.toUpperCase() : name)

  const make = (): string => {
    const tables = some(['a', 'b', 'c', 'd'], 4)
    const out: string[] = []
    for (const t of tables) {
      const cols = ['id', ...some(COLUMNS, 4)]
      const keyed = rand(3)
      const lines = cols.map((c) => {
        const inline = c === 'id' && keyed === 1
        const parts = [q(c), inline ? 'INTEGER' : pick(['INT', 'TEXT', 'text', 'VARCHAR (9)', 'REAL', 'BLOB', ''])]
        if (inline) parts.push('PRIMARY KEY', pick(['', '', 'AUTOINCREMENT']))
        if (rand(6) === 0) parts.push('NOT NULL')
        if (c !== 'id' && rand(9) === 0) parts.push(`AS (${q('id')} + ${rand(3)})`, pick(['', 'STORED', 'VIRTUAL']))
        else if (rand(3) === 0) parts.push(`DEFAULT ${pick(['1', "'t'", '(1 + 2)', 'CURRENT_DATE', '-3', 'NULL', 'Word'])}`)
        if (rand(7) === 0) parts.push('UNIQUE')
        if (rand(7) === 0) parts.push(`CHECK (${q(c)} <> ${rand(2) + 70})`)
        if (rand(9) === 0) parts.push('COLLATE NOCASE')
        if (rand(7) === 0) parts.push(`REFERENCES ${q(pick(tables))}${rand(2) ? '(id)' : ''}`)
        return parts.filter(Boolean).join(' ') + (rand(12) === 0 ? ' /* note */' : '')
      })
      if (keyed === 2) lines.push(`PRIMARY KEY (${some(cols, 2).concat('id').filter((c, i, l) => l.indexOf(c) === i).map(q).join(', ')})`)
      if (rand(4) === 0) lines.push(`CONSTRAINT n${rand(3)} UNIQUE (id, ${q(pick(cols))})`)
      if (rand(5) === 0) lines.push(`FOREIGN KEY (${q(pick(cols))}) REFERENCES ${q(pick(tables))} (id) ON DELETE CASCADE`)
      out.push(`CREATE TABLE ${q(t)} (${lines.join(', ')})${keyed && rand(5) === 0 && !/AUTOINCREMENT/.test(lines.join()) ? ' WITHOUT ROWID' : ''}`)
      if (rand(2)) out.push(`CREATE ${pick(['', 'UNIQUE '])}INDEX i${rand(4)} ON ${q(t)} (${some(cols, 2).concat('id').map(q).join(', ')})${rand(3) ? '' : ' WHERE id > 1'}`)
      if (rand(3) === 0) out.push(`CREATE TRIGGER g${rand(3)} AFTER INSERT ON ${q(t)} BEGIN SELECT new.${q(pick(cols))}; END`)
      if (rand(2)) out.push(`CREATE VIEW ${pick(['v', 'w', 'd'])} AS SELECT ${q(pick(cols))} FROM ${q(t)}`)
      for (let i = 0; i < rand(4); i++) out.push(`INSERT INTO ${q(t)} (id) VALUES (${rand(2) ? i + 1 : 'NULL'})`)
    }
    return JSON.stringify(out)
  }
  const fill = (file: string, statements: string): void =>
    outside(file, (db) => {
      // what SQLite itself refuses is simply not there
      for (const s of JSON.parse(statements) as string[]) try { db.exec(s) } catch { /* next */ }
    })

  let applied = 0
  for (let i = 0; i < PAIRS; i++) {
    S = join(dir, `fuzz-${i}-s.db`)
    T = join(dir, `fuzz-${i}-t.db`)
    const at = seed
    const [from, to] = [make(), make()]
    fill(S, from)
    fill(T, to)
    source = await connect(S, 'read-only')
    target = await connect(T)
    try {
      for (const drops of [false, true]) {
        const c = await compare(drops)
        const before = catalog()
        const counts = new Map(c.target.sqlite!.tables.map((t) => [t.name, rows(`SELECT count(*) AS n FROM "${t.name}"`)]))
        const error = await apply(c).then(() => null, (e: Error) => e.message)
        if (error) {
          // the rows, or what was left by hand, may not allow it; then nothing happened
          expect(error).toMatch(/constraint failed|would refer to a row|would break/)
          expect(catalog()).toEqual(before)
          // a full copy of the source can only break what is broken there too
          if (drops && !c.plan.byHand.length && /would break/.test(error)) {
            const child = /^This would break a foreign key of (\w+): foreign key mismatch/.exec(error)?.[1]
            expect(child, error).toBeDefined()
            expect(() => rows(`PRAGMA foreign_key_check("${child}")`, S)).toThrow('foreign key mismatch')
          }
          continue
        }
        applied++
        const again = await compare(drops)
        expect(again.plan.statements.map((x) => x.sql)).toEqual([])
        if (drops && !c.plan.byHand.length) expect(again.changed).toEqual([])
        for (const t of again.target.sqlite!.tables) if (counts.has(t.name)) expect(rows(`SELECT count(*) AS n FROM "${t.name}"`)).toEqual(counts.get(t.name))
        expect(rows('PRAGMA integrity_check')).toEqual([{ integrity_check: 'ok' }])
      }
    } catch (err) {
      throw new Error(`pair ${i}, ODG_SEED=${at}\nsource: ${from}\ntarget: ${to}\n${(err as Error).message}`)
    } finally {
      await Promise.all(open.splice(0).map((x) => x.dispose()))
    }
  }
  expect(applied).toBeGreaterThan(PAIRS / 2)
})

it('writes the two sides line by line, alike where they mean the same', async () => {
  setup('', 'CREATE TABLE t(id INTEGER PRIMARY KEY, a TEXT, n INT CHECK(n > 0)); CREATE INDEX i ON t(a);', 'create table T(n int, "id" integer primary key, a text, x, check(n>0)); create index i on t("a");')
  const e = (await compare()).entries[0]
  expect(e.sourceSql).toBe('CREATE TABLE "t" (\n  id INTEGER PRIMARY KEY,\n  a TEXT,\n  n INT CHECK(n > 0)\n);\nCREATE INDEX i ON t(a);')
  expect(e.targetSql).toBe('CREATE TABLE "t" (\n  id INTEGER PRIMARY KEY,\n  a TEXT,\n  n int,\n  x,\n  check(n>0)\n);\nCREATE INDEX i ON t(a);')
})
