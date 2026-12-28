// Exports on MySQL. Skips without a server; CI sets REQUIRE_MYSQL.

import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { adminConnection, connectMysql, mysqlAvailable } from './mysqlHelpers'
import { BIG_ROWS, exportCases } from './exportCases'
import { newTableCases } from './newTableCases'
import { ET_ROWS, exportTablesCases } from './exportTablesCases'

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

describe.skipIf(!hasMysql)('export of several tables (MySQL)', () => {
  const t = exportTablesCases({ schema: 'odg_test', connect: () => connectMysql(), admin, quote: (n) => `\`${n}\`` })

  it('says that a table was emptied under it instead of writing an empty file', async () => {
    const at = t.folder()
    const res = await t.run(['et_a', 'et_c'], at, {}, {}, t.before('et_c', () => admin(['TRUNCATE et_c'])))
    expect(res.saved.map((s) => s.table)).toEqual(['et_a'])
    expect(res.failed.map((f) => f.table)).toEqual(['et_c'])
  })

  it('lets go of each table when its file is done', async () => {
    const res = await t.run(['et_a', 'et_none'], t.folder(), {}, {}, t.before('et_none', () =>
      admin(['SET SESSION lock_wait_timeout = 3', 'ALTER TABLE et_a ADD COLUMN later INT'])
    ))
    expect(res.saved.map((s) => s.rows)).toEqual([ET_ROWS, 0])
  })

  it('names the tables that have no snapshots, and one that is locked', async () => {
    await admin(['DROP TABLE IF EXISTS et_isam', 'CREATE TABLE et_isam (id INT PRIMARY KEY) ENGINE=MyISAM', 'INSERT INTO et_isam VALUES (1)'])
    const holder = await adminConnection()
    await holder.query('LOCK TABLES et_b WRITE')
    try {
      const res = await t.run(['et_isam', 'et_b', 'et_none'], t.folder())
      expect(res.notSameMoment).toEqual(['et_isam'])
      expect(res.saved.map((s) => s.table)).toEqual(['et_isam', 'et_none'])
      expect(res.failed).toEqual([{ table: 'et_b', message: expect.stringContaining('locked') }])
    } finally {
      await holder.end()
      await admin(['DROP TABLE et_isam'])
    }
  }, 20_000)
})

describe.skipIf(!hasMysql)('new table from a file (MySQL)', () => {
  const t = newTableCases({ dialect: 'mysql', schema: 'odg_test', connect: () => connectMysql(), admin })

  it('refuses inside a transaction, which it would commit', async () => {
    await admin(['DROP TABLE IF EXISTS nt_mine', 'CREATE TABLE nt_mine (id INT PRIMARY KEY) ENGINE=InnoDB'])
    const s = t.session()
    await s.execute('START TRANSACTION')
    await s.execute('INSERT INTO nt_mine VALUES (1)')
    expect(await t.failure(t.create('id\n1\n', 'nt_new'))).toMatchObject({ code: 'ODG_CREATE_TXN' })
    await s.execute('ROLLBACK')
    expect(await t.count('nt_mine')).toBe(0)
    expect(await t.exists('nt_new')).toBe(false)
    await admin(['DROP TABLE nt_mine'])
  })

  it('removes the table when the server ends the connection halfway', async () => {
    let killed: Promise<unknown> | undefined
    const err = await t.failure(
      t.create(t.big(), 'nt_new', {
        onProgress: () => {
          killed ??= (async () => {
            const c = await adminConnection()
            const [rows] = await c.query("SELECT id FROM information_schema.processlist WHERE info LIKE 'INSERT INTO%nt_new%' AND id <> CONNECTION_ID()")
            for (const r of rows as Array<{ id: number }>) await c.query(`KILL ${r.id}`)
            await c.end()
            return (rows as unknown[]).length
          })()
        }
      })
    )
    expect(await killed).toBe(1)
    expect(err.code).not.toBe('ODG_IMPORT_LEFT_TABLE')
    expect(await t.exists('nt_new')).toBe(false)
  })

  it('says so when someone else holds the table and it can not be removed', async () => {
    const other = await adminConnection()
    try {
      let holding: Promise<unknown> | undefined
      const err = await t.failure(
        t.create(t.big(), 'nt_new', {
          importId: 'held',
          onProgress: () => {
            holding ??= (async () => {
              await other.query('START TRANSACTION')
              await other.query('SELECT * FROM nt_new LIMIT 1')
              await t.session().cancelImport('held')
            })()
          }
        })
      )
      await holding
      expect(err).toMatchObject({ code: 'ODG_IMPORT_LEFT_TABLE' })
      expect(err.message).toContain('odg_test.nt_new')
    } finally {
      await other.query('ROLLBACK')
      await other.end()
    }
    expect(await t.count('nt_new')).toBe(0)
  }, 30_000)

  it('takes a text key and long text', async () => {
    const long = 'ش'.repeat(70_000)
    await t.create(`code,body\n${'k'.repeat(300)},${long}\nb,😀\n`, 'nt_new', { key: 'code' })
    expect(await t.count("nt_new WHERE CHAR_LENGTH(body) = 70000 OR body = '😀'")).toBe(2)
  })
})
