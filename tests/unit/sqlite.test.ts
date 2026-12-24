// SQLite's SQL: splitting, classifying, quoting, filters, paging, edits.

import { describe, expect, it } from 'vitest'
import { splitSqlStatements, statementAtOffset } from '@shared/sql/splitter'
import { classifyStatement, isReadOnlyBlocked, transactionControl } from '@shared/sql/classifier'
import { assessStatements } from '@shared/sql/safety'
import { buildBrowseSql, conditionToSql, type FilterCondition, type FilterOperator } from '@shared/sql/filters'
import { afterPredicate, orderByClause, orderTerms, orderValueColumns, reversed } from '@shared/sql/keyset'
import { isPlainNumber, isSqliteLiteral, pragmaInfo, sqliteAffinity, sqliteTokens } from '@shared/sql/sqliteTokens'
import { managesOwnTransaction, refusedInSqliteTransaction } from '@shared/sql/scriptTransaction'
import { buildSqliteDelete, buildSqliteInsert, buildSqliteUpdate, planSafeEdit } from '@shared/sql/editplanner'
import { formatSql } from '@shared/sql/formatter'
import { databaseLabel } from '@shared/models/connection'
import { DEFAULT_SETTINGS } from '@shared/models/settings'
import { locateSqliteError, sqlitePath, uniqueNames } from '@main/database/SqliteDriver'
import { checkConstraints } from '@main/database/sqliteMetadata'

const split = (sql: string): string[] => splitSqlStatements(sql, 'sqlite').map((s) => s.text)
const cond = (operator: FilterOperator, value = '', column = 'c'): string =>
  conditionToSql({ id: '1', connector: 'AND', column, operator, value, enabled: true } as FilterCondition, 'sqlite')

describe('splitting', () => {
  it('reads a backslash as an ordinary character', () => {
    expect(split(`SELECT 'C:\\'; SELECT 2`)).toEqual([`SELECT 'C:\\'`, 'SELECT 2'])
  })
  it('keeps semicolons inside every kind of quote', () => {
    expect(split('SELECT "a;b", `c;d`, [e;f], \'g;\'\'h\'; SELECT 2')).toHaveLength(2)
  })
  it('has no dollar quotes and no nested comments', () => {
    expect(split('SELECT $a; SELECT $$; SELECT 3')).toHaveLength(3)
    expect(split('/* a /* b */ SELECT 1; SELECT 2')).toEqual(['SELECT 1', 'SELECT 2'])
  })
  it('keeps a trigger body whole, with CASE inside', () => {
    const trg = `CREATE TEMP TRIGGER t AFTER INSERT ON a BEGIN
      UPDATE a SET x = CASE WHEN 1 THEN 2 ELSE 3 END;
      DELETE FROM b; -- done
    END`
    expect(split(`${trg}; SELECT 1;`)).toEqual([trg, 'SELECT 1'])
    expect(split(`CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END; BEGIN; COMMIT`)).toHaveLength(3)
  })
  it('does not take other CREATE statements or BEGIN for a trigger', () => {
    expect(split('CREATE TABLE trigger_log(a); BEGIN; INSERT INTO trigger_log VALUES(1); END; SELECT 1')).toHaveLength(5)
  })
  it('gives positions that point into the script', () => {
    const sql = '-- first\nSELECT 1;\n\n/* two */ SELECT 2'
    const s = splitSqlStatements(sql, 'sqlite')
    expect(sql.slice(s[1].start, s[1].end)).toContain('SELECT 2')
    expect(statementAtOffset(sql, sql.length, 'sqlite')?.text).toBe('SELECT 2')
    expect(split('-- only a comment\n;;')).toEqual([])
  })
})

