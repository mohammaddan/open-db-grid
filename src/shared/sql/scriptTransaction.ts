// "One transaction" for scripts: which scripts can be wrapped, which
// statements PostgreSQL refuses inside a transaction block, where the
// `-- @block` markers split a script, and how the outcome reads.

import type { ScriptTransactionOutcome } from '../models/result'
import { sqlTokens, transactionControl } from './classifier'
import { pragmaInfo } from './sqliteTokens'
import type { SplitStatement } from './splitter'

const words = (text: string): string[] =>
  sqlTokens(text)
    .filter((t) => t !== '--' && t !== '/*')
    .map((t) => t.toUpperCase())

/**
 * The script begins, ends or prepares transactions itself: it runs as
 * written, never wrapped (a COMMIT inside the wrapper would end it halfway).
 */
export function managesOwnTransaction(texts: string[]): boolean {
  return texts.some((text) => {
    if (transactionControl(text)) return true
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
  switch (o.state) {
    case 'committed':
      return o.scope === 'own'
        ? `Committed as one transaction${blocks ? ` (${blocks} blocks)` : ''}`
        : 'Part of your open transaction: commit to keep it'
    case 'rolled-back':
      return o.scope === 'own'
        ? 'Rolled back: nothing was changed'
        : 'Undone: your open transaction is as it was before the script'
    case 'partial': {
      const done = o.blocksDone === 1 ? 'Block 1 ran' : `Blocks 1–${o.blocksDone} ran`
      return o.scope === 'own'
        ? `Block ${failed} failed and was undone. ${done} and ${o.blocksDone === 1 ? 'is' : 'are'} not committed yet: commit or roll back.`
        : `Block ${failed} failed and was undone. ${done} inside your open transaction.`
    }
  }
}
