// A table made from a file: types that change no value, names, and the SQL.

import { describe, expect, it } from 'vitest'
import { createReader, type ImportFormat } from '@shared/import/parse'
import {
  FileScanner,
  columnNames,
  createTableSql,
  misfitFor,
  newTableErrors,
  suggestKey,
  suggestKind,
  tableNameFor,
  whyText,
  type ColumnScan,
  type FileScan,
  type NewTableColumn
} from '@shared/import/newTable'
import type { SqlDialect } from '@shared/sql/dialect'

function scan(text: string, format: ImportFormat = 'csv', csv = { delimiter: ',', header: true, emptyIsNull: true }): FileScan {
  const reader = createReader(format, csv)
  const s = new FileScanner(csv)
  for (const r of [...reader.push(text), ...reader.end()]) s.add(r)
  return s.result()
}
const column = (values: string[]): ColumnScan => scan('a,b\n' + values.map((v) => `"${v.replace(/"/g, '""')}",x`).join('\n')).columns[0]
const kinds = (values: string[]): string =>
  (['postgresql', 'mysql', 'sqlite'] as SqlDialect[]).map((d) => suggestKind(column(values), d)).join(' ')

describe('column types from a file', () => {
  it.each([
    [['1', '-20', '0', '123456789012345678'], 'integer integer integer'],
    [['1', '2.50', '-0.5'], 'decimal decimal decimal'],
    [['1.5', '1e-7', '2E+10'], 'double double text'],
    [['true', 'FALSE'], 'boolean boolean boolean'],
    [['t', 'f'], 'boolean boolean boolean'],
    [['f', 'f'], 'text text text'],
    [['true', 't'], 'text text text'],
    [['2024-02-29', '1999-12-31'], 'date date date'],
    [['2024-02-29 10:00', '2024-02-29T10:00:00.123456'], 'datetime datetime datetime'],
    [['2024-02-29T10:00:00Z', '2024-02-29 10:00:00+03:30'], 'datetimetz text text'],
    [['{"a":1}', '[]'], 'text text text']
  ])('%j → %s', (values, want) => expect(kinds(values)).toBe(want))

  it.each([
    ['00123'], ['+98912'], ['12345678901234567890'], [' 5'], ['1,000'], ['2023-02-30'], ['0999-01-01'], ['03/04/2025'], ['24:00'],
    ['2024-01-01 24:00:00'], ['2024-01-01 10:00:00.1234567'], ['1e999'], ['1e-400'], ['NaN'], ['{a}'], ['{"a":12345678901234567}'], ['{"a":"\\u0000"}'], ['yes'], ['']
  ])('keeps %j as text', (v) => expect(kinds([v])).toBe('text text text'))

  it('keeps digits a column could not hold', () => {
    expect(kinds(['0.1234567890123456789'])).toBe('decimal decimal text')
    expect(kinds(['0.' + '1'.repeat(40)])).toBe('decimal text text')
    // what a database prints for a double is one
    expect(kinds(['0.30000000000000004'])).toBe('decimal decimal decimal')
    expect(kinds([String(Math.PI * 1e-7).replace('e-7', 'e-07')])).toBe('double double text')
    expect(kinds(['1.23456789012345678e-07'])).toBe('text text text')
  })

  it('looks at every row, and says what made a column text', () => {
    const c = column([...Array.from({ length: 5000 }, (_, i) => String(i)), 'n/a', '7'])
    expect(suggestKind(c, 'mysql')).toBe('text')
    expect(whyText(c, 'mysql')).toEqual({ line: 5002, value: 'n/a', after: 5000 })
    expect(misfitFor(c, 'integer', 'mysql')?.line).toBe(5002)
    expect(whyText(column(['a', 'b']), 'mysql')).toBeNull()
    // dates and times mixed
    expect(kinds(['2024-01-01', '2024-01-01 10:00'])).toBe('text text text')
  })

  it('offers JSON for what is JSON, without suggesting it', () => {
    const c = column(['{"b":1,"a":2}', '[]'])
    expect(misfitFor(c, 'json', 'postgresql')).toBeNull()
    expect(whyText(c, 'postgresql')).toBeNull()
    expect(misfitFor(column(['{"a":1}', '{a}']), 'json', 'postgresql')?.line).toBe(3)
  })

  it('tells NULL from empty text', () => {
    const s = scan('a,b\n1,\n,""\n')
    expect(s.columns[0]).toMatchObject({ values: 1, nulls: 1 })
    expect(suggestKind(s.columns[0], 'sqlite')).toBe('integer')
    expect(s.columns[1]).toMatchObject({ values: 1, nulls: 1 })
    expect(suggestKind(s.columns[1], 'sqlite')).toBe('text')
    const kept = scan('a,b\n1,2\n,3\n', 'csv', { delimiter: ',', header: true, emptyIsNull: false })
    expect(suggestKind(kept.columns[0], 'sqlite')).toBe('text')
    expect(suggestKind(scan('a,b\n,1\n').columns[0], 'sqlite')).toBe('text')
  })

  it('finds the keys of every JSON row, and keeps long numbers', () => {
    const rows = [...Array.from({ length: 80 }, (_, i) => `{"id":${i + 1}}`), '{"id":81,"late":12345678901234567890,"deep":{"n":12345678901234567890}}', '{"late":0.12345678901234567891}']
    const s = scan(`[${rows.join(',')}]`, 'json')
    expect(s.columns.map((c) => [c.source, c.values, c.nulls])).toEqual([['id', 81, 1], ['late', 2, 80], ['deep', 1, 81]])
    expect(suggestKind(s.columns[1], 'postgresql')).toBe('text')
    const late = scan(rows.slice(-2).join('\n'), 'jsonl')
    expect(late.rows.map((r) => r.slice(1))).toEqual([['12345678901234567890', '{"n":12345678901234567890}'], ['0.12345678901234567891', null]])
  })

  it('refuses a file that can not be a table', () => {
    expect(() => scan('')).toThrow('no columns')
    expect(() => scan('[]', 'json')).toThrow('no columns')
    expect(() => scan('a,b\n1,2\n1\n')).toThrow('Line 3 has 1 value')
    expect(scan('a,b\n')).toMatchObject({ rowCount: 0, columns: [{ source: 'a' }, { source: 'b' }] })
  })

  it('suggests a key only when the rows prove it', () => {
    const key = (text: string): number | null => suggestKey(scan(text).columns)
    expect(key('name,id\na,1\nb,2\nc,9')).toBe(1)
    expect(key('order_id,n\n1,2\n2,3')).toBe(0)
    expect(key('id,n\n1,2\n1,3')).toBeNull()
    expect(key('id,n\n1,2\n,3')).toBeNull()
    expect(key('id,n\nx,2')).toBeNull()
    expect(key('year,n\n1,2\n2,1')).toBeNull()
    expect(key('id,n\n')).toBeNull()
  })
})

