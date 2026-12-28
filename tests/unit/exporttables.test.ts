// File names of exported tables, and the clipboard as a target.

import { describe, expect, it } from 'vitest'
import { exportFileNames } from '@shared/export/fileNames'
import { openClipboard } from '@main/database/exportClipboard'
import { exportStopped, streamExport } from '@main/database/postgresExport'
import { QueryService } from '@main/services/QueryService'

describe('exportFileNames', () => {
  it('uses the names of the tables', () => {
    expect(exportFileNames(['orders', 'Order items', 'سفارش'], 'csv')).toEqual(['orders.csv', 'Order items.csv', 'سفارش.csv'])
  })
  it('replaces what a file name may not have', () => {
    expect(exportFileNames(['a/b', '..', '.hidden', 'x. ', 'a\\b:c', 'nul', '', 'n\nl'], 'tsv')).toEqual([
      'a_b.tsv', '_.tsv', '_hidden.tsv', 'x_.tsv', 'a_b_c.tsv', 'nul_.tsv', 'table.tsv', 'n_l.tsv'
    ])
  })
  it('never gives two tables one file, whatever the case', () => {
    expect(exportFileNames(['Orders', 'orders', 'orders_2', 'a/b', 'a_b', 'a:b'], 'json')).toEqual([
      'Orders.json', 'orders_3.json', 'orders_2.json', 'a_b_2.json', 'a_b.json', 'a_b_3.json'
    ])
    // the same letters, composed and not
    expect(new Set(exportFileNames(['\u00e9', 'e\u0301'], 'csv').map((f) => f.normalize('NFC'))).size).toBe(2)
  })
  it('fits long names into what a disk takes', () => {
    const names = exportFileNames(['ج'.repeat(300), 'ج'.repeat(301)], 'json')
    for (const n of names) expect(Buffer.byteLength(n)).toBeLessThan(220)
    expect(names[0]).not.toBe(names[1])
    expect(names[0]).not.toContain('\ufffd')
  })
})

const columns = [{ name: 'a', dataType: 'text' }] as never
const pages = (n: number) => {
  let left = n
  return { columns, fetchNextPage: async () => ({ rows: [{ a: 'x'.repeat(100) }], hasMore: --left > 0 }) }
}

describe('export to the clipboard', () => {
  const req = { connectionId: 'c', sessionId: 's', format: 'csv' as const, filePath: '' }
  it('puts the whole text there once', async () => {
    const put: string[] = []
    const res = await streamExport(pages(3), req, { openFile: async () => openClipboard((t) => put.push(t)) })
    expect(put).toEqual(['a\n' + ('x'.repeat(100) + '\n').repeat(3)])
    expect(res).toMatchObject({ rows: 3, bytes: put[0].length })
  })
  it('leaves it alone when there is too much, or it is stopped', async () => {
    const put: string[] = []
    await expect(streamExport(pages(50), req, { openFile: async () => openClipboard((t) => put.push(t), 1000) })).rejects.toMatchObject({
      info: { code: 'ODG_EXPORT_CLIPBOARD' }
    })
    const stop = new AbortController()
    const endless = { columns, fetchNextPage: async () => (stop.abort(), { rows: [{ a: 1 }], hasMore: false }) }
    await expect(
      streamExport(endless, req, { signal: stop.signal, openFile: async () => openClipboard((t) => put.push(t)) })
    ).rejects.toMatchObject({ info: { code: 'ODG_EXPORT_CANCELLED' } })
    expect(put).toEqual([])
  })
  it('says what Stop left alone, through the service', async () => {
    const put: string[] = []
    const session = {
      exportResult: async (r: typeof req, hooks: { signal: AbortSignal; openFile?: () => Promise<{ write(t: string): Promise<void>; finish(): Promise<void> }> }) => {
        if (hooks.signal.aborted || !hooks.openFile) throw exportStopped()
        const f = await hooks.openFile()
        await f.write('text')
        await f.finish()
        return { rows: 1, bytes: 4, durationMs: 0 }
      }
    }
    const service = new QueryService({ ensureSession: async () => session } as never, {} as never, undefined, (t) => put.push(t))
    await service.exportResult({ ...req, to: 'clipboard', exportId: 'e' })
    expect(put).toEqual(['text'])
    const run = service.exportResult({ ...req, to: 'clipboard', exportId: 'e' })
    service.cancelExport('e')
    await expect(run).rejects.toMatchObject({ info: { message: 'Stopped. The clipboard was not changed.', code: 'ODG_EXPORT_CANCELLED' } })
    const file = service.exportResult({ ...req, exportId: 'e' })
    await expect(file).rejects.toMatchObject({ info: { message: 'Export stopped. No file was saved.' } })
  })
})
