// Integration: the MySQL table designer against a real MySQL 8.4.
// Skips without one; CI sets REQUIRE_MYSQL so a missing server fails.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Connection } from 'mysql2/promise'
import { MY, adminConnection, connectMysql, mysqlAvailable } from './mysqlHelpers'
import type { DriverSession } from '@main/database/DatabaseDriver'
import { planMysqlDesign } from '@shared/design/mysqlDesign'
import {
  designFingerprint,
  emptyTable,
  newColumn,
  newConstraint,
  newIndex,
  type ApplyDesignRequest,
  type ApplyDesignResult,
  type DesignColumn,
  type TableDesign
} from '@shared/design/tableDesign'

const hasMysql = await mysqlAvailable()
const DB = MY.database
let session: DriverSession
let admin: Connection

const TABLES = ['des_new', 'des_child', 'des_moved', 'des_t', 'des_all', 'des_ref']
const RESET = `
  DROP VIEW IF EXISTS des_v;
  ${TABLES.map((t) => `DROP TABLE IF EXISTS ${t};`).join('\n')}
  CREATE TABLE des_ref (id INT PRIMARY KEY, code VARCHAR(10) NOT NULL UNIQUE);
  INSERT INTO des_ref VALUES (1, 'a'), (2, 'b');
  CREATE TABLE des_t (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, a INT, b INT, c INT, v VARCHAR(20), w VARCHAR(20), t TEXT, x INT,
    KEY ka (a), KEY kab (a, b), KEY kx ((x + 1)), CONSTRAINT des_ck CHECK (b > 0),
    CONSTRAINT des_fk FOREIGN KEY (a) REFERENCES des_ref (id)
  ) COMMENT 'before';
  INSERT INTO des_t (a, b, c, v, w) VALUES (1, 1, 7, 'a long value', 'w1'), (2, 2, 8, NULL, 'w2');
  CREATE VIEW des_v AS SELECT id FROM des_ref;
`

const ddl = async (table: string): Promise<string> => {
  const [rows] = await admin.query(`SHOW CREATE TABLE ${table}`)
  return (rows as Array<Record<string, string>>)[0]['Create Table']
}
const rows = async (sql: string): Promise<Array<Record<string, unknown>>> => (await admin.query(sql))[0] as Array<Record<string, unknown>>
const load = async (table: string): Promise<TableDesign> => (await session.tableDesign(DB, table))!.design

let applies = 0
const request = (original: TableDesign | null, draft: TableDesign, p: Partial<ApplyDesignRequest> = {}): ApplyDesignRequest => {
  const plan = planMysqlDesign(original, draft)
  expect(plan.errors).toEqual([])
  return {
    connectionId: 'c',
    applyId: `a${++applies}`,
    schema: DB,
    table: original?.originalName,
    fingerprint: original ? designFingerprint(original) : undefined,
    statements: plan.statements,
    after: plan.after,
    lockTimeoutMs: 5000,
    ...p
  }
}
const apply = (original: TableDesign | null, draft: TableDesign, p?: Partial<ApplyDesignRequest>): Promise<ApplyDesignResult> =>
  session.applyTableDesign(request(original, draft, p))
const failure = async (p: Promise<unknown>): Promise<{ message: string; code?: string; statementIndex?: number; detail?: string }> => {
  try {
    await p
  } catch (err) {
    return (err as { info: { message: string } }).info
  }
  throw new Error('expected this to fail')
}
const edit = (d: TableDesign, name: string, p: Partial<DesignColumn>): TableDesign => ({
  ...d,
  columns: d.columns.map((c) => (c.name === name ? { ...c, ...p } : c))
})
const key = (d: TableDesign, name: string): string => d.columns.find((c) => c.name === name)!.key

beforeAll(async () => {
  if (!hasMysql) return
  admin = await adminConnection()
  session = await connectMysql()
}, 60_000)

beforeEach(async () => {
  if (hasMysql) await admin.query(RESET)
})

afterAll(async () => {
  if (!hasMysql) return
  await session.dispose()
  await admin.end()
})

const run = hasMysql ? describe : describe.skip

