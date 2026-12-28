import { describe, expect, it } from 'vitest'
import {
  blockOf,
  blockStarts,
  describeOutcome,
  managesOwnTransaction,
  mayEndMysqlTransaction,
  refusedInMysqlScript,
  refusedInMysqlTransaction,
  refusedInTransaction
} from '@shared/sql/scriptTransaction'
import { splitSqlStatements } from '@shared/sql/splitter'

describe('managesOwnTransaction', () => {
  it('spots scripts that begin, end or prepare transactions themselves', () => {
    for (const s of ['BEGIN', 'start transaction isolation level serializable', 'COMMIT', 'end', 'ROLLBACK', 'abort',
      'COMMIT AND CHAIN', 'rollback and chain', 'PREPARE TRANSACTION \'x\'', "COMMIT PREPARED 'x'", "ROLLBACK PREPARED 'x'"])
      expect(managesOwnTransaction(['select 1', s]), s).toBe(true)
  })

  it('leaves savepoints and ordinary statements to the wrapper', () => {
    expect(managesOwnTransaction(['SAVEPOINT a', 'ROLLBACK TO SAVEPOINT a', 'RELEASE a', "PREPARE q AS SELECT 1", 'select 1'])).toBe(false)
  })
})

describe('refusedInTransaction', () => {
  const refused = (sql: string, version = 160000): string | null => refusedInTransaction(sql, version)
  it('names what PostgreSQL will not run in a transaction block', () => {
    expect(refused('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS i ON t (a)')).toBe('CREATE INDEX CONCURRENTLY')
    expect(refused('drop index concurrently i')).toBe('DROP INDEX CONCURRENTLY')
    expect(refused('REINDEX (VERBOSE) TABLE CONCURRENTLY t')).toBe('REINDEX CONCURRENTLY')
    expect(refused('reindex database x')).toBe('REINDEX DATABASE')
    expect(refused('VACUUM (ANALYZE) t')).toBe('VACUUM')
    expect(refused('create database x')).toBe('CREATE DATABASE')
    expect(refused('ALTER SYSTEM SET work_mem = 1')).toBe('ALTER SYSTEM')
    expect(refused('CLUSTER')).toBe('CLUSTER without a table')
    expect(refused("ALTER TYPE mood ADD VALUE 'x'", 110005)).toMatch(/before PostgreSQL 12/)
  })

  it('lets everything else run', () => {
    for (const sql of ['CREATE INDEX i ON t (a)', "ALTER TYPE mood ADD VALUE 'x'", 'CLUSTER t USING i', 'REINDEX TABLE t',
      'REFRESH MATERIALIZED VIEW CONCURRENTLY m', 'ANALYZE t', "select 'VACUUM'", 'CREATE TABLE concurrently (a int)'])
      expect(refused(sql), sql).toBeNull()
  })
})

