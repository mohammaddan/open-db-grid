// Exports on SQLite, on a file made here.

import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { driverRegistry } from '@main/database/driverRegistry'
import type { DbConnection } from '@shared/models/connection'
import { exportCases } from './exportCases'
import { matchCases } from './matchCases'
import { newTableCases } from './newTableCases'
import { exportTablesCases } from './exportTablesCases'

const home = mkdtempSync(join(tmpdir(), 'odg-lite-exp-'))
const file = join(home, 'a.db')
afterAll(() => rmSync(home, { recursive: true, force: true }))
const connection: DbConnection = {
  id: 'sqlite-export',
  name: 'sqlite',
  driver: 'sqlite',
  config: { host: '', port: 0, database: file, username: '', ssl: { mode: 'disable' }, connectTimeoutMs: 5000, poolSize: 1 },
  accessMode: 'read-write',
  production: false,
  color: 'blue',
  tags: [],
  groupId: null,
  createdAt: 0,
  updatedAt: 0
}

describe('export (SQLite)', () => {
  exportCases({
    schema: 'main',
    connect: () => driverRegistry.forEngine('sqlite').connect({ connection, secretProvider: async () => null }),
    admin: async (statements) => {
      const db = new DatabaseSync(file, { timeout: 3000 })
      try {
        for (const s of statements) db.exec(s)
      } finally {
        db.close()
      }
    }
  })
})

describe('export of several tables (SQLite)', () => {
  const wal = join(home, 'wal.db')
  const db = (path: string, statements: string[]): void => {
    const d = new DatabaseSync(path, { timeout: 3000 })
    try {
      for (const s of statements) d.exec(s)
    } finally {
      d.close()
    }
  }
  const connect = () =>
    driverRegistry.forEngine('sqlite').connect({
      connection: { ...connection, id: 'sqlite-tables', config: { ...connection.config, database: wal } },
      secretProvider: async () => null
    })
  // with a write-ahead log others can write while the export reads
  const t = exportTablesCases({
    schema: 'main',
    connect,
    admin: async (statements) => db(wal, ['PRAGMA journal_mode = WAL', ...statements]),
    quote: (n) => `"${n}"`
  })

  it('exports an attached file, where Stop keeps it attached and no transaction shows', async () => {
    const other = join(home, 'other.db')
    db(other, ['CREATE TABLE o (id INTEGER PRIMARY KEY, v TEXT)', "INSERT INTO o VALUES (1, 'x')", 'CREATE TABLE p (id INTEGER PRIMARY KEY)'])
    const s = await connect()
    try {
      await s.execute(`ATTACH '${other}' AS more`)
      const read = (r: Parameters<typeof s.readTables>[0], use: Parameters<typeof s.readTables>[1]) => s.readTables(r, use)
      const states: string[] = []
      const stop = new AbortController()
      const res = await t.run(['o', 'p'], t.folder(), { schema: 'more' }, {
        signal: stop.signal,
        onProgress: (p) => {
          void s.txnStatus().then((x) => states.push(x.state))
          if (p.table === 'o' && p.state === 'saved') stop.abort()
        }
      }, read)
      expect(res).toMatchObject({ stopped: true, notRun: ['p'] })
      expect(res.saved).toHaveLength(1)
      expect(new Set(states)).toEqual(new Set(['none']))
      expect((await s.execute('SELECT count(*) AS n FROM more.o')).page!.rows[0].n).toBe(1)
      await s.begin()
      expect((await s.txnStatus()).state).toBe('open')
      await s.rollback()
    } finally {
      await s.dispose()
    }
  })
})

describe('new table from a file (SQLite)', () => {
  const path = join(home, 'new.db')
  const t = newTableCases({
    dialect: 'sqlite',
    schema: 'main',
    connect: () =>
      driverRegistry.forEngine('sqlite').connect({ connection: { ...connection, config: { ...connection.config, database: path } }, secretProvider: async () => null }),
    admin: async (statements) => {
      const d = new DatabaseSync(path, { timeout: 3000 })
      try {
        for (const s of statements) d.exec(s)
      } finally {
        d.close()
      }
    }
  })

  it('shows the columns a table has now, not those from before another program made it again', async () => {
    const d = new DatabaseSync(path, { timeout: 3000 })
    try {
      d.exec('CREATE TABLE nt_src (x, y)')
      expect((await t.session().execute('SELECT * FROM nt_src')).columns!.map((c) => c.name)).toEqual(['x', 'y'])
      d.exec('DROP TABLE nt_src; CREATE TABLE nt_src (p, q, r); INSERT INTO nt_src VALUES (1, 2, 3)')
    } finally {
      d.close()
    }
    const res = await t.session().execute('SELECT * FROM nt_src')
    expect(res.columns!.map((c) => c.name)).toEqual(['p', 'q', 'r'])
    expect(res.page!.rows[0]).toMatchObject({ p: 1, q: 2, r: 3 })
  })
})

describe('import over existing rows (SQLite)', () => {
  const path = join(home, 'match.db')
  const admin = async (statements: string[]): Promise<void> => {
    const d = new DatabaseSync(path, { timeout: 3000 })
    try {
      for (const s of statements) d.exec(s)
    } finally {
      d.close()
    }
  }
  const t = matchCases({
    schema: 'main',
    connect: () =>
      driverRegistry.forEngine('sqlite').connect({ connection: { ...connection, config: { ...connection.config, database: path } }, secretProvider: async () => null }),
    admin
  })

  it('compares keys as their index does, and values exactly', async () => {
    await admin([
      'DROP TABLE IF EXISTS um_child',
      'CREATE TABLE um_child (code TEXT COLLATE NOCASE PRIMARY KEY, v TEXT COLLATE NOCASE, n INTEGER UNIQUE ON CONFLICT REPLACE)',
      "INSERT INTO um_child VALUES ('abc', 'x', 1), ('def', 'y', 2)"
    ])
    expect((await t.load('code,v\nABC,X\nDEF,y\n', { table: 'um_child', key: ['code'] })).merged).toEqual(t.merged(0, 1, 1))
    expect((await t.failure(t.load('code,v\nq,1\nQ,2\n', { table: 'um_child', key: ['code'] }))).message).toContain('Lines 2 and 3')
    // ON CONFLICT REPLACE of the table would delete the other row
    expect((await t.failure(t.load('code,n\nabc,2\n', { table: 'um_child', key: ['code'] }))).message).toMatch(/^Line 2: /)
    expect(await t.values('SELECT code, v, n FROM um_child ORDER BY code')).toEqual([['abc', 'X', 1], ['def', 'y', 2]])
  })

  it('names the missing parent row', async () => {
    await admin(['DROP TABLE IF EXISTS um_child', 'CREATE TABLE um_child (id INTEGER PRIMARY KEY, t INTEGER REFERENCES um_t (id))', 'INSERT INTO um_child VALUES (1, 1)'])
    expect((await t.failure(t.load('id,t\n1,2\n5,99\n', { table: 'um_child' }))).message).toMatch(/^Line 3: .*id = 99/)
    expect(await t.values('SELECT t FROM um_child')).toEqual([[1]])
  })
})
