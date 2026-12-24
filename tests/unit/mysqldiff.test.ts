// MySQL schema diff: what counts as a difference, and the order of the plan.
// The round trips against a real server are in tests/integration/mysqldiff.test.ts.

import { describe, expect, it } from 'vitest'
import { parseCreateTable, parseTableTail } from '@shared/design/mysqlDesign'
import { assessDesign } from '@shared/design/tableDesign'
import { diffMysql, mysqlMigrationScript, mysqlSnapshotKey, planMysqlMigration, type MysqlSnapshot, type MysqlTable } from '@shared/diff/mysqlDiff'
import type { SchemaSnapshot } from '@shared/diff/snapshot'
import { blindKinds } from '@main/database/mysqlSnapshot'
import { DEFAULT_SETTINGS } from '@shared/models/settings'

const LATIN = 'ENGINE=InnoDB DEFAULT CHARSET=latin1'
function table(database: string, sql: string, p: Partial<MysqlTable> = {}): MysqlTable {
  const name = /TABLE `(\w+)`/.exec(sql)![1]
  const { options, partitionBy } = parseTableTail(sql)
  return { design: parseCreateTable(database, name, sql), options: { COLLATE: 'latin1_swedish_ci', ...options }, partitionBy, triggers: [], ...p }
}
const object = (name: string, sql: string, sqlMode = ''): { name: string; raw: string; sqlMode: string; collation: string } => ({
  name, raw: sql.replace(/^CREATE /, 'CREATE DEFINER=`odg`@`%` '), sqlMode, collation: 'utf8mb4_0900_ai_ci'
})
const snapshot = (schema: string, p: Partial<MysqlSnapshot> = {}): SchemaSnapshot => ({
  database: schema, schema, version: 0, tables: [], views: [], sequences: [], enums: [], functions: [], deps: [], extensions: [], schemaExtensions: [], notCompared: [],
  mysql: { version: '8.4.0', user: 'odg@%', charset: 'latin1', collation: 'latin1_swedish_ci', tables: [], views: [], routines: [], events: [], unreadable: [], blind: [], ...p }
})
const statuses = (s: SchemaSnapshot, t: SchemaSnapshot): string[] => diffMysql(s, t).map((d) => `${d.status} ${d.key}`)
const plan = (s: SchemaSnapshot, t: SchemaSnapshot, includeDrops = false, skip: string[] = []): ReturnType<typeof planMysqlMigration> =>
  planMysqlMigration(s, t, { includeDrops, skip: new Set(skip) })
const sql = (p: ReturnType<typeof planMysqlMigration>): string[] => p.statements.map((s) => s.sql)

const T1 = "CREATE TABLE `t` (\n  `id` int NOT NULL,\n  `v` varchar(9) DEFAULT NULL,\n  PRIMARY KEY (`id`),\n  CONSTRAINT `c1` CHECK ((`v` <> _utf8mb4'q'))\n) " + LATIN

