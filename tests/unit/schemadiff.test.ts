import { describe, expect, it } from 'vitest'
import { diffSchemas, migrationScript, planMigration } from '@shared/diff/schemaDiff'
import { diffLines } from '@shared/diff/lineDiff'
import type { SchemaSnapshot, SnapshotTable, SnapshotView } from '@shared/diff/snapshot'
import { emptyTable, newColumn, newConstraint } from '@shared/design/tableDesign'
import { splitSqlStatements } from '@shared/sql/splitter'

const snap = (schema: string, p: Partial<SchemaSnapshot> = {}): SchemaSnapshot => ({
  database: 'db', schema, version: 160004, tables: [], views: [], sequences: [], enums: [], functions: [],
  deps: [], extensions: [], schemaExtensions: [], notCompared: [], ...p
})
const table = (schema: string, name: string, cols: Record<string, string>, rows = 0): SnapshotTable => ({
  partitionBy: '',
  triggers: [],
  design: {
    ...emptyTable(schema), name, originalName: name, estimatedRows: rows,
    columns: Object.entries(cols).map(([n, type], i) => ({ ...newColumn('a' + (i + 1)), name: n, type }))
  }
})
const view = (name: string, body: string, columns: SnapshotView['columns'], p: Partial<SnapshotView> = {}): SnapshotView => ({
  name, body, columns, materialized: false, options: '', comment: '', indexes: [], triggers: [], hasGrants: false, ...p
})
const mood = (...labels: string[]): Partial<SchemaSnapshot> => ({ enums: [{ name: 'mood', labels, comment: '' }] })
const plan = (s: SchemaSnapshot, t: SchemaSnapshot, includeDrops = false): ReturnType<typeof planMigration> => planMigration(s, t, { includeDrops })

describe('diffSchemas', () => {
  it('ignores column order and row counts', () => {
    const s = snap('s', { tables: [table('s', 't', { a: 'int', b: 'text' }, 5)] })
    const t = snap('t', { tables: [table('t', 't', { b: 'text', a: 'int' }, 900)] })
    expect(diffSchemas(s, t).map((d) => d.status)).toEqual(['same'])
    expect(plan(s, t).statements).toEqual([])
  })

  it('says which side has what', () => {
    const s = snap('s', { tables: [table('s', 'a', { x: 'int' }), table('s', 'c', { x: 'int' })] })
    const t = snap('t', { tables: [table('t', 'b', { x: 'int' }), table('t', 'c', { x: 'text' })] })
    expect(diffSchemas(s, t).map((d) => `${d.name} ${d.status}`)).toEqual(['a added', 'b removed', 'c changed'])
  })
})

