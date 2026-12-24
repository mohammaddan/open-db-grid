// Exports on PostgreSQL. Skips without a server; CI sets REQUIRE_PG.

import { Client } from 'pg'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PG, connectSession, pgAvailable } from './helpers'
import { exportCases } from './exportCases'

const hasPg = await pgAvailable()
const admin = async (statements: string[]): Promise<void> => {
  const c = new Client(PG)
  await c.connect()
  try {
    for (const s of statements) await c.query(s)
  } finally {
    await c.end()
  }
}

describe.skipIf(!hasPg)('export (PostgreSQL)', () => {
  const t = exportCases({ schema: 'public', connect: () => connectSession(), admin })

  it('reads a table the transaction has locked, and changes nothing', async () => {
    const s = t.session()
    await s.execute('DROP SEQUENCE IF EXISTS exp_seq')
    await s.execute('CREATE SEQUENCE exp_seq')
    await s.begin()
    await s.execute('TRUNCATE exp_copy')
    const page = await s.browse({ schema: 'public', table: 'exp_copy' }, 10)
    expect((await t.exportTo(page.sessionId!, join(t.dir(), 'l.csv'))).rows).toBe(0)
    // an error half way is the export's own, not the transaction's
    await s.execute('SELECT 1 / (id - 2500) AS q FROM exp_rows ORDER BY id', { pageSize: 10, sessionKey: 'q' })
    await expect(t.exportTo('q', join(t.dir(), 'q.csv'), { scope: undefined })).rejects.toMatchObject({ message: expect.stringContaining('division by zero') })
    await s.execute("SELECT nextval('exp_seq') AS v", { sessionKey: 'v' })
    await expect(t.exportTo('v', join(t.dir(), 'v.csv'), { scope: undefined })).rejects.toMatchObject({ message: expect.stringContaining('read-only') })
    expect((await s.execute("SELECT 'still open' AS a")).page!.rows[0].a).toBe('still open')
    await s.rollback()
    await s.execute('DROP SEQUENCE exp_seq')
  })
})
