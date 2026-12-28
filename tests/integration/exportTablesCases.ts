// Exporting several tables at once and copying to the clipboard, the same on every engine.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { DriverSession } from '@main/database/DatabaseDriver'
import { openClipboard } from '@main/database/exportClipboard'
import { exportTables, type ReadTables, type TableReader } from '@main/database/exportTables'
import type { ExportFormat, ExportTablesRequest, ExportTablesResult } from '@shared/models/result'
import type { ExportEngine } from './exportCases'

export const ET_ROWS = 4000
const D = '(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)'
const NUMBERS = `SELECT 1 + a.d + b.d * 10 + c.d * 100 + e.d * 1000 AS n FROM ${D} a CROSS JOIN ${D} b CROSS JOIN ${D} c CROSS JOIN ${D} e`

export interface TablesEngine extends ExportEngine {
  quote(name: string): string
}

export function exportTablesCases(engine: TablesEngine) {
  let session: DriverSession
  let home: string
  const q = engine.quote
  const TABLES = ['et_a', 'et_b', 'et_c', 'et_none', 'et_copy', 'et a/b', 'et_a.b']
  const drops = [
    'DROP VIEW IF EXISTS et_broken',
    'DROP VIEW IF EXISTS et_view',
    ...[...TABLES, 'et_gone'].map((t) => `DROP TABLE IF EXISTS ${q(t)}`)
  ]

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'odg-tables-'))
    await engine.admin([
      ...drops,
      ...TABLES.map((t) => `CREATE TABLE ${q(t)} (id INTEGER PRIMARY KEY, name VARCHAR(40), note VARCHAR(200))`),
      'CREATE TABLE et_gone (id INTEGER PRIMARY KEY, x INT)',
      ...['et_a', 'et_b', 'et_c'].map(
        (t) => `INSERT INTO ${t} SELECT n, CASE WHEN n % 5 = 0 THEN NULL WHEN n % 7 = 0 THEN '' ELSE 'a "b", c' END, 'some text to fill the row' FROM (${NUMBERS}) s WHERE n <= ${ET_ROWS}`
      ),
      `INSERT INTO ${q('et a/b')} VALUES (1, 'slash', NULL)`,
      'CREATE VIEW et_view AS SELECT id, name FROM et_a WHERE id <= 10',
      'CREATE VIEW et_broken AS SELECT x FROM et_gone'
    ])
    session = await engine.connect()
  }, 60_000)

  afterAll(async () => {
    await session?.dispose()
    await engine.admin(drops)
    rmSync(home, { recursive: true, force: true })
  })

  const folder = (): string => mkdtempSync(join(home, 'f-'))
  const read: ReadTables = (r, use) => session.readTables(r, use)
  const run = (
    tables: string[],
    into: string,
    over: Partial<ExportTablesRequest> = {},
    hooks: Parameters<typeof exportTables>[2] = {},
    by: ReadTables = read
  ): Promise<ExportTablesResult> =>
    exportTables(by, { exportId: 'e', connectionId: 'x', schema: engine.schema, tables, format: 'csv', folder: into, ...over }, hooks)
  /** does something right before a table is read */
  const before = (table: string, what: () => Promise<unknown>): ReadTables => (r, use) =>
    session.readTables(r, (reader) => {
      const wrapped: TableReader = {
        loose: reader.loose,
        get broken() {
          return reader.broken
        },
        read: async (t, consume) => {
          if (t === table) await what()
          return reader.read(t, consume)
        }
      }
      return use(wrapped)
    })
  const count = (path: string): number => readFileSync(path, 'utf8').trimEnd().split('\n').length - 1
  const tab = async (table: string): Promise<string> => (await session.browse({ schema: engine.schema, table }, 100, 1)).sessionId!

  it.each<ExportFormat>(['csv', 'tsv', 'json'])('writes the same files as the export of each tab, and the clipboard gets the same (%s)', async (format) => {
    const at = folder()
    const tables = ['et_a', 'et_view', 'et_none']
    const res = await run(tables, at, { format })
    expect(res).toMatchObject({ conflicts: [], failed: [], notRun: [], stopped: false })
    expect(res.saved.map((s) => s.rows)).toEqual([ET_ROWS, 10, 0])
    for (const t of tables) {
      const id = await tab(t)
      const single = join(at, 'single')
      const req = { connectionId: 'x', sessionId: id, format, filePath: single, scope: 'all' as const }
      await session.exportResult(req)
      const text = readFileSync(single, 'utf8')
      expect(readFileSync(join(at, `${t}.${format}`), 'utf8')).toBe(text)
      const put: string[] = []
      await session.exportResult({ ...req, filePath: '' }, { openFile: async () => openClipboard((x) => put.push(x)) })
      expect(put).toEqual([text])
    }
    expect(readdirSync(at).filter((f) => f.endsWith('.part'))).toEqual([])
  })

  it('copies uncommitted rows of an open transaction, and the clipboard stays when there is too much', async () => {
    await session.begin()
    await session.execute("INSERT INTO et_none VALUES (1, 'mine', NULL)")
    const put: string[] = []
    const hooks = (limit?: number) => ({ openFile: async () => openClipboard((x) => put.push(x), limit) })
    const req = { connectionId: 'x', sessionId: await tab('et_none'), format: 'tsv' as const, filePath: '', scope: 'all' as const }
    expect(await session.exportResult(req, hooks())).toMatchObject({ rows: 1, inTransaction: true })
    expect(put).toEqual(['id\tname\tnote\n1\tmine\t\n'])
    await expect(session.exportResult({ ...req, sessionId: await tab('et_a') }, hooks(5000))).rejects.toMatchObject({ info: { code: 'ODG_EXPORT_CLIPBOARD' } })
    expect(put).toHaveLength(1)
    expect((await session.txnStatus()).state).toBe('open')
    // the snapshot of many tables is not possible inside it
    await expect(run(['et_a'], folder())).rejects.toMatchObject({ info: { code: 'ODG_EXPORT_TXN' } })
    await session.rollback()
    expect((await run(['et_none'], folder())).saved[0].rows).toBe(0)
  })

  it('reads every table as of the same moment', async () => {
    const at = folder()
    const res = await run(['et_a', 'et_b', 'et_c'], at, {}, {}, before('et_b', () =>
      engine.admin(['DELETE FROM et_b WHERE id > 5', "INSERT INTO et_b VALUES (90001, 'late', NULL)", "UPDATE et_c SET name = 'late'"])
    ))
    expect(res.failed).toEqual([])
    expect(res.saved.map((s) => s.rows)).toEqual([ET_ROWS, ET_ROWS, ET_ROWS])
    for (const f of readdirSync(at)) expect(readFileSync(join(at, f), 'utf8')).not.toContain('late')
    const after = folder()
    expect((await run(['et_b'], after)).saved[0].rows).toBe(6)
  })

  it('goes on after a table that can not be read, and names it', async () => {
    await engine.admin(['DROP TABLE IF EXISTS et_gone' + (engine.schema === 'public' ? ' CASCADE' : '')])
    const at = folder()
    const res = await run(['et_a', 'et_broken', 'et_missing', 'et_c'], at)
    expect(res.saved.map((s) => s.table)).toEqual(['et_a', 'et_c'])
    expect(res.failed.map((f) => f.table)).toEqual(['et_broken', 'et_missing'])
    for (const f of res.failed) expect(f.message.length).toBeGreaterThan(5)
    expect(res.notRun).toEqual([])
    expect(readdirSync(at).sort()).toEqual(['et_a.csv', 'et_c.csv'])
    expect((await session.txnStatus()).state).toBe('none')
  })

  it('replaces only files the user agreed to, and writes nothing before', async () => {
    const at = folder()
    writeFileSync(join(at, 'et_c.csv'), 'mine')
    writeFileSync(join(at, 'et_a.csv'), 'mine')
    const ask = await run(['et_a', 'et_none', 'et_c'], at, { replace: ['et_a.csv'] })
    expect(ask).toMatchObject({ conflicts: ['et_c.csv'], saved: [] })
    expect(readdirSync(at).sort()).toEqual(['et_a.csv', 'et_c.csv'])
    expect(readFileSync(join(at, 'et_a.csv'), 'utf8')).toBe('mine')
    const res = await run(['et_a', 'et_c'], at, { replace: ['et_a.csv', 'et_c.csv'] })
    expect(res.saved).toHaveLength(2)
    expect(count(join(at, 'et_c.csv'))).toBe(ET_ROWS)
    // one that appears while the export runs stays too
    const late = folder()
    const kept = await run(['et_a', 'et_c'], late, {}, {}, before('et_c', async () => writeFileSync(join(late, 'et_c.csv'), 'new')))
    expect(kept.failed.map((f) => f.table)).toEqual(['et_c'])
    expect(readFileSync(join(late, 'et_c.csv'), 'utf8')).toBe('new')
    // a folder is never replaced
    mkdirSync(join(late, 'et_none.csv'))
    await expect(run(['et_none'], late, { replace: ['et_none.csv'] })).rejects.toMatchObject({ message: expect.stringContaining('a folder with that name') })
    await expect(run(['et_a'], join(at, 'nowhere'))).rejects.toMatchObject({ message: expect.stringContaining("doesn't exist") })
  })

  it('stops in the middle and keeps the files that were finished', async () => {
    const at = folder()
    const stop = new AbortController()
    const res = await run(['et_a', 'et_c', 'et_none'], at, {}, {
      signal: stop.signal,
      onProgress: (p) => p.table === 'et_c' && p.rows > 0 && stop.abort()
    })
    expect(res).toMatchObject({ stopped: true, failed: [], notRun: ['et_c', 'et_none'] })
    expect(readdirSync(at)).toEqual(['et_a.csv'])
    const early = new AbortController()
    early.abort()
    expect(await run(['et_a'], folder(), {}, { signal: early.signal })).toMatchObject({ stopped: true, notRun: ['et_a'], saved: [] })
    // the connection is as good as before
    expect((await run(['et_a'], folder())).saved).toHaveLength(1)
    expect((await session.txnStatus()).state).toBe('none')
  })

  it('ends when the folder can not be written to instead of trying every table', async () => {
    if (process.getuid?.() === 0) return // root may write anywhere
    const at = folder()
    try {
      const res = await run(['et_a', 'et_c', 'et_none'], at, {}, {}, before('et_c', async () => chmodSync(at, 0o555)))
      expect(res.saved.map((s) => s.table)).toEqual(['et_a'])
      expect(res).toMatchObject({ notRun: ['et_none'], stopped: false, reason: 'Could not save et_c.csv: you may not write in that folder.' })
      expect(readdirSync(at)).toEqual(['et_a.csv'])
    } finally {
      chmodSync(at, 0o755)
    }
  })

  it('takes odd names, and every file imports back', async () => {
    const at = folder()
    const res = await run(['et a/b', 'et_a.b', 'et_a'], at)
    expect(res.saved.map((s) => s.file)).toEqual(['et a_b.csv', 'et_a.b.csv', 'et_a.csv'])
    const cols = ['id', 'name', 'note']
    const csv = { delimiter: ',', header: true, emptyIsNull: true }
    const got = await session.importFile('i', { filePath: join(at, 'et_a.csv'), totalBytes: 1, format: 'csv', csv, schema: engine.schema, table: 'et_copy', sourceColumns: cols, mapping: cols }, 'replace', () => undefined)
    expect(got.rows).toBe(ET_ROWS)
    const again = folder()
    await run(['et_copy'], again)
    expect(readFileSync(join(again, 'et_copy.csv'), 'utf8')).toBe(readFileSync(join(at, 'et_a.csv'), 'utf8'))
  })

  it('ends with the connection', async () => {
    const other = await engine.connect()
    const at = folder()
    const res = await run(['et_a', 'et_c', 'et_none'], at, {}, {}, (r, use) =>
      other.readTables(r, (reader) =>
        use({
          loose: [],
          get broken() {
            return reader.broken
          },
          read: async (t, consume) => {
            if (t === 'et_c') await other.dispose()
            return reader.read(t, consume)
          }
        })
      )
    )
    expect(res.saved.map((s) => s.table)).toEqual(['et_a'])
    expect(res.reason).toBeTruthy()
    expect(readdirSync(at)).toEqual(['et_a.csv'])
  })

  return { session: () => session, folder, run, before, count }
}
