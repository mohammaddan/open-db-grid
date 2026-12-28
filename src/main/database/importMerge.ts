// Importing rows that may be in the table already. The file is first loaded into
// a temporary table with the target's own column types; then the rows that exist
// are updated and the others added, in ranges of file lines. ON CONFLICT and
// ON DUPLICATE KEY are not used: they check NOT NULL before the key, so a file
// with only some columns would fail, and MySQL's reacts to every unique key.

import { quoteIdentIn, type SqlDialect } from '@shared/sql/dialect'
import type { ImportKey, ImportMatch, ImportMerged } from '@shared/models/importData'
import type { CopyFileInput } from './postgresImport'
import { DatabaseError } from './errors'

const RANGE_LINES = 5000

/** the temporary table; the loaders fill `line` and `mask` before the file's columns */
export interface Staging {
  /** quoted, ready for SQL */
  ref: string
  line: string
  /** one 0 or 1 per column: 1 = this JSON object doesn't have the key */
  mask: string
}

/** helper names that no column of the table has */
export function stagingFor(ref: string, columns: string[]): Staging {
  const taken = new Set(columns.map((c) => c.toLowerCase()))
  const free = (name: string): string => {
    let n = name
    while (taken.has(n)) n += '_'
    return n
  }
  return { ref, line: free('odg_line'), mask: free('odg_missing') }
}

export const mappedColumns = (input: CopyFileInput): string[] => input.mapping.filter((c): c is string => c !== null)

/** the key the user chose, as the table has it now */
export function checkMatch(input: CopyFileInput, mode: string, keys: ImportKey[]): ImportKey {
  const match = input.match!
  const same = (a: string[], b: string[]): boolean => a.length === b.length && a.every((c) => b.includes(c))
  const key = keys.find((k) => same(k.columns, match.key))
  if (mode !== 'append' || input.create) throw new DatabaseError({ message: 'Existing rows can only be matched when rows are added to a table that is there.' })
  if (!key) {
    throw new DatabaseError({ message: `${match.key.join(', ')} is not a primary or unique key of ${input.schema}.${input.table}.` })
  }
  const mapped = new Set(mappedColumns(input))
  const missing = key.columns.filter((c) => !mapped.has(c))
  if (missing.length) throw new DatabaseError({ message: `Choose the file's column for ${missing.join(', ')}: it says which row is which.` })
  return key
}

export interface MergeHooks {
  /** runs a statement and says how many rows it changed */
  exec(sql: string): Promise<number>
  /** the rows of a query, each as its values in order */
  rows(sql: string): Promise<unknown[][]>
  /** false when trying again would not help or is not possible: stopped, deadlock, transaction gone */
  canNarrow(err: unknown): boolean | Promise<boolean>
  /** the same error, naming the line of the file */
  at(err: unknown, line: number): unknown | Promise<unknown>
  /** 0–100 */
  onProgress(percent: number): void
}

export interface MergeInput {
  dialect: SqlDialect
  /** quoted */
  target: string
  staging: Staging
  columns: string[]
  key: ImportKey
  match: ImportMatch
  json: boolean
  unit: 'Line' | 'Row'
  /** PostgreSQL: the ids of a GENERATED ALWAYS column come from the file */
  overriding?: boolean
}

