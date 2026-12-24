// Exports on MySQL. Skips without a server; CI sets REQUIRE_MYSQL.

import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { adminConnection, connectMysql, mysqlAvailable } from './mysqlHelpers'
import { BIG_ROWS, exportCases } from './exportCases'

const hasMysql = await mysqlAvailable()
const admin = async (statements: string[]): Promise<void> => {
  const c = await adminConnection()
  try {
    for (const s of statements) await c.query(s)
  } finally {
    await c.end()
  }
}

describe.skipIf(!hasMysql)('export (MySQL)', () => {
  const t = exportCases({ schema: 'odg_test', connect: () => connectMysql(), admin })

  it('has every row of a large table in a transaction, and says when a query result has not', async () => {
    const s = t.session()
    await s.begin()
    const page = await s.browse({ schema: 'odg_test', table: 'exp_big' }, 10)
    const whole = await t.exportTo(page.sessionId!, join(t.dir(), 'w.csv'))
    expect(whole.rows).toBe(BIG_ROWS)
    expect(whole.missingRows).toBeUndefined()
    await s.execute('SELECT * FROM exp_big', { pageSize: 10, sessionKey: 'q' })
    expect(await t.exportTo('q', join(t.dir(), 'q.csv'), { scope: undefined })).toMatchObject({ rows: 100_000, missingRows: BIG_ROWS - 100_000 })
    await s.rollback()
  })

  it('lets go of a table whose result was only partly read', async () => {
    const s = t.session()
    await s.execute('SELECT * FROM exp_big', { pageSize: 10, sessionKey: 'part' })
    await s.closeSession('part')
    const at = Date.now()
    await admin(['SET SESSION lock_wait_timeout = 5; ALTER TABLE exp_big ADD COLUMN later INT'])
    expect(Date.now() - at).toBeLessThan(4000)
  })
})
