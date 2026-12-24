// Integration: MySQL file import and query plans against a real MySQL 8.4.
// Skips without one; CI sets REQUIRE_MYSQL so a missing server fails.

import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Connection } from 'mysql2/promise'
import { mysqlAvailable, adminConnection, connectMysql } from './mysqlHelpers'
import type { DriverSession } from '@main/database/DatabaseDriver'
import type { CopyFileInput } from '@main/database/postgresImport'
import { parsePlan } from '@shared/plan/plan'

const hasMysql = await mysqlAvailable()
let session: DriverSession
let admin: Connection
let dir: string

beforeAll(async () => {
  if (!hasMysql) return
  admin = await adminConnection()
  await admin.query(`
    DROP TABLE IF EXISTS imp_child;
    DROP TABLE IF EXISTS imp_parent;
    DROP TABLE IF EXISTS imp_types;
    CREATE TABLE imp_parent (id INT PRIMARY KEY, name VARCHAR(20) NOT NULL);
    CREATE TABLE imp_child (id INT PRIMARY KEY, parent_id INT NOT NULL,
      CONSTRAINT imp_child_parent FOREIGN KEY (parent_id) REFERENCES imp_parent (id));
    INSERT INTO imp_parent VALUES (1, 'one'), (2, 'two');
    INSERT INTO imp_child VALUES (10, 1);
  `)
  session = await connectMysql()
  dir = await mkdtemp(join(tmpdir(), 'odg-my-import-'))
}, 60_000)

afterAll(async () => {
  if (!hasMysql) return
  await session.dispose()
  await admin.end()
})

const csv = { delimiter: ',', header: true, emptyIsNull: true }
let n = 0
async function file(content: string, ext = 'csv'): Promise<{ filePath: string; totalBytes: number }> {
  const filePath = join(dir, `f${++n}.${ext}`)
  await writeFile(filePath, content)
  return { filePath, totalBytes: Buffer.byteLength(content) }
}

function input(
  f: { filePath: string; totalBytes: number },
  table: string,
  sourceColumns: string[],
  mapping: Array<string | null>,
  over: Partial<CopyFileInput> = {}
): CopyFileInput {
  return { ...f, format: 'csv', csv, schema: 'odg_test', table, sourceColumns, mapping, ...over }
}

async function count(table: string): Promise<number> {
  const [rows] = await admin.query(`SELECT COUNT(*) AS c FROM ${table}`)
  return Number((rows as { c: string }[])[0].c)
}

async function resetTypes(): Promise<void> {
  await admin.query(`
    DROP TABLE IF EXISTS imp_types;
    CREATE TABLE imp_types (
      id INT AUTO_INCREMENT PRIMARY KEY, n INT, amount DECIMAL(12,2), at DATETIME, doc JSON, flag BOOLEAN,
      bits BIT(1), bin VARBINARY(8), note VARCHAR(100) NOT NULL DEFAULT 'none',
      created TIMESTAMP DEFAULT CURRENT_TIMESTAMP, twice INT AS (n * 2));`)
}

const run = hasMysql ? describe : describe.skip