run('MySQL table designer: loading', () => {
  it('loads a table, says what a view is, and null for nothing', async () => {
    const t = (await session.tableDesign(DB, 'des_t'))!
    expect(t).toMatchObject({ relkind: 'table', editable: true })
    expect(t.options).toContain('InnoDB')
    expect(t.design.comment).toBe('before')
    expect(t.design.columns.map((c) => c.name)).toEqual(['id', 'a', 'b', 'c', 'v', 'w', 't', 'x'])
    expect(t.design.constraints.map((c) => c.name)).toEqual(['PRIMARY', 'des_fk', 'des_ck'])
    expect(t.design.indexes.map((i) => i.name)).toEqual(['ka', 'kab', 'kx'])
    expect(await session.tableDesign(DB, 'des_v')).toMatchObject({ relkind: 'view', editable: false })
    expect(await session.tableDesign(DB, 'des_nothing')).toBeNull()
  })

  it('changes only what was edited, whatever attributes a column has', async () => {
    await admin.query(`
      CREATE TABLE des_all (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(40) CHARACTER SET latin1 COLLATE latin1_bin NOT NULL DEFAULT 'it''s \\\\ x' COMMENT 'the ''name''',
        n INT DEFAULT 5, f DECIMAL(10,2) DEFAULT -1.50,
        d DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        ts TIMESTAMP NULL ON UPDATE CURRENT_TIMESTAMP, tn TIMESTAMP NOT NULL DEFAULT '2020-01-02 03:04:05',
        u CHAR(36) DEFAULT (uuid()), t TEXT DEFAULT (_utf8mb4'a, \\'b'), b BIT(3) DEFAULT b'101', vb VARBINARY(4) DEFAULT 0x00FF,
        e ENUM('a','B,c)','it''s') DEFAULT 'a', emp VARCHAR(5) DEFAULT '', z INT(5) UNSIGNED ZEROFILL,
        g INT AS (n * 2) STORED NOT NULL COMMENT 'gen', gv VARCHAR(50) AS (CONCAT(name, '\\n')) VIRTUAL,
        inv INT INVISIBLE, pt POINT NOT NULL SRID 4326, j JSON, \`we\`\`ird, (x\` YEAR, bl BLOB,
        CHECK (n > 0 AND name <> 'q\\'x'), KEY pre (name(10) DESC, n), KEY ex ((n + 1)), FULLTEXT KEY ft (t), SPATIAL KEY sp (pt)
      ) COMMENT 'tbl'`)
    // the first ALTER of any kind makes MySQL rewrite a check's strings in the
    // column's character set: get that over with, it is not the designer's doing
    await admin.query('ALTER TABLE des_all MODIFY COLUMN n INT DEFAULT 5 FIRST, MODIFY COLUMN id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT FIRST')
    const before = await ddl('des_all')
    for (const name of (await load('des_all')).columns.map((c) => c.name)) {
      const original = await load('des_all')
      const start = await ddl('des_all')
      await apply(original, edit(original, name, { comment: 'changed\n\\ it' }))
      const line = (sql: string): string[] => sql.split('\n')
      const changed = line(await ddl('des_all')).filter((l, i) => l !== line(start)[i])
      expect(changed, name).toHaveLength(1)
      expect(changed[0], name).toContain("COMMENT 'changed\\n\\\\ it'")
      // back to how it was: nothing else may have been lost on the way
      const now = await load('des_all')
      await apply(now, edit(now, name, { comment: original.columns.find((c) => c.name === name)!.comment }))
      expect(await ddl('des_all'), name).toBe(start)
    }
    expect(await ddl('des_all')).toBe(before)
  }, 60_000)

  it('reads tables of a server with other quoting modes', async () => {
    await admin.query("CREATE TABLE des_all (a INT, `q\"x` VARCHAR(9) DEFAULT 'b\\\\', CHECK (`q\"x` <> 'a\\'b'))")
    const [{ m }] = await rows('SELECT @@GLOBAL.sql_mode AS m')
    await admin.query("SET GLOBAL sql_mode = 'ANSI_QUOTES,NO_BACKSLASH_ESCAPES'")
    try {
      const d = await load('des_all')
      expect(d.columns.map((c) => c.name)).toEqual(['a', 'q"x'])
      await apply(d, edit(d, 'q"x', { comment: 'c \\' }))
      expect((await load('des_all')).columns[1]).toMatchObject({ comment: 'c \\', defaultExpr: "'b\\\\'" })
    } finally {
      await admin.query(`SET GLOBAL sql_mode = '${String(m)}'`)
    }
  })
})

