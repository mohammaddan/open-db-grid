// A robust-enough PostgreSQL statement splitter.
// Handles: single quotes ('..' with '' and backslash escapes), E-strings,
// double-quoted identifiers, dollar-quoted literals ($$..$$, $tag$..$tag$),
// line comments (--), nested block comments (/* /* */ */), and SQL-standard
// function bodies (BEGIN ATOMIC …; …; END), whose semicolons do not split.
//
// MySQL mode: backtick identifiers, # comments, backslash escapes in both
// quote styles, non-nesting block comments, no dollar quotes, `DELIMITER`
// lines (as in the mysql client), and routine bodies
// (CREATE PROCEDURE … BEGIN …; …; END) kept whole without one.

import type { SqlDialect } from './dialect'
import { cleanSqliteText, sqliteStatementRanges } from './sqliteTokens'

export interface SplitStatement {
  /** statement text without the trailing semicolon, trimmed */
  text: string
  /** absolute offset within the original string */
  start: number
  /** absolute end offset (exclusive), includes terminator if any */
  end: number
  /** ';' or '' for the final unterminated statement */
  terminator: string
  index: number
}

const enum St {
  Normal = 0,
  SingleQuote = 1,
  DoubleQuote = 2,
  LineComment = 3,
  BlockComment = 4,
  DollarTag = 5,
  Backtick = 6
}

/** a statement that creates a stored routine, whose BEGIN … END body holds semicolons */
const MYSQL_ROUTINE = /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:DEFINER\s*=\s*(?:`[^`]*`|'[^']*'|"[^"]*"|[^\s@]+)(?:@(?:`[^`]*`|'[^']*'|"[^"]*"|\S+))?\s+)?(?:AGGREGATE\s+)?(?:PROCEDURE|FUNCTION|TRIGGER|EVENT)\b/i

const WORD_START = /[A-Za-z_]/
const WORD_PART = /[A-Za-z0-9_]/

