// Maps database errors from editor runs back onto the editor document.

import type { QueryErrorInfo } from '@shared/models/result'
import type { SplitStatement } from './splitter'

/**
 * Maps an error from a statement run to the editor document: the
 * statement-relative position becomes a 1-based document offset (so the
 * editor highlights the right spot) and the message names the line.
 */
export function locateError(
  info: QueryErrorInfo,
  doc: string,
  statements: SplitStatement[]
): QueryErrorInfo {
  const n = info.statementIndex ?? 0
  const stmt = statements[n]
  if (!stmt) return { ...info, position: undefined }
  // nothing to point at (cancel, dropped connection…) in a single statement
  if (info.position === undefined && statements.length <= 1) return info
  // the statement text has its leading comments/whitespace stripped
  const lead = Math.max(0, doc.slice(stmt.start, stmt.end).indexOf(stmt.text))
  const position = stmt.start + lead + (info.position ?? 1)
  const line = doc.slice(0, position - 1).split('\n').length
  const where = statements.length > 1 ? `statement ${n + 1}, line ${line}` : `line ${line}`
  // the main process prefixes "Statement N failed:"; the location replaces it
  const message = info.message.replace(/^Statement \d+ (failed|blocked): /, '')
  return {
    ...info,
    position: info.position !== undefined ? position : undefined,
    message: `${message} (${where})`
  }
}
