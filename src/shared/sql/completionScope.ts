// What the suggestion menu needs to know about the SQL around the cursor: the
// name being typed, what stands before its dot, and the tables its query reads
// with their aliases. The statement is usually unfinished, so this reads
// tokens and never insists on valid SQL.

import { quoteIdentIn, type SqlDialect } from './dialect'
import { statementAtOffset } from './splitter'

export interface ScopeTable {
  schema?: string
  table: string
  /** the name its columns are reached by: the alias, or the table's own name */
  name: string
  /** a subquery or CTE: the database has no table to look up */
  derived?: boolean
}

export interface CompletionScope {
  /** where the word being typed starts */
  from: number
  /** the names before the dot: ['p'] for p.tra, ['public', 'users'] for public.users.na */
  path: string[]
  /** tables the cursor can use, those of the innermost query first */
  tables: ScopeTable[]
  /** what the word being typed is: a table after FROM or JOIN, a new alias after a table, or anything else */
  position: 'table' | 'alias' | 'other'
}

interface Token {
  type: 'word' | 'name' | 'text' | 'punct'
  /** a word as written, a quoted name without its quotes */
  text: string
  upper: string
  start: number
  end: number
}

const COMMENT = String.raw`--[^\n]*|/\*[\s\S]*?(?:\*/|$)`
const MYSQL_COMMENT = String.raw`--(?=\s|$)[^\n]*|#[^\n]*|/\*[\s\S]*?(?:\*/|$)`
const WORD = String.raw`[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*`
const PLAIN_STRING = String.raw`'(?:[^']|'')*(?:'|$)`
const NUMBER = String.raw`\d[\w.]*`
// groups: 1 comment, string or number; 2 quoted name; 3 word; 4 anything else
const LEXERS: Record<SqlDialect, string> = {
  postgresql: String.raw`(${COMMENT}|[eE]'(?:[^'\\]|\\[\s\S]|'')*(?:'|$)|${PLAIN_STRING}|\$(\w*)\$[\s\S]*?(?:\$\2\$|$)|${NUMBER})|("(?:[^"]|"")*(?:"|$))|(${WORD})|(\S)`,
  mysql: String.raw`(${MYSQL_COMMENT}|'(?:[^'\\]|\\[\s\S]|'')*(?:'|$)|"(?:[^"\\]|\\[\s\S]|"")*(?:"|$)|()${NUMBER})|(${'`'}(?:[^${'`'}]|${'``'})*(?:${'`'}|$))|(${WORD})|(\S)`,
  sqlite: String.raw`(${COMMENT}|${PLAIN_STRING}|()${NUMBER})|("(?:[^"]|"")*(?:"|$)|${'`'}(?:[^${'`'}]|${'``'})*(?:${'`'}|$)|\[[^\]]*(?:\]|$))|(${WORD})|(\S)`
}

function tokensOf(sql: string, dialect: SqlDialect): Token[] {
  const out: Token[] = []
  for (const m of sql.matchAll(new RegExp(LEXERS[dialect], 'g'))) {
    const at = { start: m.index, end: m.index + m[0].length }
    if (m[1] !== undefined) out.push({ type: 'text', text: '', upper: '', ...at })
    else if (m[3] !== undefined) {
      const q = m[3][0]
      const body = m[3].slice(1, m[3].length > 1 && m[3].endsWith(q === '[' ? ']' : q) ? -1 : undefined)
      out.push({ type: 'name', text: q === '[' ? body : body.split(q + q).join(q), upper: '', ...at })
    } else if (m[4] !== undefined) out.push({ type: 'word', text: m[4], upper: m[4].toUpperCase(), ...at })
    else out.push({ type: 'punct', text: m[0], upper: m[0], ...at })
  }
  return out
}

/** words that follow a table and are not its alias */
const NOT_AN_ALIAS = new Set(
  (
    'WHERE ON JOIN LEFT RIGHT INNER OUTER CROSS FULL NATURAL USING SET GROUP ORDER HAVING LIMIT OFFSET FETCH FOR UNION INTERSECT ' +
    'EXCEPT RETURNING VALUES SELECT WINDOW TABLESAMPLE PARTITION USE FORCE IGNORE STRAIGHT_JOIN DEFAULT WHEN THEN INTO LATERAL ' +
    'INDEXED NOT AND OR WITH FROM LOCK OVERRIDING AS'
  ).split(' ')
)
/** words that end a FROM list, so that a comma no longer brings a table */
const ENDS_FROM = new Set('WHERE GROUP ORDER HAVING LIMIT OFFSET FETCH UNION INTERSECT EXCEPT RETURNING VALUES SELECT WINDOW SET FOR'.split(' '))
/** FOR UPDATE, ON UPDATE CASCADE, DO UPDATE, ON DUPLICATE KEY UPDATE */
const NOT_AN_UPDATE = new Set(['FOR', 'ON', 'DO', 'KEY', 'THEN', 'BEFORE', 'AFTER', 'OR', 'OF'])

