// Rows as CSV, TSV or JSON text: the same for files, the clipboard and selected rows.

import type { ExportFormat, ExportRequest } from '@shared/models/result'

type Named = { name: string }

/** CSV and TSV are written so that the app's own import, and PostgreSQL's COPY … CSV, read them back */
export function encoderFor({ format, options }: Pick<ExportRequest, 'format' | 'options'>) {
  if (format === 'json') {
    return {
      header: (_cols: Named[]): string => '',
      row: (row: Record<string, unknown>, _cols: Named[], _first: boolean): string =>
        JSON.stringify(row, (k, v) => (k === '__rowId' ? undefined : v))
    }
  }
  const sep = format === 'csv' ? ',' : '\t'
  const nullText = options?.nullAs === 'word' ? 'NULL' : ''

  return {
    header(cols: Named[]): string {
      return cols
        .map((c, i) => (i > 0 ? sep : '') + quote(c.name, sep))
        .join('') + '\n'
    },
    row(row: Record<string, unknown>, cols: Named[], _first: boolean): string {
      const parts = cols.map((c, i) => {
        const value = row[c.name]
        if (value === null || value === undefined) return nullText
        return quote(formatValue(value), sep)
      })
      return parts.join(sep) + '\n'
    }
  }
}

/** empty text is "", since an empty cell means NULL; the text NULL is quoted, to differ from the word */
function quote(value: string, sep: string): string {
  return value === '' || value === 'NULL' || value.includes(sep) || /["\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value
}

function formatValue(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/** these rows as an export of them would write them, with the columns in this order */
export function rowsToText(
  format: ExportFormat,
  columns: string[],
  rows: Array<Record<string, unknown>>,
  options?: ExportRequest['options']
): string {
  const encode = encoderFor({ format, options })
  const cols = columns.map((name) => ({ name }))
  if (format !== 'json') return encode.header(cols) + rows.map((r) => encode.row(r, cols, false)).join('')
  // a value the grid has no entry for (a new row's unfilled column) is NULL, not a missing key
  const objects = rows.map((r) => encode.row(Object.fromEntries(columns.map((c) => [c, r[c] ?? null])), cols, false))
  return `[\n${objects.join(',\n')}\n]\n`
}
