// SQLite's own token rules, with positions. The splitter, the classifier and
// the error locator all read SQL through this one function.
//
// Different from PostgreSQL and MySQL: a backslash is an ordinary character,
// block comments don't nest, there are no dollar quotes, and names may be
// written "x", `x` or [x].

export type SqliteTokenType = 'word' | 'name' | 'string' | 'blob' | 'number' | 'param' | 'punct' | 'comment'

export interface SqliteToken {
  type: SqliteTokenType
  text: string
  start: number
  /** exclusive */
  end: number
}

const WORD_START = /[A-Za-z_\u0080-\uffff]/
const WORD_PART = /[A-Za-z0-9_$\u0080-\uffff]/

/** end of a quoted run starting at `from`; the quote is doubled to escape it */
function quotedEnd(sql: string, from: number, quote: string): number {
  let i = from + 1
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] !== quote) return i + 1
      i += 2
    } else i++
  }
  return sql.length
}

export function sqliteTokens(sql: string): SqliteToken[] {
  const out: SqliteToken[] = []
  let i = 0
  const push = (type: SqliteTokenType, end: number): void => {
    out.push({ type, text: sql.slice(i, end), start: i, end })
    i = end
  }
  while (i < sql.length) {
    const c = sql[i]
    const n = sql[i + 1]
    if (/\s/.test(c)) {
      i++
    } else if (c === '-' && n === '-') {
      const nl = sql.indexOf('\n', i)
      push('comment', nl < 0 ? sql.length : nl)
    } else if (c === '/' && n === '*') {
      const close = sql.indexOf('*/', i + 2)
      push('comment', close < 0 ? sql.length : close + 2)
    } else if (c === "'") {
      push('string', quotedEnd(sql, i, "'"))
    } else if (c === '"' || c === '`') {
      push('name', quotedEnd(sql, i, c))
    } else if (c === '[') {
      const close = sql.indexOf(']', i)
      push('name', close < 0 ? sql.length : close + 1)
    } else if ((c === 'x' || c === 'X') && n === "'") {
      push('blob', quotedEnd(sql, i + 1, "'"))
    } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(n ?? ''))) {
      const m = /^(?:0[xX][0-9a-fA-F_]+|(?:\d[\d_]*)?\.?[\d_]*(?:[eE][+-]?\d+)?)/.exec(sql.slice(i, i + 400))
      push('number', i + Math.max(1, m?.[0].length ?? 1))
    } else if (WORD_START.test(c)) {
      let j = i + 1
      while (j < sql.length && WORD_PART.test(sql[j])) j++
      push('word', j)
    } else if (c === '?' || ((c === ':' || c === '@' || c === '$') && WORD_PART.test(n ?? ''))) {
      let j = i + 1
      while (j < sql.length && WORD_PART.test(sql[j])) j++
      push('param', j)
    } else {
      push('punct', i + 1)
    }
  }
  return out
}

/** the name a word or quoted name stands for */
export function sqliteNameOf(t: SqliteToken): string | null {
  if (t.type === 'word') return t.text
  if (t.type !== 'name') return null
  const q = t.text[0]
  const body = t.text.slice(1, -1)
  return q === '[' ? body : body.split(q + q).join(q)
}

/** statements as [start, end, terminated] ranges: `end` is before the semicolon */
export function sqliteStatementRanges(sql: string): Array<{ start: number; end: number; terminated: boolean }> {
  const out: Array<{ start: number; end: number; terminated: boolean }> = []
  let start = 0
  /** the statement's first words, enough to recognise CREATE TEMP TRIGGER */
  let lead: string[] = []
  let prev = ''
  let beforePrev = ''
  for (const t of sqliteTokens(sql)) {
    if (t.type === 'comment') continue
    const word = t.type === 'word' ? t.text.toUpperCase() : t.text
    if (t.text === ';' && t.type === 'punct') {
      // a trigger's body holds statements: as in the sqlite3 shell, only
      // "; END ;" ends it (the END of a CASE has no semicolon before it)
      if (!isTrigger(lead) || (prev === 'END' && beforePrev === ';')) {
        out.push({ start, end: t.start, terminated: true })
        start = t.end
        lead = []
        prev = beforePrev = ''
        continue
      }
    } else if (lead.length < 6) lead.push(word)
    beforePrev = prev
    prev = word
  }
  if (start < sql.length) out.push({ start, end: sql.length, terminated: false })
  return out
}