interface Query {
  parent: Query | null
  tables: ScopeTable[]
  /** SELECT, DELETE or UPDATE was seen, so FROM names tables (not: extract(year FROM x)) */
  reads: boolean
  inFrom: boolean
}

/** null inside a comment, a string, a number or a quoted name */
export function completionScope(sql: string, pos: number, dialect: SqlDialect = 'postgresql'): CompletionScope | null {
  const statement = statementAtOffset(sql, pos, dialect)
  // the space after an unfinished statement still belongs to it
  const inside = statement && pos >= statement.start && (pos <= statement.end || (!statement.terminator && !sql.slice(statement.end, pos).trim()))
  const offset = inside ? statement.start : pos
  const tokens = tokensOf(inside ? sql.slice(statement.start, Math.max(statement.end, pos)) : '', dialect)
  const at = pos - offset

  // -- the word being typed and the names before it
  const touching = tokens.find((t) => t.start < at && at <= t.end)
  if (touching && (touching.type === 'text' || touching.type === 'name')) {
    return null
  }
  const word = touching?.type === 'word' ? touching : null
  const from = word ? word.start : at
  const path: string[] = []
  for (let i = tokens.filter((t) => t.end <= from).length - 1; i >= 1 && tokens[i].text === '.' && tokens[i].type === 'punct'; i -= 2) {
    const name = tokens[i - 1]
    if (name.type !== 'word' && name.type !== 'name') break
    path.unshift(name.text)
  }

  return { from: from + offset, path, ...tablesAt(tokens, at) }
}

function tablesAt(tokens: Token[], at: number): Pick<CompletionScope, 'tables' | 'position'> {
  let position: CompletionScope['position'] = 'other'
  let query: Query = { parent: null, tables: [], reads: false, inFrom: false }
  let atCursor = query
  const open: Array<{ query: Query; derived: boolean; cte?: string }> = []
  const ctes = new Set<string>()
  /** the CTE whose parenthesis comes next */
  let cte: string | undefined
  const isName = (t: Token | undefined): t is Token => t?.type === 'name' || t?.type === 'word'

  const typed = (t: Token | undefined): boolean => t?.type === 'word' && t.start < at && at <= t.end

  /** an alias at i, if there is one: its name and the index after it */
  const aliasAt = (i: number): [string | null, number] => {
    let j = i
    if (tokens[j]?.upper === 'AS') j++
    if (typed(tokens[j])) position = 'alias'
    const t = tokens[j]
    if (!isName(t) || (t.type === 'word' && NOT_AN_ALIAS.has(t.upper))) return [null, i]
    // "from a <cursor> p.x": the start of the next expression is no alias
    if (tokens[j + 1]?.text === '.' && tokens[j + 1].type === 'punct') return [null, i]
    return [t.text, j + 1]
  }

  /** reads a table at i; the index of the first token that is not part of it */
  const readTable = (i: number): number => {
    while (tokens[i]?.upper === 'ONLY' || tokens[i]?.upper === 'LATERAL') i++
    const first = tokens[i]
    // on the name itself, or in the space before it
    if (typed(first) || (tokens[i - 1]?.end < at && at <= (first?.start ?? Infinity))) position = 'table'
    if (first?.type === 'punct' && first.text === '(') {
      const next = tokens[i + 1]?.upper
      const derived = next === 'SELECT' || next === 'WITH' || next === 'VALUES'
      open.push({ query, derived })
      // (a JOIN b ON …) brings its tables to the query around it
      query = { parent: query, tables: derived ? [] : query.tables, reads: !derived, inFrom: !derived }
      mark(i)
      return derived ? i + 1 : readTable(i + 1)
    }
    if (!isName(first) || (first.type === 'word' && NOT_AN_ALIAS.has(first.upper))) return i
    const names = [first.text]
    let j = i + 1
    while (tokens[j]?.type === 'punct' && tokens[j].text === '.' && isName(tokens[j + 1]) && tokens[j + 1].start === tokens[j].end) {
      names.push(tokens[j + 1].text)
      j += 2
    }
    const table = names[names.length - 1]
    const schema = names[names.length - 2]
    const [alias, end] = aliasAt(j)
    query.tables.push({
      ...(schema === undefined ? {} : { schema }),
      table,
      name: alias ?? table,
      ...(schema === undefined && ctes.has(table.toLowerCase()) ? { derived: true } : {})
    })
    return end
  }

  /** the innermost query that is open where the cursor is */
  const mark = (i: number): void => {
    if (tokens[i].end <= at) atCursor = query
  }

  for (let i = 0; i < tokens.length; ) {
    const t = tokens[i]
    const prev = tokens[i - 1]
    if (t.type === 'punct') {
      if (t.text === '(') {
        open.push({ query, derived: false, cte })
        cte = undefined
        query = { parent: query, tables: [], reads: false, inFrom: false }
      } else if (t.text === ')') {
        const closed = open.pop()
        if (closed) {
          // known only from here on: inside, the name still means the real table
          if (closed.cte) ctes.add(closed.cte)
          query = closed.query
          mark(i)
          if (closed.derived) {
            const [alias, end] = aliasAt(i + 1)
            if (alias) query.tables.push({ table: alias, name: alias, derived: true })
            i = Math.max(end, i + 1)
            continue
          }
        }
      } else if (t.text === ',' && query.inFrom) {
        mark(i)
        i = readTable(i + 1)
        continue
      }
      mark(i++)
      continue
    }
    // a second SELECT at the same level: after UNION, or a statement without its semicolon before it
    if (t.type === 'word' && t.upper === 'SELECT' && query.reads) query = { parent: query.parent, tables: [], reads: false, inFrom: false }
    mark(i)
    // p.from is a column; in "p. from" the name after the dot is still to be typed
    if (t.type !== 'word' || (prev?.type === 'punct' && prev.text === '.' && prev.end === t.start)) {
      i++
      continue
    }
    if (ENDS_FROM.has(t.upper)) query.inFrom = false
    if (t.upper === 'SELECT' || t.upper === 'DELETE' || t.upper === 'UPDATE') query.reads = true
    if (t.upper === 'AS' && isName(prev)) {
      // name AS ( and name AS [NOT] MATERIALIZED (: a CTE when a WITH list is where it stands
      if (opensQuery(tokens, i + 1) && isCteName(tokens, i - 1)) cte = prev.text.toLowerCase()
    } else if (t.upper === 'AS' && prev?.text === ')' && opensQuery(tokens, i + 1)) {
      // name (a, b) AS (
      let j = i - 1
      while (j > 0 && tokens[j].text !== '(') j--
      if (isName(tokens[j - 1]) && isCteName(tokens, j - 1)) cte = tokens[j - 1].text.toLowerCase()
    }
    const table =
      t.upper === 'JOIN' ||
      t.upper === 'STRAIGHT_JOIN' ||
      t.upper === 'INTO' ||
      (t.upper === 'FROM' && query.reads && prev?.upper !== 'DISTINCT') ||
      (t.upper === 'USING' && tokens[i + 1]?.text !== '(') ||
      (t.upper === 'UPDATE' && !NOT_AN_UPDATE.has(prev?.upper ?? ''))
    if (!table) {
      i++
      continue
    }
    query.inFrom = t.upper !== 'INTO'
    i = readTable(i + 1)
  }

  const out: ScopeTable[] = []
  for (let q: Query | null = atCursor; q; q = q.parent) {
    for (const t of q.tables) if (!out.includes(t)) out.push(t)
  }
  return { tables: out, position }
}