describe('names', () => {
  it('makes every column name different and short enough', () => {
    expect(columnNames(['a', ' a ', 'A', 'a_2', '', 'x\ny'], 'mysql')).toEqual(['a', 'a_3', 'A_4', 'a_2', 'column 5', 'x y'])
    const long = columnNames(['ش'.repeat(60), 'ش'.repeat(61)], 'postgresql')
    expect(new Set(long).size).toBe(2)
    for (const n of long) expect(Buffer.byteLength(n)).toBeLessThanOrEqual(63)
    expect([...columnNames(['x'.repeat(90)], 'mysql')[0]]).toHaveLength(64)
  })
  it('names the table after the file', () => {
    expect(tableNameFor('Order Items (1).csv', 'postgresql', [])).toBe('order_items_1')
    expect(tableNameFor('orders.csv', 'mysql', ['Orders', 'orders_2'])).toBe('orders_3')
    expect(tableNameFor('2024.csv', 'mysql', [])).toBe('t_2024')
    expect(tableNameFor('sqlite_x.csv', 'sqlite', [])).toBe('t_sqlite_x')
    expect(tableNameFor('---.csv', 'sqlite', [])).toBe('new_table')
    expect(tableNameFor('سفارش.csv', 'sqlite', [])).toBe('سفارش')
  })
})

