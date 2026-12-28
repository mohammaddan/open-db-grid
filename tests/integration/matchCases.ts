// Importing rows that are in the table already, the same on every engine.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import type { DriverSession } from '@main/database/DatabaseDriver'
import { DatabaseError } from '@main/database/errors'
import type { CopyFileInput } from '@main/database/postgresImport'
import type { ImportMatch, ImportResult } from '@shared/models/importData'
import type { QueryErrorInfo } from '@shared/models/result'
import type { ExportEngine } from './exportCases'

const BIG = 200_000
const merged = (added: number, updated: number, unchanged = 0, skipped = 0) => ({ added, updated, unchanged, skipped })

export function matchCases(engine: ExportEngine) {
  let session: DriverSession
  let dir: string
  let bigText = ''
  let n = 0
  const TABLES = ['um_child', 'um_t', 'um_pair', 'um_nokey']

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'odg-match-'))
    // SQLite's file has to be there first
    await engine.admin([])
    session = await engine.connect()
    bigText = 'id,email,name\n' + Array.from({ length: BIG }, (_, i) => `${i + 1},e${i + 1},name ${i % 2 ? i : 'x'}\n`).join('')
  }, 60_000)
  beforeEach(() =>
    engine.admin([
      ...TABLES.map((t) => `DROP TABLE IF EXISTS ${t}`),
      'CREATE TABLE um_t (id INTEGER PRIMARY KEY, email VARCHAR(40) NOT NULL UNIQUE, name VARCHAR(40), qty INTEGER DEFAULT 5)',
      "INSERT INTO um_t VALUES (1, 'a@x', 'ann', 1), (2, 'b@x', 'bob', 2), (3, 'c@x', NULL, 3)",
      'CREATE TABLE um_pair (a INTEGER NOT NULL, b VARCHAR(10) NOT NULL, v INTEGER, PRIMARY KEY (a, b))',
      "INSERT INTO um_pair VALUES (1, 'x', 10), (1, 'y', 20)",
      'CREATE TABLE um_nokey (id INTEGER, v INTEGER)'
    ])
  )
  afterAll(async () => {
    await session?.dispose()
    await engine.admin(TABLES.map((t) => `DROP TABLE IF EXISTS ${t}`))
    rmSync(dir, { recursive: true, force: true })
  })

  const failure = async (p: Promise<unknown>): Promise<QueryErrorInfo> => {
    const err = await p.then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(DatabaseError)
    return (err as DatabaseError).info
  }
  const values = async (sql: string): Promise<unknown[][]> =>
    (await session.execute(sql)).page!.rows.map((r) => Object.entries(r).filter(([k]) => k !== '__rowId').map(([, v]) => v))
  const all = (): Promise<unknown[][]> => values('SELECT id, email, name, qty FROM um_t ORDER BY id')
  const OLD = [[1, 'a@x', 'ann', 1], [2, 'b@x', 'bob', 2], [3, 'c@x', null, 3]]

  function load(text: string, o: Partial<ImportMatch> & { table?: string; format?: CopyFileInput['format']; columns?: string[]; id?: string; mode?: 'append' | 'replace'; on?: (merging?: number) => void } = {}): Promise<ImportResult> {
    const filePath = join(dir, `f${++n}`)
    writeFileSync(filePath, text)
    const columns = o.columns ?? text.split('\n')[0].split(',')
    return session.importFile(
      o.id ?? `m${n}`,
      {
        filePath, totalBytes: text.length, format: o.format ?? 'csv', csv: { delimiter: ',', header: true, emptyIsNull: true },
        schema: engine.schema, table: o.table ?? 'um_t', sourceColumns: columns, mapping: columns,
        match: { key: o.key ?? ['id'], existing: o.existing ?? 'update', keepWhenNull: o.keepWhenNull ?? false }
      },
      o.mode ?? 'append',
      (_rows, _bytes, merging) => o.on?.(merging)
    )
  }

  it('lists the keys, the primary one first', async () => {
    const keys = await session.importKeys(engine.schema, 'um_t')
    expect(keys.map((k) => [k.columns, k.primary])).toEqual([[['id'], true], [['email'], false]])
    expect((await session.importKeys(engine.schema, 'um_pair')).map((k) => k.columns)).toEqual([['a', 'b']])
    expect(await session.importKeys(engine.schema, 'um_nokey')).toEqual([])
  })

  it('updates what differs, adds what is new and leaves the rest', async () => {
    const res = await load('id,email,name\n2,b@x,BOB\n1,a@x,ann\n9,z@x,zed\n')
    expect(res.merged).toEqual(merged(1, 1, 1))
    expect(res.rows).toBe(3)
    // qty is not in the file: old rows keep it, the new one gets the default
    expect(await all()).toEqual([OLD[0], [2, 'b@x', 'BOB', 2], OLD[2], [9, 'z@x', 'zed', 5]])
    // the same file again changes nothing, on the same connection
    expect((await load('id,email,name\n2,b@x,BOB\n1,a@x,ann\n9,z@x,zed\n')).merged).toEqual(merged(0, 0, 3))
  })

  it('needs only the key and what changes', async () => {
    // email is NOT NULL and not in the file: fine for rows that exist
    expect((await load('id,qty\n1,100\n3,300\n')).merged).toEqual(merged(0, 2))
    expect((await failure(load('id,qty\n1,7\n8,800\n'))).message).toMatch(/^Line 3: /)
    expect(await values('SELECT qty FROM um_t ORDER BY id')).toEqual([[100], [2], [300]])
  })

  it('skips rows that exist when asked', async () => {
    expect((await load('id,email,name\n1,new@x,new\n4,d@x,dan\n', { existing: 'skip' })).merged).toEqual(merged(1, 0, 0, 1))
    expect(await all()).toEqual([...OLD, [4, 'd@x', 'dan', 5]])
  })

  it('matches by another unique key, and by one of several columns', async () => {
    expect((await load('email,name\na@x,Ann\n', { key: ['email'] })).merged).toEqual(merged(0, 1))
    expect((await all())[0]).toEqual([1, 'a@x', 'Ann', 1])
    expect((await load('b,a,v\nx,1,11\nx,2,12\n', { table: 'um_pair', key: ['a', 'b'] })).merged).toEqual(merged(1, 1))
    expect(await values('SELECT a, b, v FROM um_pair ORDER BY a, b')).toEqual([[1, 'x', 11], [1, 'y', 20], [2, 'x', 12]])
  })

  it('writes NULL for an empty cell, or keeps the old value', async () => {
    expect((await load('id,name,qty\n1,,8\n', { keepWhenNull: true })).merged).toEqual(merged(0, 1))
    expect((await all())[0]).toEqual([1, 'a@x', 'ann', 8])
    expect((await load('id,name,qty\n1,,8\n')).merged).toEqual(merged(0, 1))
    expect((await all())[0]).toEqual([1, 'a@x', null, 8])
  })

  it('tells a missing JSON key from null', async () => {
    const res = await load('[{"id":1,"qty":70},{"id":2,"name":null},{"id":6,"email":"f@x"}]', { format: 'json', columns: ['id', 'email', 'name', 'qty'] })
    expect(res.merged).toEqual(merged(1, 2))
    const got = await all()
    expect(got.slice(0, 2)).toEqual([[1, 'a@x', 'ann', 70], [2, 'b@x', null, 2]])
    expect(got[3].slice(0, 3)).toEqual([6, 'f@x', null])
  })

  it('refuses empty keys and keys that come twice, naming the lines', async () => {
    expect(await failure(load('id,name\n1,x\n,y\n'))).toMatchObject({ code: 'ODG_IMPORT_KEY', message: expect.stringContaining('Line 3 has no value') })
    // 1 and 01 are one number to the database
    const twice = await failure(load('id,name\n1,x\n2,y\n01,z\n'))
    expect(twice.message).toContain('Lines 2 and 4 have the same key (id = 1)')
    expect(await all()).toEqual(OLD)
  })

  it('refuses what is no key, and a key the file does not fill', async () => {
    expect((await failure(load('id,name\n1,x\n', { key: ['name'] }))).message).toContain('not a primary or unique key')
    expect((await failure(load('name\nx\n'))).message).toContain('Choose the file')
    expect((await failure(load('id,name\n1,x\n', { mode: 'replace' }))).message).toContain('Existing rows')
  })

  it('names the line when another unique key is in the way, and changes nothing', async () => {
    const many = Array.from({ length: 6000 }, (_, i) => `${i + 10},n${i},x`).join('\n')
    expect((await failure(load(`id,email,name\n1,a@x,changed\n${many}\n7000,b@x,clash\n`))).message).toMatch(/^Line 6003: /)
    expect((await failure(load('id,email\n1,a@x\n3,b@x\n'))).message).toMatch(/^Line 3: /)
    expect(await all()).toEqual(OLD)
  })

  it('treats a value of the wrong type as when rows are only added', async () => {
    const res = load('id,qty\n1,5\n2,many\n')
    if (engine.schema === 'main') {
      // SQLite takes it, and the import says so
      expect((await res).warnings?.join()).toContain('stored as text')
    } else {
      expect((await failure(res)).message).toMatch(/^Line 3.*qty/)
      expect(await all()).toEqual(OLD)
    }
  })

  it('lets a new row take a value that an old one gives up', async () => {
    expect((await load('id,email\n8,a@x\n1,a2@x\n')).merged).toEqual(merged(1, 1))
  })

  it('stops while reading and while merging, with nothing changed', async () => {
    for (const phase of ['read', 'merge']) {
      let stop: Promise<void> | undefined
      const err = await failure(
        load(bigText, {
          id: phase,
          on: (merging) => {
            if ((merging !== undefined && merging > 0) === (phase === 'merge')) stop ??= session.cancelImport(phase)
          }
        })
      )
      await stop
      expect(stop).toBeDefined()
      expect(err).toMatchObject({ code: 'ODG_IMPORT_CANCELLED', message: 'Stopped. Nothing was changed.' })
      expect(await all()).toEqual(OLD)
    }
  }, 60_000)

  it('is quick with many rows', async () => {
    await engine.admin(['DELETE FROM um_t'])
    const t0 = Date.now()
    expect((await load(bigText)).merged).toEqual(merged(BIG, 0))
    expect((await load(bigText.replace(/name x/g, 'other'))).merged).toEqual(merged(0, BIG / 2, BIG / 2))
    expect(Date.now() - t0).toBeLessThan(30_000)
  }, 60_000)

  it('joins an open transaction, where a failure undoes only itself', async () => {
    await session.execute(engine.schema === 'odg_test' ? 'START TRANSACTION' : 'BEGIN')
    await session.execute("UPDATE um_t SET name = 'mine' WHERE id = 3")
    await failure(load('id,email\n1,b@x\n'))
    const res = await load('id,name\n1,joined\n')
    expect(res).toMatchObject({ inTransaction: true, merged: merged(0, 1) })
    expect((await values('SELECT name FROM um_t ORDER BY id')).flat()).toEqual(['joined', 'bob', 'mine'])
    await session.execute('ROLLBACK')
    expect(await all()).toEqual(OLD)
    // nothing of it is left on the connection
    expect((await load('id,name\n1,again\n')).merged).toEqual(merged(0, 1))
  })

  return { session: () => session, load, failure, values, merged }
}
