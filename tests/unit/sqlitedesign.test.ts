// The SQLite side of the table designer: reading CREATE TABLE and planning changes.

import { describe, expect, it } from 'vitest'
import { assessDesign, emptyTable, newColumn, newConstraint, newIndex, type DesignPlan, type TableDesign } from '@shared/design/tableDesign'
import { SqliteParseError, parseSqliteTable, planSqliteDesign, sqliteDesignOf, sqlitePlanAsScript } from '@shared/design/sqliteDesign'
import type { SafetyContext } from '@shared/sql/safety'

const table = (create: string, more: { triggers?: string[]; indexes?: string[] } = {}): TableDesign => ({
  ...sqliteDesignOf(
    'main',
    't',
    { create, triggers: (more.triggers ?? []).map((sql, i) => ({ name: `tr${i}`, sql })), tempTriggers: [], tempName: 'odg_new_t', analyzed: false },
    (more.indexes ?? []).map((sql, i) => ({ name: `i${i}`, sql, unique: false }))
  ),
  estimatedRows: -1
})
function plan(original: TableDesign, edit: (d: TableDesign) => void): DesignPlan {
  const draft = structuredClone(original)
  edit(draft)
  return planSqliteDesign(original, draft)
}
const col = (d: TableDesign, name: string): TableDesign['columns'][number] => d.columns.find((c) => c.name === name)!
const sql = (p: DesignPlan): string[] => p.statements.map((s) => s.sql)

describe('reading CREATE TABLE', () => {
  it('takes a definition apart', () => {
    const d = table(`CREATE TABLE "t"(id INTEGER PRIMARY KEY AUTOINCREMENT, /* n */ name varchar (20) NOT NULL DEFAULT 'a,b)' COLLATE nocase,
      p INT CONSTRAINT fk REFERENCES o(x) ON DELETE SET NULL CHECK (p > 0), UNIQUE (name, p))`)
    expect(d.columns.map((c) => [c.name, c.type, c.nullable, c.defaultExpr, c.identity])).toEqual([
      ['id', 'INTEGER', true, '', 'd'], ['name', 'varchar (20)', false, "'a,b)'", ''], ['p', 'INT', true, '', '']
    ])
    expect(d.constraints.map((c) => [c.kind, c.name, c.originalName, c.columns])).toEqual([
      ['p', '', 'primary key', ['a1']], ['f', 'fk', 'fk', ['a3']], ['c', '', 'check (p)', ['a3']], ['u', '', 'unique (name, p)', ['a2', 'a3']]
    ])
    expect(d.constraints[0].definition).toBe('PRIMARY KEY ("id") AUTOINCREMENT')
  })

  it.each(['CREATE TABLE t', 'CREATE TABLE t()', 'CREATE TABLE t(a INT FANCY (1) NEW)', 'CREATE TABLE t(a) WITH LOVE', 'CREATE TABLE t(a, PRIMARY KEY (a) UNIQUE (a))', 'CREATE TABLE t(a CONSTRAINT x)', 'CREATE TABLE t(a, (b))'])(
    'does not guess: %s',
    (text) => expect(() => parseSqliteTable(text)).toThrow(SqliteParseError)
  )
})