describe('MySQL', () => {
  it('refuses what commits by itself', () => {
    const cases: Record<string, string> = {
      'CREATE TABLE t (a int)': 'CREATE TABLE',
      "create definer=`a`@`b` procedure p() select 1": 'CREATE PROCEDURE',
      'ALTER TABLE tmp ADD b int': 'ALTER TABLE',
      'drop view v': 'DROP VIEW',
      'TRUNCATE t': 'TRUNCATE',
      'RENAME TABLE a TO b': 'RENAME TABLE',
      '/*!40000 ALTER TABLE `t` DISABLE KEYS */': 'ALTER TABLE',
      '# note\nGRANT SELECT ON *.* TO a': 'GRANT',
      'LOCK TABLES t WRITE': 'LOCK TABLES',
      'UNLOCK TABLES': 'UNLOCK TABLES',
      'LOAD INDEX INTO CACHE t': 'LOAD INDEX',
      "SET PASSWORD = 'x'": 'SET PASSWORD',
      'SET DEFAULT ROLE ALL TO a': 'SET DEFAULT ROLE',
      'FLUSH TABLES': 'FLUSH',
      'RESET BINARY LOGS AND GTIDS': 'RESET',
      'STOP REPLICA': 'STOP',
      'CHECK TABLE t': 'CHECK'
    }
    for (const [sql, what] of Object.entries(cases)) {
      expect(refusedInMysqlTransaction(sql), sql).toBe(`MySQL commits at once for ${what}, so it can't be undone`)
    }
    for (const sql of ['SET autocommit = 1', 'set @a = 1, @@session.autocommit=0', 'SET SESSION autocommit=0', "XA START 'x'", '/*! COMMIT */', 'SET TRANSACTION READ ONLY'])
      expect(refusedInMysqlTransaction(sql), sql).toBeTruthy()
  })

  it('lets the rest run', () => {
    for (const sql of ['INSERT INTO t VALUES (1)', 'CREATE TEMPORARY TABLE a (x int)', 'DROP TEMPORARY TABLE a', "LOAD DATA INFILE 'x' INTO TABLE t",
      'LOCK INSTANCE FOR BACKUP', 'CALL p()', 'EXECUTE s', 'SET @autocommit = 1', "SET @a = 'autocommit'", 'SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED',
      "SELECT 'DROP TABLE t'", 'RESET PERSIST', 'CHECKSUM TABLE t'])
      expect(refusedInMysqlTransaction(sql), sql).toBeNull()
  })

  it('looks after statements that could commit from inside', () => {
    expect(['CALL p()', 'EXECUTE s', "LOAD DATA INFILE 'x' INTO TABLE t", 'HANDLER t OPEN'].map(mayEndMysqlTransaction)).toEqual([true, true, true, true])
    expect(['INSERT INTO t VALUES (1)', '(SELECT 1)', 'with x as (select 1) select * from x', 'SAVEPOINT a', '/*! SELECT */ 1'].map(mayEndMysqlTransaction)).toEqual(
      [false, false, false, false, false]
    )
  })

  it('only goes back to savepoints of the same script and block', () => {
    expect(refusedInMysqlScript(['SAVEPOINT a', 'DELETE FROM t', 'ROLLBACK WORK TO SAVEPOINT `A`;', 'RELEASE SAVEPOINT a'])).toBeNull()
    expect(refusedInMysqlScript(['DELETE FROM t', 'ROLLBACK TO mine'])).toEqual({ index: 1, reason: "savepoint mine isn't set earlier in this script" })
    expect(refusedInMysqlScript(['SAVEPOINT a', 'SELECT 1', 'ROLLBACK TO a'], [0, 2])?.reason).toBe("savepoint a isn't set earlier in this block")
    expect(refusedInMysqlScript(['SAVEPOINT odg_script'])?.index).toBe(0)
  })

  it('knows its own transaction words, also where a comment hides them', () => {
    for (const s of ['# end\nCOMMIT', '/*!50000 COMMIT */', 'START TRANSACTION', "XA START 'x'", 'ROLLBACK'])
      expect(managesOwnTransaction(['select 1', s], 'mysql'), s).toBe(true)
    expect(managesOwnTransaction(['START REPLICA', 'ROLLBACK TO a', 'SAVEPOINT a'], 'mysql')).toBe(false)
  })

  it('never says "nothing was changed" when something may have been', () => {
    const notUndone = 'changes to tables without transactions (MyISAM, for example)'
    expect(describeOutcome({ scope: 'own', state: 'rolled-back', notUndone })).toBe(`Rolled back. Not undone: ${notUndone}.`)
    expect(describeOutcome({ scope: 'savepoint', state: 'all-undone' })).toMatch(/whole open transaction was undone, including what you did before/)
    expect(describeOutcome({ scope: 'own', state: 'ended' })).toMatch(/may be saved/)
  })
})

describe('blocks', () => {
  it('starts a block at each -- @block line', () => {
    const sql = 'create table a (x int);\n-- @block\ninsert into a values (1);\ninsert into a values (2);\n  -- @block: seed\n-- more\nselect 1;'
    const statements = splitSqlStatements(sql)
    const starts = blockStarts(sql, statements)
    expect(starts).toEqual([0, 1, 3])
    expect(blockOf(starts, statements.length)).toEqual([0, 1, 1, 2])
  })

  it('has no blocks without markers, or a marker inside a statement', () => {
    const sql = "select 1;\nselect '-- @block';\nselect 2 -- @block\n;"
    expect(blockStarts(sql, splitSqlStatements(sql))).toEqual([])
  })
})

describe('describeOutcome', () => {
  it('says what was kept', () => {
    expect(describeOutcome({ scope: 'own', state: 'committed' })).toBe('Committed as one transaction')
    expect(describeOutcome({ scope: 'own', state: 'rolled-back' })).toBe('Rolled back: nothing was changed')
    expect(describeOutcome({ scope: 'own', state: 'partial', blocks: 3, blocksDone: 2 })).toBe(
      'Block 3 failed and was undone. Blocks 1–2 ran and are not committed yet: commit or roll back.'
    )
    expect(describeOutcome({ scope: 'savepoint', state: 'partial', blocks: 2, blocksDone: 1 })).toBe(
      'Block 2 failed and was undone. Block 1 ran inside your open transaction.'
    )
  })
})