export function splitSqlStatements(input: string, dialect: SqlDialect = 'postgresql'): SplitStatement[] {
  if (dialect === 'sqlite') return splitSqlite(input)
  const mysql = dialect === 'mysql'
  const statements: SplitStatement[] = []
  /** MySQL: the statement terminator, changed by DELIMITER lines */
  let delimiter = ';'
  /** MySQL: depth of BEGIN/CASE … END inside a routine body */
  let block = 0
  let state = St.Normal
  let depth = 0
  let dollarTag = ''
  // inside BEGIN ATOMIC: 1 + open CASE expressions (they end with END too)
  let atomic = 0
  let stmtStart = 0
  let stmtIndex = 0

  const flush = (end: number, term: string): void => {
    const start = stmtStart
    const trimmed = start < end ? cleanStatementText(input.slice(start, end), dialect) : ''
    if (trimmed.length > 0) {
      statements.push({
        text: trimmed,
        start,
        end: end + term.length,
        terminator: term,
        index: stmtIndex
      })
      stmtIndex += 1
    }
    stmtStart = end + term.length
  }

  let i = 0
  while (i < input.length) {
    const ch = input[i]
    const next = input[i + 1]

    switch (state) {
      case St.Normal: {
        if (mysql) {
          // DELIMITER at the start of a line, between statements: a client command
          if (
            block === 0 &&
            (ch === 'D' || ch === 'd') &&
            (i === 0 || input[i - 1] === '\n') &&
            cleanStatementText(input.slice(stmtStart, i), 'mysql') === '' &&
            /^DELIMITER[ \t]+\S/i.test(input.slice(i, i + 12))
          ) {
            const eol = input.indexOf('\n', i)
            const line = input.slice(i, eol < 0 ? input.length : eol)
            delimiter = line.replace(/^DELIMITER[ \t]+/i, '').trim().split(/\s+/)[0] || ';'
            i = eol < 0 ? input.length : eol + 1
            stmtStart = i
            break
          }
          if (delimiter !== ';' && input.startsWith(delimiter, i)) {
            flush(i, delimiter)
            i += delimiter.length
            break
          }
          if (ch === '`') {
            state = St.Backtick
            i++
            break
          }
          if (ch === '#') {
            state = St.LineComment
            i++
            break
          }
          if (ch === '-' && next === '-' && !/[ \t\r\n]/.test(input[i + 2] ?? '\n')) {
            // MySQL: `--` starts a comment only before whitespace (`1--1` is arithmetic)
            i++
            break
          }
          if (ch === '$') {
            i++
            break
          }
          if (ch === ';' && delimiter !== ';') {
            i++
            break
          }
          if (ch === ';' && block > 0) {
            i++
            break
          }
          if (WORD_START.test(ch)) {
            let j = i + 1
            while (j < input.length && WORD_PART.test(input[j])) j++
            const word = input.slice(i, j).toUpperCase()
            if (block > 0) {
              if (word === 'BEGIN' || word === 'CASE') block++
              else if (word === 'END') {
                const after = /^\s+(\w+)/.exec(input.slice(j, j + 20))?.[1]?.toUpperCase()
                if (after === 'CASE') {
                  // END CASE closes a CASE statement: skip that CASE word
                  block--
                  j += /^\s+\w+/.exec(input.slice(j))![0].length
                } else if (after !== 'IF' && after !== 'LOOP' && after !== 'WHILE' && after !== 'REPEAT') {
                  block--
                }
              }
            } else if (word === 'BEGIN' && delimiter === ';' && MYSQL_ROUTINE.test(cleanStatementText(input.slice(stmtStart, i), dialect))) {
              block = 1
            }
            i = j
            break
          }
        }
        if (ch === "'") {
          state = St.SingleQuote
          i++
        } else if (ch === '"') {
          state = St.DoubleQuote
          i++
        } else if (ch === '-' && next === '-') {
          state = St.LineComment
          i += 2
        } else if (ch === '/' && next === '*') {
          state = St.BlockComment
          depth = 1
          i += 2
        } else if (ch === '$') {
          const tagEnd = scanDollarTag(input, i)
          if (tagEnd > i) {
            state = St.DollarTag
            dollarTag = input.slice(i + 1, tagEnd - 1)
            i = tagEnd
          } else {
            i++
          }
        } else if (ch === ';') {
          if (atomic === 0) flush(i, ';')
          i++
        } else if (WORD_START.test(ch)) {
          let j = i + 1
          while (j < input.length && WORD_PART.test(input[j])) j++
          const word = input.slice(i, j).toUpperCase()
          if (atomic > 0) {
            if (word === 'CASE') atomic++
            else if (word === 'END') atomic--
          } else if (word === 'BEGIN' && /^\s+ATOMIC\b/i.test(input.slice(j, j + 80))) {
            atomic = 1
          }
          i = j
        } else {
          i++
        }
        break
      }

      case St.Backtick: {
        if (ch === '`' && next === '`') {
          i += 2
        } else if (ch === '`') {
          state = St.Normal
          i++
        } else {
          i++
        }
        break
      }

      case St.SingleQuote: {
        if (ch === '\\' && i + 1 < input.length) {
          i += 2
        } else if (ch === "'" && next === "'") {
          i += 2
        } else if (ch === "'") {
          state = St.Normal
          i++
        } else {
          i++
        }
        break
      }

      case St.DoubleQuote: {
        if (mysql && ch === '\\' && i + 1 < input.length) {
          i += 2
        } else if (ch === '"' && next === '"') {
          i += 2
        } else if (ch === '"') {
          state = St.Normal
          i++
        } else {
          i++
        }
        break
      }

      case St.LineComment: {
        if (ch === '\n') state = St.Normal
        i++
        break
      }

      case St.BlockComment: {
        if (ch === '/' && next === '*' && !mysql) {
          depth++
          i += 2
        } else if (ch === '*' && next === '/') {
          depth--
          i += 2
          if (depth === 0) state = St.Normal
        } else {
          i++
        }
        break
      }

      case St.DollarTag: {
        if (ch === '$') {
          if (dollarTag.length === 0) {
            // a lone $ ($1 in a $$ body) does not close it
            if (next === '$') {
              state = St.Normal
              i += 2
            } else {
              i++
            }
          } else {
            const maybeEnd = input.slice(i, i + dollarTag.length + 2)
            if (maybeEnd === `$${dollarTag}$`) {
              state = St.Normal
              i += dollarTag.length + 2
            } else {
              i++
            }
          }
        } else {
          i++
        }
        break
      }
    }
  }

  if (input.slice(stmtStart).trim().length > 0) {
    flush(input.length, '')
  }

  return statements
}