run('MySQL import', () => {
  it('imports 100k typed rows with NULLs, defaults and skipped columns; AUTO_INCREMENT moves on', async () => {
    await resetTypes()
    const lines = ['id,n,amount,at,doc,flag,bits,bin,ignored']
    for (let i = 1; i <= 100_000; i++) {
      const doc = i % 3 === 0 ? '' : `"{""k"": ${i}, ""s"": ""a,b'?""}"`
      lines.push(`${i},${i % 7 === 0 ? '' : i},${(i / 4).toFixed(2)},2024-01-01 10:00:00,${doc},${i % 2 === 0},${i % 2},0x00ff,x`)
    }
    const f = await file(lines.join('\n') + '\n')
    const progress: number[] = []
    const res = await session.importFile(
      'mi-1',
      input(f, 'imp_types', ['id', 'n', 'amount', 'at', 'doc', 'flag', 'bits', 'bin', 'ignored'], ['id', 'n', 'amount', 'at', 'doc', 'flag', 'bits', 'bin', null]),
      'append',
      (rows) => progress.push(rows)
    )
    expect(res).toMatchObject({ rows: 100_000, sequencesAdjusted: [], inTransaction: false })
    expect(progress.at(-1)).toBe(100_000)
    const [rows] = await admin.query(
      `SELECT id, n, amount, at, CAST(doc AS CHAR) AS doc, flag, bits + 0 AS bits, HEX(bin) AS bin, note, created IS NOT NULL AS hasCreated, twice
         FROM imp_types WHERE id IN (1, 2, 3, 7) ORDER BY id`
    )
    expect(rows).toEqual([
      { id: 1, n: 1, amount: '0.25', at: '2024-01-01 10:00:00', doc: `{"k": 1, "s": "a,b'?"}`, flag: 0, bits: '1', bin: '00FF', note: 'none', hasCreated: '1', twice: 2 },
      { id: 2, n: 2, amount: '0.50', at: '2024-01-01 10:00:00', doc: `{"k": 2, "s": "a,b'?"}`, flag: 1, bits: '0', bin: '00FF', note: 'none', hasCreated: '1', twice: 4 },
      { id: 3, n: 3, amount: '0.75', at: '2024-01-01 10:00:00', doc: null, flag: 0, bits: '1', bin: '00FF', note: 'none', hasCreated: '1', twice: 6 },
      { id: 7, n: null, amount: '1.75', at: '2024-01-01 10:00:00', doc: `{"k": 7, "s": "a,b'?"}`, flag: 0, bits: '1', bin: '00FF', note: 'none', hasCreated: '1', twice: null }
    ])
    // InnoDB moved AUTO_INCREMENT past the imported ids by itself
    await admin.query(`INSERT INTO imp_types (note) VALUES ('next')`)
    const [next] = await admin.query(`SELECT id FROM imp_types WHERE note = 'next'`)
    expect((next as { id: number }[])[0].id).toBe(100_001)
  }, 120_000)

  it('names the file line of a bad value', async () => {
    await resetTypes()
    const f = await file('n,amount\n1,1.5\n2,abc\n3,2\n')
    const err = await session
      .importFile('mi-2', input(f, 'imp_types', ['n', 'amount'], ['n', 'amount']), 'append', () => undefined)
      .catch((e) => e.info ?? e)
    expect(err.message).toMatch(/^Line 3: ERROR 1366 \(HY000\): Incorrect decimal value: 'abc' for column 'amount'$/)
    expect(await count('imp_types')).toBe(0)
  })

  it('rejects bad values even when the session is not in strict mode, and restores the mode', async () => {
    await resetTypes()
    await session.begin()
    try {
      // the transaction keeps one connection, so the mode sticks to it
      await session.execute("SET SESSION sql_mode = ''")
      const f = await file('n,amount\n1,abc\n')
      const err = await session
        .importFile('mi-strict', input(f, 'imp_types', ['n', 'amount'], ['n', 'amount']), 'append', () => undefined)
        .catch((e) => e.info ?? e)
      expect(err.message).toMatch(/^Line 2: ERROR 1366 /)
      const mode = await session.execute('SELECT @@SESSION.sql_mode AS m')
      expect(mode.page?.rows[0].m).toBe('')
    } finally {
      await session.rollback()
    }
    expect(await count('imp_types')).toBe(0)
  })

  it('names the line of an error MySQL gives no row for (NULL into NOT NULL)', async () => {
    await resetTypes()
    const rows = ['n,note', ...Array.from({ length: 2500 }, (_, i) => `${i},${i === 1700 ? '' : 'ok'}`)]
    const f = await file(rows.join('\n'))
    const err = await session
      .importFile('mi-3', input(f, 'imp_types', ['n', 'note'], ['n', 'note']), 'append', () => undefined)
      .catch((e) => e.info ?? e)
    // header is line 1, row i is line i + 2
    expect(err.message).toMatch(/^Line 1702: ERROR 1048 \(23000\): Column 'note' cannot be null$/)
    expect(await count('imp_types')).toBe(0)
  })

  it('names the line of a foreign-key error and adds nothing', async () => {
    const f = await file('id,parent_id\n20,1\n21,9\n')
    const err = await session
      .importFile('mi-4', input(f, 'imp_child', ['id', 'parent_id'], ['id', 'parent_id']), 'append', () => undefined)
      .catch((e) => e.info ?? e)
    expect(err.message).toMatch(/^Line 3: ERROR 1452 \(23000\): Cannot add or update a child row/)
    expect(await count('imp_child')).toBe(1)
  })

  it('reports a ragged line before anything is written', async () => {
    await resetTypes()
    const f = await file('n,note\n1,a\n2\n')
    const err = await session
      .importFile('mi-5', input(f, 'imp_types', ['n', 'note'], ['n', 'note']), 'append', () => undefined)
      .catch((e) => e.info ?? e)
    expect(err).toMatchObject({ code: 'ODG_IMPORT_PARSE' })
    expect(err.message).toMatch(/^Line 3 has 1 value/)
  })

  it('imports JSON and JSON lines; a missing key takes the column default, null is NULL', async () => {
    await resetTypes()
    const arr = await file(JSON.stringify([{ n: 1, note: "it's ?" }, { n: 2, doc: { a: [1, 2] } }]), 'json')
    const a = await session.importFile('mi-6', input(arr, 'imp_types', ['n', 'note', 'doc'], ['n', 'note', 'doc'], { format: 'json' }), 'append', () => undefined)
    expect(a.rows).toBe(2)
    const jl = await file('{"n": 3, "flag": true}\n{"n": 4, "flag": false}\n', 'jsonl')
    const b = await session.importFile('mi-7', input(jl, 'imp_types', ['n', 'flag'], ['n', 'flag'], { format: 'jsonl' }), 'append', () => undefined)
    expect(b.rows).toBe(2)
    const [rows] = await admin.query('SELECT n, note, CAST(doc AS CHAR) AS doc, flag FROM imp_types ORDER BY n')
    expect(rows).toEqual([
      { n: 1, note: "it's ?", doc: null, flag: null },
      { n: 2, note: 'none', doc: '{"a": [1, 2]}', flag: null },
      { n: 3, note: 'none', doc: null, flag: 1 },
      { n: 4, note: 'none', doc: null, flag: 0 }
    ])
  })

  it('replaces the rows of a table other tables reference, all or nothing', async () => {
    const bad = await file('id,name\n1,uno\n3,\n')
    await expect(
      session.importFile('mi-8', input(bad, 'imp_parent', ['id', 'name'], ['id', 'name'], { csv: { ...csv, emptyIsNull: true } }), 'replace', () => undefined)
    ).rejects.toBeTruthy()
    expect(await count('imp_parent')).toBe(2)

    // the child row points at parent 1: deleting it is refused, nothing changes
    const good = await file('id,name\n2,dos\n3,tres\n')
    const err = await session
      .importFile('mi-9', input(good, 'imp_parent', ['id', 'name'], ['id', 'name']), 'replace', () => undefined)
      .catch((e) => e.info ?? e)
    expect(err.message).toMatch(/ERROR 1451/)
    expect(await count('imp_parent')).toBe(2)

    // with the child row gone, the same file replaces both rows
    await admin.query('DELETE FROM imp_child')
    const res = await session.importFile('mi-10', input(good, 'imp_parent', ['id', 'name'], ['id', 'name']), 'replace', () => undefined)
    expect(res).toMatchObject({ rows: 2, deletedRows: 2 })
    const [rows] = await admin.query('SELECT id, name FROM imp_parent ORDER BY id')
    expect(rows).toEqual([
      { id: 2, name: 'dos' },
      { id: 3, name: 'tres' }
    ])
  })

  it('cancels mid-file and adds nothing, inside the user transaction too', async () => {
    await resetTypes()
    const lines = ['n,note']
    for (let i = 0; i < 400_000; i++) lines.push(`${i},row ${i} with some padding text to make the file bigger`)
    const big = await file(lines.join('\n'))
    await session.begin()
    try {
      await session.execute(`INSERT INTO imp_types (note) VALUES ('before')`)
      let cancelled = false
      const p = session.importFile('mi-c1', input(big, 'imp_types', ['n', 'note'], ['n', 'note']), 'append', (rows) => {
        if (!cancelled && rows > 0) {
          cancelled = true
          void session.cancelImport('mi-c1')
        }
      })
      await expect(p).rejects.toMatchObject({ info: { code: 'ODG_IMPORT_CANCELLED' } })
      expect((await session.txnStatus()).state).toBe('open')
      await session.commit()
    } catch (e) {
      await session.rollback().catch(() => undefined)
      throw e
    }
    const [rows] = await admin.query('SELECT note FROM imp_types')
    expect(rows).toEqual([{ note: 'before' }])
  }, 60_000)

  it('refuses on a read-only connection', async () => {
    const ro = await connectMysql({ accessMode: 'read-only' })
    try {
      const f = await file('n\n1\n')
      await expect(ro.importFile('mi-ro', input(f, 'imp_types', ['n'], ['n']), 'append', () => undefined)).rejects.toMatchObject({
        info: { sqlState: '25006' }
      })
    } finally {
      await ro.dispose()
    }
  })

  it('refuses generated columns and unknown tables', async () => {
    const f = await file('twice\n1\n')
    await expect(session.importFile('mi-g', input(f, 'imp_types', ['twice'], ['twice']), 'append', () => undefined)).rejects.toMatchObject({
      info: { message: expect.stringMatching(/generated/) }
    })
    await expect(session.importFile('mi-u', input(f, 'imp_nope', ['twice'], ['x']), 'append', () => undefined)).rejects.toMatchObject({
      info: { message: expect.stringMatching(/not found/) }
    })
  })
})

