// SQLite schema diff: what the Safety settings make of a plan, and the script.
// The round trips on real files are in tests/integration/sqlite-diff.test.ts.

import { describe, expect, it } from 'vitest'
import { assessDesign } from '@shared/design/tableDesign'
import { sqliteDesignOf } from '@shared/design/sqliteDesign'
import { planSqliteMigration, sqliteMigrationScript, type SqliteMigration } from '@shared/diff/sqliteDiff'
import type { SchemaSnapshot } from '@shared/diff/snapshot'

function snapshot(tables: Record<string, string>, views: Record<string, string> = {}): SchemaSnapshot {
  return {
    database: 'x.db', schema: 'main', version: 0, tables: [], views: [], sequences: [], enums: [], functions: [], deps: [],
    extensions: [], schemaExtensions: [], notCompared: [],
    sqlite: {
      tables: Object.entries(tables).map(([name, create]) => ({
        ...sqliteDesignOf('main', name, { create, triggers: [], tempTriggers: [], tempName: `odg_new_${name}`, analyzed: false }, []),
        estimatedRows: 1200
      })),
      views: Object.entries(views).map(([name, sql]) => ({ name, sql, triggers: [] })),
      hidden: [], shadows: [], catalog: ''
    }
  }
}
const protection = { confirmDangerous: true, blockDestructiveDDL: true } as Parameters<typeof assessDesign>[1]['protection']
const judge = (p: SqliteMigration, readOnly = false): string =>
  assessDesign({ ...p, after: [], errors: [] }, { dialect: 'sqlite', readOnly, production: false, protection }).action

describe('sqlite schema diff', () => {
  const source = snapshot({ t: 'CREATE TABLE t(a TEXT)' }, { v: 'CREATE VIEW v AS SELECT 2' })

  it('does not take a rebuild or a replaced view for a destructive change', () => {
    const p = planSqliteMigration(source, snapshot({ t: 'CREATE TABLE t(a INT)' }, { v: 'CREATE VIEW v AS SELECT 1' }), { includeDrops: true })
    expect(p.statements.map((s) => s.op)).toContain('rebuild-create')
    expect(judge(p)).toBe('run')
    expect(judge(p, true)).toBe('block')
  })

  it('takes a dropped column, table or view for one', () => {
    for (const target of [
      snapshot({ t: 'CREATE TABLE t(a TEXT, b)' }, { v: 'CREATE VIEW v AS SELECT 2' }),
      snapshot({ t: 'CREATE TABLE t(a TEXT)', u: 'CREATE TABLE u(a)' }, { v: 'CREATE VIEW v AS SELECT 2' }),
      snapshot({ t: 'CREATE TABLE t(a TEXT)' }, { v: 'CREATE VIEW v AS SELECT 2', w: 'CREATE VIEW w AS SELECT 1' })
    ]) {
      expect(judge(planSqliteMigration(source, target, { includeDrops: true }))).toBe('block')
      expect(planSqliteMigration(source, target, { includeDrops: false }).statements).toEqual([])
    }
  })

  it('writes a script with the leftovers as comments', () => {
    const p = planSqliteMigration(source, snapshot({ t: 'CREATE TABLE t(a TEXT)', u: 'CREATE TABLE u(a)' }), { includeDrops: false })
    expect(sqliteMigrationScript(p, { label: 'live\nfile' }, { label: 'dev' })).toBe(
      '-- Changes live file to match dev\n\nBEGIN IMMEDIATE;\n\nCREATE VIEW "main".v AS SELECT 2;\n\nCOMMIT;\n\n' +
        '-- Only in the target, so left alone. To drop them too:\n-- DROP TABLE "main"."u";\n'
    )
  })
})
