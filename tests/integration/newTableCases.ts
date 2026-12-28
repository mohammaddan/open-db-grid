// A new table made from a file, the same on every engine: scanned by the
// service as the dialog does it, created and filled, or not there at all.

import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest'
import type { DriverSession } from '@main/database/DatabaseDriver'
import { DatabaseError } from '@main/database/errors'
import type { ConnectionService } from '@main/services/ConnectionService'
import { ImportService } from '@main/services/ImportService'
import { columnNames, suggestKey, suggestKind, type ColumnKind, type NewTableColumn } from '@shared/import/newTable'
import type { ImportFormat, ImportProgress, ImportResult } from '@shared/models/importData'
import type { QueryErrorInfo } from '@shared/models/result'
import type { SqlDialect } from '@shared/sql/dialect'
import type { ExportEngine } from './exportCases'

export interface NewTableEngine extends ExportEngine {
  dialect: SqlDialect
}

interface Options {
  format?: ImportFormat
  key?: string
  kinds?: Record<string, ColumnKind>
  skip?: string[]
  importId?: string
  session?: DriverSession
  onProgress?: (p: ImportProgress) => void
  /** between the scan and the import */
  between?: (path: string) => void
}

const BIG = 200_000

export function newTableCases(engine: NewTableEngine) {
  let session: DriverSession
  let dir: string
  let bigText = ''
  let n = 0
  const TABLES = ['nt_new', 'nt_src', 'nt_taken']
  const drops = TABLES.map((t) => `DROP TABLE IF EXISTS ${t}`)

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'odg-new-'))
    await engine.admin(drops)
    session = await engine.connect()
    bigText = 'id,name\n' + Array.from({ length: BIG }, (_, i) => `${i + 1},a name that takes some room ${i}\n`).join('')
  }, 60_000)
  afterEach(() => engine.admin(drops))
  afterAll(async () => {
    await session?.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  const failure = async (p: Promise<unknown>): Promise<QueryErrorInfo> => {
    const err = await p.then(() => null, (e: unknown) => e)
    expect(err).toBeInstanceOf(DatabaseError)
    return (err as DatabaseError).info
  }
  /** seen by another connection */
  const exists = (table: string): Promise<boolean> => engine.admin([`SELECT 1 FROM ${table}`]).then(() => true, () => false)
  const values = async (sql: string, s = session): Promise<unknown[][]> =>
    (await s.execute(sql)).page!.rows.map((r) => Object.entries(r).filter(([k]) => k !== '__rowId').map(([, v]) => v))
  const count = async (from: string): Promise<number> => Number((await values(`SELECT count(*) AS n FROM ${from}`))[0][0])

  /** what the dialog does with its suggestions left as they are */
  async function create(text: string, table: string, o: Options = {}): Promise<ImportResult & { kinds: Record<string, ColumnKind> }> {
    const path = join(dir, `f${++n}`)
    writeFileSync(path, text)
    const s = o.session ?? session
    const connections = { ensureSession: async () => s, getSession: () => s, isOpen: () => true } as unknown as ConnectionService
    const service = new ImportService(connections, (p) => {
      if (p.importId !== 'scan') o.onProgress?.(p)
    })
    const { token } = await service.register(path)
    const format = o.format ?? 'csv'
    const csv = { delimiter: ',', header: true, emptyIsNull: true }
    const scan = await service.scan({ scanId: 'scan', token, format, csv })
    o.between?.(path)
    const names = columnNames(scan.columns.map((c) => c.source), engine.dialect)
    const key = o.key ? names.indexOf(o.key) : suggestKey(scan.columns)
    const columns: Array<NewTableColumn | null> = scan.columns.map((c, i) =>
      o.skip?.includes(names[i])
        ? null
        : {
            name: names[i], kind: o.kinds?.[names[i]] ?? suggestKind(c, engine.dialect), key: i === key,
            maxLength: c.maxLength, intDigits: c.intDigits, scale: c.scale, fraction: c.fraction
          }
    )
    const kept = columns.filter((c): c is NewTableColumn => c !== null)
    const res = await service.run({
      importId: o.importId ?? `i${n}`, connectionId: 'x', token, format, csv, target: { schema: engine.schema, table },
      sourceColumns: scan.columns.map((c) => c.source), mapping: columns.map((c) => c?.name ?? null), mode: 'append', create: { columns: kept }
    })
    return { ...res, kinds: Object.fromEntries(kept.map((c) => [c.name, c.kind])) }
  }

  it('makes the table with a type for each column and every row', async () => {
    const res = await create(
      'id,price,ok,day,at,code,note\n1,2.50,true,2024-02-29,2024-02-29T10:00:00.250,00123,\n2,-10,false,2023-01-01,2024-03-01 11:30:00,7,"a ""b"", 😀"\n',
      'nt_new'
    )
    expect(res.rows).toBe(2)
    expect(res.warnings ?? []).toEqual([])
    expect(res.kinds).toEqual({ id: 'integer', price: 'decimal', ok: 'boolean', day: 'date', at: 'datetime', code: 'text', note: 'text' })
    expect(await count("nt_new WHERE code = '00123' AND note IS NULL AND price = 2.5 AND id = 1")).toBe(1)
    expect(await count(`nt_new WHERE note = 'a "b", 😀' AND price < 0`)).toBe(1)
    expect(await count(`nt_new WHERE ok${engine.dialect === 'postgresql' ? '' : ' = 1'}`)).toBe(1)
    expect(await count("nt_new WHERE at > '2024-02-29 10:00:00.2'")).toBe(2)
    // the key is one
    await expect(session.execute('INSERT INTO nt_new (id) VALUES (1)')).rejects.toBeTruthy()
  })

  it('changes no value on the way: export, create, export again', async () => {
    const types = { postgresql: ['numeric(20,3)', 'timestamp'], mysql: ['DECIMAL(20,3)', 'DATETIME'], sqlite: ['REAL', 'DATETIME'] }[engine.dialect]
    await engine.admin([
      `CREATE TABLE nt_src (id BIGINT PRIMARY KEY, amount ${types[0]}, day DATE, at ${types[1]}, digits VARCHAR(40), txt VARCHAR(80))`,
      "INSERT INTO nt_src VALUES (1, 12.125, '2024-02-29', '2024-02-29 10:11:12', '12345678901234567890', 'a, \"b\"')",
      "INSERT INTO nt_src VALUES (123456789012345678, -0.5, NULL, NULL, '007', '')",
      "INSERT INTO nt_src VALUES (999999999999999999, NULL, '1999-12-31', '1999-12-31 23:59:59', NULL, NULL)"
    ])
    for (const format of ['csv', 'json'] as const) {
      await engine.admin(['DROP TABLE IF EXISTS nt_new'])
      const out = async (table: string): Promise<string> => {
        const { sessionId } = await session.browse({ schema: engine.schema, table }, 100, 1, undefined, { sort: { column: 'id', direction: 'asc' } })
        const filePath = join(dir, `x${++n}`)
        await session.exportResult({ connectionId: 'x', sessionId: sessionId!, format, filePath, scope: 'all' })
        return readFileSync(filePath, 'utf8')
      }
      const before = await out('nt_src')
      const res = await create(before, 'nt_new', { format })
      expect(res.kinds).toEqual({ id: 'integer', amount: 'decimal', day: 'date', at: 'datetime', digits: 'text', txt: 'text' })
      expect(await out('nt_new')).toBe(before)
    }
  })

  it.skipIf(engine.dialect === 'sqlite')('fills a JSON column when that is chosen', async () => {
    await create('[{"id":1,"v":{"b":[1,2]}}]', 'nt_new', { format: 'json', kinds: { v: 'json' } })
    expect((await values('SELECT v FROM nt_new'))[0][0]).toEqual({ b: [1, 2] })
  })

  it('keeps long numbers and late keys of a JSON file', async () => {
    const rows = [...Array.from({ length: 200 }, (_, i) => ({ id: i + 1 })).map((r) => JSON.stringify(r)), '{"id":201,"late":12345678901234567890,"deep":{"n":[1,2]}}']
    const res = await create(rows.join('\n'), 'nt_new', { format: 'jsonl' })
    expect(res.rows).toBe(201)
    expect(await count("nt_new WHERE late = '12345678901234567890'")).toBe(1)
    expect(await count('nt_new WHERE deep IS NULL')).toBe(200)
  })

  it('copes with odd, equal and long names, skipped columns and no rows', async () => {
    await create(`a,A,,"x ""y"" \`z\`",${'n'.repeat(90)},drop me\n1,2,3,4,5,6\n`, 'nt_new', { skip: ['drop me'] })
    const cols = (await session.execute('SELECT * FROM nt_new')).columns!.map((c) => c.name)
    expect(cols).toEqual(columnNames(['a', 'A', 'column 3', 'x "y" `z`', 'n'.repeat(90)], engine.dialect))
    await engine.admin(['DROP TABLE nt_new'])
    expect((await create('a,b\n', 'nt_new')).rows).toBe(0)
    expect(await exists('nt_new')).toBe(true)
  })

  it('leaves no table when a late row fails', async () => {
    const rows = Array.from({ length: 5000 }, (_, i) => `${i + 1},x`).join('\n')
    const err = await failure(create(`code,b\n${rows}\n17,x\n`, 'nt_new', { key: 'code' }))
    expect(err.message).not.toContain('already has something')
    expect(await exists('nt_new')).toBe(false)
    // the name is free again, on the same connection
    expect((await create('code\n1\n', 'nt_new')).rows).toBe(1)
  })

  it('never touches a table that has the name', async () => {
    await engine.admin(['CREATE TABLE nt_taken (id INT)', 'INSERT INTO nt_taken VALUES (42)'])
    expect(await failure(create('id\n1\n', 'nt_taken'))).toMatchObject({ code: 'ODG_NAME_TAKEN' })
    expect(await values('SELECT id FROM nt_taken').then((r) => r.map((x) => Number(x[0])))).toEqual([42])
  })

  it('refuses a file that changed since it was read', async () => {
    const err = await failure(create('id\n1\n', 'nt_new', { between: (p) => appendFileSync(p, 'x\n') }))
    expect(err.code).toBe('ODG_IMPORT_CHANGED')
    expect(await exists('nt_new')).toBe(false)
  })

  it('leaves no table when stopped halfway', async () => {
    let stop: Promise<void> | undefined
    const err = await failure(
      create(bigText, 'nt_new', { importId: 'halt', onProgress: () => (stop ??= session.cancelImport('halt')) })
    )
    await stop
    expect(stop).toBeDefined()
    expect(err).toMatchObject({ code: 'ODG_IMPORT_CANCELLED', message: 'Stopped. The table was not created.' })
    expect(await exists('nt_new')).toBe(false)
  })

  it('leaves no table when the connection is closed halfway', async () => {
    const s = await engine.connect()
    let closing: Promise<void> | undefined
    await create(bigText, 'nt_new', { session: s, onProgress: () => (closing ??= s.dispose()) }).then(
      () => expect.unreachable(),
      () => undefined
    )
    expect(closing).toBeDefined()
    await closing
    await expect.poll(() => exists('nt_new'), { timeout: 5000 }).toBe(false)
  })

  if (engine.dialect !== 'mysql') {
    it('joins an open transaction, and a failure undoes only itself', async () => {
      await engine.admin(['CREATE TABLE nt_taken (id INT)'])
      await session.execute('BEGIN')
      await session.execute('INSERT INTO nt_taken VALUES (1)')
      await failure(create('code\n1\n1\n', 'nt_new', { key: 'code' }))
      await failure(create('id\n1\n', 'nt_taken'))
      expect(await count('nt_taken')).toBe(1)
      expect((await create('id\n1\n', 'nt_new')).inTransaction).toBe(true)
      expect(await count('nt_new')).toBe(1)
      await session.execute('ROLLBACK')
      expect(await exists('nt_new')).toBe(false)
      expect(await count('nt_taken')).toBe(0)
    })
  }

  return { session: () => session, create, failure, exists, count, big: () => bigText }
}
