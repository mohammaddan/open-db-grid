// Streaming readers for data import: CSV/TSV, JSON arrays and JSON Lines.
// Each reader takes text in chunks of any size (a chunk may end mid-field,
// mid-quote, between \r and \n, or mid-string) and yields records with the
// file line where each record starts, so errors can point at the file.
// Plus format/delimiter/header detection, the COPY text encoder and the
// file→table column matcher. No Node or DOM APIs: used by main and tests.

export type ImportFormat = 'csv' | 'json' | 'jsonl'

export interface CsvOptions {
  delimiter: string
  /** first record holds column names */
  header: boolean
  /** unquoted empty fields become NULL (a quoted "" stays an empty string) */
  emptyIsNull: boolean
}

/** a parsed record: values by position (CSV) or by key (JSON) */
export interface SourceRecord {
  /** CSV: unquoted empty → null. JSON: values already converted to text */
  values: Array<string | null> | Record<string, string | null>
  /** 1-based file line where the record starts (JSON array: element number) */
  line: number
}

export class ImportParseError extends Error {
  constructor(
    message: string,
    readonly line: number
  ) {
    super(message)
  }
}

export interface RecordReader {
  push(text: string): SourceRecord[]
  end(): SourceRecord[]
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

const enum CsvState {
  FieldStart,
  Unquoted,
  Quoted,
  QuoteInQuoted
}

export class CsvReader implements RecordReader {
  private state = CsvState.FieldStart
  private field = ''
  private fieldQuoted = false
  private record: Array<string | null> = []
  private line = 1
  private recordLine = 1
  /** a \r ended the last record; a following \n belongs to it */
  private afterCR = false
  /** the last character inside a quoted value was \r */
  private quotedCR = false
  private out: SourceRecord[] = []

  constructor(private readonly delimiter: string) {
    if (delimiter.length !== 1 || delimiter === '"' || delimiter === '\n' || delimiter === '\r') {
      throw new Error('The delimiter must be one character other than a quote or line break.')
    }
  }

  push(text: string): SourceRecord[] {
    const d = this.delimiter
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (this.afterCR) {
        this.afterCR = false
        if (ch === '\n') continue
      }
      switch (this.state) {
        case CsvState.FieldStart:
          if (ch === '"') {
            this.state = CsvState.Quoted
            this.fieldQuoted = true
            this.quotedCR = false
          } else if (ch === d) {
            this.endField()
          } else if (ch === '\n' || ch === '\r') {
            this.endRecord(ch)
          } else {
            this.field += ch
            this.state = CsvState.Unquoted
          }
          break
        case CsvState.Unquoted:
          if (ch === d) this.endField()
          else if (ch === '\n' || ch === '\r') this.endRecord(ch)
          else this.field += ch
          break
        case CsvState.Quoted:
          if (ch === '"') {
            this.state = CsvState.QuoteInQuoted
          } else {
            // \r\n counts once, even when split across chunks
            if (ch === '\r' || (ch === '\n' && !this.quotedCR)) this.line++
            this.quotedCR = ch === '\r'
            this.field += ch
          }
          break
        case CsvState.QuoteInQuoted:
          if (ch === '"') {
            this.field += '"'
            this.state = CsvState.Quoted
          } else if (ch === d) {
            this.endField()
          } else if (ch === '\n' || ch === '\r') {
            this.endRecord(ch)
          } else {
            // lenient: text after a closing quote joins the field
            this.field += ch
            this.state = CsvState.Unquoted
          }
          break
      }
    }
    return this.take()
  }

  end(): SourceRecord[] {
    if (this.state === CsvState.Quoted) {
      throw new ImportParseError('The file ends inside a quoted value (a closing " is missing).', this.recordLine)
    }
    if (this.state !== CsvState.FieldStart || this.record.length > 0) this.endRecord(null)
    return this.take()
  }

  private endField(): void {
    this.record.push(this.field === '' && !this.fieldQuoted ? null : this.field)
    this.field = ''
    this.fieldQuoted = false
    this.state = CsvState.FieldStart
  }

  private endRecord(newline: string | null): void {
    this.endField()
    // a blank line is not a record
    if (!(this.record.length === 1 && this.record[0] === null)) {
      this.out.push({ values: this.record, line: this.recordLine })
    }
    this.record = []
    if (newline !== null) {
      this.line++
      this.afterCR = newline === '\r'
    }
    this.recordLine = this.line
  }

