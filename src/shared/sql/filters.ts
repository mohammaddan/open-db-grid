// Table-browse filter model and its translation to a SQL WHERE clause.
//
// Shared by the main process (which builds the browse query) and the renderer
// (which shows a preview and seeds the SQL Query page). Identifiers are always
// double-quoted and values are rendered as escaped string literals, so the
// generated SQL never interpolates raw user text. Untyped literals let
// PostgreSQL coerce the value to the column's own type (`"id" = '42'`).

import { qualifiedName, quoteIdentIn, quoteLiteralIn, type SqlDialect } from './dialect'
import { isPlainNumber } from './sqliteTokens'

export type FilterOperator =
  | '='
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | 'contains'
  | 'not_contains'
  | 'starts_with'
  | 'ends_with'
  | 'like'
  | 'not_like'
  | 'in'
  | 'not_in'
  | 'is_null'
  | 'is_not_null'
  | 'is_empty'
  | 'is_not_empty'

export type FilterConnector = 'AND' | 'OR'

export interface FilterCondition {
  id: string
  /** how this condition joins the one before it (ignored for the first) */
  connector: FilterConnector
  column: string
  operator: FilterOperator
  value: string
  enabled: boolean
}

export interface FilterOperatorInfo {
  op: FilterOperator
  label: string
  /** whether the operator takes a value */
  needsValue: boolean
  /** hint for the value input */
  placeholder?: string
}

export const FILTER_OPERATORS: FilterOperatorInfo[] = [
  { op: '=', label: '=', needsValue: true },
  { op: '!=', label: '≠', needsValue: true },
  { op: '<', label: '<', needsValue: true },
  { op: '<=', label: '≤', needsValue: true },
  { op: '>', label: '>', needsValue: true },
  { op: '>=', label: '≥', needsValue: true },
  { op: 'contains', label: 'contains', needsValue: true },
  { op: 'not_contains', label: 'not contains', needsValue: true },
  { op: 'starts_with', label: 'starts with', needsValue: true },
  { op: 'ends_with', label: 'ends with', needsValue: true },
  { op: 'like', label: 'LIKE', needsValue: true, placeholder: 'pattern, e.g. a%_b' },
  { op: 'not_like', label: 'NOT LIKE', needsValue: true, placeholder: 'pattern, e.g. a%_b' },
  { op: 'in', label: 'IN', needsValue: true, placeholder: 'comma-separated values' },
  { op: 'not_in', label: 'NOT IN', needsValue: true, placeholder: 'comma-separated values' },
  { op: 'is_null', label: 'IS NULL', needsValue: false },
  { op: 'is_not_null', label: 'IS NOT NULL', needsValue: false },
  { op: 'is_empty', label: 'is empty', needsValue: false },
  { op: 'is_not_empty', label: 'is not empty', needsValue: false }
]

const OPERATOR_MAP = new Map(FILTER_OPERATORS.map((o) => [o.op, o]))

export function operatorNeedsValue(op: FilterOperator): boolean {
  return OPERATOR_MAP.get(op)?.needsValue ?? true
}

export function quoteIdent(name: string): string {
  return quoteIdentIn('postgresql', name)
}

/** Escaped string literal; uses E'' form when backslashes are present so the
 *  result is correct regardless of standard_conforming_strings. */
export function quoteLiteral(value: string): string {
  return quoteLiteralIn('postgresql', value)
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (m) => '\\' + m)
}

/** MySQL: `!` escapes LIKE wildcards, so no backslash depends on the server's sql_mode */
function escapeLikeMysql(value: string): string {
  return value.replace(/[!%_]/g, (m) => '!' + m)
}

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v.length > 0)
}

/** A condition is active when enabled, has a column, and has a value if its
 *  operator needs one. Incomplete rows are skipped rather than failing. */
export function isActiveCondition(c: FilterCondition): boolean {
  if (!c.enabled || !c.column) return false
  if (!OPERATOR_MAP.has(c.operator)) return false
  if (!operatorNeedsValue(c.operator)) return true
  if (c.operator === 'in' || c.operator === 'not_in') return splitList(c.value).length > 0
  return c.value !== ''
}

export function conditionToSql(c: FilterCondition, dialect: SqlDialect = 'postgresql'): string {
  if (dialect === 'mysql') return conditionToMysql(c)
  if (dialect === 'sqlite') return conditionToSqlite(c)
  const col = quoteIdent(c.column)
  const text = col + '::text'
  const v = c.value
  switch (c.operator) {
    case '=':
    case '!=':
    case '<':
    case '<=':
    case '>':
    case '>=':
      return `${col} ${c.operator === '!=' ? '<>' : c.operator} ${quoteLiteral(v)}`
    case 'contains':
      return `${text} ILIKE ${quoteLiteral('%' + escapeLike(v) + '%')}`
    case 'not_contains':
      return `${text} NOT ILIKE ${quoteLiteral('%' + escapeLike(v) + '%')}`
    case 'starts_with':
      return `${text} ILIKE ${quoteLiteral(escapeLike(v) + '%')}`
    case 'ends_with':
      return `${text} ILIKE ${quoteLiteral('%' + escapeLike(v))}`
    case 'like':
      return `${text} LIKE ${quoteLiteral(v)}`
    case 'not_like':
      return `${text} NOT LIKE ${quoteLiteral(v)}`
    case 'in':
      return `${col} IN (${splitList(v).map(quoteLiteral).join(', ')})`
    case 'not_in':
      return `${col} NOT IN (${splitList(v).map(quoteLiteral).join(', ')})`
    case 'is_null':
      return `${col} IS NULL`
    case 'is_not_null':
      return `${col} IS NOT NULL`
    case 'is_empty':
      return `(${col} IS NULL OR ${text} = '')`
    case 'is_not_empty':
      return `(${col} IS NOT NULL AND ${text} <> '')`
    default:
      throw new Error(`Unsupported filter operator: ${String(c.operator)}`)
  }
}