describe('classifying', () => {
  const kind = (sql: string): string => classifyStatement(sql, 'sqlite').kind
  it('knows its statements', () => {
    expect(kind('REPLACE INTO t VALUES (1)')).toBe('INSERT')
    expect(kind('WITH x AS (SELECT 1) DELETE FROM t')).toBe('DELETE')
    expect(kind('[a]')).toBe('UNKNOWN')
    expect(kind('ATTACH \'x\' AS y')).toBe('UTILITY')
    expect(kind('REINDEX')).toBe('ANALYZE_TABLE')
    expect(kind('END')).toBe('COMMIT')
  })
  it('tells reading PRAGMAs from those that set something', () => {
    expect(kind('PRAGMA table_info(t)')).toBe('SHOW')
    expect(kind('PRAGMA user_version')).toBe('SHOW')
    expect(kind('PRAGMA foreign_keys = off')).toBe('SET')
    expect(kind('PRAGMA main.user_version = 5')).toBe('UTILITY')
    expect(pragmaInfo('PRAGMA "main".journal_mode(wal)')).toEqual({ name: 'journal_mode', effect: 'file' })
  })
  it('blocks what a read-only connection may not run, VACUUM INTO included', () => {
    for (const sql of ['VACUUM INTO \'x.db\'', 'DROP TABLE t', 'REINDEX', 'CREATE TEMP TABLE t(a)']) {
      expect(isReadOnlyBlocked(sql, 'sqlite').blocked).toBe(true)
    }
    expect(isReadOnlyBlocked('PRAGMA table_info(t)', 'sqlite').blocked).toBe(false)
  })
  it('confirms file changes on production, not reads', () => {
    const ctx = { dialect: 'sqlite' as const, readOnly: false, production: true, protection: DEFAULT_SETTINGS.protection }
    expect(assessStatements(['PRAGMA user_version = 3'], ctx).action).toBe('confirm')
    expect(assessStatements(['PRAGMA table_info(t)', 'SAVEPOINT a', 'RELEASE a', 'EXPLAIN QUERY PLAN DELETE FROM t'], ctx).action).toBe('run')
    expect(assessStatements(['DELETE FROM t'], { ...ctx, production: false }).action).toBe('confirm')
  })
  it('sees transactions', () => {
    expect(transactionControl('BEGIN IMMEDIATE')).toBe('begin')
    expect(transactionControl('ROLLBACK TO a')).toBeNull()
    const trigger = split('CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END; SELECT 1')
    expect(managesOwnTransaction(trigger)).toBe(false)
    expect(refusedInSqliteTransaction('PRAGMA foreign_keys=OFF')).toContain('no effect')
    expect(refusedInSqliteTransaction('VACUUM')).toContain('cannot run')
    expect(refusedInSqliteTransaction('PRAGMA foreign_keys')).toBeNull()
    expect(refusedInSqliteTransaction('DROP TABLE t')).toBeNull()
  })
})

describe('filters', () => {
  it('looks for a number and its text', () => {
    expect(cond('=', '42')).toBe(`"c" IN (42, '42')`)
    expect(cond('!=', '42')).toBe(`"c" NOT IN (42, '42')`)
    expect(cond('>', '1.5')).toBe('"c" > 1.5')
    expect(cond('in', '1, x')).toBe(`"c" IN (1, '1', 'x')`)
  })
  it('leaves text that only looks like a number alone', () => {
    for (const v of ['007', '1.50', '1e5', '+1', '-0', '99999999999999999999', '0x1F']) {
      expect(isPlainNumber(v)).toBe(false)
      expect(cond('=', v)).toBe(`"c" = '${v}'`)
    }
  })
  it('escapes quotes and wildcards, and no backslashes', () => {
    expect(cond('=', `a'b\\`)).toBe(`"c" = 'a''b\\'`)
    expect(cond('contains', '5%_\\')).toBe(`CAST("c" AS TEXT) LIKE '%5\\%\\_\\\\%' ESCAPE '\\'`)
    expect(buildBrowseSql('main', 'a"b', [], 'sqlite')).toBe('SELECT * FROM "main"."a""b"')
  })
})

describe('paging', () => {
  it('orders and compares by exact literals', () => {
    const terms = orderTerms(['rowid'], { column: 'n', direction: 'desc' })
    expect(orderByClause(terms, 'sqlite')).toBe('"n" DESC NULLS FIRST, "rowid" ASC')
    expect(orderByClause(reversed(terms), 'sqlite')).toBe('"n" ASC NULLS LAST, "rowid" DESC')
    expect(orderValueColumns(terms, 'k', 'sqlite')).toBe('quote("n") AS "k0", quote("rowid") AS "k1"')
    expect(afterPredicate(orderTerms(['rowid']), ['5'], 1, 'sqlite')).toEqual({ sql: '"rowid" > 5', params: [] })
    expect(afterPredicate(terms, [`'it''s'`, '7'], 1, 'sqlite').sql).toContain(`"n" < 'it''s'`)
  })
  it('takes nothing but literals back', () => {
    for (const ok of ['5', '-1.5e-10', '9.0e+999', "'a''b\nc'", "X'00FF'", "''"]) expect(isSqliteLiteral(ok)).toBe(true)
    for (const bad of ["'a' OR 1", "'a'b'", '1; DROP TABLE t', 'abc', "X'0'", '', '(1)']) {
      expect(isSqliteLiteral(bad)).toBe(false)
      expect(() => afterPredicate(orderTerms(['rowid']), [bad], 1, 'sqlite')).toThrow()
    }
  })
})