/** changes the target; the caller's transaction undoes everything on failure */
export async function mergeStaged(m: MergeInput, h: MergeHooks): Promise<ImportMerged> {
  const { dialect, staging } = m
  const q = (n: string): string => quoteIdentIn(dialect, n)
  const line = q(staging.line)
  const mask = q(staging.mask)
  const collate = (i: number): string => (m.key.collations?.[i] ? ` COLLATE ${q(m.key.collations[i])}` : '')
  const keyCols = m.key.columns
  const on = keyCols.map((k, i) => `t.${q(k)} = s.${q(k)}${collate(i)}`).join(' AND ')

  const [count] = await h.rows(`SELECT count(*) AS n, max(${line}) AS last FROM ${staging.ref}`)
  const total = Number(count[0])
  const last = Number(count[1] ?? 0)
  if (total === 0) return { added: 0, updated: 0, unchanged: 0, skipped: 0 }

  const empty = await h.rows(`SELECT min(${line}) AS n FROM ${staging.ref} WHERE ${keyCols.map((k) => `${q(k)} IS NULL`).join(' OR ')}`)
  if (empty[0][0] !== null) {
    throw new DatabaseError({
      message: `${m.unit} ${Number(empty[0][0])} has no value for the key (${keyCols.join(', ')}), so it can't be matched. Nothing was changed.`,
      code: 'ODG_IMPORT_KEY'
    })
  }
  const text = (k: string): string => (dialect === 'postgresql' ? `${q(k)}::text` : `min(${q(k)})`)
  const [twice] = await h.rows(
    `SELECT min(${line}) AS a, max(${line}) AS b, ${keyCols.map((k, i) => `${text(k)} AS k${i}`).join(', ')} FROM ${staging.ref} ` +
      `GROUP BY ${keyCols.map((k, i) => q(k) + collate(i)).join(', ')} HAVING count(*) > 1 ORDER BY 1 LIMIT 1`
  )
  if (twice) {
    const values = keyCols.map((k, i) => {
      const v = twice[2 + i]
      return typeof v === 'object' ? k : `${k} = ${String(v).slice(0, 60)}`
    })
    throw new DatabaseError({
      message: `${m.unit}s ${Number(twice[0])} and ${Number(twice[1])} have the same key (${values.join(', ')}). Each row may be in the file once. Nothing was changed.`,
      code: 'ODG_IMPORT_KEY'
    })
  }

  const missing = (c: string): string => `substr(s.${mask}, ${m.columns.indexOf(c) + 1}, 1) = '1'`
  /** what an existing row gets: its own value where the file has none */
  const next = (c: string): string => {
    const keep = [...(m.json ? [missing(c)] : []), ...(m.match.keepWhenNull ? [`s.${q(c)} IS NULL`] : [])]
    return keep.length ? `CASE WHEN ${keep.join(' OR ')} THEN t.${q(c)} ELSE s.${q(c)} END` : `s.${q(c)}`
  }
  const set = m.columns.filter((c) => !keyCols.includes(c))
  const within = (from: number, to: number): string => `s.${line} BETWEEN ${from} AND ${to}`

  // changed means the stored value changes: a → A does, even where the two are equal
  const update = (from: number, to: number): Promise<number> => {
    if (dialect === 'mysql') {
      // the server compares what it stores and counts the rows that changed
      return h.exec(
        `UPDATE ${staging.ref} s STRAIGHT_JOIN ${m.target} t ON ${on} SET ${set.map((c) => `t.${q(c)} = ${next(c)}`).join(', ')} WHERE ${within(from, to)}`
      )
    }
    const differs = set.map((c) =>
      dialect === 'postgresql' ? `t.${q(c)}::text IS DISTINCT FROM (${next(c)})::text` : `t.${q(c)} IS NOT (${next(c)}) COLLATE BINARY`
    )
    return h.exec(
      `UPDATE ${dialect === 'sqlite' ? 'OR ABORT ' : ''}${m.target} AS t SET ${set.map((c) => `${q(c)} = ${next(c)}`).join(', ')} ` +
        `FROM ${staging.ref} AS s WHERE ${on} AND ${within(from, to)} AND (${differs.join(' OR ')})`
    )
  }

  const insertColumns = (columns: string[], where: string): Promise<number> =>
    h.exec(
      `INSERT ${dialect === 'sqlite' ? 'OR ABORT ' : ''}INTO ${m.target} (${columns.map(q).join(', ')}) ${m.overriding ? 'OVERRIDING SYSTEM VALUE ' : ''}` +
        `SELECT ${columns.map((c) => `s.${q(c)}`).join(', ')} FROM ${staging.ref} s ` +
        `WHERE ${where} AND NOT EXISTS (SELECT 1 FROM ${m.target} t WHERE ${on}) ORDER BY s.${line}`
    )
  const insert = async (from: number, to: number): Promise<number> => {
    if (dialect !== 'mysql' || !m.json) return insertColumns(m.columns, within(from, to))
    // a key the object doesn't have: the column's default, as when rows are only added
    let n = 0
    for (const [bits] of await h.rows(`SELECT DISTINCT ${mask} AS m FROM ${staging.ref} s WHERE ${within(from, to)}`)) {
      const given = m.columns.filter((_, i) => String(bits)[i] !== '1')
      n += await insertColumns(given, `${within(from, to)} AND s.${mask} = '${String(bits).replace(/[^01]/g, '')}'`)
    }
    return n
  }

  /** runs a step for these lines; if it fails, finds the first line it fails for */
  const inRange = async (step: typeof insert, from: number, to: number): Promise<number> => {
    const attempt = async (a: number, b: number): Promise<{ n: number } | { err: unknown }> => {
      await h.exec('SAVEPOINT odg_merge')
      try {
        const n = await step(a, b)
        await h.exec('RELEASE SAVEPOINT odg_merge')
        return { n }
      } catch (err) {
        if (!(await h.canNarrow(err))) throw err
        await h.exec('ROLLBACK TO SAVEPOINT odg_merge')
        await h.exec('RELEASE SAVEPOINT odg_merge')
        return { err }
      }
    }
    const whole = await attempt(from, to)
    if ('n' in whole) return whole.n
    let lo = from
    let hi = to
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if ('n' in (await attempt(lo, mid))) lo = mid + 1
      else hi = mid
    }
    const one = await attempt(lo, lo)
    throw 'err' in one ? await h.at(one.err, lo) : whole.err
  }

  // every update before the first insert: a new row may take a value an old one gives up
  const steps = [...(m.match.existing === 'update' && set.length ? [update] : []), insert]
  const done: number[] = []
  for (const [i, step] of steps.entries()) {
    let n = 0
    for (let from = 1; from <= last; from += RANGE_LINES) {
      n += await inRange(step, from, Math.min(last, from + RANGE_LINES - 1))
      h.onProgress(Math.min(100, Math.round(((i + Math.min(1, (from + RANGE_LINES) / last)) / steps.length) * 100)))
    }
    done.push(n)
  }
  const added = done[steps.length - 1]
  const updated = steps.length > 1 ? done[0] : 0
  const existing = Math.max(0, total - added)
  return m.match.existing === 'skip'
    ? { added, updated: 0, unchanged: 0, skipped: existing }
    : { added, updated, unchanged: Math.max(0, existing - updated), skipped: 0 }
}