/**
 * Build the WHERE body (without the keyword) for the active conditions.
 * Connectors are applied left to right, each step grouping everything before
 * it — `a AND b OR c` becomes `((a AND b) OR c)` — which matches how the
 * filter rows read top to bottom. Returns '' when no condition is active.
 */
export function buildWhereClause(conditions: FilterCondition[] | undefined, dialect: SqlDialect = 'postgresql'): string {
  const active = (conditions ?? []).filter(isActiveCondition)
  if (active.length === 0) return ''
  let sql = conditionToSql(active[0], dialect)
  for (let i = 1; i < active.length; i++) {
    const connector = active[i].connector === 'OR' ? 'OR' : 'AND'
    const next = conditionToSql(active[i], dialect)
    // only parenthesize when the connector changes, to keep the SQL readable
    const prevConnector = i > 1 ? (active[i - 1].connector === 'OR' ? 'OR' : 'AND') : connector
    if (i > 1 && prevConnector !== connector) sql = `(${sql})`
    sql = `${sql} ${connector} ${next}`
  }
  return sql
}

export function buildBrowseSql(
  schema: string,
  table: string,
  conditions?: FilterCondition[],
  dialect: SqlDialect = 'postgresql'
): string {
  const where = buildWhereClause(conditions, dialect)
  const base = `SELECT * FROM ${qualifiedName(dialect, schema, table)}`
  return where ? `${base}\nWHERE ${where}` : base
}

/** MySQL: text matching is case-insensitive like ILIKE, whatever the column's collation */
function conditionToMysql(c: FilterCondition): string {
  const col = quoteIdentIn('mysql', c.column)
  const text = `CAST(${col} AS CHAR)`
  const lit = (v: string): string => quoteLiteralIn('mysql', v)
  const ilike = (pattern: string, not = false): string =>
    `LOWER(${text}) ${not ? 'NOT LIKE' : 'LIKE'} LOWER(${lit(pattern)}) ESCAPE '!'`
  const v = c.value
  switch (c.operator) {
    case '=':
    case '!=':
    case '<':
    case '<=':
    case '>':
    case '>=':
      return `${col} ${c.operator === '!=' ? '<>' : c.operator} ${lit(v)}`
    case 'contains':
      return ilike('%' + escapeLikeMysql(v) + '%')
    case 'not_contains':
      return ilike('%' + escapeLikeMysql(v) + '%', true)
    case 'starts_with':
      return ilike(escapeLikeMysql(v) + '%')
    case 'ends_with':
      return ilike('%' + escapeLikeMysql(v))
    case 'like':
      return `${text} LIKE ${lit(v)}`
    case 'not_like':
      return `${text} NOT LIKE ${lit(v)}`
    case 'in':
      return `${col} IN (${splitList(v).map(lit).join(', ')})`
    case 'not_in':
      return `${col} NOT IN (${splitList(v).map(lit).join(', ')})`
    case 'is_null':
      return `${col} IS NULL`
    case 'is_not_null':
      return `${col} IS NOT NULL`
    case 'is_empty':
      return `(${col} IS NULL OR ${text} = '')`
    case 'is_not_empty':
      return `(${col} IS NOT NULL AND ${text} <> '')`
    default:
      throw new Error(`Unsupported filter operator: ${String(c.operator)}`)
  }
}

/**
 * SQLite types values, not columns: in a column without a type (and in a
 * view's expressions) 5 and '5' are different. A plain number therefore looks
 * for both, and compares as a number.
 */
function conditionToSqlite(c: FilterCondition): string {
  const col = quoteIdentIn('sqlite', c.column)
  const text = `CAST(${col} AS TEXT)`
  const lit = (v: string): string => quoteLiteralIn('sqlite', v)
  const both = (v: string): string[] => (isPlainNumber(v) ? [v, lit(v)] : [lit(v)])
  // LIKE ignores case for ASCII letters, and has no escape character of its own
  const like = (pattern: string, not = false): string => `${text} ${not ? 'NOT LIKE' : 'LIKE'} ${lit(pattern)} ESCAPE '\\'`
  const v = c.value
  switch (c.operator) {
    case '=':
      return isPlainNumber(v) ? `${col} IN (${both(v).join(', ')})` : `${col} = ${lit(v)}`
    case '!=':
      return isPlainNumber(v) ? `${col} NOT IN (${both(v).join(', ')})` : `${col} <> ${lit(v)}`
    case '<':
    case '<=':
    case '>':
    case '>=':
      return `${col} ${c.operator} ${isPlainNumber(v) ? v : lit(v)}`
    case 'contains':
      return like('%' + escapeLike(v) + '%')
    case 'not_contains':
      return like('%' + escapeLike(v) + '%', true)
    case 'starts_with':
      return like(escapeLike(v) + '%')
    case 'ends_with':
      return like('%' + escapeLike(v))
    case 'like':
      return `${text} LIKE ${lit(v)}`
    case 'not_like':
      return `${text} NOT LIKE ${lit(v)}`
    case 'in':
      return `${col} IN (${splitList(v).flatMap(both).join(', ')})`
    case 'not_in':
      return `${col} NOT IN (${splitList(v).flatMap(both).join(', ')})`
    case 'is_null':
      return `${col} IS NULL`
    case 'is_not_null':
      return `${col} IS NOT NULL`
    case 'is_empty':
      return `(${col} IS NULL OR ${text} = '')`
    case 'is_not_empty':
      return `(${col} IS NOT NULL AND ${text} <> '')`
    default:
      throw new Error(`Unsupported filter operator: ${String(c.operator)}`)
  }
}
