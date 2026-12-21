// The SQL dialects the app speaks. Shared helpers take one so the same filter,
// paging and editing logic writes PostgreSQL or MySQL as the connection needs.

export type SqlDialect = 'postgresql' | 'mysql'

export function dialectOfEngine(engine: string | undefined): SqlDialect {
  return engine === 'mysql' ? 'mysql' : 'postgresql'
}

/** a quoted identifier: "name" for PostgreSQL, `name` for MySQL */
export function quoteIdentIn(dialect: SqlDialect, name: string): string {
  return dialect === 'mysql' ? '`' + name.replace(/`/g, '``') + '`' : '"' + name.replace(/"/g, '""') + '"'
}

/**
 * A string literal. MySQL reads backslashes as escapes unless the server runs
 * with NO_BACKSLASH_ESCAPES, so a value holding one is sent as hex, which
 * means the same thing in either mode.
 */
export function quoteLiteralIn(dialect: SqlDialect, value: string): string {
  if (dialect === 'mysql') {
    if (value.includes('\\')) {
      // TextEncoder: this runs in the renderer too, which has no Buffer
      const hex = Array.from(new TextEncoder().encode(value), (b) => b.toString(16).padStart(2, '0')).join('')
      return `_utf8mb4 X'${hex}'`
    }
    return "'" + value.replace(/'/g, "''") + "'"
  }
  const body = value.replace(/'/g, "''")
  if (body.includes('\\')) return "E'" + body.replace(/\\/g, '\\\\') + "'"
  return "'" + body + "'"
}

/** a schema-qualified table name */
export function qualifiedName(dialect: SqlDialect, schema: string, table: string): string {
  return `${quoteIdentIn(dialect, schema)}.${quoteIdentIn(dialect, table)}`
}
