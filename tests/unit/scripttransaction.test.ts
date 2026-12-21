import { describe, expect, it } from 'vitest'
import { blockOf, blockStarts, describeOutcome, managesOwnTransaction, refusedInTransaction } from '@shared/sql/scriptTransaction'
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