/** the word could become one that follows a table: wh for WHERE, le for LEFT */
export function startsKeyword(word: string): boolean {
  const upper = word.toUpperCase()
  return upper.length > 1 && [...NOT_AN_ALIAS].some((k) => k.startsWith(upper))
}

/** ( SELECT, or MATERIALIZED ( SELECT: what follows AS in a WITH list */
function opensQuery(tokens: Token[], i: number): boolean {
  while (tokens[i]?.upper === 'NOT' || tokens[i]?.upper === 'MATERIALIZED') i++
  return tokens[i]?.text === '('
}

function isCteName(tokens: Token[], i: number): boolean {
  const before = tokens[i - 1]
  return before?.upper === 'WITH' || before?.upper === 'RECURSIVE' || before?.text === ','
}

/** the table a name before a dot means: the innermost query's first */
export function tableNamed(scope: CompletionScope, name: string): ScopeTable | undefined {
  const wanted = name.toLowerCase()
  return scope.tables.find((t) => t.name.toLowerCase() === wanted)
}

/** words that need quotes when they are names; longer lists would quote names that work without */
const RESERVED = new Set(
  (
    'ALL AND AS ASC BETWEEN BY CASE CHECK COLUMN CONSTRAINT CREATE CROSS DEFAULT DELETE DESC DISTINCT DROP ELSE END EXCEPT EXISTS ' +
    'FALSE FOR FOREIGN FROM FULL GRANT GROUP HAVING IN INNER INSERT INTERSECT INTO IS JOIN KEY LEFT LIKE LIMIT NATURAL NOT NULL OFFSET ' +
    'ON OR ORDER OUTER PRIMARY REFERENCES RIGHT SELECT SET TABLE THEN TO TRUE UNION UNIQUE UPDATE USER USING VALUES WHEN WHERE WINDOW WITH'
  ).split(' ')
)

/** a name as it must be written in SQL: quoted only when the plain word would mean something else */
export function nameForSql(name: string, dialect: SqlDialect): string {
  const plain = dialect === 'postgresql' ? /^[a-z_][a-z0-9_$]*$/ : /^[A-Za-z_][\w$]*$/
  return plain.test(name) && !RESERVED.has(name.toUpperCase()) ? name : quoteIdentIn(dialect, name)
}