describe('planning', () => {
  const T = 'CREATE TABLE t(a INT, b TEXT, c INT UNIQUE)'

  it('tells a function from a column of that name', () => {
    const d = table('CREATE TABLE t(date TEXT, made TEXT, CHECK (date(made) > 1))', { indexes: ['CREATE INDEX i0 ON t(date(made))'] })
    expect([d.constraints[0].columns, d.indexes[0].columns]).toEqual([['a2'], ['a2']])
  })

  it('does nothing for no change', () => {
    expect(plan(table(T), () => undefined)).toMatchObject({ statements: [], warnings: [], errors: [], rebuild: false })
    // the same type in another spelling is none
    expect(plan(table('CREATE TABLE t(a varchar (10))'), (d) => void (d.columns[0].type = 'VARCHAR(10)')).statements).toEqual([])
  })

  it('uses ALTER TABLE where it can, and a rebuild where it must', () => {
    const inPlace = (edit: (d: TableDesign) => void, t = T): boolean => {
      const p = plan(table(t), edit)
      expect(p.errors).toEqual([])
      expect(p.statements.length).toBeGreaterThan(0)
      return !p.rebuild
    }
    const add = (x: Partial<TableDesign['columns'][number]>) => (d: TableDesign): void => void d.columns.push({ ...newColumn('n1'), name: 'n', type: 'INT', ...x })
    expect(inPlace(add({}))).toBe(true)
    expect(inPlace(add({ nullable: false, defaultExpr: "'x'" }))).toBe(true)
    expect(inPlace(add({ nullable: false }))).toBe(false)
    expect(inPlace(add({ nullable: false, defaultExpr: 'null' }))).toBe(false)
    expect(inPlace(add({ defaultExpr: 'CURRENT_DATE' }))).toBe(false)
    expect(inPlace(add({ defaultExpr: 'abs(1)' }))).toBe(false)
    expect(inPlace((d) => void d.columns.unshift({ ...newColumn('n1'), name: 'n' }))).toBe(false)
    expect(inPlace((d) => void d.columns.reverse())).toBe(false)
    expect(inPlace((d) => void (d.columns[0].dropped = true))).toBe(true)
    expect(inPlace((d) => void (d.columns[2].dropped = true))).toBe(false)
    expect(inPlace((d) => void (d.columns[0].dropped = true), 'CREATE TABLE t(a INT CHECK (a > 0), b)')).toBe(true)
    expect(inPlace((d) => void (d.columns[0].dropped = true), 'CREATE TABLE t(a INT, b, CHECK (a > b))')).toBe(false)
    expect(inPlace((d) => void (d.name = 'u'))).toBe(true)
    expect(inPlace((d) => void d.indexes.push({ ...newIndex('n1'), name: 'i', columns: ['a1'] }))).toBe(true)
    expect(inPlace((d) => void d.constraints.push({ ...newConstraint('n1', 'u'), columns: ['a1'] }))).toBe(false)
  })

  it('warns about converted values only where a value can change', () => {
    const warnings = (type: string): string => plan(table(T), (d) => void (col(d, 'b').type = type)).warnings.join(' ')
    expect(warnings('VARCHAR(80)')).not.toContain('converted')
    expect(warnings('INTEGER')).toContain("'007' becomes the number 7")
    expect(warnings('BLOB')).not.toContain('007')
  })

  it('renames in circles, and in upper and lower case only', () => {
    expect(sql(plan(table(T), (d) => {
      col(d, 'a').name = 'x'
      col(d, 'b').name = 'a'
      d.columns[0].name = 'b'
    }))).toEqual([
      'ALTER TABLE "main"."t" RENAME COLUMN "a" TO "odg_tmp_1"',
      'ALTER TABLE "main"."t" RENAME COLUMN "b" TO "a"',
      'ALTER TABLE "main"."t" RENAME COLUMN "odg_tmp_1" TO "b"'
    ])
    expect(sql(plan(table(T), (d) => {
      col(d, 'a').name = 'A'
      d.name = 'T'
    }))).toEqual(['ALTER TABLE "main"."t" RENAME COLUMN "a" TO "A"', 'ALTER TABLE "main"."t" RENAME TO "odg_new_t"', 'ALTER TABLE "main"."odg_new_t" RENAME TO "T"'])
  })

  it('reads what is typed under the new names', () => {
    const p = plan(table(T), (d) => {
      col(d, 'a').name = 'x'
      d.columns.push({ ...newColumn('n1'), name: 'a', type: 'INT' })
      d.constraints.push({ ...newConstraint('n2', 'c'), check: "x > 0 OR a = 'x' COLLATE x OR x(1)" })
    })
    // the new column steps aside until the old one has its new name
    expect(p.statements[0].sql).toContain(`"odg_new_1" INT,\n  CHECK ("a" > 0 OR "odg_new_1" = 'x' COLLATE x OR x(1))`)
    expect(sql(p).slice(-2)).toEqual(['ALTER TABLE "main"."t" RENAME COLUMN "a" TO "x"', 'ALTER TABLE "main"."t" RENAME COLUMN "odg_new_1" TO "a"'])
  })

  it('says what is wrong before anything runs', () => {
    const errors = (edit: (d: TableDesign) => void, t = T, more = {}): string => plan(table(t, more), edit).errors.join(' ')
    expect(errors((d) => void (col(d, 'a').name = 'B'))).toContain('Two columns are named "b"')
    expect(errors((d) => void (col(d, 'a').identity = 'd'))).toContain('AUTOINCREMENT on "a" needs type INTEGER')
    expect(errors((d) => void (d.columns[0].type = 'DATE'), 'CREATE TABLE t(a INT) STRICT')).toContain('STRICT')
    expect(errors((d) => void (d.constraints[0].dropped = true), 'CREATE TABLE t(a PRIMARY KEY) WITHOUT ROWID')).toContain('needs a primary key')
    expect(errors((d) => void (d.columns[0].dropped = true), T, { triggers: ['CREATE TRIGGER x AFTER UPDATE OF b, a ON t BEGIN SELECT 1; END'] })).toContain('the trigger tr0')
    expect(errors((d) => void d.indexes.push({ ...newIndex('n1'), columns: ['a1'] }))).toContain('Every index needs a name')
    expect(errors((d) => void (d.name = 'sqlite_x'))).toContain('reserved')
    expect(planSqliteDesign(null, emptyTable('main')).errors).toEqual(['The table needs a name.', 'Add at least one column.'])
  })
})

describe('safety', () => {
  const ctx = (p: Partial<SafetyContext> = {}, block = false): SafetyContext => ({
    dialect: 'sqlite', readOnly: false, production: false, protection: { confirmDangerous: true, blockDestructiveDDL: block } as SafetyContext['protection'], ...p
  })
  const t = table('CREATE TABLE t(a INT, b TEXT, c INT UNIQUE)')
  const harmless = plan(t, (d) => void d.constraints.push({ ...newConstraint('n1', 'c'), check: 'a > 0' }))
  const drops = plan(t, (d) => void (d.columns[2].dropped = true))

  it('judges a rebuild by what it does, not by its DROP TABLE', () => {
    expect(assessDesign(harmless, ctx())).toEqual({ action: 'run' })
    expect(assessDesign(harmless, ctx({}, true))).toEqual({ action: 'run' })
    expect(assessDesign(harmless, ctx({ readOnly: true })).action).toBe('block')
    expect(assessDesign(harmless, ctx({ production: true }))).toMatchObject({ action: 'confirm', flagged: [{ index: 0 }] })
    expect(assessDesign(drops, ctx({}, true)).action).toBe('block')
    expect(assessDesign(drops, ctx())).toMatchObject({ action: 'confirm', flagged: [{ index: 0, reason: 'drops column "c" and its data; drops the constraint unique (c)' }] })
  })

  it('puts the settings a rebuild needs around the script', () => {
    const text = sqlitePlanAsScript(harmless)
    expect(text.indexOf('foreign_keys = OFF')).toBeLessThan(text.indexOf('BEGIN IMMEDIATE'))
    expect(text.indexOf('COMMIT;\n')).toBeLessThan(text.indexOf('foreign_keys = ON'))
  })
})
