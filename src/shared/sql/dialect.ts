// The SQL dialects the app speaks. Shared helpers take one so the same filter,
// paging and editing logic writes what the connection's engine reads.

export type SqlDialect = 'postgresql' | 'mysql' | 'sqlite'

export function dialectOfEngine(engine: string | undefined): SqlDialect {
  return engine === 'mysql' || engine === 'sqlite' ? engine : 'postgresql'
}

/** a quoted identifier: "name" for PostgreSQL and SQLite, `name` for MySQL */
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
  // SQLite: a backslash is an ordinary character
  if (dialect === 'sqlite') return "'" + body + "'"
  if (body.includes('\\')) return "E'" + body.replace(/\\/g, '\\\\') + "'"
  return "'" + body + "'"
}

/** a schema-qualified table name */
export function qualifiedName(dialect: SqlDialect, schema: string, table: string): string {
  return `${quoteIdentIn(dialect, schema)}.${quoteIdentIn(dialect, table)}`
}
