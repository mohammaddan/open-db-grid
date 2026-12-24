// The file of an export appears whole or not at all.

import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { openWholeFile } from '@main/database/exportFile'

const dir = mkdtempSync(join(tmpdir(), 'odg-file-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('openWholeFile', () => {
  it('shows the new file only when it is finished', async () => {
    const path = join(dir, 'a.csv')
    writeFileSync(path, 'old')
    chmodSync(path, 0o606)
    const f = await openWholeFile(path)
    await f.write('one ')
    await f.write('two')
    expect(readFileSync(path, 'utf8')).toBe('old')
    await f.finish()
    expect(readFileSync(path, 'utf8')).toBe('one two')
    expect(statSync(path).mode & 0o777).toBe(0o606)
    await f.discard()
    expect(readdirSync(dir)).toEqual(['a.csv'])
  })
  it('keeps a link and writes the file it points to', async () => {
    const link = join(dir, 'link.csv')
    symlinkSync(join(dir, 'a.csv'), link)
    const f = await openWholeFile(link)
    await f.write('new')
    await f.finish()
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(dir, 'a.csv'), 'utf8')).toBe('new')
  })
  it('leaves the old file when the disk fills up or the end is refused', async () => {
    const path = join(dir, 'a.csv')
    const full = (async (p: string, flags: string, mode: number) => {
      const h = await open(p, flags, mode)
      h.appendFile = () => Promise.reject(Object.assign(new Error('x'), { code: 'ENOSPC' }))
      return h
    }) as unknown as typeof open
    const f = await openWholeFile(path, full)
    await expect(f.write('x')).rejects.toMatchObject({ message: 'Could not save a.csv: the disk is full. No file was saved.' })
    await f.discard()
    const g = await openWholeFile(path)
    await expect(
      g.finish(() => {
        throw new Error('stopped')
      })
    ).rejects.toThrow('stopped')
    await g.discard()
    expect(readFileSync(path, 'utf8')).toBe('new')
    expect(readdirSync(dir).filter((x) => x.endsWith('.part'))).toEqual([])
  })
})
