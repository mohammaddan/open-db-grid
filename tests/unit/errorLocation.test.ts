import { describe, expect, it } from 'vitest'
import { splitSqlStatements } from '@shared/sql/splitter'
import { locateError } from '@shared/sql/errorLocation'

const doc = 'select 1;\n\n-- check\nselect nope\nfrom t;\nselect 3;'

describe('locateError', () => {
  const stmts = splitSqlStatements(doc)

  it('maps a statement-relative position to the document and names the line', () => {
    // "nope" is at position 8 of "select nope\nfrom t"
    const info = locateError(
      { message: 'Statement 2 failed: column "nope" does not exist', position: 8, statementIndex: 1 },
      doc,
      stmts
    )
    expect(doc.slice(info.position! - 1, info.position! + 3)).toBe('nope')
    expect(info.message).toBe('column "nope" does not exist (statement 2, line 4)')
  })

  it('points at the statement start when the server gave no position', () => {
    const info = locateError({ message: 'boom', statementIndex: 2 }, doc, stmts)
    expect(info.position).toBeUndefined()
    expect(info.message).toBe('boom (statement 3, line 6)')
  })

  it('leaves position-less single-statement errors untouched', () => {
    const info = { message: 'canceling statement due to user request' }
    expect(locateError(info, doc, [stmts[1]])).toEqual(info)
  })

  it('handles a single statement run from the middle of the document', () => {
    const only = [stmts[1]]
    const info = locateError({ message: 'syntax error', position: 1 }, doc, only)
    expect(doc.slice(info.position! - 1).startsWith('select nope')).toBe(true)
    expect(info.message).toBe('syntax error (line 4)')
  })
})
