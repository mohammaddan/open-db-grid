import { describe, expect, it } from 'vitest'
import { assessStatements, type SafetyContext } from '@shared/sql/safety'

const ctx = (over: Partial<SafetyContext> = {}): SafetyContext => ({
  readOnly: false,
  production: false,
  protection: { confirmDangerous: true, blockDestructiveDDL: false },
  ...over
})

describe('assessStatements', () => {
  it('runs ordinary statements without asking', () => {
    expect(assessStatements(['select 1', 'update t set a = 1 where id = 2'], ctx())).toEqual({
      action: 'run'
    })
  })

  it('checks every statement, not just the first', () => {
    const v = assessStatements(['BEGIN', 'DELETE FROM users', 'ROLLBACK'], ctx())
    expect(v.action).toBe('confirm')
    if (v.action !== 'confirm') return
    expect(v.flagged).toHaveLength(1)
    expect(v.flagged[0]).toMatchObject({ index: 1, kind: 'DELETE' })
  })

  it('collects every dangerous statement into one confirmation', () => {
    const v = assessStatements(['drop table a', 'select 1', 'truncate b'], ctx())
    expect(v.action === 'confirm' && v.flagged.map((f) => f.index)).toEqual([0, 2])
  })

  it('skips the danger prompt when confirmDangerous is off', () => {
    const off = ctx({ protection: { confirmDangerous: false, blockDestructiveDDL: false } })
    expect(assessStatements(['drop table a'], off).action).toBe('run')
  })

  it('blocks writes anywhere in the batch on read-only connections', () => {
    const v = assessStatements(['select 1', 'insert into t values (1)'], ctx({ readOnly: true }))
    expect(v.action).toBe('block')
    if (v.action === 'block') expect(v.statement.index).toBe(1)
  })

  it('treats dropping a column as destructive, and other ALTER … DROPs not', () => {
    const block = ctx({ protection: { confirmDangerous: true, blockDestructiveDDL: true } })
    for (const sql of [
      'ALTER TABLE "t" DROP COLUMN "b"',
      'alter table if exists only s."t" drop b',
      'ALTER TABLE t ADD c numeric(1,2) DEFAULT f(1, 2), DROP IF EXISTS b'
    ]) {
      expect(assessStatements([sql], block).action, sql).toBe('block')
      expect(assessStatements([sql], ctx()).action, sql).toBe('confirm')
    }
    for (const sql of [
      'ALTER TABLE t DROP CONSTRAINT c',
      'ALTER TABLE t ALTER COLUMN a DROP DEFAULT, ALTER b DROP NOT NULL',
      'ALTER TABLE "drop" ADD "drop" int'
    ])
      expect(assessStatements([sql], block).action, sql).toBe('run')
  })

  it('honours blockDestructiveDDL', () => {
    const block = ctx({ protection: { confirmDangerous: true, blockDestructiveDDL: true } })
    expect(assessStatements(['select 1', 'DROP TABLE a'], block).action).toBe('block')
    expect(assessStatements(['delete from a'], block).action).toBe('confirm')
  })

  it('asks before any write on a production connection', () => {
    const prod = ctx({ production: true })
    expect(assessStatements(['select 1', 'show search_path', 'begin', 'commit'], prod).action).toBe('run')
    const v = assessStatements(['update t set a = 1 where id = 2'], prod)
    expect(v.action === 'confirm' && v.flagged[0].reason).toMatch(/production/)
  })

  it('fails closed on unrecognised commands in production', () => {
    expect(assessStatements(['REINDEX TABLE t'], ctx({ production: true })).action).toBe('confirm')
    expect(assessStatements(['REINDEX TABLE t'], ctx()).action).toBe('run')
  })

  it('looks inside EXPLAIN ANALYZE, which executes its statement', () => {
    expect(assessStatements(['explain analyze delete from users'], ctx()).action).toBe('confirm')
    expect(assessStatements(['explain (analyze, buffers) select 1'], ctx({ production: true })).action).toBe('run')
    expect(assessStatements(['explain delete from users'], ctx({ production: true })).action).toBe('run')
  })

  it('only counts a WHERE that belongs to the DELETE/UPDATE itself', () => {
    for (const sql of [
      "update users set name = (select 'x' where true)",
      'with c as (select 1 where true) delete from users',
      "update t set note = 'where'",
      'delete from t -- where id = 1'
    ]) {
      expect(assessStatements([sql], ctx()).action, sql).toBe('confirm')
    }
    for (const sql of [
      'delete from t where id in (select id from u)',
      'with c as (select 1) update t set a = 1 where id = 2'
    ]) {
      expect(assessStatements([sql], ctx()).action, sql).toBe('run')
    }
  })
})
