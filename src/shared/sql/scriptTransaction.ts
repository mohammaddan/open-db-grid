// "One transaction" for scripts: which scripts can be wrapped, which
// statements PostgreSQL refuses inside a transaction block, where the
// `-- @block` markers split a script, and how the outcome reads.

import type { ScriptTransactionOutcome } from '../models/result'
import { sqlTokens, transactionControl } from './classifier'
import type { SqlDialect } from './dialect'
import { pragmaInfo } from './sqliteTokens'
import type { SplitStatement } from './splitter'

const words = (text: string, dialect: SqlDialect = 'postgresql'): string[] =>
  sqlTokens(text, dialect)
    .filter((t) => t !== '--' && t !== '/*')
    .map((t) => t.toUpperCase())

/**
 * The script begins, ends or prepares transactions itself: it runs as
 * written, never wrapped (a COMMIT inside the wrapper would end it halfway).
 */
export function managesOwnTransaction(texts: string[], dialect: SqlDialect = 'postgresql'): boolean {
  return texts.some((text) => {
    if (transactionControl(text)) return true
    if (dialect === 'mysql') return controlsMysqlTransaction(words(text, 'mysql'))
    const w = words(text)
    return (
      ((w[0] === 'COMMIT' || w[0] === 'ROLLBACK' || w[0] === 'END' || w[0] === 'ABORT') && w.includes('CHAIN')) ||
      (w[0] === 'PREPARE' && w[1] === 'TRANSACTION') ||
      ((w[0] === 'COMMIT' || w[0] === 'ROLLBACK') && w[1] === 'PREPARED')
    )
  })
}

/**
 * Why PostgreSQL would refuse this statement inside a transaction block;
 * null when it can run there. `version` is server_version_num.
 */
export function refusedInTransaction(text: string, version: number): string | null {
  const w = words(text)
  const has = (word: string): boolean => w.includes(word)
  switch (w[0]) {
    case 'CREATE':
      if (has('INDEX') && w[1] !== 'TABLE' && has('CONCURRENTLY')) return 'CREATE INDEX CONCURRENTLY'
      if (w[1] === 'DATABASE') return 'CREATE DATABASE'
      if (w[1] === 'TABLESPACE') return 'CREATE TABLESPACE'
      return null
    case 'DROP':
      if (w[1] === 'INDEX' && w[2] === 'CONCURRENTLY') return 'DROP INDEX CONCURRENTLY'
      if (w[1] === 'DATABASE') return 'DROP DATABASE'
      if (w[1] === 'TABLESPACE') return 'DROP TABLESPACE'
      return null
    case 'REINDEX':
      if (has('CONCURRENTLY')) return 'REINDEX CONCURRENTLY'
      if (w.slice(1, 3).some((x) => x === 'DATABASE' || x === 'SYSTEM')) return `REINDEX ${has('SYSTEM') ? 'SYSTEM' : 'DATABASE'}`
      return null
    case 'VACUUM':
      return 'VACUUM'
    case 'ALTER':
      if (w[1] === 'SYSTEM') return 'ALTER SYSTEM'
      if (w[1] === 'TYPE' && has('ADD') && has('VALUE') && version > 0 && version < 120000)
        return 'ALTER TYPE … ADD VALUE (before PostgreSQL 12)'
      return null
    case 'CLUSTER':
      // CLUSTER with no table goes through every table, one transaction each
      return w.filter((x) => x !== 'VERBOSE' && x !== ';').length === 1 ? 'CLUSTER without a table' : null
    default:
      return null
  }
}

/** the same for SQLite: refused there, or silently without effect */
export function refusedInSqliteTransaction(text: string): string | null {
  const first = sqlTokens(text, 'sqlite').find((t) => t !== '--' && t !== '/*')?.toUpperCase()
  if (first === 'VACUUM' || first === 'DETACH') return `${first} cannot run inside a transaction`
  const pragma = pragmaInfo(text)
  if (pragma && pragma.effect !== 'read' && /^(foreign_keys|journal_mode|synchronous)$/i.test(pragma.name)) {
    return `PRAGMA ${pragma.name} has no effect inside a transaction`
  }
  return null
}