run('MySQL table designer: applying', () => {
  it('creates a table with keys, checks and indexes', async () => {
    const t: TableDesign = { ...emptyTable(DB), name: 'des_new', comment: "Tom's" }
    t.columns = [
      { ...newColumn('n1'), name: 'id', type: 'bigint unsigned', identity: 'd', nullable: false },
      { ...newColumn('n2'), name: 'ref', type: 'int', nullable: false },
      { ...newColumn('n3'), name: 'note', type: 'text' },
      { ...newColumn('n4'), name: 'at', type: 'datetime(6)', defaultExpr: 'CURRENT_TIMESTAMP(6)', comment: 'when' }
    ]
    t.constraints = [
      { ...newConstraint('n5', 'p'), columns: ['n1'] },
      { ...newConstraint('n6', 'c'), name: 'des_new_ck', check: 'ref > 0' },
      { ...newConstraint('n7', 'f'), columns: ['n2'], refSchema: DB, refTable: 'des_ref', refColumns: ['id'], onDelete: 'c' }
    ]
    t.indexes = [
      { ...newIndex('n8'), name: 'by_note', columns: ['n3', 'n2'], prefixes: { n3: 12 } },
      { ...newIndex('n9'), name: 'words', columns: ['n3'], method: 'fulltext' },
      { ...newIndex('n10'), name: 'one_at', columns: ['n4'], unique: true }
    ]
    expect(await apply(null, t)).toMatchObject({ inTransaction: false, afterDone: 0 })
    const now = await load('des_new')
    expect(now.comment).toBe("Tom's")
    expect(now.columns.map((c) => c.type)).toEqual(['bigint unsigned', 'int', 'text', 'datetime(6)'])
    expect(now.indexes.map((i) => i.definition)).toEqual(
      expect.arrayContaining(['UNIQUE (`at`)', '(`note`(12),`ref`)', 'FULLTEXT (`note`)'])
    )
    expect(now.constraints.find((c) => c.kind === 'f')).toMatchObject({ refTable: 'des_ref', onDelete: 'c' })
    // what it reads back is what it would write: no phantom changes
    expect(planMysqlDesign(now, structuredClone(now)).statements).toEqual([])
  })

  it('makes many changes in one statement and keeps the rows', async () => {
    const d = await load('des_t')
    // v and w swap names, one of them changing type too
    let n = edit(d, 'v', { name: 'w_tmp' })
    n = edit(n, 'w', { name: 'v', type: 'varchar(50)', comment: 'was w' })
    n = edit(n, 'w_tmp', { name: 'w' })
    n = edit(n, 'c', { name: 'c2', nullable: false })
    n = edit(n, 'x', { dropped: true })
    n = {
      ...n,
      name: 'des_moved',
      comment: 'after',
      columns: [...n.columns, { ...newColumn('n1'), name: 'extra', type: 'int', nullable: false, defaultExpr: '3' }],
      constraints: [
        ...n.constraints.map((c) => (c.name === 'des_ck' ? { ...c, dropped: true } : c)),
        { ...newConstraint('n2', 'c'), name: 'des_ck', check: 'c2 > 1' },
        { ...newConstraint('n3', 'f'), name: 'des_fk2', columns: [key(d, 'b')], refSchema: DB, refTable: 'des_ref', refColumns: ['id'] }
      ],
      indexes: [
        ...n.indexes.map((i) => (i.name === 'kab' ? { ...i, name: 'renamed' } : i)),
        { ...newIndex('n4'), name: 'kc', columns: [key(d, 'c'), 'n1'] }
      ]
    }
    const req = request(d, n)
    expect(req.statements).toHaveLength(1)
    await session.applyTableDesign(req)
    const now = await load('des_moved')
    expect(now.comment).toBe('after')
    expect(now.columns.map((c) => c.name)).toEqual(['id', 'a', 'b', 'c2', 'w', 'v', 't', 'extra'])
    expect(now.indexes.map((i) => i.name)).toEqual(['ka', 'renamed', 'kc', 'des_fk2']) // MySQL adds an index for the foreign key
    expect(await rows('SELECT id, c2, w, v, extra FROM des_moved ORDER BY id')).toEqual([
      { id: 1, c2: 7, w: 'a long value', v: 'w1', extra: 3 },
      { id: 2, c2: 8, w: null, v: 'w2', extra: 3 }
    ])
  })

  it('drops a column with its foreign key and shrinks a longer index, as announced', async () => {
    const d = await load('des_t')
    await apply(d, edit(d, 'a', { dropped: true }))
    const now = await load('des_t')
    expect(now.constraints.map((c) => c.name)).toEqual(['PRIMARY', 'des_ck'])
    expect(now.indexes.map((i) => [i.name, i.definition])).toEqual([['kab', '(`b`)'], ['kx', '(((`x` + 1)))']])
  })

  it('drops the only column of the primary key together with the key', async () => {
    const d = await load('des_t')
    await apply(d, edit(d, 'id', { dropped: true }))
    expect((await load('des_t')).constraints.some((c) => c.kind === 'p')).toBe(false)
  })

  it('leaves the table as it was when one part fails, even without strict mode', async () => {
    const before = await ddl('des_t')
    const [{ m }] = await rows('SELECT @@GLOBAL.sql_mode AS m')
    await admin.query("SET GLOBAL sql_mode = ''")
    try {
      const d = await load('des_t')
      // 'a long value' does not fit: MySQL would cut it silently in this mode
      const n = edit(edit(d, 'v', { type: 'varchar(3)' }), 'c', { comment: 'also changed' })
      const err = await failure(apply(d, n))
      expect(err.message).toContain("Data truncated for column 'v'")
      expect(err.statementIndex).toBe(0)
    } finally {
      await admin.query(`SET GLOBAL sql_mode = '${String(m)}'`)
    }
    expect(await ddl('des_t')).toBe(before)
    expect((await rows('SELECT v FROM des_t WHERE id = 1'))[0].v).toBe('a long value')
  })

  it('says what stays when a later statement fails', async () => {
    const d = await load('des_t')
    const f = { ...newConstraint('n1', 'f'), name: 'des_fk', columns: [key(d, 'a')], refSchema: DB, refTable: 'des_nothing', refColumns: ['id'] }
    const n = { ...d, comment: 'kept', constraints: [...d.constraints.map((c) => (c.kind === 'f' ? { ...c, dropped: true } : c)), f] }
    const err = await failure(apply(d, n))
    expect(err.code).toBe('ODG_DESIGN_PARTIAL')
    expect(err.message).toContain('The first statement was applied and cannot be undone; the rest was not.')
    expect(err.detail).toContain('ADD CONSTRAINT `des_fk`')
    const now = await load('des_t')
    expect(now.comment).toBe('kept')
    expect(now.constraints.some((c) => c.kind === 'f')).toBe(false)
  })

  it('refuses when someone else changed the table, even only a comment', async () => {
    const d = await load('des_t')
    await admin.query("INSERT INTO des_t (a, b) VALUES (1, 1); ALTER TABLE des_t MODIFY COLUMN c INT COMMENT 'theirs'")
    const err = await failure(apply(d, edit(d, 'c', { type: 'bigint' })))
    expect(err.code).toBe('ODG_DESIGN_STALE')
    expect(await ddl('des_t')).toContain("`c` int DEFAULT NULL COMMENT 'theirs'")
    // rows added meanwhile are not a change of the table
    const fresh = await load('des_t')
    await admin.query('INSERT INTO des_t (a, b) VALUES (1, 1)')
    await apply(fresh, edit(fresh, 'c', { type: 'bigint' }))
  })

  it('refuses inside an open transaction and does not commit it', async () => {
    const d = await load('des_t')
    await session.begin()
    try {
      await session.execute("INSERT INTO des_ref VALUES (3, 'c')")
      const err = await failure(apply(d, { ...d, comment: 'no' }))
      expect(err.message).toContain('commit or roll back first')
      expect((await rows('SELECT COUNT(*) AS n FROM des_ref'))[0].n).toBe('2')
      expect((await session.txnStatus()).state).toBe('open')
    } finally {
      await session.rollback()
    }
    expect((await rows('SELECT COUNT(*) AS n FROM des_ref'))[0].n).toBe('2')
  })

  it('gives up on a locked table after the chosen time', async () => {
    const d = await load('des_t')
    const other = await adminConnection()
    try {
      await other.query('START TRANSACTION; SELECT * FROM des_t')
      const startedAt = Date.now()
      const err = await failure(apply(d, { ...d, comment: 'no' }, { lockTimeoutMs: 1000 }))
      expect(err.message).toContain('The table is busy')
      expect(Date.now() - startedAt).toBeLessThan(5000)
    } finally {
      await other.query('ROLLBACK')
      await other.end()
    }
    expect((await load('des_t')).comment).toBe('before')
  })

  it('can be cancelled while it waits', async () => {
    const d = await load('des_t')
    const other = await adminConnection()
    try {
      await other.query('START TRANSACTION; SELECT * FROM des_t')
      const req = request(d, { ...d, comment: 'no' }, { lockTimeoutMs: 30_000 })
      const failed = failure(session.applyTableDesign(req))
      await new Promise((r) => setTimeout(r, 700))
      const startedAt = Date.now()
      await session.cancelTableDesign(req.applyId)
      expect((await failed).message).toBe('Cancelled. The table was not changed.')
      expect(Date.now() - startedAt).toBeLessThan(5000)
    } finally {
      await other.query('ROLLBACK')
      await other.end()
    }
    expect((await load('des_t')).comment).toBe('before')
  })

  it('refuses on a read-only connection', async () => {
    const ro = await connectMysql({ accessMode: 'read-only' })
    try {
      const d = (await ro.tableDesign(DB, 'des_t'))!.design
      expect((await failure(ro.applyTableDesign(request(d, { ...d, comment: 'no' })))).message).toContain('read-only')
    } finally {
      await ro.dispose()
    }
  })
})
