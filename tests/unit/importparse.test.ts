// Import readers: same records at any chunk size, file lines for errors,
// detection, COPY text encoding and column matching.

import { describe, expect, it } from 'vitest'
import {
  CsvReader,
  ImportParseError,
  JsonArrayReader,
  JsonLinesReader,
  autoMapColumns,
  detectDelimiter,
  detectFormat,
  detectHeader,
  encodeCopyRow,
  missingRequiredColumns,
  quoteIdent,
  type RecordReader,
  type SourceRecord
} from '@shared/import/parse'

const CHUNK_SIZES = [1, 2, 3, 7, 65536]

function readAll(make: () => RecordReader, text: string, chunk: number): SourceRecord[] {
  const r = make()
  const out: SourceRecord[] = []
  for (let i = 0; i < text.length; i += chunk) out.push(...r.push(text.slice(i, i + chunk)))
  out.push(...r.end())
  return out
}

function sameAtEveryChunkSize(make: () => RecordReader, text: string): SourceRecord[] {
  const first = readAll(make, text, CHUNK_SIZES[0])
  for (const size of CHUNK_SIZES.slice(1)) expect(readAll(make, text, size)).toEqual(first)
  return first
}

describe('CsvReader', () => {
  it('handles quotes, doubled quotes, delimiters and line breaks inside values', () => {
    const text = 'id,name,note\r\n1,"Smith, Jo","said ""hi"""\r\n2,Ann,"two\r\nlines"\r\n3,,""\n'
    const recs = sameAtEveryChunkSize(() => new CsvReader(','), text)
    expect(recs.map((r) => r.values)).toEqual([
      ['id', 'name', 'note'],
      ['1', 'Smith, Jo', 'said "hi"'],
      ['2', 'Ann', 'two\r\nlines'],
      // unquoted empty → null, quoted "" → empty string
      ['3', null, '']
    ])
    // the record after a two-line value starts on file line 6
    expect(recs.map((r) => r.line)).toEqual([1, 2, 3, 5])
  })

  it('skips blank lines, accepts a last line without newline and lone CR endings', () => {
    const recs = sameAtEveryChunkSize(() => new CsvReader(';'), 'a;b\r\rx;y\r\n\nz;w')
    expect(recs.map((r) => r.values)).toEqual([
      ['a', 'b'],
      ['x', 'y'],
      ['z', 'w']
    ])
    expect(recs.map((r) => r.line)).toEqual([1, 3, 5])
  })

  it('reports an unclosed quote with the line it started on', () => {
    const r = new CsvReader(',')
    r.push('a,b\n1,"open\nmore')
    expect(() => r.end()).toThrow(ImportParseError)
    try {
      r.end()
    } catch (e) {
      expect((e as ImportParseError).line).toBe(2)
    }
  })

  it('handles tabs', () => {
    const recs = sameAtEveryChunkSize(() => new CsvReader('\t'), 'a\tb\n1\t"x\ty"\n')
    expect(recs[1].values).toEqual(['1', 'x\ty'])
  })
})

describe('JSON readers', () => {
  it('splits a JSON array without parsing it whole, at any chunk size', () => {
    const text = ' [ {"id":1,"s":"a,]}\\"b","n":null,"o":{"k":[1,2]}} ,\n {"id":2,"t":true,"f":1.5} ]\n'
    const recs = sameAtEveryChunkSize(() => new JsonArrayReader(), text)
    expect(recs.map((r) => r.values)).toEqual([
      { id: '1', s: 'a,]}"b', n: null, o: '{"k":[1,2]}' },
      { id: '2', t: 'true', f: '1.5' }
    ])
    expect(recs.map((r) => r.line)).toEqual([1, 2])
  })

  it('rejects non-objects and unclosed arrays', () => {
    expect(() => readAll(() => new JsonArrayReader(), '[1,2]', 3)).toThrow(/Row 1 is not an object/)
    expect(() => readAll(() => new JsonArrayReader(), '[{"a":1}', 3)).toThrow(/not closed/)
    expect(() => readAll(() => new JsonArrayReader(), '{"a":1}', 3)).toThrow(/array of objects/)
  })

  it('reads JSON Lines with blank lines and CRLF', () => {
    const recs = sameAtEveryChunkSize(() => new JsonLinesReader(), '{"a":1}\r\n\n{"a":"x\\ny"}\r\n')
    expect(recs.map((r) => r.values)).toEqual([{ a: '1' }, { a: 'x\ny' }])
    expect(recs.map((r) => r.line)).toEqual([1, 3])
  })

  it('reports the bad JSON line', () => {
    expect(() => readAll(() => new JsonLinesReader(), '{"a":1}\n{"a":\n', 4)).toThrow(/Line 2 is not valid JSON/)
  })
})

describe('detection', () => {
  it('finds the format from the name and first character', () => {
    expect(detectFormat('x.csv', 'a,b')).toBe('csv')
    expect(detectFormat('x.json', '  [ {}')).toBe('json')
    expect(detectFormat('x.json', '{"a":1}\n')).toBe('jsonl')
    expect(detectFormat('x.ndjson', '{}')).toBe('jsonl')
    expect(detectFormat('data', '\uFEFF[{}]')).toBe('json')
  })

  it('picks the delimiter that splits lines consistently', () => {
    expect(detectDelimiter('a;b;c\n1;2,5;3\n4;5;6\n')).toBe(';')
    expect(detectDelimiter('a\tb\n1\t2\n')).toBe('\t')
    expect(detectDelimiter('a,b\n"1;2",3\n')).toBe(',')
    expect(detectDelimiter('a|b|c\n1|2|3\n')).toBe('|')
    expect(detectDelimiter('single\n1\n2\n')).toBe(',')
  })

  it('recognises a header row', () => {
    expect(detectHeader(['id', 'name', 'created_at'])).toBe(true)
    expect(detectHeader(['1', 'Ann', '2024-01-01'])).toBe(false)
    expect(detectHeader(['a', 'A'])).toBe(false)
    expect(detectHeader(['name', ''])).toBe(false)
  })
})

describe('COPY text encoding', () => {
  it('escapes backslash first, then tab, newline and CR; NULL is \\N', () => {
    expect(encodeCopyRow(['C:\\new', 'a\tb', 'x\ny', 'r\rz', null, '\\N', '\\.', ''])).toBe(
      'C:\\\\new\ta\\tb\tx\\ny\tr\\rz\t\\N\t\\\\N\t\\\\.\t\n'
    )
  })

  it('quotes identifiers', () => {
    expect(quoteIdent('we"ird')).toBe('"we""ird"')
  })
})

describe('column matching', () => {
  const cols = [
    { name: 'id', dataType: 'integer', nullable: false, hasDefault: true, identity: 'd' },
    { name: 'Name', dataType: 'text', nullable: false, hasDefault: false },
    { name: 'name', dataType: 'text', nullable: true, hasDefault: false },
    { name: 'email', dataType: 'text', nullable: false, hasDefault: false },
    { name: 'total', dataType: 'numeric', nullable: true, hasDefault: false, generated: true }
  ]

  it('matches exact names first, then case-insensitive only when unambiguous', () => {
    expect(autoMapColumns(['name', 'EMAIL', 'id', 'total', 'other'], cols)).toEqual(['name', 'email', null, null, null])
    // "NAME" fits both "Name" and "name": left for the user
    expect(autoMapColumns(['NAME'], cols)).toEqual([null])
  })

  it('lists required columns nothing fills', () => {
    expect(missingRequiredColumns(['name', null], cols)).toEqual(['Name', 'email'])
  })
})
