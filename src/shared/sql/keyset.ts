// Keyset paging for table tabs.
//
// A table tab orders its rows by the table's key (primary key, or a unique
// index on NOT NULL columns), after the user's sort column if there is one.
// A page then starts right after the last row of the page before it:
//   WHERE (id) > ('41000') ORDER BY id LIMIT 500
// which an index answers directly, however deep the page, and which neither
// repeats nor skips rows when the table changes between pages.
//
// Order values travel as text (`expr::text`) and come back as untyped
// parameters, so PostgreSQL reads them with the column's own type: nothing
// is lost to JavaScript numbers or dates on the way.
//
// SQLite types each value, not the column, so there an order value travels as
// the literal quote() writes (5, '5', X'05'), which keeps its type exactly.

import { quoteIdentIn, quoteLiteralIn, type SqlDialect } from './dialect'
import { isSqliteLiteral } from './sqliteTokens'

export type SortDirection = 'asc' | 'desc'

export interface BrowseSort {
  column: string
  direction: SortDirection
}

/** the order values of one row, as text (null for NULL) */
export type OrderValues = Array<string | null>

/** one column of the page order */
export interface OrderTerm {
  column: string
  desc: boolean
  /** may hold NULL (the key's columns never do) */
  nullable: boolean
  /**
   * MySQL: the type a value is read back as (`SIGNED`, `DECIMAL(65,30)`…).
   * MySQL compares a number with a string as doubles, which loses digits.
   */
  cast?: string
}

/**
 * The page order: the sort column first, then the key as a tiebreaker so the
 * order is total. Without a key there is no keyset order (pages use OFFSET).
 */
export function orderTerms(key: string[], sort?: BrowseSort | null, sortNullable = true): OrderTerm[] {
  const terms: OrderTerm[] = []
  if (sort) terms.push({ column: sort.column, desc: sort.direction === 'desc', nullable: sortNullable && !key.includes(sort.column) })
  for (const k of key) if (!terms.some((t) => t.column === k)) terms.push({ column: k, desc: false, nullable: false })
  return terms
}

/** the same order walked backwards (to load the page before a known one) */
export function reversed(terms: OrderTerm[]): OrderTerm[] {
  return terms.map((t) => ({ ...t, desc: !t.desc }))
}

/**
 * Ascending puts NULLs last, descending first: what PostgreSQL does by
 * default. MySQL does the opposite and has no NULLS FIRST/LAST, so it sorts
 * on `col IS NULL` first.
 */
export function orderByClause(terms: OrderTerm[], dialect: SqlDialect = 'postgresql'): string {
  const q = (c: string): string => quoteIdentIn(dialect, c)
  if (dialect === 'mysql') {
    return terms
      .map((t) => {
        const dir = t.desc ? 'DESC' : 'ASC'
        return t.nullable ? `(${q(t.column)} IS NULL) ${dir}, ${q(t.column)} ${dir}` : `${q(t.column)} ${dir}`
      })
      .join(', ')
  }
  if (dialect === 'sqlite') {
    return terms
      .map((t) => q(t.column) + (t.desc ? ' DESC' : ' ASC') + (t.nullable ? (t.desc ? ' NULLS FIRST' : ' NULLS LAST') : ''))
      .join(', ')
  }
  return terms.map((t) => `${q(t.column)} ${t.desc ? 'DESC NULLS FIRST' : 'ASC NULLS LAST'}`).join(', ')
}

/** the order values selected next to each row, as text */
export function orderValueColumns(terms: OrderTerm[], prefix: string, dialect: SqlDialect = 'postgresql'): string {
  const q = (c: string): string => quoteIdentIn(dialect, c)
  return terms
    .map((t, i) =>
      dialect === 'mysql'
        ? `CAST(${q(t.column)} AS CHAR) AS ${q(prefix + i)}`
        : dialect === 'sqlite'
          ? `quote(${q(t.column)}) AS ${q(prefix + i)}`
          : `${q(t.column)}::text AS ${q(prefix + i)}`
    )
    .join(', ')
}

/**
 * Rows strictly after `values` in `terms` order. Parameters are numbered from
 * `firstParam`; values are passed untyped so the column type reads them.
 */