describe('CREATE TABLE', () => {
  const col = (name: string, kind: NewTableColumn['kind'], patch: Partial<NewTableColumn> = {}): NewTableColumn => ({
    name, kind, key: false, maxLength: 5, intDigits: 1, scale: 0, fraction: 0, ...patch
  })
  it('fits each engine', () => {
    const columns = [col('id', 'integer', { key: true }), col('a"b`', 'decimal', { intDigits: 14, scale: 3 }), col('at', 'datetime', { fraction: 3 }), col('t', 'text')]
    expect(createTableSql('postgresql', 's', 'T', { columns })).toBe(
      'CREATE TABLE "s"."T" (\n  "id" bigint NOT NULL,\n  "a""b`" numeric,\n  "at" timestamp,\n  "t" text,\n  PRIMARY KEY ("id")\n)'
    )
    const my = createTableSql('mysql', 's', 'T', { columns })
    expect(my).toContain('`a"b``` DECIMAL(17, 3)')
    expect(my).toContain('DATETIME(3)')
    expect(my).toContain('ENGINE=InnoDB DEFAULT CHARSET=utf8mb4')
    expect(createTableSql('sqlite', 'main', 'T', { columns })).toContain('"id" INTEGER PRIMARY KEY')
  })
  it('sizes text for MySQL', () => {
    const type = (c: NewTableColumn, more: NewTableColumn[] = []): string => createTableSql('mysql', 's', 't', { columns: [c, ...more] }).split('\n')[1]
    expect(type(col('t', 'text'))).toContain('VARCHAR(255)')
    expect(type(col('t', 'text'), Array.from({ length: 30 }, (_, i) => col('c' + i, 'text')))).toContain('` TEXT')
    expect(type(col('t', 'text', { maxLength: 300 }))).toContain('` TEXT')
    expect(type(col('t', 'text', { maxLength: 30_000 }))).toContain('MEDIUMTEXT')
    expect(type(col('t', 'text', { maxLength: 6_000_000 }))).toContain('LONGTEXT')
    expect(type(col('t', 'text', { key: true, maxLength: 700 }))).toContain('VARCHAR(700) NOT NULL')
    expect(type(col('t', 'text', { key: true, maxLength: 40 }), [1, 2, 3].map((i) => col('k' + i, 'text', { key: true, maxLength: 10 })))).toContain('VARCHAR(40)')
  })
  it('says what is wrong before anything runs', () => {
    const errors = (name: string, columns: NewTableColumn[], d: SqlDialect = 'postgresql'): string => newTableErrors(d, name, { columns }).join(' ')
    expect(errors('t', [col('a', 'text')])).toBe('')
    expect(errors(' ', [])).toContain('needs a name')
    expect(errors('t', [])).toContain('at least one column')
    expect(errors('t', [col('a', 'text'), col('A', 'text')])).toBe('')
    expect(errors('t', [col('a', 'text'), col('A', 'text')], 'mysql')).toContain('Two columns')
    expect(errors('ش'.repeat(40), [col('a', 'text')])).toContain('too long')
    expect(errors('t', [col('a', 'json', { key: true })])).toContain('primary key')
    expect(errors('t', [col('a', 'text', { key: true, maxLength: 800 })], 'mysql')).toContain('too long')
    expect(errors('t', [col('a', 'json')], 'sqlite')).toContain("doesn't offer")
    expect(errors('sqlite_t', [col('a', 'text')], 'sqlite')).toContain('reserved')
  })
})