/** also behind a # comment or inside an executable one, where the plain text hides it */
function controlsMysqlTransaction(w: string[]): boolean {
  return (
    w[0] === 'BEGIN' || w[0] === 'COMMIT' || w[0] === 'XA' ||
    (w[0] === 'START' && w[1] === 'TRANSACTION') ||
    (w[0] === 'ROLLBACK' && !w.includes('TO'))
  )
}

/** what MySQL commits the open transaction for, even when the statement then fails */
const MYSQL_COMMITS = new Set([
  'CREATE', 'ALTER', 'DROP', 'RENAME', 'TRUNCATE', 'GRANT', 'REVOKE', 'ANALYZE', 'OPTIMIZE', 'REPAIR', 'CHECK', 'CACHE',
  'FLUSH', 'INSTALL', 'UNINSTALL', 'IMPORT', 'START', 'STOP', 'CHANGE', 'CLONE', 'RESTART', 'SHUTDOWN'
])
const MYSQL_OBJECTS = new Set([
  'TABLE', 'VIEW', 'INDEX', 'DATABASE', 'SCHEMA', 'PROCEDURE', 'FUNCTION', 'TRIGGER', 'EVENT', 'USER', 'ROLE', 'SERVER', 'TABLESPACE'
])

/** why this statement can't be part of one MySQL transaction; null when it can */
export function refusedInMysqlTransaction(text: string): string | null {
  const w = words(text, 'mysql')
  const commits = (what: string): string => `MySQL commits at once for ${what}, so it can't be undone`
  if (controlsMysqlTransaction(w)) return `${w[0] === 'START' ? 'START TRANSACTION' : w[0]} can't run inside the script's own transaction`
  switch (w[0]) {
    case 'CREATE':
    case 'DROP':
      // only these two: ALTER TABLE and TRUNCATE commit for a temporary table too
      if (w[1] === 'TEMPORARY') return null
      break
    case 'LOCK':
    case 'UNLOCK':
      return w[1] === 'INSTANCE' ? null : commits(`${w[0]} TABLES`)
    case 'LOAD':
      return w[1] === 'INDEX' ? commits('LOAD INDEX') : null
    case 'RESET':
      return w[1] === 'PERSIST' ? null : commits('RESET')
    case 'SET': {
      if (w[1] === 'PASSWORD') return commits('SET PASSWORD')
      if (w[1] === 'DEFAULT' && w[2] === 'ROLE') return commits('SET DEFAULT ROLE')
      if (w[1] === 'TRANSACTION') return "SET TRANSACTION can't run inside a transaction"
      // @autocommit is an ordinary user variable, @@autocommit is not
      const i = w.findIndex((x, n) => x === 'AUTOCOMMIT' && !(w[n - 1] === '@' && w[n - 2] !== '@'))
      return i > 0 ? 'SET autocommit would end the transaction' : null
    }
  }
  if (!MYSQL_COMMITS.has(w[0])) return null
  const object = ['CREATE', 'ALTER', 'DROP', 'RENAME'].includes(w[0]) ? w.slice(1).find((x) => MYSQL_OBJECTS.has(x)) : undefined
  return commits(object ? `${w[0]} ${object}` : w[0])
}

/**
 * The first statement of a MySQL script that can't be part of its
 * transaction. A savepoint has to come from the script, and from the same
 * block: going back to an older one would undo more than the script.
 */
