// CSV and TSV text of exports, and what the app's own reader makes of it.

import { describe, expect, it } from 'vitest'
import { encoderFor, rowsToText } from '@shared/export/encode'
import { CsvReader } from '@shared/import/parse'
import type { QueryColumn } from '@shared/models/result'

const cols = ['a', 'b'].map((name) => ({ name, dataType: 'text' }) as QueryColumn)
const VALUES = [null, '', 'NULL', '"q', 'a"b', 'x,y', 'x\ty', 'l1\nl2', 'l1\rl2', 'l1\r\nl2', ' pad ', '\\N', '0']

describe('CSV and TSV exports', () => {
  it('tell NULL, empty text and the text NULL apart', () => {
    const line = (format: 'csv' | 'tsv', nullAs?: 'empty' | 'word'): string =>
      encoderFor({ format, options: { nullAs } }).row({ a: null, b: '' }, cols, true) + encoderFor({ format, options: { nullAs } }).row({ a: 'NULL', b: 1 }, cols, false)
    expect(line('csv')).toBe(',""\n"NULL",1\n')
    expect(line('tsv')).toBe('\t""\n"NULL"\t1\n')
    expect(line('csv', 'word')).toBe('NULL,""\n"NULL",1\n')
  })
  it('come back as they were', () => {
    for (const [format, sep] of [['csv', ','], ['tsv', '\t']] as const) {
      const e = encoderFor({ format })
      const text = e.header(cols) + VALUES.map((v) => e.row({ a: v, b: 'end' }, cols, false)).join('')
      const r = new CsvReader(sep)
      expect([...r.push(text), ...r.end()].map((x) => (x.values as unknown[])[0])).toEqual(['a', ...VALUES])
    }
  })
  it('of a single column lose NULL rows: the reader skips blank lines', () => {
    const e = encoderFor({ format: 'csv' })
    const r = new CsvReader(',')
    expect(r.push(e.row({ a: null }, cols.slice(0, 1), true) + e.row({ a: '' }, cols.slice(0, 1), false)).map((x) => x.values)).toEqual([['']])
  })
})

describe('selected rows as text', () => {
  const rows = [{ __rowId: 4, id: 1, name: 'a, "b"' }, { __rowId: -1, id: null }]
  it('writes the given columns in their order, as an export does', () => {
    expect(rowsToText('csv', ['name', 'id'], rows)).toBe('name,id\n"a, ""b""",1\n,\n')
    expect(rowsToText('tsv', ['id', 'name'], rows, { nullAs: 'word' })).toBe('id\tname\n1\t"a, ""b"""\nNULL\tNULL\n')
    expect(rowsToText('json', ['name', 'id'], rows)).toBe('[\n{"name":"a, \\"b\\"","id":1},\n{"name":null,"id":null}\n]\n')
  })
})
