// Exports on PostgreSQL. Skips without a server; CI sets REQUIRE_PG.

import { Client } from 'pg'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PG, connectSession, pgAvailable } from './helpers'
import { exportCases } from './exportCases'
import { matchCases } from './matchCases'
import { newTableCases } from './newTableCases'
import { ET_ROWS, exportTablesCases } from './exportTablesCases'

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

describe.skipIf(!hasPg)('export of several tables (PostgreSQL)', () => {
  const t = exportTablesCases({ schema: 'public', connect: () => connectSession(), admin, quote: (n) => `"${n}"` })

  it('keeps a table from being emptied under it', async () => {
    const at = t.folder()
    let emptied: Promise<unknown> = Promise.resolve()
    const res = await t.run(['et_a', 'et_c'], at, {}, {}, t.before('et_c', async () => {
      emptied = admin(['TRUNCATE et_c'])
      await new Promise((r) => setTimeout(r, 200))
    }))
    expect(res.saved.map((s) => s.rows)).toEqual([ET_ROWS, ET_ROWS])
    // it waited, and goes through once the export is done
    await emptied
    expect((await t.run(['et_c'], t.folder())).saved[0].rows).toBe(0)
  })

  it('leaves out a table another session has locked, and one it may not read', async () => {
    const holder = new Client(PG)
    await holder.connect()
    await holder.query('BEGIN; LOCK TABLE et_b IN ACCESS EXCLUSIVE MODE')
    try {
      const res = await t.run(['et_a', 'et_b', 'et_none'], t.folder())
      expect(res.saved.map((s) => s.table)).toEqual(['et_a', 'et_none'])
      expect(res.failed).toEqual([{ table: 'et_b', message: expect.stringContaining('locked') }])
    } finally {
      await holder.end()
    }
  }, 20_000)

  it('tells partitions from other tables, and reads the parent with their rows', async () => {
    await admin([
      'DROP TABLE IF EXISTS et_part',
      'CREATE TABLE et_part (id int, k int) PARTITION BY RANGE (k)',
      'CREATE TABLE et_part_1 PARTITION OF et_part FOR VALUES FROM (0) TO (10)',
      'INSERT INTO et_part VALUES (1, 1), (2, 2)',
      'DROP MATERIALIZED VIEW IF EXISTS et_mat',
      'CREATE MATERIALIZED VIEW et_mat AS SELECT 1 AS one'
    ])
    try {
      const nodes = await t.session().explore({ kind: 'schema-tables', schema: 'public' }, true)
      expect(nodes.find((n) => n.name === 'et_part_1')?.meta).toMatchObject({ partOf: 'et_part' })
      expect(nodes.find((n) => n.name === 'et_part')?.meta).not.toHaveProperty('partOf')
      expect((await t.run(['et_part', 'et_mat'], t.folder())).saved.map((s) => s.rows)).toEqual([2, 1])
    } finally {
      await admin(['DROP TABLE et_part', 'DROP MATERIALIZED VIEW et_mat'])
    }
  })
})

describe.skipIf(!hasPg)('new table from a file (PostgreSQL)', () => {
  newTableCases({ dialect: 'postgresql', schema: 'public', connect: () => connectSession(), admin })
})

describe.skipIf(!hasPg)('import over existing rows (PostgreSQL)', () => {
  const t = matchCases({ schema: 'public', connect: () => connectSession(), admin })

  it('handles ids PostgreSQL always sets itself, json columns and values that are only equal in their collation', async () => {
    await admin([
      'DROP TABLE IF EXISTS um_child',
      'CREATE TABLE um_child (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, code numeric UNIQUE, doc json, tags text[])',
      `INSERT INTO um_child (code, doc, tags) VALUES (1.0, '{"a": 1}', '{x}'), (2, '{"b": 2}', NULL)`
    ])
    const columns = ['id', 'doc', 'tags']
    const text = '[{"id":1,"doc":{"a":2},"tags":"{x,y}"},{"id":2,"doc":"{\\"b\\": 2}"},{"id":7,"doc":null}]'
    expect((await t.load(text, { table: 'um_child', format: 'json', columns })).merged).toEqual(t.merged(1, 1, 1))
    // new rows go on after the ids from the file
    await t.session().execute('INSERT INTO um_child (code) VALUES (3)')
    expect(await t.values('SELECT id FROM um_child ORDER BY id')).toEqual([[1], [2], [7], [8]])
    expect((await t.failure(t.load('code,id\n1,5\n', { table: 'um_child', key: ['code'] }))).message).toContain('GENERATED ALWAYS')
  })

  it('offers only whole keys on columns', async () => {
    await admin([
      'DROP TABLE IF EXISTS um_child',
      'CREATE TABLE um_child (a int, b int, c text)',
      'CREATE UNIQUE INDEX um_part ON um_child (a) WHERE b > 0',
      'CREATE UNIQUE INDEX um_expr ON um_child (lower(c))',
      'CREATE UNIQUE INDEX um_incl ON um_child (b) INCLUDE (c)'
    ])
    expect((await t.session().importKeys('public', 'um_child')).map((k) => k.columns)).toEqual([['b']])
  })
})
