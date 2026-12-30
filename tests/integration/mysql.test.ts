// Integration: the MySQL driver against a real MySQL 8.4.
// Skips without one; CI sets REQUIRE_MYSQL so a missing server fails.

import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Connection } from 'mysql2/promise'
import { mysqlAvailable, adminConnection, connectMysql } from './mysqlHelpers'
import type { DriverSession } from '@main/database/DatabaseDriver'
import { isLoopbackHost, toMysqlError } from '@main/database/MysqlDriver'
import type { BrowseOptions } from '@shared/models/explorer'
import type { ExecuteResult } from '@shared/models/result'
import type { PageBounds } from '@shared/sql/keyset'

const hasMysql = await mysqlAvailable()
let session: DriverSession
let admin: Connection

beforeAll(async () => {
  if (!hasMysql) return
  admin = await adminConnection()
  await admin.query('SET SESSION cte_max_recursion_depth = 100000')
  await admin.query(`
    DROP VIEW IF EXISTS my_v;
    DROP TABLE IF EXISTS my_child;
    DROP TABLE IF EXISTS my_items;
    DROP TABLE IF EXISTS my_pairs;
    DROP TABLE IF EXISTS my_nokey;
    DROP TABLE IF EXISTS my_ddl;
    DROP PROCEDURE IF EXISTS my_two;
    DROP FUNCTION IF EXISTS my_f;
    DROP FUNCTION IF EXISTS my_write;
    DROP TABLE IF EXISTS \`my_q?\`;
    DROP TABLE IF EXISTS my_dl;
    CREATE TABLE my_items (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      grp INT NULL,
      label VARCHAR(40) NOT NULL DEFAULT '',
      data JSON NULL,
      bin VARBINARY(4) NULL,
      flag BIT(1) NULL,
      amount DECIMAL(20,4) NULL,
      INDEX by_grp (grp)
    ) COMMENT 'items for tests';
    CREATE TABLE my_child (id INT PRIMARY KEY, item_id BIGINT UNSIGNED NOT NULL,
      CONSTRAINT my_child_item FOREIGN KEY (item_id) REFERENCES my_items (id) ON DELETE CASCADE);
    CREATE TABLE my_pairs (a INT NOT NULL, b VARCHAR(10) NOT NULL, note TEXT, PRIMARY KEY (a, b));
    CREATE TABLE my_nokey (n INT, label TEXT);
    CREATE TABLE my_dl (id INT PRIMARY KEY, v INT NOT NULL DEFAULT 0);
    INSERT INTO my_dl (id) WITH RECURSIVE s (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 50) SELECT i FROM s;
    CREATE VIEW my_v AS SELECT id, label FROM my_items;
    CREATE PROCEDURE my_two() BEGIN SELECT 1 AS a; SELECT 2 AS b, 3 AS c; END;
    CREATE FUNCTION my_f(x INT) RETURNS INT DETERMINISTIC RETURN x + 1;
    CREATE FUNCTION my_write() RETURNS INT DETERMINISTIC MODIFIES SQL DATA
      BEGIN INSERT INTO my_nokey VALUES (-1, 'from a function'); RETURN 1; END;
    CREATE TABLE \`my_q?\` (\`id?\` INT PRIMARY KEY, \`v?\` VARCHAR(10));
    INSERT INTO \`my_q?\` VALUES (1, 'a'), (2, 'b');
    CREATE TRIGGER my_items_bi BEFORE INSERT ON my_items FOR EACH ROW SET NEW.label = TRIM(NEW.label);
    INSERT INTO my_items (id, grp, label, data, bin, flag, amount)
      WITH RECURSIVE s(g) AS (SELECT 1 UNION ALL SELECT g + 1 FROM s WHERE g < 1050)
      SELECT g, IF(g % 7 = 0, NULL, g % 13), CONCAT('L', g % 50), JSON_OBJECT('n', g), X'00FF', b'1', g / 3
        FROM s;
    INSERT INTO my_child VALUES (1, 1), (2, 2);
    INSERT INTO my_pairs WITH RECURSIVE s(g) AS (SELECT 0 UNION ALL SELECT g + 1 FROM s WHERE g < 249)
      SELECT g % 10, CONCAT('k', LPAD(g DIV 10, 2, '0')), NULL FROM s;
    INSERT INTO my_nokey WITH RECURSIVE s(g) AS (SELECT 1 UNION ALL SELECT g + 1 FROM s WHERE g < 120)
      SELECT g, 'n' FROM s;
  `)
  session = await connectMysql()
}, 60_000)