describe('mysql schema diff: what counts', () => {
  it('ignores counters, column order, check names, string prefixes and definers', () => {
    const other = "CREATE TABLE `t` (\n  `v` varchar(9) DEFAULT NULL,\n  `id` int NOT NULL,\n  PRIMARY KEY (`id`),\n  CONSTRAINT `c2` CHECK ((`v` <> _latin1'q'))\n) ENGINE=InnoDB AUTO_INCREMENT=9 DEFAULT CHARSET=latin1"
    const fn = object('f', 'CREATE FUNCTION `f`() RETURNS int RETURN 1', 'IGNORE_SPACE,STRICT_TRANS_TABLES')
    const a = snapshot('a', { tables: [table('a', T1)], routines: [{ ...fn, kind: 'function' }] })
    const b = snapshot('b', {
      tables: [table('b', other)],
      routines: [{ ...fn, raw: fn.raw.replace('`odg`@`%`', '`root`@`localhost`'), sqlMode: 'STRICT_TRANS_TABLES', kind: 'function' }]
    })
    expect(statuses(a, b)).toEqual(['same table:t', 'same function:f'])
    expect(plan(a, b).statements).toEqual([])
  })

  it('sees a different string, _binary, sql_mode and storage engine', () => {
    const a = snapshot('a', { tables: [table('a', T1)] })
    for (const [from, to] of [["'q'", "'Q'"], ['_utf8mb4', '_binary'], ['InnoDB', 'MyISAM']])
      expect(statuses(a, snapshot('b', { tables: [table('b', T1.replace(from, to))] }))).toEqual(['changed table:t'])
    const r = object('p', 'CREATE PROCEDURE `p`() SELECT 1')
    const side = (name: string, sqlMode: string): SchemaSnapshot => snapshot(name, { routines: [{ ...r, sqlMode, kind: 'procedure' }] })
    const [entry] = diffMysql(side('a', 'ANSI_QUOTES'), side('b', ''))
    expect(entry.status).toBe('changed')
    expect(entry.sourceSql).toContain('-- sql_mode: ANSI_QUOTES')
  })

  it('treats code one side may not read as unknown, not as missing', () => {
    const r = { ...object('p', 'CREATE PROCEDURE `p`() SELECT 1'), kind: 'procedure' as const }
    const a = snapshot('a', { routines: [r] })
    const b = snapshot('b', { unreadable: ['procedure:p'] })
    expect(statuses(a, b)).toEqual([])
    expect(plan(a, b).statements).toEqual([])
    expect(plan(b, a, true).statements).toEqual([])
    expect(plan(a, b).warnings.join()).toContain('procedure p')
  })

  it('notices a structure change, not new rows', () => {
    const s = snapshot('a', { tables: [table('a', T1)] })
    const grown = structuredClone(s)
    grown.mysql!.tables[0].design.estimatedRows = 99
    expect(mysqlSnapshotKey(grown)).toBe(mysqlSnapshotKey(s))
    grown.mysql!.tables[0].partitionBy = 'x'
    expect(mysqlSnapshotKey(grown)).not.toBe(mysqlSnapshotKey(s))
  })
})

