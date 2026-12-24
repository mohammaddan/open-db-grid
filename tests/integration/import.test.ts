// Integration: file → table import through COPY. All or nothing, errors point
// at the file line, cancel leaves no trace and no stuck connection, sequences
// follow imported ids, and the user's open transaction stays in charge.

import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pgAvailable, seedDatabase, connectSession } from './helpers'
import type { DriverSession } from '@main/database/DatabaseDriver'
import type { CopyFileInput } from '@main/database/postgresImport'

const hasPg = await pgAvailable()
let session: DriverSession
let dir: string

beforeAll(async () => {
  if (!hasPg) return
  await seedDatabase()
  session = await connectSession()
  dir = await mkdtemp(join(tmpdir(), 'odg-import-'))
})

afterAll(async () => {
  await session?.dispose()
})

const csv = { delimiter: ',', header: true, emptyIsNull: true }
let n = 0
async function file(content: string | Buffer, ext = 'csv'): Promise<{ filePath: string; totalBytes: number }> {
  const filePath = join(dir, `f${++n}.${ext}`)
  await writeFile(filePath, content)
  return { filePath, totalBytes: Buffer.byteLength(content) }
}

function input(f: { filePath: string; totalBytes: number }, table: string, sourceColumns: string[], mapping: Array<string | null>, over: Partial<CopyFileInput> = {}): CopyFileInput {
  return { ...f, format: 'csv', csv, schema: 'public', table, sourceColumns, mapping, ...over }
}

async function count(table: string): Promise<number> {
  const r = await session.execute(`SELECT count(*)::int AS c FROM ${table}`)
  return Number(r.page?.rows[0].c)
}

async function resetTypes(): Promise<void> {
  await session.execute('DROP TABLE IF EXISTS imp_types')
  await session.execute(`CREATE TABLE imp_types (
    id serial PRIMARY KEY, n int, amount numeric(12,2), at timestamptz, doc jsonb, flag boolean,
    note text NOT NULL DEFAULT 'none', created timestamptz DEFAULT now())`)
}

