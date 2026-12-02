// QueryService.executeScript against a stub driver session: statements arrive
// as an array (never re-split), and failures/results report which statement.

import { describe, expect, it } from 'vitest'
import { QueryService } from '@main/services/QueryService'
import type { ExecuteResult } from '@shared/models/result'

function setup(fail?: string) {
  const ran: string[] = []
  const session = {
    readOnly: false,
    async execute(sql: string): Promise<ExecuteResult> {
      ran.push(sql)
      if (fail && sql === fail) throw { message: 'boom', code: '42P01', position: '3' }
      const rows = sql.startsWith('select')
      return rows
        ? { kind: 'SELECT', sql, durationMs: 1, page: { columns: [], rows: [], hasMore: false, fetched: 0 } }
        : { kind: 'UTILITY', sql, durationMs: 1, message: 'ok' }
    },
    async closeSession(): Promise<void> {}
  }
  const connections = { ensureSession: async () => session }
  const history = { add: async () => undefined }
  // only the members executeScript touches are stubbed
  const svc = new QueryService(connections as never, history as never)
  return { svc, ran }
}

describe('QueryService.executeScript', () => {
  it('runs the given statements as-is, even when one ends in a line comment', async () => {
    const { svc, ran } = setup()
    await svc.executeScript({
      connectionId: 'c',
      sql: 'select 1 -- c;\ndelete from users',
      statements: ['select 1 -- c', 'delete from users']
    })
    expect(ran).toEqual(['select 1 -- c', 'delete from users'])
  })

  it('reports the failing statement index', async () => {
    const { svc } = setup('select broken')
    const err = await svc
      .executeScript({ connectionId: 'c', sql: '', statements: ['begin', 'select broken', 'rollback'] })
      .catch((e: { info: unknown }) => e.info)
    expect(err).toMatchObject({ statementIndex: 1, position: 3 })
  })

  it('says which statement produced the rows it returns', async () => {
    const { svc } = setup()
    const res = await svc.executeScript({
      connectionId: 'c',
      sql: '',
      statements: ['select 1', 'select 2', 'rollback']
    })
    expect(res.resultStatementIndex).toBe(1)
  })
})