describe('editing', () => {
  const plan = (sql: string, columns: string[]): ReturnType<typeof planSafeEdit> =>
    planSafeEdit({
      sql,
      dialect: 'sqlite',
      isSelectish: true,
      resultColumns: columns.map((name) => ({ name, dataType: '', nullable: true })),
      lookup: async (schema, table) => ({
        schema: schema ?? 'main',
        columns: [
          { name: 'id', dataType: 'INTEGER', pk: true, nullable: false },
          { name: table, dataType: 'TEXT', pk: false, nullable: true }
        ]
      })
    })
  it('finds the table in any quotes', async () => {
    for (const [from, table] of [
      ['[a b]', 'a b'],
      ['main."x"', 'x'],
      ['`q``r`', 'q`r'],
      ['main . t WHERE 1', 't']
    ]) {
      const p = await plan(`SELECT * FROM ${from}`, ['id', table])
      expect(p).toMatchObject({ editable: true, table, schema: 'main', pkColumns: ['id'] })
    }
  })
  it('builds statements for one row', () => {
    expect(buildSqliteUpdate('main', 't', [{ column: 'a', value: 'x' }], [{ column: 'id', values: [1n] }])).toEqual({
      sql: 'UPDATE "main"."t" SET "a" = ? WHERE "id" = ?',
      params: ['x', 1n]
    })
    expect(buildSqliteDelete('main', 't', [{ column: 'id', values: ['0x01', 'blob'] }])?.sql).toBe('DELETE FROM "main"."t" WHERE "id" IN (?, ?)')
    expect(buildSqliteDelete('main', 't', [{ column: 'id', values: [null] }])).toBeNull()
    expect(buildSqliteDelete('main', 't', [])).toBeNull()
    expect(buildSqliteInsert('main', 't', []).sql).toBe('INSERT INTO "main"."t" DEFAULT VALUES')
  })
})

describe('error places', () => {
  /** fails as SQLite does: the first FORM is wrong, wherever the text is cut after it */
  const at = async (sql: string, message: string, wrongAt?: number): Promise<number | undefined> =>
    locateSqliteError(sql, message, async (cut) => {
      throw new Error(wrongAt !== undefined && cut.length > wrongAt ? message : 'incomplete input')
    })
  it('finds the right one of several equal tokens', async () => {
    const sql = `SELECT ',' , a FROM t WHERE , b`
    const wrong = sql.lastIndexOf(',')
    expect(await at(sql, 'near ",": syntax error', wrong)).toBe(wrong + 1)
  })
  it('marks a missing column only when there is one candidate', async () => {
    expect(await at('SELECT a, nope FROM t', 'no such column: nope')).toBe(11)
    expect(await at('SELECT t."nope" FROM t', 'no such column: t.nope')).toBe(10)
    expect(await at('SELECT nope, nope FROM t', 'no such column: nope')).toBeUndefined()
    expect(await at('SELECT "x"', 'no such column: "x" - should this be a string literal in single-quotes?')).toBe(8)
  })
  it('marks open text and the end', async () => {
    expect(await at('SELECT #', 'unrecognized token: "#"')).toBe(8)
    expect(await at("SELECT 'abc", `unrecognized token: "'abc"`)).toBe(8)
    expect(await at('SELECT (  ', 'incomplete input')).toBe(9)
  })
})

describe('small things', () => {
  it('knows type affinity', () => {
    expect(['BIGINT', 'VARCHAR(9)', '', 'BLOB', 'DOUBLE', 'DECIMAL(9,2)', 'POINT'].map(sqliteAffinity)).toEqual([
      'integer', 'text', 'none', 'none', 'real', 'numeric', 'integer'
    ])
  })
  it('reads tokens to the end of anything', () => {
    for (const sql of ["'", '"', '[', '`', "x'", '/*', '--', '?1 :a @b $c', '.', '1.', '1e', '€uro', '0x1f']) {
      const t = sqliteTokens(sql)
      expect(t.map((x) => x.text).join('').length).toBe(sql.replace(/\s/g, '').length)
    }
  })
  it('numbers repeated result columns', () => {
    expect(uniqueNames(['id', 'id', 'x', 'id'])).toEqual(['id', 'id (2)', 'x', 'id (3)'])
    expect(uniqueNames(['id', 'id', 'id (2)'])).toEqual(['id', 'id (3)', 'id (2)'])
  })
  it('wants a full path', () => {
    expect(sqlitePath('~/a.db')).toMatch(/^\/.*\/a\.db$/)
    expect(() => sqlitePath('a.db')).toThrow(/full path/)
    expect(() => sqlitePath(' ')).toThrow(/Choose/)
    expect(databaseLabel('sqlite', '/home/x/shop.db')).toBe('shop.db')
    expect(databaseLabel('sqlite', 'C:\\data\\shop.db')).toBe('shop.db')
    expect(databaseLabel('postgresql', 'a/b')).toBe('a/b')
  })
  it('reads CHECK constraints from the table statement', () => {
    expect(checkConstraints(`CREATE TABLE t (a INT CHECK (a > (0)), "check" TEXT, CONSTRAINT "ok ay" CHECK (b <> ')') -- CHECK (no)\n)`)).toEqual([
      { name: null, definition: 'CHECK (a > (0))' },
      { name: 'ok ay', definition: "CHECK (b <> ')')" }
    ])
  })
  it('formats with its own rules', () => {
    expect(formatSql({ sql: 'select [a b] from `t`', dialect: 'sqlite', settings: DEFAULT_SETTINGS.formatting })).toMatch(/\[a b\]/)
  })
})