describe('mysql schema diff: the plan', () => {
  it('orders routines, tables, foreign keys, views, triggers, events', () => {
    const child = 'CREATE TABLE `a_child` (\n  `id` int NOT NULL,\n  KEY `k` (`id`),\n  CONSTRAINT `fk` FOREIGN KEY (`id`) REFERENCES `t` (`id`)\n) ' + LATIN
    const s = snapshot('a', {
      tables: [
        table('a', child),
        table('a', T1, { triggers: [{ ...object('tr', 'CREATE TRIGGER `tr` BEFORE INSERT ON `t` FOR EACH ROW SET NEW.v = 1'), group: 'BEFORE INSERT' }] })
      ],
      views: [
        { ...object('a_top', 'CREATE VIEW `a_top` AS select 1 from `z_low`'), uses: ['view:z_low'] },
        { ...object('z_low', 'CREATE VIEW `z_low` AS select 1 from `t`'), uses: ['table:t'] }
      ],
      routines: [{ ...object('f', 'CREATE FUNCTION `f`() RETURNS int RETURN 1'), kind: 'function' }],
      events: [{ ...object('e', 'CREATE EVENT `e` ON SCHEDULE EVERY 1 DAY DO SELECT 1'), timeZone: 'SYSTEM' }]
    })
    const p = plan(s, snapshot('b'))
    expect(sql(p).map((x) => x.replace(/\s+/g, ' ').slice(0, 30))).toEqual([
      'CREATE FUNCTION `f`() RETURNS ', 'CREATE TABLE `a_child` ( `id` ', 'CREATE TABLE `t` ( `id` int NO', 'ALTER TABLE `a_child` ADD CONS',
      'CREATE OR REPLACE VIEW `z_low`', 'CREATE OR REPLACE VIEW `a_top`', 'CREATE TRIGGER `tr` BEFORE INS', 'CREATE EVENT `e` ON SCHEDULE E'
    ])
    expect(sql(p).join()).not.toContain('DEFINER')
    // the other way round: nothing is dropped unless asked for
    const back = plan(snapshot('b'), s)
    expect(back.statements).toEqual([])
    const drops = sql(plan(snapshot('b'), s, true))
    expect(drops[0]).toBe('ALTER TABLE `a_child` DROP FOREIGN KEY `fk`')
    expect(drops.slice(1).sort()).toEqual(['DROP EVENT `e`', 'DROP FUNCTION `f`', 'DROP TABLE `a_child`', 'DROP TABLE `t`', 'DROP VIEW `a_top`', 'DROP VIEW `z_low`'])
  })

  it('flags drops for confirmation, and blocks a read-only target', () => {
    const p = plan(snapshot('b'), snapshot('a', { tables: [table('a', T1)] }), true)
    const design = { statements: p.statements, after: [], warnings: [], errors: [] }
    const ctx = { dialect: 'mysql' as const, readOnly: false, production: false, protection: DEFAULT_SETTINGS.protection }
    expect(assessDesign(design, ctx).action).toBe('confirm')
    expect(assessDesign(design, { ...ctx, readOnly: true }).action).toBe('block')
  })

  it('keeps a table that a left-out one still refers to', () => {
    const child = 'CREATE TABLE `kid` (\n  `id` int NOT NULL,\n  KEY `k` (`id`),\n  CONSTRAINT `fk` FOREIGN KEY (`id`) REFERENCES `t` (`id`)\n) ' + LATIN
    // t itself refers to u: neither goes, and t keeps its key
    const u = 'CREATE TABLE `u` (\n  `id` int NOT NULL,\n  PRIMARY KEY (`id`)\n) ' + LATIN
    const t = T1.replace(',\n  CONSTRAINT', ',\n  CONSTRAINT `t_u` FOREIGN KEY (`id`) REFERENCES `u` (`id`),\n  CONSTRAINT')
    const p = plan(snapshot('a'), snapshot('b', { tables: [table('b', child), table('b', t), table('b', u)] }), true, ['table:kid'])
    expect(p.statements).toEqual([])
    expect(p.byHand).toEqual(['"t" is not dropped: "kid", which stays, has a foreign key to it.', '"u" is not dropped: "t", which stays, has a foreign key to it.'])
  })

  it('does not change one end of a foreign key when the other end stays', () => {
    const child = 'CREATE TABLE `kid` (\n  `id` int NOT NULL,\n  KEY `k` (`id`),\n  CONSTRAINT `fk` FOREIGN KEY (`id`) REFERENCES `t` (`id`)\n) ' + LATIN
    const big = (x: string): string => x.replace('`id` int', '`id` bigint')
    const a = snapshot('a', { tables: [table('a', big(child)), table('a', big(T1))] })
    const b = snapshot('b', { tables: [table('b', child), table('b', T1)] })
    expect(sql(plan(a, b))).toHaveLength(4)
    for (const [left, held] of [['t', 'kid'], ['kid', 't']]) {
      const p = plan(a, b, false, ['table:' + left])
      expect(p.statements).toEqual([])
      expect(p.byHand).toEqual([`"${held}" is left as it is: foreign key "fk" of "kid" needs the same change on "${left}".`])
    }
    // a child only the target has holds its parent back too
    expect(plan(snapshot('a', { tables: [table('a', big(T1))] }), b).statements).toEqual([])
    // a new key that does not fit what stays
    const fresh = plan(a, snapshot('b', { tables: [table('b', T1)] }), false, ['table:t'])
    expect(sql(fresh)).toHaveLength(1)
    expect(fresh.byHand).toEqual(['kid: foreign key "fk" does not fit "t" as it is in the target.'])
  })

  it('never drops what the source account may just not see', () => {
    const tr = { ...object('tr', 'CREATE TRIGGER `tr` BEFORE INSERT ON `t` FOR EACH ROW SET NEW.v = 1'), group: 'BEFORE INSERT' }
    const e = { ...object('e', 'CREATE EVENT `e` ON SCHEDULE EVERY 1 DAY DO SELECT 1'), timeZone: 'SYSTEM' }
    const f = { ...object('f', 'CREATE FUNCTION `f`() RETURNS int RETURN 1'), kind: 'function' as const }
    const full = snapshot('b', { tables: [table('b', T1, { triggers: [tr] })], events: [e], routines: [f] })
    const limited = snapshot('a', { tables: [table('a', T1)], blind: ['trigger', 'event', 'routine'] })
    for (const [s, t] of [[limited, full], [full, limited]]) {
      expect(statuses(s, t)).toEqual(['same table:t'])
      const p = plan(s, t, true)
      expect(p.statements).toEqual([])
      expect(p.limits[0]).toContain('may not see all triggers, events, functions and procedures')
    }
  })

  it('reads from the grants what an account can see', () => {
    const on = (...g: string[]): string[] => blindKinds(g.map((x) => x + ' TO `u`@`%`'), 'my_db')
    expect(on('GRANT ALL PRIVILEGES ON *.*')).toEqual([])
    expect(on('GRANT USAGE ON *.*', 'GRANT ALL PRIVILEGES ON `my\\_db`.*')).toEqual([])
    expect(on('GRANT USAGE ON *.*', 'GRANT SELECT ON `my_db`.*')).toEqual(['trigger', 'event', 'routine'])
    expect(on('GRANT SELECT ON *.*')).toEqual(['trigger', 'event'])
    expect(on('GRANT SELECT, TRIGGER, EVENT, EXECUTE ON `my%`.*')).toEqual([])
    expect(on('GRANT ALL PRIVILEGES ON `other`.*', 'GRANT SELECT ON `my_db`.`t`')).toEqual(['table', 'trigger', 'event', 'routine'])
    expect(on('GRANT ALL PRIVILEGES ON `my_db`.*', 'GRANT SELECT ON `my%`.*')).toEqual(['trigger', 'event', 'routine'])
    expect(blindKinds(['GRANT SELECT, TRIGGER, EVENT ON *.* TO `u`@`%`', 'REVOKE TRIGGER ON `my_db`.* FROM `u`@`%`'], 'my_db')).toEqual(['trigger'])
  })

  it('leaves a table and a view with one name to the user, unless drops are included', () => {
    const s = snapshot('a', { views: [{ ...object('t', 'CREATE VIEW `t` AS select 1'), uses: [] }] })
    const t = snapshot('b', { tables: [table('b', T1)] })
    expect(plan(s, t).statements).toEqual([])
    expect(plan(s, t).byHand[0]).toContain('"t" is a table in the target and a view in the source')
    expect(sql(plan(s, t, true))).toEqual(['DROP TABLE `t`', 'CREATE OR REPLACE VIEW `t` AS select 1'])
  })

  it('writes DELIMITER around bodies, and drops as comments', () => {
    const s = snapshot('a', { routines: [{ ...object('p', "CREATE PROCEDURE `p`() BEGIN SELECT '$$'; END", 'ANSI'), kind: 'procedure' }] })
    const t = snapshot('b', { tables: [table('b', T1)] })
    const text = mysqlMigrationScript(plan(s, t), { schema: 'b', label: 'x / b' }, { label: 'x / a' })
    expect(text).toContain('USE `b`;')
    expect(text).toContain("DELIMITER //\nCREATE PROCEDURE `p`() BEGIN SELECT '$$'; END//\nDELIMITER ;")
    expect(text).toContain("sql_mode = 'ANSI'")
    expect(text).toContain('-- DROP TABLE `t`;')
  })
})