  private take(): SourceRecord[] {
    const out = this.out
    this.out = []
    return out
  }
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

/** newer than TypeScript's own description of JSON */
const RawJson = JSON as unknown as {
  rawJSON?: (text: string) => unknown
  isRawJSON?: (v: unknown) => v is { rawJSON: string }
}

/** JSON.parse, except that numbers with more digits than JavaScript keeps stay as they are written */
function parseJson(text: string): unknown {
  const raw = RawJson.rawJSON
  if (!raw || !/[\d.]{16}/.test(text)) return JSON.parse(text)
  const keep = (_key: string, v: unknown, context?: { source?: string }): unknown =>
    typeof v === 'number' && context?.source !== undefined && String(v) !== context.source && context.source.length > 15 ? raw(context.source) : v
  return JSON.parse(text, keep as (key: string, v: unknown) => unknown)
}

/** JSON value → the text COPY receives; objects/arrays stay JSON */
export function jsonValueToText(v: unknown): string | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (RawJson.isRawJSON?.(v)) return v.rawJSON
  return JSON.stringify(v)
}

function objectRecord(value: unknown, line: number, what: string): SourceRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ImportParseError(`${what} ${line} is not an object ({ "column": value, … }).`, line)
  }
  const values: Record<string, string | null> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) values[k] = jsonValueToText(v)
  return { values, line }
}

/** a top-level JSON array, split into elements without parsing the whole file */
export class JsonArrayReader implements RecordReader {
  private started = false
  private finished = false
  private depth = 0
  private inString = false
  private escaped = false
  private element = ''
  private index = 0

  push(text: string): SourceRecord[] {
    const out: SourceRecord[] = []
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (!this.started) {
        if (ch === '[') this.started = true
        else if (!/\s/.test(ch)) throw new ImportParseError('A JSON file must contain an array of objects: [ {…}, {…} ].', 1)
        continue
      }
      if (this.finished) {
        if (!/\s/.test(ch)) throw new ImportParseError('Unexpected text after the end of the JSON array.', this.index)
        continue
      }
      if (this.inString) {
        this.element += ch
        if (this.escaped) this.escaped = false
        else if (ch === '\\') this.escaped = true
        else if (ch === '"') this.inString = false
        continue
      }
      if (this.depth === 0 && (ch === ',' || ch === ']')) {
        if (this.element.trim() !== '') out.push(this.emit())
        else if (ch === ',') throw new ImportParseError(`Empty element in the JSON array after row ${this.index}.`, this.index + 1)
        if (ch === ']') this.finished = true
        continue
      }
      if (ch === '"') this.inString = true
      else if (ch === '{' || ch === '[') this.depth++
      else if (ch === '}' || ch === ']') this.depth--
      this.element += ch
    }
    return out
  }

  end(): SourceRecord[] {
    if (!this.started) throw new ImportParseError('The file is empty or is not a JSON array.', 1)
    if (!this.finished) throw new ImportParseError('The JSON array is not closed (a final ] is missing).', this.index + 1)
    return []
  }

  private emit(): SourceRecord {
    this.index++
    const text = this.element
    this.element = ''
    let value: unknown
    try {
      value = parseJson(text)
    } catch (err) {
      throw new ImportParseError(`Row ${this.index} is not valid JSON: ${(err as Error).message}`, this.index)
    }
    return objectRecord(value, this.index, 'Row')
  }
}

/** one JSON object per line; blank lines are skipped */
export class JsonLinesReader implements RecordReader {
  private buffer = ''
  private line = 0

  push(text: string): SourceRecord[] {
    this.buffer += text
    const out: SourceRecord[] = []
    let nl: number
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const raw = this.buffer.slice(0, nl)
      this.buffer = this.buffer.slice(nl + 1)
      this.line++
      const rec = this.parseLine(raw)
      if (rec) out.push(rec)
    }
    return out
  }

  end(): SourceRecord[] {
    if (this.buffer === '') return []
    this.line++
    const rec = this.parseLine(this.buffer)
    this.buffer = ''
    return rec ? [rec] : []
  }

  private parseLine(raw: string): SourceRecord | null {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (text.trim() === '') return null
    let value: unknown
    try {
      value = parseJson(text)
    } catch (err) {
      throw new ImportParseError(`Line ${this.line} is not valid JSON: ${(err as Error).message}`, this.line)
    }
    return objectRecord(value, this.line, 'Line')
  }
}