export function refusedInMysqlScript(statements: string[], blocks: number[] = []): { index: number; reason: string } | null {
  let known = new Set<string>()
  for (let index = 0; index < statements.length; index++) {
    if (blocks.includes(index)) known = new Set()
    const reason = refusedInMysqlTransaction(statements[index])
    if (reason) return { index, reason }
    const w = words(statements[index], 'mysql').filter((x) => x !== ';')
    const back = w[0] === 'ROLLBACK' || w[0] === 'RELEASE'
    if (w[0] !== 'SAVEPOINT' && !back) continue
    const name = w[w.length - 1].replace(/^`|`$/g, '')
    if (name.startsWith('ODG_')) return { index, reason: 'savepoint names that start with odg_ are used by the app' }
    if (!back) known.add(name)
    else if (!known.has(name)) {
      return { index, reason: `savepoint ${name.toLowerCase()} isn't set earlier in ${blocks.length ? 'this block' : 'this script'}` }
    }
  }
  return null
}

const MYSQL_KEEPS = new Set([
  'SELECT', '(', 'WITH', 'TABLE', 'VALUES', 'INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'SET', 'SHOW', 'EXPLAIN', 'DESCRIBE', 'DESC',
  'DO', 'USE', 'SAVEPOINT', 'RELEASE', 'ROLLBACK', 'PREPARE', 'DEALLOCATE', 'CREATE', 'DROP',
  // reads what the statement before it left, which a savepoint in between would clear
  'GET'
])

/** a procedure or a prepared statement may commit from inside: look after it ran */
export const mayEndMysqlTransaction = (text: string): boolean => !MYSQL_KEEPS.has(words(text, 'mysql')[0])

/**
 * Indexes of the statements that start a block: those preceded by a
 * `-- @block` line. The first statement always starts one; [] when the
 * script has no markers.
 */
export function blockStarts(sql: string, statements: SplitStatement[]): number[] {
  const starts: number[] = []
  statements.forEach((s, i) => {
    const raw = sql.slice(s.start, s.end)
    const lead = raw.slice(0, Math.max(0, raw.indexOf(s.text)))
    if (/^[ \t]*--[ \t]*@block\b/im.test(lead)) starts.push(i)
  })
  if (starts.length === 0) return []
  return starts[0] === 0 ? starts : [0, ...starts]
}

/** blockStarts → each statement's block number */
export function blockOf(starts: number[], count: number): number[] {
  const out: number[] = []
  let b = -1
  for (let i = 0; i < count; i++) {
    if (starts.includes(i)) b++
    out.push(Math.max(0, b))
  }
  return out
}

/** the outcome as one line for the result header */
export function describeOutcome(o: ScriptTransactionOutcome): string {
  const blocks = o.blocks ?? 0
  const failed = (o.blocksDone ?? 0) + 1
  const but = o.notUndone ? ` Not undone: ${o.notUndone}.` : ''
  switch (o.state) {
    case 'committed':
      return o.scope === 'own'
        ? `Committed as one transaction${blocks ? ` (${blocks} blocks)` : ''}`
        : 'Part of your open transaction: commit to keep it'
    case 'rolled-back':
      if (o.scope === 'own') return but ? `Rolled back.${but}` : 'Rolled back: nothing was changed'
      return but ? `The script was undone; your transaction is still open.${but}` : 'Undone: your open transaction is as it was before the script'
    case 'all-undone':
      return `Your whole open transaction was undone, including what you did before the script.${but}`
    case 'ended':
      return o.scope === 'own'
        ? 'The transaction ended before the script did: changes made until then may be saved. Check your data.'
        : 'Your open transaction ended: changes made until then, also before the script, may be saved. Check your data.'
    case 'partial': {
      const done = o.blocksDone === 1 ? 'Block 1 ran' : `Blocks 1–${o.blocksDone} ran`
      return o.scope === 'own'
        ? `Block ${failed} failed and was undone. ${done} and ${o.blocksDone === 1 ? 'is' : 'are'} not committed yet: commit or roll back.${but}`
        : `Block ${failed} failed and was undone. ${done} inside your open transaction.${but}`
    }
  }
}
