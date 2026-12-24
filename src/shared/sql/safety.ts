// Pre-flight safety assessment for a batch of statements about to run from
// the editor. Every statement is checked, not just the first: a script like
// `BEGIN; DELETE FROM users;` must still be caught.
//
// This is ergonomics, not the security boundary: read-only connections are
// enforced by the engine (default_transaction_read_only). See classifier.ts.

import { classifyStatement, sqlTokens, type ClassifiedStatement, type StatementKind } from './classifier'
import type { ProtectionSettings } from '@shared/models/settings'
import type { SqlDialect } from './dialect'

const NOT_COLUMN = new Set(['CONSTRAINT', 'INDEX', 'KEY', 'PRIMARY', 'FOREIGN', 'CHECK'])

export interface SafetyContext {
  /** how the statements are read (MySQL: # comments, backticks); PostgreSQL by default */
  dialect?: SqlDialect
  readOnly: boolean
  production: boolean
  protection: ProtectionSettings
}

export interface FlaggedStatement {
  /** position in the batch being assessed (0-based) */
  index: number
  kind: StatementKind
  text: string
  reason: string
}

export type SafetyVerdict =
  | { action: 'run' }
  | { action: 'block'; reason: string; statement: FlaggedStatement }
  | { action: 'confirm'; flagged: FlaggedStatement[] }

/** Kinds that never change data or schema on their own. */
const HARMLESS = new Set<StatementKind>(['SELECT', 'SHOW', 'EXPLAIN', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SET'])

/**
 * EXPLAIN ANALYZE executes the statement it explains; classify that inner
 * statement instead of the EXPLAIN wrapper.
 */
function effectiveClassification(text: string, dialect: SqlDialect): ClassifiedStatement {
  const c = classifyStatement(text, dialect)
  // SQLite's EXPLAIN never runs the statement
  if (dialect === 'sqlite' || c.kind !== 'EXPLAIN' || !/\bANALY[SZ]E\b/i.test(c.rest)) return c
  const m = /\b(WITH|SELECT|INSERT|UPDATE|DELETE|MERGE|VALUES|TABLE|CREATE|EXECUTE)\b/i.exec(c.rest)
  if (!m) return { ...c, kind: 'UNKNOWN' }
  return classifyStatement(c.rest.slice(m.index), dialect)
}

/**
 * ALTER TABLE … DROP [COLUMN] x loses data like a DROP does. ALTER COLUMN x
 * DROP DEFAULT and DROP CONSTRAINT do not: only a DROP that starts an action counts.
 */
export function dropsColumn(text: string, dialect: SqlDialect = 'postgresql'): boolean {
  const t = sqlTokens(text, dialect).filter((x) => x !== '--' && x !== '/*').map((x) => x.toUpperCase())
  if (t[0] !== 'ALTER' || !(t[1] === 'TABLE' || (t[1] === 'FOREIGN' && t[2] === 'TABLE'))) return false
  let i = t[1] === 'TABLE' ? 2 : 3
  if (t[i] === 'IF' && t[i + 1] === 'EXISTS') i += 2
  if (t[i] === 'ONLY') i++
  i++
  while (t[i] === '.') i += 2
  if (t[i] === '*') i++
  let depth = 0
  for (let start = true; i < t.length; i++) {
    // DROP CONSTRAINT, and MySQL's DROP INDEX / KEY / PRIMARY KEY / FOREIGN KEY / CHECK, keep the data
    if (start && t[i] === 'DROP' && !NOT_COLUMN.has(t[i + 1])) return true
    if (t[i] === '(') depth++
    else if (t[i] === ')') depth--
    start = depth === 0 && t[i] === ','
  }
  return false
}

export function assessStatements(texts: string[], ctx: SafetyContext): SafetyVerdict {
  const dialect = ctx.dialect ?? 'postgresql'
  const flagged: FlaggedStatement[] = []
  for (let index = 0; index < texts.length; index++) {
    const text = texts[index]
    const c = effectiveClassification(text, dialect)
    const at = (reason: string): FlaggedStatement => ({ index, kind: c.kind, text, reason })

    if (ctx.readOnly && c.isModifying) {
      return {
        action: 'block',
        reason: `"${c.kind}" modifies data or schema and this connection is read-only.`,
        statement: at('read-only connection')
      }
    }
    if (ctx.protection.blockDestructiveDDL && (c.kind === 'DROP' || c.kind === 'TRUNCATE')) {
      return {
        action: 'block',
        reason: `"${c.kind}" is blocked by "Block DROP and TRUNCATE" in Settings → Safety.`,
        statement: at('blocked by settings')
      }
    }

    const dropColumn = c.kind === 'ALTER' && dropsColumn(text, dialect)
    if (ctx.protection.blockDestructiveDDL && dropColumn) {
      return {
        action: 'block',
        reason: 'Dropping a column is blocked by "Block DROP and TRUNCATE" in Settings → Safety.',
        statement: at('blocked by settings')
      }
    }

    if (ctx.protection.confirmDangerous && dropColumn) {
      flagged.push(at('drops a column and its data'))
    } else if (ctx.protection.confirmDangerous && c.isDangerous) {
      flagged.push(
        at(c.isBareDml ? `${c.kind} without a WHERE clause affects every row` : `${c.kind} cannot be undone`)
      )
    } else if (ctx.production && !HARMLESS.has(c.kind) && c.keyword !== 'USE') {
      // fail closed: unrecognised commands (REINDEX, LOCK, …) also need a yes
      flagged.push(
        at(c.isModifying ? `${c.kind} on a production connection` : `unrecognised command on a production connection`)
      )
    }
  }
  return flagged.length > 0 ? { action: 'confirm', flagged } : { action: 'run' }
}
