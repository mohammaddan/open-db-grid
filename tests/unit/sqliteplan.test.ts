// SQLite plans, checked against what the built-in SQLite prints.

import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { parsePlan, type PlanDoc, type PlanNode } from '@shared/plan/plan'
import { looksLikeSqlitePlan, sqlitePlanLines, type SqlitePlanRow } from '@shared/plan/sqlitePlan'
import { numberProblem, sqliteConverter } from '@main/database/sqliteImport'

const db = new DatabaseSync(':memory:')
db.exec(`CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT);
  CREATE TABLE a(id INTEGER PRIMARY KEY, x, t TEXT, i INT, p INT);
  CREATE TABLE "my big table"(k TEXT, l INT, PRIMARY KEY (k, l)) WITHOUT ROWID;
  CREATE INDEX "a t" ON a(t, i);
  CREATE VIRTUAL TABLE f USING fts5(body)`)
const linesOf = (sql: string): string[] => sqlitePlanLines(db.prepare('EXPLAIN QUERY PLAN ' + sql).all() as unknown as SqlitePlanRow[])
const plan = (sql: string): PlanDoc => parsePlan(linesOf(sql).join('\n'))
const all = (n: PlanNode): PlanNode[] => [n, ...n.children.flatMap(all)]
const steps = (d: PlanDoc): PlanNode[] => all(d.root).slice(1)
const flags = (sql: string): string[] => steps(plan(sql)).flatMap((n) => n.hotspots.map((h) => `${h.kind} ${n.relation ?? ''}`.trim()))

describe('SQLite plans', () => {
  it('reads tables, indexes and conditions', () => {
    const d = plan(`SELECT * FROM a WHERE t = 'x' AND i > 1`)
    expect(d).toMatchObject({ stepsOnly: true, analyzed: false, nodeCount: 1 })
    expect(steps(d)[0]).toMatchObject({ title: 'Search with an index', relation: 'a', index: 'a t' })
    expect(steps(d)[0].details).toContainEqual(['Condition', 't=? AND i>?'])
    expect(steps(plan('SELECT * FROM a z WHERE id = 1'))[0]).toMatchObject({ title: 'Search by rowid', relation: 'z' })
    expect(steps(plan(`SELECT * FROM "my big table" WHERE k = 'a'`))[0]).toMatchObject({ title: 'Search by primary key', relation: 'my big table' })
    expect(steps(plan('SELECT t FROM a'))[0]).toMatchObject({ title: 'Scan with a covering index', index: 'a t' })
    expect(steps(plan(`SELECT * FROM f WHERE f MATCH 'x'`))[0]).toMatchObject({ title: 'Scan (virtual table)', relation: 'f' })
    expect(steps(plan('SELECT * FROM a LEFT JOIN p ON p.id = a.p'))[1].details[0][0]).toBe('Join')
  })
  it('keeps the tree', () => {
    const d = plan('SELECT x FROM a UNION SELECT name FROM p')
    expect(d.root.children).toHaveLength(1)
    expect(d.root.children[0].children.map((c) => c.children[0].relation)).toEqual(['a', 'p'])
    expect(steps(plan(`SELECT * FROM a WHERE t = 'x' OR id = 3`)).map((n) => n.relation).filter(Boolean)).toEqual(['a', 'a'])
  })
  it('flags what an index would save', () => {
    expect(flags('SELECT * FROM a')).toEqual(['seqscan a'])
    expect(flags('SELECT x, count(*) FROM a GROUP BY x ORDER BY 2')).toEqual(['seqscan a', 'temp', 'sort'])
    expect(flags('SELECT * FROM a ORDER BY t, x')).toEqual(['sort'])
    const auto = steps(plan('SELECT * FROM a a1 JOIN a a2 ON a1.x = a2.x')).at(-1)!
    expect(auto.hotspots).toEqual([{ kind: 'autoindex', text: expect.stringContaining('A real one on x would save that') }])
    expect(steps(plan('SELECT * FROM a, p')).at(-1)!.hotspots[0].text).toContain('again for each row')
  })
  it('flags nothing where no index could help', () => {
    for (const sql of [
      'SELECT 1',
      'VALUES (1), (2)',
      'SELECT max(id) FROM a',
      'SELECT * FROM a WHERE id = 1',
      `SELECT * FROM f WHERE f MATCH 'x'`,
      `SELECT * FROM json_each('[1]')`,
      'WITH RECURSIVE s(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM s WHERE n<5) SELECT * FROM s',
      `WITH m AS MATERIALIZED (SELECT * FROM a WHERE id = 1) SELECT * FROM m`
    ]) {
      expect([sql, flags(sql)]).toEqual([sql, []])
    }
  })
  it('does not take the alias of a CTE or view for a table', () => {
    const last = (sql: string): string => steps(plan(sql)).at(-1)!.hotspots[0].text
    expect(last('WITH m AS MATERIALIZED (SELECT * FROM a WHERE id = 1) SELECT * FROM m y')).toContain('If y is a table')
    expect(last('WITH m AS MATERIALIZED (SELECT * FROM a WHERE id = 1) SELECT * FROM m JOIN m m2')).toContain('If m2 is a table')
    expect(last('SELECT * FROM a')).toContain('If only some rows')
  })
  it('opens plans copied from the sqlite3 shell, old ones too', () => {
    const d = parsePlan('QUERY PLAN\n|--SCAN TABLE book AS b\n`--SEARCH TABLE author USING INTEGER PRIMARY KEY (rowid=?)\n')
    expect(steps(d)[0]).toMatchObject({ relation: 'book', alias: 'b' })
    expect(steps(d)[1]).toMatchObject({ relation: 'author' })
    expect(looksLikeSqlitePlan('|--SCAN a')).toBe(true)
  })
  it('leaves the plans of the other engines alone', () => {
    const pg = '        QUERY PLAN\n---------------------------\n Seq Scan on t  (cost=0.00..1.10 rows=10 width=4)\n(1 row)'
    expect(looksLikeSqlitePlan(pg)).toBe(false)
    expect(parsePlan(pg).root).toMatchObject({ relation: 't', totalCost: 1.1 })
    expect(parsePlan('-> Table scan on t  (cost=1 rows=3)').root.relation).toBe('t')
    expect(parsePlan(pg).stepsOnly).toBeUndefined()
  })
})

describe('values of a file', () => {
  it('are converted only where the column asks for it', () => {
    expect(sqliteConverter('')('42')).toBe(42n)
    expect(sqliteConverter('')('007')).toBe('007')
    expect(sqliteConverter('TEXT')('42')).toBe('42')
    expect(sqliteConverter('BOOLEAN')('Yes')).toBe(1n)
    expect(sqliteConverter('INT')('t')).toBe('t')
    expect(sqliteConverter('BLOB')('0x0G')).toBe('0x0G')
    expect(sqliteConverter('BLOB')('0x0A')).toEqual(new Uint8Array([10]))
  })
  it('are reported when a number column takes them as something else', () => {
    expect(numberProblem('INTEGER', 'abc')).toBe('text')
    expect(numberProblem('INTEGER', ' 1e3 ')).toBeNull()
    expect(numberProblem('BIGINT', '9223372036854775807')).toBeNull()
    expect(numberProblem('BIGINT', '9223372036854775808')).toBe('rounded')
    expect(numberProblem('DATE', '2024-01-01')).toBeNull()
    expect(numberProblem('DECIMAL(9,2)', '1,5')).toBe('text')
  })
})