afterAll(async () => {
  if (!hasMysql) return
  await session.dispose()
  await admin.end()
})

const run = hasMysql ? describe : describe.skip

run('MySQL connection and explorer', () => {
  it('logs in without TLS when the server has not cached the password', async () => {
    // as after a server restart; a cached password would hide the problem
    await admin.query('FLUSH PRIVILEGES')
    const fresh = await connectMysql()
    await fresh.dispose()
  })

  it('accepts a login key without TLS from this machine only', () => {
    for (const h of ['localhost', '127.0.0.1', '127.0.1.1', '::1', '[::1]']) expect(isLoopbackHost(h)).toBe(true)
    for (const h of ['db.example.com', '10.0.0.5', '127.0.0.1.example.com', 'localhost.example.com']) expect(isLoopbackHost(h)).toBe(false)
    const info = toMysqlError(Object.assign(new Error('Server requested authentication'), { code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED' }))
    expect(info.message).toContain('Set SSL mode to "require"')
  })

  it('reports the server version', async () => {
    const p = await session.probe()
    expect(p.ok).toBe(true)
    expect(p.serverVersion).toMatch(/^MySQL 8\.4/)
  })

  it('lists databases, without the system ones', async () => {
    const roots = await session.explore({ kind: 'roots' })
    expect(roots.map((n) => n.key)).toEqual(['schemas'])
    const dbs = (await session.explore({ kind: 'schemas' }, true)).map((n) => n.name)
    expect(dbs).toContain('odg_test')
    expect(dbs).not.toContain('mysql')
    expect(dbs).not.toContain('performance_schema')
  })

  it('lists tables, views, routines and table details', async () => {
    const tables = await session.explore({ kind: 'schema-tables', schema: 'odg_test' }, true)
    const items = tables.find((t) => t.name === 'my_items')
    expect(items?.comment).toBe('items for tests')
    expect(tables.some((t) => t.name === 'my_v')).toBe(false)
    const views = await session.explore({ kind: 'schema-views', schema: 'odg_test' }, true)
    expect(views.map((v) => v.name)).toContain('my_v')
    const procs = await session.explore({ kind: 'schema-procedures', schema: 'odg_test' }, true)
    expect(procs.map((p) => p.name)).toContain('my_two')
    const fns = await session.explore({ kind: 'schema-functions', schema: 'odg_test' }, true)
    expect(fns.find((f) => f.name === 'my_f')?.comment).toBe('returns int')

    const cols = await session.explore({ kind: 'table-columns', schema: 'odg_test', table: 'my_items' }, true)
    expect(cols[0]).toMatchObject({ name: 'id', meta: { dataType: 'bigint unsigned', isPk: true, nullable: false } })
    const idx = await session.explore({ kind: 'table-indexes', schema: 'odg_test', table: 'my_items' }, true)
    expect(idx.map((i) => i.comment)).toEqual(['PRIMARY KEY (`id`)', 'INDEX `by_grp` (`grp`)'])
    const fks = await session.explore({ kind: 'table-fks', schema: 'odg_test', table: 'my_child' }, true)
    expect(fks[0].comment).toBe('FOREIGN KEY (`item_id`) REFERENCES `my_items` (`id`) ON DELETE CASCADE')
    const trg = await session.explore({ kind: 'table-triggers', schema: 'odg_test', table: 'my_items' }, true)
    expect(trg[0].comment).toMatch(/^BEFORE INSERT ON `my_items` FOR EACH ROW SET NEW.label = TRIM\(NEW.label\)/)
  })

  it('shows the structure with the server DDL, and finds tables', async () => {
    const s = await session.tableStructure('odg_test', 'my_items')
    expect(s.kind).toBe('table')
    expect(s.ddl).toMatch(/^CREATE TABLE `my_items`/)
    expect(s.columns.find((c) => c.name === 'id')?.identity).toBe('d')
    const v = await session.tableStructure('odg_test', 'my_v')
    expect(v.kind).toBe('view')
    const found = await session.searchTables('MY_IT')
    expect(found).toContainEqual(expect.objectContaining({ schema: 'odg_test', name: 'my_items', kind: 'table' }))
  })
})

run('MySQL queries', () => {
  it('streams a result page by page, forward and back', async () => {
    const res = await session.execute('SELECT id FROM my_items ORDER BY id', { pageSize: 100, sessionKey: 'q1' })
    expect(res.kind).toBe('SELECT')
    expect(res.page?.rows.map((r) => Number(r.id)).slice(0, 3)).toEqual([1, 2, 3])
    expect(res.page?.hasMore).toBe(true)
    const next = await session.fetchPage('q1', 100)
    expect(Number(next.rows[0].id)).toBe(101)
    const p5 = await session.fetchPage('q1', 100, 5)
    expect(p5.rows.map((r) => Number(r.id))).toEqual(Array.from({ length: 100 }, (_, i) => 401 + i))
    // behind the stream: read again from the start
    const p2 = await session.fetchPage('q1', 100, 2)
    expect(Number(p2.rows[0].id)).toBe(101)
    expect(await session.totalRows('q1')).toBe(1050)
    const last = await session.fetchPage('q1', 100, 11)
    expect(last.rows.length).toBe(50)
    expect(last.hasMore).toBe(false)
    await session.closeSession('q1')
  })

  it('gives values the grid can show', async () => {
    const res = await session.execute('SELECT id, data, bin, flag, amount FROM my_items WHERE id = 3')
    expect(res.page?.rows[0]).toMatchObject({ id: '3', data: { n: 3 }, bin: '0x00ff', flag: '1', amount: '1.0000' })
    expect(res.columns?.map((c) => c.dataType)).toEqual(['BIGINT UNSIGNED', 'JSON', 'VARBINARY', 'BIT', 'DECIMAL'])
  })

  it('reports errors with the MySQL code and where they are', async () => {
    const sql = 'SELECT id\nFROM my_items WHER id = 1'
    const err = await session.execute(sql).catch((e) => e.info ?? e)
    expect(err.code).toBe('1064')
    expect(err.message).toMatch(/^ERROR 1064 \(42000\): You have an error in your SQL syntax; .* at line 2$/)
    expect(err.sqlState).toBe('42000')
    expect(err.position).toBe(sql.indexOf('id = 1') + 1)
  })

  it('stops a running query', async () => {
    const started = Date.now()
    const p = session
      .execute('SELECT COUNT(*) FROM my_items a, my_items b, my_items c WHERE a.grp + b.grp + c.grp > 0', { sessionKey: 'long' })
      .catch((e) => e.info ?? e)
    await new Promise((r) => setTimeout(r, 400))
    const c = await session.cancel('long')
    expect(c.canceled).toBe(true)
    const err = await p
    expect(err.message).toBe('Query cancelled.')
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('shows the last result set of a procedure', async () => {
    const res = await session.execute('CALL my_two()')
    // literals in a procedure are BIGINT: strings, like every BIGINT
    expect(res.page?.rows[0]).toMatchObject({ b: '2', c: '3' })
    expect(res.warning).toMatch(/2 result sets/)
  })

  it('keeps the database chosen with USE for later statements', async () => {
    await session.execute('USE mysql')
    for (let i = 0; i < 6; i++) {
      const r = await session.execute('SELECT DATABASE() AS db')
      expect(r.page?.rows[0].db).toBe('mysql')
    }
    await session.execute('USE odg_test')
    const r = await session.execute('SELECT COUNT(*) AS n FROM my_pairs')
    expect(Number(r.page?.rows[0].n)).toBe(250)
  })

  it('says a stopped query was stopped, even one MySQL ends normally (SLEEP)', async () => {
    const p = session.execute('SELECT SLEEP(5) AS s', { sessionKey: 'sleep' }).catch((e) => e.info ?? e)
    await new Promise((r) => setTimeout(r, 300))
    await session.cancel('sleep')
    expect((await p).message).toBe('Query cancelled.')
  })

  it('says DO SLEEP was stopped, and an interrupted UPDATE changed nothing', async () => {
    const p = session.execute('DO SLEEP(5)', { sessionKey: 'do-sleep' }).catch((e) => e.info ?? e)
    await new Promise((r) => setTimeout(r, 300))
    await session.cancel('do-sleep')
    expect((await p).message).toBe('Query cancelled.')

    // an UPDATE that sleeps
    await admin.query("INSERT INTO my_nokey VALUES (9200, 'before')")
    const u = session.execute("UPDATE my_nokey SET label = 'after' WHERE n = 9200 AND SLEEP(2) = 0", { sessionKey: 'upd' })
    await new Promise((r) => setTimeout(r, 300))
    await session.cancel('upd')
    const res = await u.catch((e) => e.info ?? e)
    const [rows] = await admin.query('SELECT label FROM my_nokey WHERE n = 9200')
    // MySQL interrupts the UPDATE itself (1317), so nothing changed
    expect(res.message).toBe('Query cancelled.')
    expect((rows as { label: string }[])[0].label).toBe('before')
    await admin.query('DELETE FROM my_nokey WHERE n = 9200')
  })

  it('reuses pooled connections between queries', async () => {
    const ids = new Set<string>()
    for (let i = 0; i < 4; i++) {
      const r = await session.execute('SELECT CONNECTION_ID() AS id')
      ids.add(String(r.page?.rows[0].id))
    }
    expect(ids.size).toBe(1)
  })

  it('refuses SET autocommit, which would not last on a pooled connection', async () => {
    const err = await session.execute('SET autocommit = 0').catch((e) => e.info ?? e)
    expect(err.message).toMatch(/Begin Txn/)
  })

  it('reports DML row counts', async () => {
    const r = await session.execute("UPDATE my_nokey SET label = 'n' WHERE n <= 3")
    expect(r.kind).toBe('DML')
    expect(r.rowsAffected).toBe(3)
  })
})

run('MySQL transactions', () => {
  it('keeps changes inside the transaction until commit or rollback', async () => {
    await session.begin()
    expect((await session.txnStatus()).state).toBe('open')
    await session.execute("INSERT INTO my_nokey VALUES (9001, 'txn')")
    const [outside] = await admin.query("SELECT COUNT(*) AS n FROM my_nokey WHERE n = 9001")
    expect(Number((outside as { n: string }[])[0].n)).toBe(0)
    const inside = await session.execute('SELECT COUNT(*) AS n FROM my_nokey WHERE n = 9001')
    expect(Number(inside.page?.rows[0].n)).toBe(1)
    await session.rollback()
    const after = await session.execute('SELECT COUNT(*) AS n FROM my_nokey WHERE n = 9001')
    expect(Number(after.page?.rows[0].n)).toBe(0)
  })

  it('pages a result read inside the transaction', async () => {
    await session.execute('BEGIN')
    const res = await session.execute('SELECT id FROM my_items ORDER BY id', { pageSize: 100, sessionKey: 'tq' })
    expect(res.page?.totalRows).toBe(1050)
    const p3 = await session.fetchPage('tq', 100, 3)
    expect(Number(p3.rows[0].id)).toBe(201)
    const done = await session.execute('ROLLBACK')
    expect(done.message).toBe('ROLLBACK complete')
    expect((await session.txnStatus()).state).toBe('none')
  })

  it('notices that a failed DDL committed the transaction too', async () => {
    await session.begin()
    await session.execute("INSERT INTO my_nokey VALUES (9003, 'kept')")
    const err = await session.execute('CREATE TABLE my_items (x INT)').catch((e) => e.info ?? e)
    expect(err.message).toMatch(/^ERROR 1050 \(42S01\)/)
    expect(err.message).toMatch(/committed the open transaction/)
    expect((await session.txnStatus()).state).toBe('none')
    const [rows] = await admin.query('SELECT COUNT(*) AS n FROM my_nokey WHERE n = 9003')
    expect(Number((rows as { n: string }[])[0].n)).toBe(1)
    await admin.query('DELETE FROM my_nokey WHERE n = 9003')
  })

  it('says a deadlock rolled the whole transaction back', async () => {
    await session.begin()
    await session.execute('UPDATE my_dl SET v = v + 1 WHERE id = 1')
    // the other transaction changes more rows, so InnoDB picks this one as the victim
    await admin.query('START TRANSACTION')
    await admin.query('UPDATE my_dl SET v = v + 1 WHERE id >= 2')
    const mine = session.execute('UPDATE my_dl SET v = v + 1 WHERE id = 2').catch((e) => e.info ?? e)
    await new Promise((r) => setTimeout(r, 300))
    await admin.query('UPDATE my_dl SET v = v + 1 WHERE id = 1')
    await admin.query('ROLLBACK')
    const err = await mine
    expect(err.message).toMatch(/^ERROR 1213 \(40001\)/)
    expect(err.message).toMatch(/rolled back the whole transaction/)
    expect(err.message).not.toMatch(/committed/)
    expect((await session.txnStatus()).state).toBe('none')
    const [rows] = await admin.query('SELECT SUM(v) AS v FROM my_dl')
    expect(Number((rows as { v: string }[])[0].v)).toBe(0)
  })

  it('keeps the transaction open after an ordinary error', async () => {
    await session.begin()
    await session.execute('SELECT nope FROM my_nokey').catch(() => undefined)
    expect((await session.txnStatus()).state).toBe('open')
    await session.rollback()
  })

  it('says so when DDL commits the open transaction', async () => {
    await session.begin()
    await session.execute("INSERT INTO my_nokey VALUES (9002, 'kept')")
    const ddl = await session.execute('CREATE TABLE my_ddl (x INT)')
    expect(ddl.warning).toMatch(/committed the open transaction/)
    expect((await session.txnStatus()).state).toBe('none')
    const [rows] = await admin.query('SELECT COUNT(*) AS n FROM my_nokey WHERE n = 9002')
    expect(Number((rows as { n: string }[])[0].n)).toBe(1)
    await admin.query('DELETE FROM my_nokey WHERE n = 9002')
  })
})

run('MySQL read-only connections', () => {
  it('blocks writes, and the server refuses them too', async () => {
    const ro = await connectMysql({ accessMode: 'read-only' })
    try {
      await expect(ro.execute("INSERT INTO my_nokey VALUES (1, 'x')")).rejects.toMatchObject({ sqlState: '25006' })
      await expect(ro.execute('SET SESSION TRANSACTION READ WRITE')).rejects.toMatchObject({ sqlState: '25006' })
      const flag = await ro.execute('SELECT @@transaction_read_only AS ro')
      expect(Number(flag.page?.rows[0].ro)).toBe(1)
      // a write the classifier can't see (inside a function) is refused by the server
      const err = await ro.execute('SELECT my_write() AS w').catch((e) => e.info ?? e)
      expect(err.code).toBe('1792')
      const [rows] = await admin.query('SELECT COUNT(*) AS n FROM my_nokey WHERE n = -1')
      expect(Number((rows as { n: string }[])[0].n)).toBe(0)
      await ro.begin()
      await expect(ro.execute('SELECT COUNT(*) FROM my_nokey')).resolves.toBeTruthy()
      await ro.rollback()
    } finally {
      await ro.dispose()
    }
  })
})

/** walks pages like a table tab: remembering where each page starts and ends */
function pager(table: string, size: number, opts: Omit<BrowseOptions, 'bounds' | 'toEnd'> = {}) {
  const bounds: PageBounds = { after: {}, first: {} }
  return {
    async go(page: number, toEnd = false): Promise<ExecuteResult> {
      const res = await session.browse({ schema: 'odg_test', table }, size, page, undefined, { ...opts, bounds, toEnd })
      if (res.paging?.first) bounds.first[page] = res.paging.first
      if (res.paging?.last) bounds.after[page + 1] = res.paging.last
      return res
    }
  }
}

run('MySQL table tabs', () => {
  it('pages by primary key and shows every row once', async () => {
    const p = pager('my_items', 100)
    const seen: number[] = []
    for (let page = 1; page <= 11; page++) {
      const res = await p.go(page)
      if (page > 1) expect(res.paging?.how).toBe('after')
      seen.push(...(res.page?.rows ?? []).map((r) => Number(r.id)))
    }
    expect(seen).toEqual(Array.from({ length: 1050 }, (_, i) => i + 1))
    const back = await p.go(3)
    expect(back.paging?.how).toBe('after')
    expect(Number(back.page?.rows[0].id)).toBe(201)
  })

  it('sorts on the server with NULLs last ascending and first descending', async () => {
    for (const direction of ['asc', 'desc'] as const) {
      const p = pager('my_items', 100, { sort: { column: 'grp', direction } })
      const rows: { id: number; grp: number | null }[] = []
      for (let page = 1; page <= 11; page++) {
        const res = await p.go(page)
        rows.push(...(res.page?.rows ?? []).map((r) => ({ id: Number(r.id), grp: r.grp === null ? null : Number(r.grp) })))
      }
      expect(new Set(rows.map((r) => r.id)).size).toBe(1050)
      const expected = [...rows].sort((a, b) => {
        // ties go by the key, ascending, either way
        if (a.grp === b.grp) return a.id - b.id
        if (a.grp === null) return direction === 'asc' ? 1 : -1
        if (b.grp === null) return direction === 'asc' ? -1 : 1
        return direction === 'asc' ? a.grp - b.grp : b.grp - a.grp
      })
      expect(rows).toEqual(expected)
    }
  })

  it('jumps to the last page, pages a composite key, and falls back to OFFSET without one', async () => {
    const last = await pager('my_items', 100).go(11, true)
    expect(last.paging?.how).toBe('end')
    expect(last.page?.rows.map((r) => Number(r.id))).toEqual(Array.from({ length: 50 }, (_, i) => 1001 + i))

    const pairs = pager('my_pairs', 60)
    const keys: string[] = []
    for (let page = 1; page <= 5; page++) keys.push(...((await pairs.go(page)).page?.rows ?? []).map((r) => `${r.a}/${r.b}`))
    expect(new Set(keys).size).toBe(250)

    const nokey = await pager('my_nokey', 50).go(2)
    expect(nokey.paging?.key).toEqual([])
    expect(nokey.paging?.how).toBe('offset')
    expect(nokey.page?.rows.length).toBe(50)
  })

  it('filters with MySQL syntax', async () => {
    const res = await session.browse({ schema: 'odg_test', table: 'my_items' }, 100, 1, [
      { id: 'f', column: 'label', operator: 'equals' as never, value: 'L7', enabled: true } as never
    ]).catch(() => null)
    // the operator set is the shared one: '=' is its equality
    const eq = await session.browse({ schema: 'odg_test', table: 'my_items' }, 100, 1, [
      { id: 'f', column: 'label', operator: '=', value: 'L7', enabled: true } as never
    ])
    expect(res === null || res.page !== undefined).toBe(true)
    expect(eq.page?.rows.every((r) => r.label === 'L7')).toBe(true)
    expect(eq.totalRows).toBe(21)
    const contains = await session.browse({ schema: 'odg_test', table: 'my_items' }, 100, 1, [
      { id: 'f', column: 'label', operator: 'contains', value: 'l4', enabled: true } as never
    ])
    expect(contains.page?.rows.every((r) => String(r.label).includes('L4'))).toBe(true)
    expect(contains.page?.rows.length).toBeGreaterThan(0)
  })

  it('pages past a filter whose value holds a ?', async () => {
    const p = pager('my_items', 100)
    const filters = [{ id: 'f', column: 'label', operator: 'not_contains', value: 'zz?', enabled: true } as never]
    const bounds = { after: {} as Record<number, string[]>, first: {} as Record<number, string[]> }
    const one = await session.browse({ schema: 'odg_test', table: 'my_items' }, 100, 1, filters, { bounds })
    bounds.after[2] = one.paging!.last as string[]
    const two = await session.browse({ schema: 'odg_test', table: 'my_items' }, 100, 2, filters, { bounds })
    expect(two.paging?.how).toBe('after')
    expect(Number(two.page?.rows[0].id)).toBe(101)
    void p
  })

  it('browses and edits a table whose names hold a ?', async () => {
    const res = await session.browse({ schema: 'odg_test', table: 'my_q?' }, 1, 2, undefined, {
      bounds: { after: { 2: ['1'] }, first: {} }
    })
    expect(res.page?.rows.map((r) => r['v?'])).toEqual(['b'])
    const plan = await session.planForSelect('SELECT * FROM `my_q?`', ['id?', 'v?'])
    expect(plan.editable).toBe(true)
    const out = await session.saveEdits(plan, {
      updates: [{ rowKey: 1, column: 'v?', oldValue: 'a', newValue: 'a?', pkValues: [{ column: 'id?', value: 1 }] }],
      inserts: [{ rowKey: -1, values: { 'id?': 3, 'v?': '?' } }],
      deletes: [{ rowKey: 2, pkValues: [{ column: 'id?', value: 2 }] }]
    } as never)
    expect(out.firstError).toBeUndefined()
    expect(out).toMatchObject({ updated: 1, inserted: 1, deleted: 1 })
    expect(out.insertedRows[0].row).toEqual({ 'id?': 3, 'v?': '?' })
    const [rows] = await admin.query('SELECT * FROM `my_q?` ORDER BY 1')
    expect(rows).toEqual([
      { 'id?': 1, 'v?': 'a?' },
      { 'id?': 3, 'v?': '?' }
    ])
  })

  it('links foreign keys of the browsed table', async () => {
    const res = await session.browse({ schema: 'odg_test', table: 'my_child' }, 100, 1)
    expect(res.foreignKeys).toEqual([
      { name: 'my_child_item', columns: ['item_id'], refSchema: 'odg_test', refTable: 'my_items', refColumns: ['id'] }
    ])
  })
})

run('MySQL edits and export', () => {
  it('updates, inserts and deletes rows by primary key', async () => {
    const res = await session.execute('SELECT id, grp, label, amount FROM my_items WHERE id <= 5')
    const plan = await session.planForSelect(res.sql, (res.columns ?? []).map((c) => c.name))
    expect(plan.editable).toBe(true)
    expect(plan.schema).toBe('odg_test')
    expect(plan.pkColumns).toEqual(['id'])
    const out = await session.saveEdits(plan, {
      updates: [{ rowKey: 5, column: 'label', oldValue: 'L5', newValue: 'edited', pkValues: [{ column: 'id', value: '5' }] }],
      inserts: [{ rowKey: -1, values: { grp: 99, label: '  new  ', amount: '2.5' } }],
      deletes: [{ rowKey: 4, pkValues: [{ column: 'id', value: '4' }] }]
    } as never)
    expect(out.firstError).toBeUndefined()
    expect(out).toMatchObject({ updated: 1, inserted: 1, deleted: 1, skipped: 0 })
    // read back through AUTO_INCREMENT, after the trigger trimmed the label
    expect(out.insertedRows[0].row).toMatchObject({ grp: 99, label: 'new', amount: '2.5000' })
    const newId = out.insertedRows[0].row.id
    const [rows] = await admin.query('SELECT id, label FROM my_items WHERE id IN (4, 5, ?) ORDER BY id', [newId])
    expect(rows).toEqual([
      { id: '5', label: 'edited' },
      { id: String(newId), label: 'new' }
    ])
    await admin.query("UPDATE my_items SET label = 'L5' WHERE id = 5")
    await admin.query('DELETE FROM my_items WHERE id = ?', [newId])
    await admin.query("INSERT INTO my_items (id, grp, label, data, bin, flag, amount) VALUES (4, 4, 'L4', JSON_OBJECT('n', 4), X'00FF', b'1', 4/3)")
  })

  it('reads an inserted row back exactly as the table tab shows it', async () => {
    const res = await session.execute('SELECT * FROM my_items WHERE id <= 2')
    const plan = await session.planForSelect(res.sql, (res.columns ?? []).map((c) => c.name))
    const out = await session.saveEdits(plan, {
      updates: [],
      inserts: [{ rowKey: -1, values: { grp: 7, label: 'x', data: '{"k": [1, 2]}', flag: '1', amount: '1.25' } }],
      deletes: []
    } as never)
    expect(out.firstError).toBeUndefined()
    const inserted = out.insertedRows[0].row
    const tab = await session.browse({ schema: 'odg_test', table: 'my_items' }, 10, 1, [
      { id: 'f', column: 'id', operator: '=', value: String(inserted.id), enabled: true } as never
    ])
    const { __rowId, ...shown } = tab.page!.rows[0]
    void __rowId
    expect(inserted).toEqual(shown)
    await admin.query('DELETE FROM my_items WHERE id = ?', [inserted.id])
  })

  it('refuses results it cannot tie to rows', async () => {
    const plan = await session.planForSelect('SELECT n FROM my_nokey', ['n'])
    expect(plan.editable).toBe(false)
    expect(plan.reason).toMatch(/no primary key/)
    const backticks = await session.planForSelect('SELECT * FROM `odg_test`.`my_pairs`', ['a', 'b', 'note'])
    expect(backticks.editable).toBe(true)
    expect(backticks.pkColumns).toEqual(['a', 'b'])
  })

  it('exports a whole result to CSV', async () => {
    const res = await session.execute('SELECT id, label FROM my_items ORDER BY id', { pageSize: 50, sessionKey: 'exp' })
    const dir = mkdtempSync(join(tmpdir(), 'odg-my-'))
    const file = join(dir, 'out.csv')
    const out = await session.exportResult({ connectionId: 'x', sessionId: res.sessionId!, format: 'csv', filePath: file })
    expect(out.rows).toBe(1050)
    const lines = readFileSync(file, 'utf8').trim().split('\n')
    expect(lines[0]).toBe('id,label')
    expect(lines).toHaveLength(1051)
    await session.closeSession('exp')
  })
})

describe.skipIf(!hasMysql)('MySQL: columns for the suggestion menu', () => {
  it('finds tables by letters in their order when asked, closer names first', async () => {
    const find = async (text: string, loose?: boolean): Promise<string[]> => (await session.searchTables(text, loose)).map((t) => t.name)
    expect(await find('myitms', true)).toContain('my_items')
    expect(await find('MYITMS', true)).toContain('my_items')
    expect(await find('myitms')).toEqual([])
    expect((await find('my_items', true))[0]).toBe('my_items')
    expect(await find('my%items', true)).toEqual([])
  })

  it('finds a table in the current database or the one named', async () => {
    const names = async (schema: string | undefined, table: string): Promise<string[]> =>
      (await session.columnsInQuery(schema, table)).map((c) => c.name)
    const items = await names('odg_test', 'my_items')
    expect(items.slice(0, 3)).toEqual(['id', 'grp', 'label'])
    expect(await names(undefined, 'my_items')).toEqual(items)
    expect(await names(undefined, 'nowhere')).toEqual([])
    expect(await names('nowhere', 'my_items')).toEqual([])
    expect((await names('information_schema', 'TABLES')).length).toBeGreaterThan(5)
  })
})