export function createReader(format: ImportFormat, csv: CsvOptions): RecordReader {
  if (format === 'json') return new JsonArrayReader()
  if (format === 'jsonl') return new JsonLinesReader()
  return new CsvReader(csv.delimiter)
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

export function detectFormat(fileName: string, sample: string): ImportFormat {
  const lower = fileName.toLowerCase()
  const first = sample.replace(/^﻿/, '').trimStart()[0]
  if (lower.endsWith('.jsonl') || lower.endsWith('.ndjson')) return 'jsonl'
  if (lower.endsWith('.json')) return first === '{' ? 'jsonl' : 'json'
  if (lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt')) return 'csv'
  if (first === '[') return 'json'
  if (first === '{') return 'jsonl'
  return 'csv'
}

const DELIMITERS = [',', '\t', ';', '|']

/** the candidate that splits the first lines into the same, largest number of fields */
export function detectDelimiter(sample: string, fileName = ''): string {
  if (fileName.toLowerCase().endsWith('.tsv')) return '\t'
  let best = ','
  let bestScore = 0
  for (const d of DELIMITERS) {
    let records: SourceRecord[]
    try {
      const r = new CsvReader(d)
      records = r.push(sample).slice(0, 20)
    } catch {
      continue
    }
    if (records.length === 0) continue
    const counts = records.map((rec) => (rec.values as unknown[]).length)
    const first = counts[0]
    if (first < 2) continue
    const consistent = counts.filter((c) => c === first).length / counts.length
    const score = consistent * first
    if (consistent >= 0.8 && score > bestScore) {
      best = d
      bestScore = score
    }
  }
  return best
}

const looksLikeData = (v: string): boolean =>
  /^[-+]?\d[\d.,]*$/.test(v.trim()) || /^\d{4}-\d{2}-\d{2}/.test(v.trim()) || /^(true|false|t|f|null)$/i.test(v.trim())

/** a header row has unique, non-empty, non-numeric names */
export function detectHeader(first: Array<string | null>, second?: Array<string | null>): boolean {
  if (first.length === 0) return false
  const names = first.map((v) => (v ?? '').trim())
  if (names.some((n) => n === '' || looksLikeData(n))) return false
  if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) return false
  if (!second) return true
  // a data-looking value below a name confirms it; all-text files default to a header
  return true
}

// ---------------------------------------------------------------------------
// COPY text format
// ---------------------------------------------------------------------------

/** one record in COPY's text format: tab-separated, \N for NULL, backslash escapes */
export function encodeCopyRow(values: Array<string | null>): string {
  let out = ''
  for (let i = 0; i < values.length; i++) {
    if (i > 0) out += '\t'
    const v = values[i]
    if (v === null) {
      out += '\\N'
      continue
    }
    // backslash first, so the escapes added after it are not doubled
    out += v.replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n').replace(/\r/g, '\\r')
  }
  return out + '\n'
}

/** `"schema"."table"` with embedded quotes doubled */
export function quoteIdent(name: string): string {
  return '"' + name.replace(/"/g, '""') + '"'
}

// ---------------------------------------------------------------------------
// Column matching
// ---------------------------------------------------------------------------

export interface ImportTargetColumn {
  name: string
  dataType: string
  nullable: boolean
  hasDefault: boolean
  identity?: string
  generated?: boolean
}

/** file column → table column (null = not imported) */
export function autoMapColumns(
  sourceColumns: string[],
  tableColumns: ImportTargetColumn[]
): Array<string | null> {
  const usable = tableColumns.filter((c) => !c.generated && !c.identity)
  const used = new Set<string>()
  const result: Array<string | null> = sourceColumns.map(() => null)
  // exact names first
  sourceColumns.forEach((src, i) => {
    const hit = usable.find((c) => c.name === src.trim() && !used.has(c.name))
    if (hit) {
      result[i] = hit.name
      used.add(hit.name)
    }
  })
  // then case-insensitive, only when exactly one column matches
  sourceColumns.forEach((src, i) => {
    if (result[i] !== null) return
    const key = src.trim().toLowerCase()
    const hits = usable.filter((c) => c.name.toLowerCase() === key && !used.has(c.name))
    if (hits.length === 1) {
      result[i] = hits[0].name
      used.add(hits[0].name)
    }
  })
  return result
}

/** columns that need a value but get none from the file */
export function missingRequiredColumns(
  mapping: Array<string | null>,
  tableColumns: ImportTargetColumn[]
): string[] {
  const mapped = new Set(mapping.filter((m): m is string => m !== null))
  return tableColumns
    .filter((c) => !c.nullable && !c.hasDefault && !c.identity && !c.generated && !mapped.has(c.name))
    .map((c) => c.name)
}
