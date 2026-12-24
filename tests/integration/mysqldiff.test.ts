// Integration: the MySQL schema diff against a real server. The proof is the
// round trip: apply the plan to the target, read it again, and nothing (or only
// what was deliberately left alone) differs.

import type mysql from 'mysql2/promise'
import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'vitest'
import { adminConnection, connectMysql, makeMysqlConnection, mysqlAvailable } from './mysqlHelpers'
import { driverRegistry } from '@main/database/driverRegistry'
import type { DriverSession } from '@main/database/DatabaseDriver'
import type { ApplyDesignRequest, ApplyDesignResult } from '@shared/design/tableDesign'
import { diffMysql, mysqlMigrationScript, mysqlSnapshotKey, planMysqlMigration, type MysqlMigration } from '@shared/diff/mysqlDiff'
import type { SchemaSnapshot } from '@shared/diff/snapshot'
import { splitSqlStatements } from '@shared/sql/splitter'

const hasMysql = await mysqlAvailable()
const S = 'odg_diff_src'
const T = 'odg_diff `tgt'
const id = (s: string): string => '`' + s.replace(/`/g, '``') + '`'
let session: DriverSession
let db: mysql.Connection

/** only the two databases this file makes */
const reset = async (): Promise<void> => {
  for (const d of [S, T]) await db.query(`DROP DATABASE IF EXISTS ${id(d)}`)
}
beforeAll(async () => {
  if (!hasMysql) return
  session = await connectMysql()
  db = await adminConnection()
})
beforeEach(async () => {
  if (!hasMysql) return
  await reset()
  await db.query(`CREATE DATABASE ${id(S)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`)
  await db.query(`CREATE DATABASE ${id(T)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`)
})
afterAll(async () => {
  if (!hasMysql) return
  await reset()
  await db.end()
  await session.dispose()
})

const inside = async (database: string, statements: string[]): Promise<void> => {
  await db.query(`USE ${id(database)}`)
  for (const s of statements) {
    try {
      await db.query(s)
    } catch (err) {
      throw new Error(`${(err as Error).message}\n${s}`)
    }
  }
}
/** tables without a collation of their own then differ */
const otherCollation = (): Promise<unknown> => db.query(`ALTER DATABASE ${id(T)} CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`)
const setup = async (base: string[], source: string[], target: string[] = []): Promise<void> => {
  await inside(S, [...base, ...source])
  await inside(T, [...base, ...target])
}

interface Compared {
  source: SchemaSnapshot
  target: SchemaSnapshot
  plan: MysqlMigration
  changed: string[]
}
async function compare(includeDrops = false, skip?: string[]): Promise<Compared> {
  const target = await session.schemaSnapshot(T)
  const source = await session.schemaSnapshot(S)
  return {
    source,
    target,
    plan: planMysqlMigration(source, target, { includeDrops, skip: new Set(skip) }),
    changed: diffMysql(source, target).filter((d) => d.status !== 'same').map((d) => `${d.status} ${d.key}`)
  }
}
let runs = 0
const apply = (c: Compared, p: Partial<ApplyDesignRequest> = {}): Promise<ApplyDesignResult> =>
  session.applyTableDesign({
    connectionId: 'x', applyId: 'diff-' + ++runs, schema: T, statements: c.plan.statements, after: [],
    lockTimeoutMs: 5000, snapshotKey: mysqlSnapshotKey(c.target), ...p
  })
const failure = async (p: Promise<unknown>): Promise<{ message: string; code?: string; hint?: string; detail?: string; statementIndex?: number }> => {
  try {
    await p
  } catch (err) {
    return (err as { info: { message: string } }).info
  }
  throw new Error('expected this to fail')
}
/** applies, and expects a second comparison to find nothing */
async function roundTrip(includeDrops = false): Promise<MysqlMigration> {
  const c = await compare(includeDrops)
  try {
    await apply(c)
  } catch (err) {
    const info = (err as { info?: { message: string; detail?: string } }).info
    throw new Error(`${info?.message ?? String(err)}\n${info?.detail ?? ''}\n\n${c.plan.statements.map((s) => s.sql).join(';\n')}`)
  }
  const again = await compare(includeDrops)
  expect(again.changed).toEqual([])
  expect(again.plan.statements).toEqual([])
  return c.plan
}

const BASE = [
  `CREATE TABLE customers (id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, name VARCHAR(80) NOT NULL, email VARCHAR(120), KEY k_name (name)) COMMENT='who buys'`,
  `CREATE TABLE orders (id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, customer_id INT UNSIGNED NOT NULL, total DECIMAL(10,2) DEFAULT '0.00',
     CONSTRAINT o_c FOREIGN KEY (customer_id) REFERENCES customers (id))`,
  'CREATE FUNCTION double_it(x INT) RETURNS INT DETERMINISTIC RETURN x * 2',
  'CREATE VIEW big AS SELECT id, double_it(id) AS d FROM orders',
  'CREATE TRIGGER o_ins BEFORE INSERT ON orders FOR EACH ROW SET NEW.total = 1'
]

describe.skipIf(!hasMysql)('mysql schema diff', () => {
  it('finds nothing between copies, whatever their counters, rows and foreign key names', async () => {
    await setup(
      ["CREATE TABLE lat (id INT, v VARCHAR(20) DEFAULT 'q', CONSTRAINT lat_c CHECK (v <> 'q')) DEFAULT CHARSET=latin1"],
      [
        'CREATE TABLE a (id INT AUTO_INCREMENT PRIMARY KEY, p INT, b INT, c VARCHAR(9), CONSTRAINT fk_one FOREIGN KEY (p) REFERENCES a (id)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin',
        'INSERT INTO a (p) VALUES (NULL), (1), (2)',
        // rewrites the check's _utf8mb4'q' as _latin1'q'
        'ALTER TABLE lat COMMENT = \'x\'', "ALTER TABLE lat COMMENT = ''"
      ],
      ['CREATE TABLE a (id INT AUTO_INCREMENT PRIMARY KEY, c VARCHAR(9), b INT, p INT, CONSTRAINT fk_two FOREIGN KEY (p) REFERENCES a (id), KEY fk_one (p)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin',
        'ALTER TABLE a RENAME INDEX fk_one TO tmp', 'ALTER TABLE a RENAME INDEX tmp TO fk_one']
    )
    const c = await compare()
    expect(c.changed).toEqual([])
    expect(c.plan.statements).toEqual([])
  })

  it('creates a whole database, and the second comparison is empty', async () => {
    await otherCollation()
    await inside(S, [
      ...BASE,
      // both ways round, and to itself
      'CREATE TABLE x (id INT PRIMARY KEY, y_id INT, self INT, CONSTRAINT x_self FOREIGN KEY (self) REFERENCES x (id) ON DELETE SET NULL)',
      'CREATE TABLE y (id INT PRIMARY KEY, x_id INT, CONSTRAINT y_x FOREIGN KEY (x_id) REFERENCES x (id))',
      'ALTER TABLE x ADD CONSTRAINT x_y FOREIGN KEY (y_id) REFERENCES y (id)',
      `CREATE TABLE odd (id BIGINT PRIMARY KEY, t TEXT, u TEXT, a INT, b INT, v VARCHAR(200), g INT GENERATED ALWAYS AS (a + b) VIRTUAL, s INT AS (a * 2) STORED,
         e ENUM('it''s','b\\\\c') DEFAULT 'it''s', j JSON, inv INT INVISIBLE, ts TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
         KEY k_desc (a DESC, b), KEY k_pre (v(10)), KEY k_expr ((a + 1)), KEY k_inv (b) INVISIBLE COMMENT 'later', UNIQUE KEY k_u (a, v(5)),
         FULLTEXT KEY f1 (t), FULLTEXT KEY f2 (u), CONSTRAINT c_ne CHECK (a > 0) NOT ENFORCED, CONSTRAINT c_s CHECK (v <> 'x;y')) ROW_FORMAT=DYNAMIC DEFAULT CHARSET=latin1`,
      `CREATE TABLE parts (id INT NOT NULL, y INT NOT NULL, PRIMARY KEY (id, y)) PARTITION BY RANGE (y) (PARTITION p0 VALUES LESS THAN (10), PARTITION p1 VALUES LESS THAN MAXVALUE)`,
      'CREATE VIEW a_first AS SELECT z_last.id FROM z_last_base z_last'.replace('z_last_base', 'big'),
      'CREATE SQL SECURITY INVOKER VIEW checked AS SELECT id, name FROM customers WHERE id > 3 WITH LOCAL CHECK OPTION',
      `CREATE PROCEDURE p(IN a INT, OUT b INT) COMMENT 'does; things' BEGIN DECLARE c INT; SET c = a; IF c > 1 THEN SET b = c; END IF; END`,
      'CREATE TRIGGER o_ins2 BEFORE INSERT ON orders FOR EACH ROW PRECEDES o_ins BEGIN SET NEW.total = 2; END',
      "CREATE EVENT nightly ON SCHEDULE EVERY 1 DAY STARTS '2035-01-01 03:00:00' DISABLE COMMENT 'e' DO DELETE FROM odd"
    ])
    const plan = await roundTrip()
    expect(plan.byHand).toEqual([])
    const [rows] = await db.query(`SELECT TRIGGER_NAME AS n FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY ACTION_ORDER`, [T])
    expect(rows).toEqual([{ n: 'o_ins2' }, { n: 'o_ins' }])
    // foreign keys point into the target, not back at the source
    const [refs] = await db.query(`SELECT DISTINCT UNIQUE_CONSTRAINT_SCHEMA AS s FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ?`, [T])
    expect(refs).toEqual([{ s: T }])
  })

  it('changes tables, views, routines, triggers and events, keeping the rows', async () => {
    await setup(
      BASE,
      [
        'ALTER TABLE customers ADD COLUMN phone VARCHAR(20) AFTER name, MODIFY name VARCHAR(100) NOT NULL COMMENT \'full\', DROP INDEX k_name, ADD INDEX k_name (name DESC), ADD FULLTEXT KEY ft (name), ADD FULLTEXT KEY ft2 (email), ADD CONSTRAINT ck CHECK (name <> \'\'), COMMENT = \'new\'',
        'DROP FUNCTION double_it', 'CREATE FUNCTION double_it(x INT) RETURNS INT DETERMINISTIC RETURN x + x',
        'CREATE OR REPLACE VIEW big AS SELECT id, total FROM orders WHERE total > 5',
        'DROP TRIGGER o_ins', 'CREATE TRIGGER o_ins BEFORE INSERT ON orders FOR EACH ROW SET NEW.total = 7',
        "CREATE EVENT ev ON SCHEDULE EVERY 2 DAY STARTS '2035-01-01 00:00:00' DO DELETE FROM orders"
      ],
      [
        "INSERT INTO customers (name) VALUES ('Ann'), ('Bo')", 'INSERT INTO orders (customer_id) VALUES (1), (2)',
        "CREATE EVENT ev ON SCHEDULE EVERY 1 DAY STARTS '2035-01-01 00:00:00' DO DELETE FROM orders"
      ]
    )
    const plan = await roundTrip()
    expect(plan.statements.filter((s) => /^ALTER TABLE/.test(s.sql)).length).toBeLessThanOrEqual(2) // the second for its second FULLTEXT index
    expect(plan.warnings.join('\n')).toContain('they start running in the target: ev')
    const [rows] = await db.query(`SELECT name, phone FROM ${id(T)}.customers ORDER BY id`)
    expect(rows).toEqual([{ name: 'Ann', phone: null }, { name: 'Bo', phone: null }])
  })

  it('changes the type at both ends of a foreign key, and replaces referenced keys', async () => {
    await setup(
      ['CREATE TABLE p (id INT PRIMARY KEY, code VARCHAR(10) NOT NULL, UNIQUE KEY u_code (code))',
        'CREATE TABLE c (id INT PRIMARY KEY, p_id INT, code VARCHAR(10), CONSTRAINT c_p FOREIGN KEY (p_id) REFERENCES p (id) ON DELETE CASCADE, CONSTRAINT c_code FOREIGN KEY (code) REFERENCES p (code))'],
      ['ALTER TABLE c DROP FOREIGN KEY c_p, DROP FOREIGN KEY c_code', 'ALTER TABLE p MODIFY id BIGINT, DROP INDEX u_code, ADD UNIQUE KEY u_code (code, id), ADD UNIQUE KEY u2 (code)', 'ALTER TABLE c MODIFY p_id BIGINT',
        'ALTER TABLE c ADD CONSTRAINT c_p FOREIGN KEY (p_id) REFERENCES p (id) ON DELETE CASCADE, ADD CONSTRAINT c_code FOREIGN KEY (code) REFERENCES p (code)'],
      ["INSERT INTO p VALUES (1, 'a')", "INSERT INTO c VALUES (1, 1, 'a')"]
    )
    await roundTrip()
    const [rows] = await db.query(`SELECT p_id FROM ${id(T)}.c`)
    expect(rows).toEqual([{ p_id: '1' }])
  })

  it('sees and applies an inherited collation', async () => {
    await otherCollation()
    await setup([], ['CREATE TABLE t (v VARCHAR(9))'], ['CREATE TABLE t (v VARCHAR(9))'])
    expect((await compare()).changed).toEqual(['changed table:t'])
    const plan = await roundTrip()
    expect(plan.warnings.join('\n')).toContain('different default collations')
  })

  it('leaves what only the target has, unless asked to drop it', async () => {
    await setup(
      BASE, ['ALTER TABLE customers DROP COLUMN email'],
      ['CREATE TABLE extra (id INT PRIMARY KEY, o INT UNSIGNED, CONSTRAINT ex FOREIGN KEY (o) REFERENCES orders (id))', 'CREATE TABLE extra2 (id INT PRIMARY KEY, CONSTRAINT ex2 FOREIGN KEY (id) REFERENCES extra (id))',
        'CREATE VIEW extra_v AS SELECT * FROM extra', 'CREATE PROCEDURE extra_p() SELECT 1', 'ALTER TABLE orders ADD INDEX extra_i (total), ADD CONSTRAINT extra_c CHECK (total >= 0)',
        'CREATE TRIGGER extra_t AFTER INSERT ON orders FOR EACH ROW SET @x = 1', "CREATE EVENT extra_e ON SCHEDULE EVERY 1 DAY STARTS '2035-01-01 00:00:00' DO SELECT 1"]
    )
    const kept = await compare()
    expect(kept.plan.statements).toEqual([])
    expect(kept.plan.removals.join('\n')).toMatch(/DROP COLUMN `email`/)
    expect(kept.plan.removals).toHaveLength(11) // two of them the foreign keys of the two tables
    await roundTrip(true)
  })

  it('drops a column that the old trigger and view still use', async () => {
    await setup(
      ['CREATE TABLE t (id INT PRIMARY KEY, a INT, b INT)', 'CREATE TRIGGER tr BEFORE UPDATE ON t FOR EACH ROW SET NEW.a = NEW.b', 'CREATE VIEW v AS SELECT id, b FROM t'],
      ['DROP TRIGGER tr', 'ALTER TABLE t DROP COLUMN b', 'CREATE TRIGGER tr BEFORE UPDATE ON t FOR EACH ROW SET NEW.a = 1', 'CREATE OR REPLACE VIEW v AS SELECT id FROM t'],
      ['INSERT INTO t VALUES (1, 2, 3)']
    )
    await roundTrip(true)
    await db.query(`UPDATE ${id(T)}.t SET id = 2`)
  })

  it('leaves out what is not picked, and says what then is missing', async () => {
    await setup(
      BASE,
      ['CREATE TABLE n (id INT PRIMARY KEY)', 'ALTER TABLE orders ADD n_id INT, ADD CONSTRAINT o_n FOREIGN KEY (n_id) REFERENCES n (id)', 'CREATE VIEW nv AS SELECT * FROM n', 'ALTER TABLE customers ADD z INT']
    )
    const c = await compare(false, ['table:n', 'table:customers'])
    expect(c.plan.byHand).toEqual([
      'orders: foreign key "o_n" refers to "n", which is not in the target because you left it out.',
      'View "nv" uses "n", which is not in the target.'
    ])
    await apply(c)
    expect((await compare()).changed).toEqual(['changed table:customers', 'added table:n', 'changed table:orders', 'added view:nv'])
  })

  it('keeps the sql_mode a routine was created under, and renames its own database', async () => {
    await inside(S, [
      'CREATE TABLE t (id INT)',
      "SET SESSION sql_mode = 'ANSI_QUOTES,PIPES_AS_CONCAT'",
      `CREATE FUNCTION f() RETURNS VARCHAR(50) DETERMINISTIC RETURN 'a' || '${S}.t'`,
      `CREATE PROCEDURE q() SELECT "id" FROM ${S}.t`,
      `CREATE PROCEDURE r() SELECT "id" FROM "${S}"."t"`,
      "SET SESSION time_zone = '+03:00'",
      "CREATE EVENT z ON SCHEDULE AT '2035-01-01 00:00:00' DO SELECT 1",
      'SET SESSION sql_mode = DEFAULT, time_zone = DEFAULT'
    ])
    const plan = await roundTrip()
    expect(plan.warnings.join('\n')).toContain(`"q" names the database "${S}"`)
    const [modes] = await db.query('SELECT ROUTINE_NAME AS n, SQL_MODE AS m, ROUTINE_DEFINITION AS d FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? ORDER BY 1', [T])
    const [f, q] = modes as Array<{ m: string; d: string }>
    expect(f.m).toContain('ANSI_QUOTES')
    expect(f.m).not.toContain('STRICT')
    expect(q.m).toContain('ANSI_QUOTES')
    expect(f.d).toContain(`'${S}.t'`) // text, not a name
    const raw = (await session.schemaSnapshot(T)).mysql!.routines.map((r) => r.raw)
    expect(raw[1]).toContain(`FROM ${id(T)}.t`)
    expect(raw[2]).toContain(`FROM ${id(T)}."t"`)
    const [zone] = await db.query('SELECT TIME_ZONE AS z FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?', [T])
    expect(zone).toEqual([{ z: '+03:00' }])
  })

  it('tells a database name from a table that is called the same', async () => {
    await inside(S, [
      `CREATE TABLE ${S} (id INT, n INT)`, 'CREATE TABLE n (id INT)', `CREATE VIEW v AS SELECT ${S}.id FROM ${S}`,
      `CREATE PROCEDURE p() SELECT ${S}.id, ${S}.n, ${S}.${S}.n FROM ${S}.${S}`
    ])
    await roundTrip()
    const snapshot = (await session.schemaSnapshot(T)).mysql!
    expect(snapshot.routines[0].raw).toContain(`SELECT ${S}.id, ${S}.n, ${id(T)}.${S}.n FROM ${id(T)}.${S}`)
    await db.query(`CALL ${id(T)}.p()`)
  })

  it('refuses a target that changed, an open transaction and a read-only connection', async () => {
    await setup(BASE, ['ALTER TABLE customers ADD z INT'])
    const c = await compare()
    await session.begin()
    try {
      expect((await failure(apply(c))).message).toMatch(/transaction is open/)
    } finally {
      await session.rollback()
    }
    const ro = await connectMysql({ accessMode: 'read-only' })
    try {
      const refused = failure(ro.applyTableDesign({ connectionId: 'x', applyId: 'ro', schema: T, statements: c.plan.statements, after: [], lockTimeoutMs: 5000, snapshotKey: '' }))
      expect((await refused).message).toMatch(/read-only/)
      expect((await ro.schemaSnapshot(T)).mysql!.tables).toHaveLength(2)
    } finally {
      await ro.dispose()
    }
    await inside(T, ['CREATE TABLE sneaked (id INT)'])
    expect(await failure(apply(c))).toMatchObject({ code: 'ODG_DESIGN_STALE' })
    expect((await compare()).changed).toEqual(['changed table:customers', 'removed table:sneaked'])
  })

  it('says what ran when a statement fails, and puts a dropped trigger back in its place', async () => {
    await setup(
      ['CREATE TABLE t (id INT, v INT)', 'CREATE TRIGGER t1 BEFORE INSERT ON t FOR EACH ROW SET NEW.v = 1', 'CREATE TRIGGER t2 BEFORE INSERT ON t FOR EACH ROW SET NEW.v = NEW.v + 1'],
      ['ALTER TABLE t ADD w INT', 'DROP TRIGGER t1', 'CREATE TRIGGER t1 BEFORE INSERT ON t FOR EACH ROW PRECEDES t2 SET NEW.v = 5']
    )
    const c = await compare()
    const create = c.plan.statements.findIndex((s) => s.restore)
    const statements = c.plan.statements.map((s, i) => (i === create ? { ...s, sql: s.sql.replace('NEW.v = 5', 'NEW.nope = 5') } : s))
    const err = await failure(apply(c, { statements }))
    expect(err).toMatchObject({ code: 'ODG_DESIGN_PARTIAL', statementIndex: create, hint: 'The old version was put back.' })
    expect(err.message).toMatch(/^The first statement was applied and cannot be undone; the rest was not\./)
    expect(err.detail).toContain('NEW.nope')
    const triggers = (await session.schemaSnapshot(T)).mysql!.tables[0].triggers
    expect(triggers.map((x) => x.name)).toEqual(['t1', 't2'])
    expect(triggers[0].raw).toContain('NEW.v = 1')
    await roundTrip()
  })

  it('with a limited account: hides nothing silently, and still puts a dropped routine back', async () => {
    const user = 'odg_diff_limited'
    await db.query(`DROP USER IF EXISTS ${user}`)
    await db.query(`CREATE USER ${user} IDENTIFIED BY 'odg'`)
    await db.query(`GRANT SELECT, SHOW VIEW ON ${id(S)}.* TO ${user}`)
    await db.query(`GRANT ALL PRIVILEGES ON ${id(T)}.* TO ${user}`)
    // reads the code of routines it did not define
    await db.query(`GRANT SHOW_ROUTINE ON *.* TO ${user}`)
    const base = makeMysqlConnection()
    const limited = await driverRegistry.forEngine('mysql').connect({
      connection: { ...base, config: { ...base.config, username: user, database: T } },
      secretProvider: async () => 'odg'
    })
    try {
      await setup(BASE, ['CREATE PROCEDURE p() SELECT 2'], ['CREATE DEFINER = `someone`@`%` PROCEDURE p() SELECT 1'])
      const target = await limited.schemaSnapshot(T)
      const source = await limited.schemaSnapshot(S)
      expect(source.mysql!.blind).toEqual(['trigger', 'event'])
      expect(target.mysql!.blind).toEqual([])
      const plan = planMysqlMigration(source, target, { includeDrops: true })
      expect(plan.limits).toHaveLength(1)
      // the target's trigger, which the source seems to lack, is not dropped
      expect(plan.statements.map((s) => s.sql.slice(0, 16))).toEqual(['DROP PROCEDURE `', 'CREATE PROCEDURE'])
      const statements = plan.statements.map((s) => (s.restore ? { ...s, sql: 'CREATE PROCEDURE p() SELEKT' } : s))
      const err = await failure(limited.applyTableDesign({ connectionId: 'x', applyId: 'lim', schema: T, statements, after: [], lockTimeoutMs: 5000, snapshotKey: mysqlSnapshotKey(target) }))
      expect(err).toMatchObject({ hint: 'The old version was put back, with you as its definer.' })
      expect(err).toMatchObject({ statementIndex: 1 })
      expect((await session.schemaSnapshot(T)).mysql!.routines.find((r) => r.name === 'p')!.raw).toMatch(new RegExp(`DEFINER=.${user}.@[\\s\\S]*SELECT 1`))
    } finally {
      await limited.dispose()
      await db.query(`DROP USER ${user}`)
    }
  })

  it('writes a script the splitter reads back statement by statement', async () => {
    await setup(BASE, ['CREATE PROCEDURE p() BEGIN SELECT 1; SELECT \'$$\'; END', 'ALTER TABLE customers ADD z INT', 'DROP TRIGGER o_ins', 'CREATE TRIGGER o_ins BEFORE INSERT ON orders FOR EACH ROW BEGIN SET NEW.total = 3; END'])
    const c = await compare()
    const script = mysqlMigrationScript(c.plan, { schema: T, label: 'tgt' }, { label: 'src' })
    for (const s of splitSqlStatements(script, 'mysql')) {
      try {
        await db.query(s.text)
      } catch (err) {
        throw new Error(`${(err as Error).message}\n${s.text}\n\n${script}`)
      }
    }
    await db.query('SET SESSION sql_mode = DEFAULT, collation_connection = DEFAULT, time_zone = DEFAULT')
    expect((await compare()).changed).toEqual([])
  })

  it('reports a database that does not exist', async () => {
    expect((await failure(session.schemaSnapshot('no_such_db'))).message).toMatch(/does not exist/)
  })
})