describe.skipIf(!hasPg)('import', () => {
  it('imports 100k typed rows with NULLs, defaults and skipped columns, and moves the sequence', async () => {
    await resetTypes()
    const lines = ['id,n,amount,at,doc,flag,ignored']
    for (let i = 1; i <= 100_000; i++) {
      const doc = i % 3 === 0 ? '' : `"{""k"": ${i}, ""s"": ""a,b""}"`
      lines.push(`${i},${i % 7 === 0 ? '' : i},${(i / 4).toFixed(2)},2024-01-01T00:00:00Z,${doc},${i % 2 === 0},x`)
    }
    const f = await file(lines.join('\n') + '\n')
    const progress: number[] = []
    const res = await session.importFile(
      'imp-1',
      input(f, 'imp_types', ['id', 'n', 'amount', 'at', 'doc', 'flag', 'ignored'], ['id', 'n', 'amount', 'at', 'doc', 'flag', null]),
      'append',
      (rows) => progress.push(rows)
    )
    expect(res.rows).toBe(100_000)
    expect(res.inTransaction).toBe(false)
    expect(res.sequencesAdjusted).toEqual(['public.imp_types_id_seq'])
    expect(progress.at(-1)).toBe(100_000)

    const r = await session.execute(
      `SELECT n, amount::text, doc->>'s' AS s, flag, note, created IS NOT NULL AS has_created FROM imp_types WHERE id IN (6, 7) ORDER BY id`
    )
    expect(r.page?.rows.map(({ __rowId, ...x }) => x)).toEqual([
      { n: 6, amount: '1.50', s: null, flag: true, note: 'none', has_created: true },
      { n: null, amount: '1.75', s: 'a,b', flag: false, note: 'none', has_created: true }
    ])
    // the next plain insert gets a fresh id instead of a duplicate key
    const ins = await session.execute(`INSERT INTO imp_types (n) VALUES (1) RETURNING id`)
    expect(ins.page?.rows[0].id).toBe(100_001)
  }, 60_000)

  it('names the file line and column of a bad value and adds nothing', async () => {
    await resetTypes()
    // header + a two-line quoted value before the bad row: file line ≠ record number
    const f = await file('id,amount,note\n1,1.00,"two\nlines"\n2,2.00,ok\n3,"12,50",bad\n4,4.00,ok\n')
    await expect(
      session.importFile('imp-2', input(f, 'imp_types', ['id', 'amount', 'note'], ['id', 'amount', 'note']), 'append', () => undefined)
    ).rejects.toMatchObject({ info: { message: expect.stringMatching(/^Line 5, column "amount": invalid input syntax for type numeric/) } })
    expect(await count('imp_types')).toBe(0)
  })

  it('reports a ragged line before sending it', async () => {
    await resetTypes()
    const f = await file('id,note\n1,a\n2\n')
    await expect(
      session.importFile('imp-3', input(f, 'imp_types', ['id', 'note'], ['id', 'note']), 'append', () => undefined)
    ).rejects.toMatchObject({ info: { message: 'Line 3 has 1 value; the file\'s columns are 2.' } })
    expect(await count('imp_types')).toBe(0)
  })

  it('rejects files that are not UTF-8', async () => {
    await resetTypes()
    const f = await file(Buffer.from([0x6e, 0x6f, 0x74, 0x65, 0x0a, 0x63, 0x61, 0x66, 0xe9, 0x0a])) // "café" in Latin-1
    await expect(
      session.importFile('imp-4', input(f, 'imp_types', ['note'], ['note']), 'append', () => undefined)
    ).rejects.toMatchObject({ info: { message: expect.stringMatching(/not UTF-8/) } })
  })

  it('cancel leaves the table unchanged and no connection stuck', async () => {
    await resetTypes()
    const lines = ['n,note']
    for (let i = 0; i < 600_000; i++) lines.push(`${i},row ${i} with some padding text to make the file bigger`)
    const f = await file(lines.join('\n'))
    let cancelled = false
    const run = session.importFile('imp-5', input(f, 'imp_types', ['n', 'note'], ['n', 'note']), 'append', (rows) => {
      if (!cancelled && rows > 0) {
        cancelled = true
        void session.cancelImport('imp-5')
      }
    })
    await expect(run).rejects.toMatchObject({ info: { code: 'ODG_IMPORT_CANCELLED' } })
    expect(await count('imp_types')).toBe(0)
    // every pooled connection still works
    const results = await Promise.all(Array.from({ length: 5 }, () => session.execute('SELECT 1 AS one')))
    expect(results.every((r) => r.page?.rows[0].one === 1)).toBe(true)
  }, 60_000)

  it('JSON array: a missing key is NULL and the error names the row', async () => {
    await resetTypes()
    const arr = await file(JSON.stringify([{ n: 1, doc: { a: [1, 2] }, flag: true }, { n: 2, doc: null, note: 'x\ty\\z' }]), 'json')
    // note is NOT NULL and row 1 has none: a missing key imports as NULL, so the error names row 1
    await expect(
      session.importFile('imp-6', input(arr, 'imp_types', ['n', 'doc', 'flag', 'note'], ['n', 'doc', 'flag', 'note'], { format: 'json' }), 'append', () => undefined)
    ).rejects.toMatchObject({ info: { message: expect.stringMatching(/^Row 1, column "note"|^Row 1: null value in column "note"/) } })
    expect(await count('imp_types')).toBe(0)
  })

  it('JSON: a missing NOT NULL value names the row; mapped correctly otherwise', async () => {
    await resetTypes()
    const bad = await file(JSON.stringify([{ n: 1, note: 'ok' }, { n: 2 }]), 'json')
    await expect(
      session.importFile('imp-7', input(bad, 'imp_types', ['n', 'note'], ['n', 'note'], { format: 'json' }), 'append', () => undefined)
    ).rejects.toMatchObject({ info: { message: expect.stringMatching(/null value in column "note"/) } })

    const good = await file('{"n":1,"doc":{"a":[1,2]},"note":"x\\ty\\\\z"}\n{"n":2,"note":"b","flag":false}\n', 'jsonl')
    const res = await session.importFile('imp-8', input(good, 'imp_types', ['n', 'doc', 'note', 'flag'], ['n', 'doc', 'note', 'flag'], { format: 'jsonl' }), 'append', () => undefined)
    expect(res.rows).toBe(2)
    const r = await session.execute(`SELECT doc->'a'->>1 AS a1, note, flag FROM imp_types ORDER BY n`)
    expect(r.page?.rows.map(({ __rowId, ...x }) => x)).toEqual([
      { a1: '2', note: 'x\ty\\z', flag: null },
      { a1: null, note: 'b', flag: false }
    ])
  })

  it('is blocked on read-only connections', async () => {
    const ro = await connectSession({ accessMode: 'read-only' })
    try {
      const f = await file('note\na\n')
      await expect(ro.importFile('imp-9', input(f, 'imp_types', ['note'], ['note']), 'append', () => undefined)).rejects.toMatchObject({
        info: { sqlState: '25006' }
      })
    } finally {
      await ro.dispose()
    }
  })

  it('inside a transaction: a failed import keeps the transaction usable; rollback undoes a good one', async () => {
    await resetTypes()
    await session.begin()
    try {
      await session.execute(`INSERT INTO imp_types (note) VALUES ('before')`)
      const good = await file('note\na\nb\n')
      const res = await session.importFile('imp-10', input(good, 'imp_types', ['note'], ['note']), 'append', () => undefined)
      expect(res.inTransaction).toBe(true)
      const bad = await file('n\n1\nx\n')
      await expect(session.importFile('imp-11', input(bad, 'imp_types', ['n'], ['n']), 'append', () => undefined)).rejects.toBeTruthy()
      // earlier work in the transaction is intact and the transaction still works
      expect(await count('imp_types')).toBe(3)
    } finally {
      await session.rollback()
    }
    expect(await count('imp_types')).toBe(0)
  })

  it('inside a transaction: cancel leaves earlier work intact and the transaction committable', async () => {
    await resetTypes()
    const lines = ['n,note']
    for (let i = 0; i < 400_000; i++) lines.push(`${i},row ${i} with some padding text to make the file bigger`)
    const big = await file(lines.join('\n'))
    await session.begin()
    try {
      await session.execute(`INSERT INTO imp_types (note) VALUES ('before')`)
      let cancelled = false
      const run = session.importFile('imp-c1', input(big, 'imp_types', ['n', 'note'], ['n', 'note']), 'append', (rows) => {
        if (!cancelled && rows > 0) {
          cancelled = true
          void session.cancelImport('imp-c1')
        }
      })
      await expect(run).rejects.toMatchObject({ info: { code: 'ODG_IMPORT_CANCELLED' } })
      // no late cancel hits the user's next statements
      for (let i = 0; i < 5; i++) await session.execute('SELECT pg_sleep(0.02)')
      expect(await count('imp_types')).toBe(1)
      await session.commit()
    } catch (e) {
      await session.rollback().catch(() => undefined)
      throw e
    }
    const r = await session.execute('SELECT note FROM imp_types')
    expect(r.page?.rows.map((x) => x.note)).toEqual(['before'])
  }, 60_000)

  it('cancel during the replace DELETE rolls back too', async () => {
    await resetTypes()
    await session.execute(`INSERT INTO imp_types (n) SELECT g FROM generate_series(1, 300000) g`)
    // a slow delete trigger makes the DELETE phase long enough to cancel in
    await session.execute(`CREATE FUNCTION imp_slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.5); RETURN NULL; END $$`)
    await session.execute(`CREATE TRIGGER imp_slow AFTER DELETE ON imp_types FOR EACH STATEMENT EXECUTE FUNCTION imp_slow()`)
    try {
      const f = await file('n\n1\n')
      const run = session.importFile('imp-c2', input(f, 'imp_types', ['n'], ['n']), 'replace', () => undefined)
      await new Promise((r) => setTimeout(r, 200))
      await session.cancelImport('imp-c2')
      await expect(run).rejects.toMatchObject({ info: { code: 'ODG_IMPORT_CANCELLED' } })
      expect(await count('imp_types')).toBe(300_000)
    } finally {
      await session.execute('DROP TRIGGER IF EXISTS imp_slow ON imp_types')
      await session.execute('DROP FUNCTION IF EXISTS imp_slow()')
    }
  }, 60_000)

  it('foreign-key errors name the right line or none', async () => {
    await session.execute('DROP TABLE IF EXISTS imp_child')
    await session.execute('DROP TABLE IF EXISTS imp_parent')
    await session.execute('CREATE TABLE imp_parent (id int PRIMARY KEY)')
    await session.execute('CREATE TABLE imp_child (id int PRIMARY KEY, parent_id int REFERENCES imp_parent(id))')
    await session.execute('INSERT INTO imp_parent VALUES (1)')
    const f = await file('id,parent_id\n1,1\n2,99\n3,1\n4,1\n5,1\n')
    const err = await session
      .importFile('imp-fk', input(f, 'imp_child', ['id', 'parent_id'], ['id', 'parent_id']), 'append', () => undefined)
      .catch((e) => e)
    expect(err.info.sqlState).toBe('23503')
    // the bad row is on file line 3: either say so or name no line
    expect(err.info.message).not.toMatch(/^Line [^3]/)
    expect(await count('imp_child')).toBe(0)
  })

  it('replace deletes existing rows first, and fails cleanly when other tables reference them', async () => {
    await session.execute('DROP TABLE IF EXISTS imp_child')
    await session.execute('DROP TABLE IF EXISTS imp_parent')
    await session.execute('CREATE TABLE imp_parent (id int PRIMARY KEY, name text)')
    await session.execute('CREATE TABLE imp_child (id int PRIMARY KEY, parent_id int REFERENCES imp_parent(id))')
    await session.execute(`INSERT INTO imp_parent VALUES (1, 'old'), (2, 'old')`)

    const f = await file('id,name\n10,new\n11,new\n')
    const res = await session.importFile('imp-12', input(f, 'imp_parent', ['id', 'name'], ['id', 'name']), 'replace', () => undefined)
    expect(res).toMatchObject({ rows: 2, deletedRows: 2 })
    expect(await count('imp_parent')).toBe(2)

    await session.execute('INSERT INTO imp_child VALUES (1, 10)')
    await expect(
      session.importFile('imp-13', input(f, 'imp_parent', ['id', 'name'], ['id', 'name']), 'replace', () => undefined)
    ).rejects.toMatchObject({ info: { sqlState: '23503' } })
    const r = await session.execute('SELECT string_agg(id::text, \',\' ORDER BY id) AS ids FROM imp_parent')
    expect(r.page?.rows[0].ids).toBe('10,11')
  })

  it('refuses generated and unknown columns', async () => {
    await session.execute('DROP TABLE IF EXISTS imp_gen')
    await session.execute('CREATE TABLE imp_gen (a int, b int GENERATED ALWAYS AS (a * 2) STORED)')
    const f = await file('a,b\n1,2\n')
    await expect(session.importFile('imp-14', input(f, 'imp_gen', ['a', 'b'], ['a', 'b']), 'append', () => undefined)).rejects.toMatchObject({
      info: { message: 'Column "b" is generated and cannot be imported into.' }
    })
    await expect(session.importFile('imp-15', input(f, 'imp_gen', ['a', 'b'], ['a', 'zz']), 'append', () => undefined)).rejects.toMatchObject({
      info: { message: expect.stringMatching(/Column "zz" does not exist/) }
    })
  })

  it('brings exported CSV and TSV back as they were', async () => {
    const cols = ['id', 't', 'b', 'a', 'ta', 'jb', 'j', 'n', 'f', 'flag', 'at', 'p', 'i']
    await session.execute('DROP TABLE IF EXISTS exp_src, exp_dst')
    await session.execute(`CREATE TABLE exp_src (id int PRIMARY KEY, t text, b bytea, a int[], ta text[], jb jsonb, j json, n numeric, f float8,
      flag boolean, at timestamptz, p point, i interval)`)
    await session.execute('CREATE TABLE exp_dst (LIKE exp_src)')
    await session.execute(String.raw`INSERT INTO exp_src VALUES
      (1, E'a,"b"\n\tc\r\nd\re', '\x00ff22', '{{1,2},{3,4}}', '{x,NULL,"NULL","a\"b,",""}', '"s"', '{"n": 12345678901234567890}', 12345678901234567890.10, 0.1, true, '2024-01-01 00:00:00.123456+00', '(1,2)', '1 mon 2 days 03:00'),
      (2, '', '', '{}', '{}', 'null', '[]', 'NaN', 'Infinity', false, 'infinity', '(0,0)', '0'),
      (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
      (4, 'NULL', 'NULL', '{NULL}', '{"{}"}', '{"a": "x\"y"}', 'null', 0, -1.5e300, true, '1999-12-31', '(1,2)', '-1 day'),
      (5, E'"q\\N \\. ', '\x0a', '{1}', '{" "}', '[1, null]', '"z"', 1, 1, true, '1999-12-31', '(1,2)', '1 s')`)
    for (const [format, delimiter] of [['csv', ','], ['tsv', '\t']] as const) {
      await session.execute('SELECT * FROM exp_src ORDER BY id', { sessionKey: 'rt' })
      const filePath = join(dir, 'rt.' + format)
      await session.exportResult({ connectionId: 'x', sessionId: 'rt', format, filePath })
      const res = await session.importFile('rt', input({ filePath, totalBytes: 1 }, 'exp_dst', cols, cols, { csv: { ...csv, delimiter } }), 'replace', () => undefined)
      expect(res.rows).toBe(5)
      const diff = await session.execute(`SELECT s.id, s::text AS was, d::text AS came FROM exp_src s LEFT JOIN exp_dst d USING (id) WHERE s::text IS DISTINCT FROM d::text`)
      expect([format, diff.page!.rows]).toEqual([format, []])
    }
    await session.execute('DROP TABLE exp_src, exp_dst')
  })
})