function isTrigger(lead: string[]): boolean {
  let i = 0
  if (lead[i] === 'EXPLAIN') {
    i++
    if (lead[i] === 'QUERY' && lead[i + 1] === 'PLAN') i += 2
  }
  if (lead[i] !== 'CREATE') return false
  i++
  if (lead[i] === 'TEMP' || lead[i] === 'TEMPORARY') i++
  return lead[i] === 'TRIGGER'
}

/** the text without leading and trailing blanks, comments and semicolons at its ends */
export function cleanSqliteText(raw: string): string {
  const tokens = sqliteTokens(raw)
  const first = tokens.find((t) => t.type !== 'comment' && t.text !== ';')
  if (!first) return ''
  return raw.slice(first.start).replace(/[\s;]+$/, '')
}

export type SqliteAffinity = 'integer' | 'text' | 'none' | 'real' | 'numeric'

/** how SQLite treats values of a column declared with this type */
export function sqliteAffinity(declared: string): SqliteAffinity {
  const t = declared.toUpperCase()
  if (t.includes('INT')) return 'integer'
  if (/CHAR|CLOB|TEXT/.test(t)) return 'text'
  if (t === '' || t.includes('BLOB')) return 'none'
  if (/REAL|FLOA|DOUB/.test(t)) return 'real'
  return 'numeric'
}

/** a number written the one way SQLite would write it back: 42, -7, 1.5 */
export function isPlainNumber(v: string): boolean {
  if (/^(0|-?[1-9]\d{0,17})$/.test(v)) return true
  return /^-?(0|[1-9]\d*)\.\d*[1-9]$/.test(v) && String(Number(v)) === v
}

/** exactly what quote() writes: the only values paging puts into SQL */
export function isSqliteLiteral(v: string): boolean {
  return /^(?:NULL|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|X'(?:[0-9A-Fa-f]{2})*'|'(?:[^']|'')*')$/.test(v)
}

/** PRAGMAs that read when called with an argument, like table_info(t) */
const READING_PRAGMAS =
  /^(table_info|table_xinfo|table_list|index_list|index_info|index_xinfo|foreign_key_list|foreign_key_check|integrity_check|quick_check|database_list|collation_list|function_list|module_list|pragma_list|compile_options)$/i
/** PRAGMAs that change the file itself */
const FILE_PRAGMAS =
  /^(user_version|application_id|journal_mode|auto_vacuum|encoding|page_size|writable_schema|schema_version|incremental_vacuum|wal_checkpoint|optimize)$/i

export interface PragmaInfo {
  name: string
  /** reads, sets something for this connection, or changes the file */
  effect: 'read' | 'connection' | 'file'
}

export function pragmaInfo(sql: string): PragmaInfo | null {
  const t = sqliteTokens(sql).filter((x) => x.type !== 'comment')
  if (t[0]?.text.toUpperCase() !== 'PRAGMA') return null
  let i = 1
  if (t[i + 1]?.text === '.') i += 2
  const name = (t[i] && sqliteNameOf(t[i])) ?? ''
  const next = t[i + 1]?.text
  const given = next === '=' || next === '('
  if (READING_PRAGMAS.test(name)) return { name, effect: 'read' }
  if (/^(incremental_vacuum|wal_checkpoint|optimize)$/i.test(name)) return { name, effect: 'file' }
  if (!given) return { name, effect: 'read' }
  return { name, effect: FILE_PRAGMAS.test(name) ? 'file' : 'connection' }
}