function splitSqlite(input: string): SplitStatement[] {
  const out: SplitStatement[] = []
  for (const r of sqliteStatementRanges(input)) {
    const text = cleanSqliteText(input.slice(r.start, r.end))
    if (!text) continue
    out.push({ text, start: r.start, end: r.terminated ? r.end + 1 : r.end, terminator: r.terminated ? ';' : '', index: out.length })
  }
  return out
}

function scanDollarTag(input: string, dollarIndex: number): number {
  let j = dollarIndex + 1
  const start = j
  while (j < input.length) {
    const c = input[j]
    if (c === '$') {
      if (j === start) return j + 1
      const tag = input.slice(start, j)
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tag)) return j + 1
      return -1
    }
    if (!/^[A-Za-z0-9_]$/.test(c)) return -1
    j++
  }
  return -1
}

/**
 * Statement text as shown to users/executed: leading whitespace and leading
 * comments are stripped (nesting-aware for block comments), trailing
 * whitespace/semicolons are stripped. Pure-comment statements become '' and
 * are dropped by flush().
 */
export function cleanStatementText(raw: string, dialect: SqlDialect = 'postgresql'): string {
  if (dialect === 'sqlite') return cleanSqliteText(raw)
  return trimTrailingWhitespace(stripLeadingTrivia(raw, dialect === 'postgresql'))
}

/** Removes leading whitespace, line comments and (nested) block comments. */
function stripLeadingTrivia(s: string, nestedComments = true): string {
  let i = 0
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i++
    if (s.startsWith('--', i) || s.startsWith('#', i)) {
      const nl = s.indexOf('\n', i)
      if (nl < 0) return ''
      i = nl + 1
      continue
    }
    // MySQL runs /*! … */ and /*M! … */ (mysqldump's SET lines): code, not trivia
    if (s.startsWith('/*', i) && (nestedComments || !/^\/\*M?!/.test(s.slice(i, i + 4)))) {
      let depth = 1
      let j = i + 2
      while (j < s.length && depth > 0) {
        if (nestedComments && s.startsWith('/*', j)) {
          depth++
          j += 2
        } else if (s.startsWith('*/', j)) {
          depth--
          j += 2
        } else {
          j++
        }
      }
      if (depth > 0) return ''
      i = j
      continue
    }
    return s.slice(i)
  }
}

function trimTrailingWhitespace(raw: string): string {
  return raw.replace(/[\s;]+$/, '')
}

/** Statement(s) at a given character offset (for "execute current statement"). */
export function statementAtOffset(
  sql: string,
  offset: number,
  dialect: SqlDialect = 'postgresql'
): SplitStatement | undefined {
  const stmts = splitSqlStatements(sql, dialect)
  if (stmts.length === 0) return undefined
  for (const stmt of stmts) {
    const bodyEnd = stmt.end - (stmt.terminator ? stmt.terminator.length : 0)
    if (offset >= stmt.start && offset <= bodyEnd) return stmt
  }
  const last = stmts.find((s) => s.start <= offset && offset <= s.end)
  return last ?? stmts[stmts.length - 1]
}

/** Statements intersecting the selected range, or the caret statement. */
export function statementsForSelection(
  sql: string,
  selectionStart: number,
  selectionEnd: number,
  dialect: SqlDialect = 'postgresql'
): SplitStatement[] {
  if (selectionEnd > selectionStart) {
    const all = splitSqlStatements(sql, dialect)
    return all.filter(
      (s) => s.start < selectionEnd && s.end - s.terminator.length > selectionStart
    )
  }
  const caret = statementAtOffset(sql, selectionStart, dialect)
  return caret ? [caret] : []
}