export function afterPredicate(
  terms: OrderTerm[],
  values: OrderValues,
  firstParam = 1,
  dialect: SqlDialect = 'postgresql'
): { sql: string; params: string[] } {
  if (values.length !== terms.length) throw new Error('order values do not match the order')
  const params: string[] = []
  /**
   * Term i's value. PostgreSQL: a numbered parameter, reused. MySQL: a
   * literal in the SQL (mysql2 fills `?` on the client, also inside a filter's
   * own literals), cast back to the column's type.
   */
  const pgIds = new Map<number, string>()
  const ref = (i: number): string => {
    const v = values[i] as string
    if (dialect === 'mysql') {
      const lit = quoteLiteralIn('mysql', v)
      return terms[i].cast ? `CAST(${lit} AS ${terms[i].cast})` : lit
    }
    if (dialect === 'sqlite') {
      if (!isSqliteLiteral(v)) throw new Error('not an order value')
      return v
    }
    let id = pgIds.get(i)
    if (!id) {
      params.push(v)
      id = '$' + (firstParam + params.length - 1)
      pgIds.set(i, id)
    }
    return id
  }
  const col = (t: OrderTerm): string => quoteIdentIn(dialect, t.column)

  // the common case: the key alone, one direction, no NULLs: a row comparison an index answers.
  // MySQL reads a row comparison by scanning the index from its start; the
  // spelled-out form below gets a range seek, so it uses that.
  const sameWay = terms.every((t) => t.desc === terms[0].desc)
  if (dialect !== 'mysql' && sameWay && terms.every((t) => !t.nullable) && values.every((v) => v !== null)) {
    const op = terms[0].desc ? '<' : '>'
    if (terms.length === 1) return { sql: `${col(terms[0])} ${op} ${ref(0)}`, params }
    const lhs = terms.map(col).join(', ')
    const rhs = terms.map((_, i) => ref(i)).join(', ')
    return { sql: `(${lhs}) ${op} (${rhs})`, params }
  }

  const isNull = (i: number): boolean => values[i] === null
  const eq = (i: number): string => (isNull(i) ? `${col(terms[i])} IS NULL` : `${col(terms[i])} = ${ref(i)}`)
  /** later than the value in this column alone; null when nothing is */
  const gt = (i: number): string | null => {
    const t = terms[i]
    if (!t.desc) {
      // ascending, NULLs last: after a NULL nothing; after a value, larger values and NULLs
      if (isNull(i)) return null
      return t.nullable ? `(${col(t)} > ${ref(i)} OR ${col(t)} IS NULL)` : `${col(t)} > ${ref(i)}`
    }
    // descending, NULLs first: after a NULL every value; after a value, smaller ones
    if (isNull(i)) return `${col(t)} IS NOT NULL`
    return `${col(t)} < ${ref(i)}`
  }
  const parts: string[] = []
  for (let i = 0; i < terms.length; i++) {
    // ascending after a NULL: nothing later in this column
    if (!terms[i].desc && isNull(i)) continue
    // in the order they are written: MySQL's ? placeholders take values left to right
    const same = terms.slice(0, i).map((_, j) => eq(j))
    const g = gt(i) as string
    parts.push(same.length ? `(${[...same, g].join(' AND ')})` : g)
  }
  return { sql: parts.length ? `(${parts.join(' OR ')})` : 'FALSE', params }
}

/** where a table tab's page comes from, as the tab remembers it */
export interface PageBounds {
  /** order values of the last row of page p - 1: page p starts after them */
  after: Record<number, OrderValues>
  /** order values of the first row of page p: page p - 1 ends before them */
  first: Record<number, OrderValues>
}

export type PagePlan =
  | { how: 'start' }
  | { how: 'after'; values: OrderValues; offset: number }
  | { how: 'before'; values: OrderValues }
  | { how: 'offset'; offset: number }

/**
 * The quickest way to page `page`: right after the page before it, right
 * before the page after it, or from the nearest page this tab has seen with
 * an OFFSET for the rest. A page never seen and nothing near it: OFFSET.
 */
export function planPage(page: number, size: number, bounds?: PageBounds): PagePlan {
  if (page <= 1) return { how: 'start' }
  const after = bounds?.after ?? {}
  if (after[page]) return { how: 'after', values: after[page], offset: 0 }
  const next = bounds?.first[page + 1]
  if (next) return { how: 'before', values: next }
  let best = 0
  for (const k of Object.keys(after)) {
    const p = Number(k)
    if (p < page && p > best) best = p
  }
  if (best > 1) return { how: 'after', values: after[best], offset: (page - best) * size }
  return { how: 'offset', offset: (page - 1) * size }
}
