// Exports from table tabs, the same on every engine: whole table or page,
// Stop, files that can't be written, and an open transaction.

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { DriverSession } from '@main/database/DatabaseDriver'
import type { ExportHooks } from '@main/database/postgresExport'
import { DatabaseError } from '@main/database/errors'
import type { ExportRequest, ExportResult, QueryErrorInfo } from '@shared/models/result'
import type { FilterCondition } from '@shared/sql/filters'

export interface ExportEngine {
  schema: string
  /** a new session on the test database */
  connect(): Promise<DriverSession>
  /** runs statements outside the app's driver */
  admin(statements: string[]): Promise<void>
}

export const BIG_ROWS = 300_000
const DIGITS = '(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)'
const series = (powers: number): string =>
  `SELECT 1 + ${Array.from({ length: powers }, (_, i) => `d${i}.d * ${10 ** i}`).join(' + ')} AS n FROM ${Array.from({ length: powers }, (_, i) => `${DIGITS} d${i}`).join(' CROSS JOIN ')}`

export function exportCases(engine: ExportEngine): { session: () => DriverSession; dir: () => string; exportTo: typeof exportTo; lines: typeof lines } {
  let session: DriverSession
  let dir: string

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'odg-export-'))
    await engine.admin([
      'DROP TABLE IF EXISTS exp_rows',
      'DROP TABLE IF EXISTS exp_copy',
      'DROP TABLE IF EXISTS exp_none',
      'DROP TABLE IF EXISTS exp_big',
      'CREATE TABLE exp_rows (id INTEGER PRIMARY KEY, grp INT, name VARCHAR(40))',
      'CREATE TABLE exp_copy (id INTEGER PRIMARY KEY, grp INT, name VARCHAR(40))',
      'CREATE TABLE exp_none (id INTEGER PRIMARY KEY, name VARCHAR(40))',
      'CREATE TABLE exp_big (id INTEGER PRIMARY KEY, name VARCHAR(80))',
      `INSERT INTO exp_rows SELECT n, n % 7, CASE WHEN n % 5 = 0 THEN NULL ELSE 'x' END FROM (${series(4)}) s WHERE n <= 3000`,
      `INSERT INTO exp_big SELECT n, 'a name long enough to fill some pages of the file' FROM (${series(6)}) s WHERE n <= ${BIG_ROWS}`
    ])
    session = await engine.connect()
  }, 60_000)

  afterAll(async () => {
    await session?.dispose()
    await engine.admin(['exp_rows', 'exp_copy', 'exp_none', 'exp_big'].map((t) => `DROP TABLE IF EXISTS ${t}`))
    rmSync(dir, { recursive: true, force: true })
  })

  const failure = async (p: Promise<unknown>): Promise<QueryErrorInfo> => {
    const err = await p.then(
      () => null,
      (e: unknown) => e
    )
    expect(err).toBeInstanceOf(DatabaseError)
    return (err as DatabaseError).info
  }
  const tab = async (table: string, size = 100, page = 1, filters?: FilterCondition[], sort?: { column: string; direction: 'asc' | 'desc' }): Promise<string> =>
    (await session.browse({ schema: engine.schema, table }, size, page, filters, { sort })).sessionId!
  function exportTo(sessionId: string, filePath: string, over: Partial<ExportRequest> = {}, hooks?: ExportHooks): Promise<ExportResult> {
    return session.exportResult({ connectionId: 'x', sessionId, format: 'csv', filePath, scope: 'all', ...over }, hooks)
  }
  function lines(path: string): string[] {
    return readFileSync(path, 'utf8').trimEnd().split('\n')
  }
  const partsIn = (d: string): string[] => readdirSync(d).filter((f) => f.endsWith('.part'))
  const count = async (sql: string): Promise<number> => Number(Object.entries((await session.execute(sql)).page!.rows[0]).find(([k]) => k !== '__rowId')![1])
  /** starts an export of the big table and stops it once rows are being written */
  const stopped = async (path: string, meanwhile?: () => Promise<unknown>): Promise<unknown> => {
    const stop = new AbortController()
    const at = mkdtempSync(join(dir, 's-'))
    const run = failure(exportTo(await tab('exp_big'), path.replace('$', at), {}, { signal: stop.signal }))
    while (!partsIn(at).some((f) => statSync(join(at, f)).size > 0)) await new Promise((r) => setTimeout(r, 2))
    const other = meanwhile?.()
    stop.abort()
    expect((await run).code).toBe('ODG_EXPORT_CANCELLED')
    expect(partsIn(at)).toEqual([])
    return other
  }

  it('exports every row, or only the page', async () => {
    const id = await tab('exp_rows', 100, 2)
    const path = join(dir, 'a.csv')
    // three full reads of 1000: the last one must not add or lose anything
    expect(await exportTo(id, path)).toMatchObject({ rows: 3000 })
    const all = lines(path)
    expect(all).toHaveLength(3001)
    expect([all[0], all[1], all[5], all[3000]]).toEqual(['id,grp,name', '1,1,x', '5,5,', '3000,4,'])
    expect(new Set(all).size).toBe(3001)
    expect((await exportTo(id, path, { scope: 'page' })).rows).toBe(100)
    expect(lines(path)[1]).toBe('101,3,x')
    expect((await exportTo(id, path, { scope: undefined })).rows).toBe(100)
  })

  it('keeps the filters and the sort of the tab', async () => {
    const filters: FilterCondition[] = [{ id: 'f', connector: 'AND', enabled: true, column: 'grp', operator: '=', value: '3' }]
    const path = join(dir, 'f.csv')
    const n = await count('SELECT count(*) AS n FROM exp_rows WHERE grp = 3')
    expect((await exportTo(await tab('exp_rows', 50, 3, filters, { column: 'id', direction: 'desc' }), path)).rows).toBe(n)
    const ids = lines(path).slice(1).map((l) => Number(l.split(',')[0]))
    expect(ids).toHaveLength(n)
    expect(ids).toEqual([...ids].sort((a, b) => b - a))
    expect(ids.every((i) => i % 7 === 3)).toBe(true)
  })

  it('writes an empty table and a table that got a column meanwhile', async () => {
    const path = join(dir, 'e.csv')
    const id = await tab('exp_none')
    expect((await exportTo(id, path)).rows).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe('id,name\n')
    await exportTo(id, path, { format: 'json' })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual([])
    await engine.admin(['ALTER TABLE exp_none ADD COLUMN extra INT', "INSERT INTO exp_none VALUES (1, 'n', 9)"])
    await exportTo(id, path)
    expect(readFileSync(path, 'utf8')).toBe('id,name,extra\n1,n,9\n')
  })

  it('imports back as the same table', async () => {
    const path = join(dir, 'r.csv')
    await exportTo(await tab('exp_rows', 10), path)
    const cols = ['id', 'grp', 'name']
    const csv = { delimiter: ',', header: true, emptyIsNull: true }
    const res = await session.importFile('i', { filePath: path, totalBytes: 1, format: 'csv', csv, schema: engine.schema, table: 'exp_copy', sourceColumns: cols, mapping: cols }, 'replace', () => undefined)
    expect(res.rows).toBe(3000)
    const same = 'SELECT count(*) AS n FROM exp_rows a JOIN exp_copy b ON a.id = b.id AND a.grp = b.grp AND (a.name = b.name OR (a.name IS NULL AND b.name IS NULL))'
    expect(await count(same)).toBe(3000)
  })

  it('stops without leaving anything, and leaves a file that was there alone', async () => {
    const path = join(dir, 'old.csv')
    writeFileSync(path, 'old')
    await stopped(join('$', 'x.csv'))
    // stopped before it began
    const stop = new AbortController()
    stop.abort()
    expect((await failure(exportTo(await tab('exp_big'), path, {}, { signal: stop.signal }))).code).toBe('ODG_EXPORT_CANCELLED')
    expect(readFileSync(path, 'utf8')).toBe('old')
    expect(partsIn(dir)).toEqual([])
    expect(await count('SELECT count(*) AS n FROM exp_rows')).toBe(3000)
  })

  it('reports its progress', async () => {
    const seen: number[] = []
    const res = await exportTo(await tab('exp_big'), join(dir, 'p.csv'), {}, { onProgress: (r) => seen.push(r) })
    expect(res.rows).toBe(BIG_ROWS)
    expect(seen.length).toBeGreaterThan(0)
    expect(seen).toEqual([...seen].sort((a, b) => a - b))
  })

  it('says why a file could not be written', async () => {
    const id = await tab('exp_rows')
    expect((await failure(exportTo(id, join(dir, 'nowhere', 'a.csv')))).message).toContain("folder doesn't exist")
    expect((await failure(exportTo(id, dir))).message).toContain('a folder with that name')
    if (existsSync('/dev/full')) expect((await failure(exportTo(await tab('exp_big'), '/dev/full'))).message).toContain('the disk is full')
    expect((await exportTo(id, join(dir, 'after.csv'))).rows).toBe(3000)
  })

  it('has the uncommitted rows of an open transaction, which goes on after errors and Stop', async () => {
    const path = join(dir, 't.csv')
    await session.begin()
    await session.execute("INSERT INTO exp_rows VALUES (9001, 1, 'new')")
    const id = await tab('exp_rows')
    expect(await exportTo(id, path)).toMatchObject({ rows: 3001, inTransaction: true })
    expect(lines(path).at(-1)).toBe('9001,1,new')
    if (existsSync('/dev/full')) expect((await failure(exportTo(await tab('exp_big'), '/dev/full'))).message).toContain('the disk is full')
    // a statement sent meanwhile waits, and is neither stopped nor undone with the export
    await stopped(join('$', 'x.csv'), () => session.execute("INSERT INTO exp_rows VALUES (9002, 1, 'during')"))
    expect((await session.txnStatus()).state).toBe('open')
    const ending = exportTo(id, path)
    await session.commit()
    expect((await ending).rows).toBe(3002)
    expect((await session.txnStatus()).state).toBe('none')
    expect(await count('SELECT count(*) AS n FROM exp_rows WHERE id > 9000')).toBe(2)
    expect((await exportTo(id, path)).inTransaction).toBeUndefined()
    await session.execute('DELETE FROM exp_rows WHERE id > 9000')
  })

  it('exports nothing in a transaction and goes on', async () => {
    await session.begin()
    const none = [{ id: 'f', connector: 'AND' as const, enabled: true, column: 'id', operator: '=' as const, value: '-1' }]
    expect((await exportTo(await tab('exp_rows', 10, 1, none), join(dir, 'n.csv'))).rows).toBe(0)
    await session.execute('SELECT * FROM exp_rows WHERE id = -1', { sessionKey: 'none' })
    expect((await exportTo('none', join(dir, 'n.csv'), { scope: undefined })).rows).toBe(0)
    await session.execute('UPDATE exp_rows SET grp = grp WHERE id = 1')
    await session.commit()
  })

  it('lets Stop take out a statement that waits for an export', async () => {
    await session.begin()
    const run = exportTo(await tab('exp_big'), join(dir, 'w.csv'))
    const waiting = failure(session.execute('DELETE FROM exp_rows', { sessionKey: 'del' }))
    await new Promise((r) => setTimeout(r, 30))
    expect((await session.cancel('del')).canceled).toBe(true)
    expect((await waiting).message).toContain('Query cancelled')
    expect((await run).rows).toBe(BIG_ROWS)
    expect(await count('SELECT count(*) AS n FROM exp_rows')).toBe(3000)
    await session.rollback()
  })

  it.each([false, true])('ends with the connection (in a transaction: %s)', async (txn) => {
    const other = await engine.connect()
    const at = mkdtempSync(join(dir, 'd-'))
    if (txn) await other.begin()
    const id = (await other.browse({ schema: engine.schema, table: 'exp_big' }, 10)).sessionId!
    const run = other.exportResult({ connectionId: 'x', sessionId: id, format: 'csv', filePath: join(at, 'x.csv'), scope: 'all' }).then(
      () => 'done',
      () => 'failed'
    )
    while (partsIn(at).length === 0) await new Promise((r) => setTimeout(r, 2))
    await other.dispose()
    expect(await run).toBe('failed')
    expect(readdirSync(at)).toEqual([])
  })

  return { session: () => session, dir: () => dir, exportTo, lines }
}