describe('planMigration', () => {
  it('creates tables in the target schema, never in the source', () => {
    const p = plan(snap('s', { tables: [table('s', 'a', { x: 'int' })] }), snap('t'))
    expect(p.statements).toEqual(['CREATE TABLE "t"."a" (\n  "x" int\n)'])
  })

  it('adds enum values next to neighbours that exist by then, before the transaction', () => {
    const p = plan(snap('s', mood('z', 'y', 'a', 'n', 'm', 'b')), snap('t', mood('a', 'b')))
    expect(p.before.map((x) => x.replace('ALTER TYPE "t"."mood" ADD VALUE IF NOT EXISTS ', ''))).toEqual([
      "'z' BEFORE 'a'", "'y' AFTER 'z'", "'n' AFTER 'a'", "'m' AFTER 'n'"
    ])
    expect(p.statements).toEqual([])
    const script = migrationScript(p, { schema: 't', label: 't' }, { schema: 's', label: 's' })
    expect(splitSqlStatements(script)).toHaveLength(4)
  })

  it('casts explicitly where PostgreSQL needs it, but never to a type that cuts data off', () => {
    const using = (from: string, to: string, e: Partial<SchemaSnapshot> = {}): string =>
      plan(snap('s', { ...e, tables: [table('s', 't', { c: to })] }), snap('t', { ...e, tables: [table('t', 't', { c: from })] })).statements.join()
    expect(using('text', 'integer')).toContain('USING "c"::integer')
    expect(using('text', 'character varying(5)')).not.toContain('USING')
    expect(using('numeric(10,2)', 'numeric(8,2)')).not.toContain('USING')
    expect(using('integer', 'mood', mood('a'))).toContain('USING "c"::text::mood')
  })

  it('replaces a view that only gains columns, rebuilds one that loses them with everything on it', () => {
    const c = (...n: string[]): SnapshotView['columns'] => n.map((name) => ({ name, type: 'int' }))
    const t = snap('t', {
      views: [view('v', 'SELECT 1 a, 2 b', c('a', 'b')), view('w', 'SELECT a FROM v', c('a'), { hasGrants: true })],
      deps: [{ from: 'view:w', to: 'view:v', column: 'a' }]
    })
    const w = view('w', 'SELECT a FROM v', c('a'))
    const more = plan(snap('s', { views: [view('v', 'SELECT 1 a, 2 b, 3 c', c('a', 'b', 'c')), w], deps: t.deps }), t)
    expect(more.statements).toEqual(['CREATE OR REPLACE VIEW "v" AS\nSELECT 1 a, 2 b, 3 c'])
    const less = plan(snap('s', { views: [view('v', 'SELECT 1 a', c('a')), w], deps: t.deps }), t)
    expect(less.statements).toEqual(['DROP VIEW "w"', 'DROP VIEW "v"', 'CREATE VIEW "v" AS\nSELECT 1 a', 'CREATE VIEW "w" AS\nSELECT a FROM v'])
    expect(less.warnings.join()).toContain('privileges granted on them are lost: w')
  })

  it('renames a constraint that only has another name', () => {
    const withPk = (schema: string, name: string): SnapshotTable => {
      const x = table(schema, 't', { id: 'int' })
      x.design.constraints = [{ ...newConstraint('c:' + name, 'p'), name, originalName: name, columns: ['a1'], definition: 'PRIMARY KEY (id)' }]
      return x
    }
    expect(plan(snap('s', { tables: [withPk('s', 'pk_new')] }), snap('t', { tables: [withPk('t', 't_pkey')] })).statements).toEqual([
      'ALTER TABLE "t"."t" RENAME CONSTRAINT "t_pkey" TO "pk_new"'
    ])
  })

  it('keeps removals out of the statements unless asked', () => {
    const s = snap('s', { tables: [table('s', 't', { a: 'int' })] })
    const t = snap('t', { tables: [table('t', 't', { a: 'int', b: 'int' }), table('t', 'old', { a: 'int' })] })
    expect(plan(s, t)).toMatchObject({ statements: [], removals: ['ALTER TABLE "t" DROP COLUMN "b"', 'DROP TABLE "old"'] })
    expect(plan(s, t, true)).toMatchObject({ statements: ['ALTER TABLE "t" DROP COLUMN "b"', 'DROP TABLE "old"'], removals: [] })
  })

  it('warns about what the text comparison cannot see', () => {
    const f = { name: 'f', args: '', procedure: false, result: 'int', params: '', defaults: 0, comment: '', hasGrants: false, definition: 'CREATE OR REPLACE FUNCTION f() … select 1 from dev.t' }
    const w = plan(snap('dev', { functions: [f], extensions: ['citext'], version: 150000 }), snap('prod')).warnings.join('\n')
    expect(w).toMatch(/Installed in the source database only: citext/)
    expect(w).toMatch(/different PostgreSQL versions \(16 and 15\)/)
    expect(w).toMatch(/name the schema "dev" in their code: f/)
  })
})

describe('diffLines', () => {
  it('aligns equal lines and pairs changed ones', () => {
    expect(diffLines('a\nb\nc\nd', 'a\nB\nc\nx\nd')).toEqual([
      { kind: 'same', left: 'a', right: 'a' },
      { kind: 'changed', left: 'b', right: 'B' },
      { kind: 'same', left: 'c', right: 'c' },
      { kind: 'right', left: null, right: 'x' },
      { kind: 'same', left: 'd', right: 'd' }
    ])
    expect(diffLines('', 'a')).toEqual([{ kind: 'right', left: null, right: 'a' }])
  })
})