run('MySQL query plans', () => {
  it('explains a SELECT as a tree the plan view reads', async () => {
    const res = await session.explain("SELECT * FROM imp_parent p JOIN imp_child c ON c.parent_id = p.id WHERE p.name = 'one'", false)
    expect(res.analyzed).toBe(false)
    expect(res.rows[0]).toMatch(/^-> /)
    const doc = parsePlan(res.rows.join('\n'))
    expect(doc.analyzed).toBe(false)
    expect(doc.nodeCount).toBeGreaterThanOrEqual(2)
  })

  it('runs EXPLAIN ANALYZE with actual times', async () => {
    const res = await session.explain('SELECT COUNT(*) FROM imp_types WHERE note = ?x', true).catch((e) => e.info ?? e)
    // a ? stays text: the statement is sent as written
    expect(res.message).toMatch(/^ERROR 1064/)
    const ok = await session.explain("SELECT COUNT(*) FROM imp_types WHERE note LIKE 'row 1%'", true)
    expect(ok.analyzed).toBe(true)
    const doc = parsePlan(ok.rows.join('\n'))
    expect(doc.analyzed).toBe(true)
    expect(doc.executionMs).toBeGreaterThanOrEqual(0)
  })

  it('shows a single-table UPDATE from the classic EXPLAIN, and changes nothing', async () => {
    const res = await session.explain("UPDATE imp_parent SET name = 'x' WHERE id = 2", true)
    expect(res.analyzed).toBe(false)
    expect(res.rows[0]).toBe('-> Update imp_parent')
    expect(res.rows[1]).toMatch(/^\s+-> .* on imp_parent using PRIMARY/)
    const [rows] = await admin.query('SELECT name FROM imp_parent WHERE id = 2')
    expect((rows as { name: string }[])[0].name).not.toBe('x')
  })

  it('rolls back what EXPLAIN ANALYZE of a multi-table UPDATE changed', async () => {
    const [before] = await admin.query('SELECT name FROM imp_parent ORDER BY id')
    expect((before as unknown[]).length).toBeGreaterThan(0)
    // a self-join reaches every row: run as written, it would change them all
    const res = await session.explain("UPDATE imp_parent p JOIN imp_parent q ON q.id = p.id SET p.name = 'changed'", true)
    expect(res.analyzed).toBe(true)
    expect(res.rows.join('\n')).toMatch(/actual time=/)
    const [after] = await admin.query('SELECT name FROM imp_parent ORDER BY id')
    expect(after).toEqual(before)
  })

  it('reports errors with the statement line', async () => {
    const err = await session.explain('SELECT *\nFROM nope_table', false).catch((e) => e.info ?? e)
    expect(err.message).toMatch(/^ERROR 1146 \(42S02\): Table 'odg_test.nope_table' doesn't exist$/)
  })
})

describe.skipIf(!hasMysql)('exported files', () => {
  it('come back as they were, from a transaction too', async () => {
    const cols = ['id', 't', 'b', 'bi', 'j', 'n', 'big', 'd', 'at', 'flag', 'e']
    await admin.query(String.raw`DROP TABLE IF EXISTS exp_src; DROP TABLE IF EXISTS exp_dst;
      CREATE TABLE exp_src (id INT PRIMARY KEY, t TEXT, b VARBINARY(20), bi BIT(12), j JSON, n DECIMAL(30,10), big BIGINT UNSIGNED, d DOUBLE, at DATETIME(6), flag BOOLEAN, e ENUM('x','y'));
      CREATE TABLE exp_dst LIKE exp_src;
      INSERT INTO exp_src VALUES
        (1, 'a,"b"\n\tc\r\nd\re', X'00FF22', b'101', '"s"', 12345678901234567890.1, 18446744073709551615, 0.1, '2024-01-01 00:00:00.123456', 1, 'x'),
        (2, '', '', 0, '{"a": "x\\"y", "k": [1, null]}', 0, 0, -1.5e300, '1999-12-31', 0, 'y'),
        (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
        (4, 'NULL', 'NULL', 1, '[]', 1, 1, 1, '1999-12-31', 1, 'x'),
        (5, '"q\\N', X'0A', 1, 'true', 1, 1, 1, '1999-12-31', 1, 'x'),
        (6, '0x41', X'41', 1, '7', 1, 1, 1, '1999-12-31', 1, 'x')`)
    const sum = `CONCAT_WS('|', id, IFNULL(HEX(t),'-'), IFNULL(HEX(b),'-'), IFNULL(bi+0,'-'), IFNULL(CAST(j AS CHAR),'-'), IFNULL(n,'-'), IFNULL(big,'-'), IFNULL(d,'-'), IFNULL(at,'-'), IFNULL(flag,'-'), IFNULL(e,'-'))`
    const dump = async (t: string): Promise<unknown> => (await admin.query(`SELECT ${sum} AS x FROM ${t} ORDER BY id`))[0]
    const was = await dump('exp_src')
    for (const [format, delimiter, txn] of [['csv', ',', false], ['tsv', '\t', false], ['csv', ',', true]] as const) {
      if (txn) await session.begin()
      await session.execute('SELECT * FROM exp_src ORDER BY id', { sessionKey: 'rt' })
      const filePath = join(dir, 'rt.' + format)
      await session.exportResult({ connectionId: 'x', sessionId: 'rt', format, filePath })
      if (txn) await session.rollback()
      const res = await session.importFile('rt', input({ filePath, totalBytes: 1 }, 'exp_dst', cols, cols, { csv: { ...csv, delimiter } }), 'replace', () => undefined)
      expect(res.rows).toBe(6)
      expect([format, txn, await dump('exp_dst')]).toEqual([format, txn, was])
    }
    // JSON null and digits past 2^53 inside JSON: as the server's text
    await session.execute(`SELECT CAST('null' AS JSON) AS j, CAST('{"n": 9007199254740993}' AS JSON) AS k`, { sessionKey: 'rt' })
    const f = join(dir, 'j.tsv')
    await session.exportResult({ connectionId: 'x', sessionId: 'rt', format: 'tsv', filePath: f })
    expect(await readFile(f, 'utf8')).toBe('j\tk\nnull\t"{""n"": 9007199254740993}"\n')
    await admin.query('DROP TABLE exp_src; DROP TABLE exp_dst')
  })
})
