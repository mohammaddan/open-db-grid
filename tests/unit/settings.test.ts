// Settings validation/merging and persistence through SettingsService.

import { describe, expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonStore } from '@main/persistence/Store'
import { SettingsService } from '@main/services/SettingsService'
import { defaultAppData, type AppData } from '@main/services/AppData'
import { DEFAULT_SETTINGS, mergeSettings, normalizeSettings } from '@shared/models/settings'
import { formatSql } from '@shared/sql/formatter'

describe('normalizeSettings', () => {
  it('fills a missing or broken file with defaults', () => {
    expect(normalizeSettings(undefined)).toEqual(DEFAULT_SETTINGS)
    expect(normalizeSettings('garbage')).toEqual(DEFAULT_SETTINGS)
    expect(normalizeSettings({ editor: null, results: [] })).toEqual(DEFAULT_SETTINGS)
  })

  it('clamps numbers and rejects bad values field by field', () => {
    const s = normalizeSettings({
      theme: 'no-such-theme',
      editor: { fontSize: 200, tabSize: '2', allowResultEditing: 'yes', oneTransaction: 'on' },
      results: { pageSize: 3, maxLoadedRows: -5 },
      formatting: { indent: '   ', keywordCase: 'shout', linesBetweenQueries: 2.6 },
      protection: { confirmDangerous: false, blockDestructiveDDL: 1 }
    })
    expect(s.theme).toBe(DEFAULT_SETTINGS.theme)
    expect(s.editor).toEqual({ fontSize: 28, tabSize: 2, allowResultEditing: true, oneTransaction: false })
    expect(s.results.pageSize).toBe(10)
    expect(s.results.maxLoadedRows).toBe(1000)
    expect(s.formatting).toEqual({ indent: DEFAULT_SETTINGS.formatting.indent, keywordCase: 'upper', linesBetweenQueries: 3 })
    expect(s.protection).toEqual({ confirmDangerous: false, blockDestructiveDDL: false })
  })

  it('writes NULL as an empty cell unless told otherwise', () => {
    expect(normalizeSettings({}).results.exportNull).toBe('empty')
    expect(normalizeSettings({ results: { exportNull: 'nil' } }).results.exportNull).toBe('empty')
    expect(normalizeSettings({ results: { exportNull: 'word' } }).results.exportNull).toBe('word')
  })

  it('never lets the row cap fall below one page', () => {
    const s = normalizeSettings({ results: { pageSize: 5000, maxLoadedRows: 1000 } })
    expect(s.results.maxLoadedRows).toBe(5000)
  })

  it('keeps known themes, including the legacy "dark" id', () => {
    expect(normalizeSettings({ theme: 'solarized-light' }).theme).toBe('solarized-light')
    expect(normalizeSettings({ theme: 'dark' }).theme).toBe('dark')
  })
})

describe('mergeSettings', () => {
  it('changes one field and keeps its siblings', () => {
    const base = normalizeSettings({ editor: { fontSize: 16, tabSize: 2 } })
    const next = mergeSettings(base, { editor: { allowResultEditing: false } })
    expect(next.editor).toEqual({ fontSize: 16, tabSize: 2, allowResultEditing: false, oneTransaction: false })
    expect(next.results).toEqual(base.results)
  })

  it('validates the patch it applies', () => {
    const next = mergeSettings(DEFAULT_SETTINGS, { results: { pageSize: 999_999 } })
    expect(next.results.pageSize).toBe(5000)
  })
})

describe('formatter indent', () => {
  it('indents with a tab when the setting is a tab', () => {
    const out = formatSql({
      sql: 'select a, b from t where x = 1',
      settings: { ...DEFAULT_SETTINGS.formatting, indent: '\t' }
    })
    expect(out).toContain('\n\ta,')
  })

  it('indents with two spaces when set', () => {
    const out = formatSql({
      sql: 'select a, b from t',
      settings: { ...DEFAULT_SETTINGS.formatting, indent: '  ' }
    })
    expect(out).toContain('\n  a,')
  })
})

describe('SettingsService', () => {
  async function open(dir: string): Promise<{ svc: SettingsService; file: string }> {
    const file = join(dir, 'app.json')
    const store = new JsonStore<AppData>(file, defaultAppData)
    await store.load()
    return { svc: new SettingsService(store), file }
  }

  it('saves changes that survive a restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'odg-settings-'))
    const first = await open(dir)
    await first.svc.set({ editor: { fontSize: 17 } })
    await first.svc.set({ results: { pageSize: 200 }, formatting: { keywordCase: 'lower' } })

    const second = await open(dir)
    const s = second.svc.get()
    expect(s.editor.fontSize).toBe(17)
    expect(s.editor.tabSize).toBe(DEFAULT_SETTINGS.editor.tabSize)
    expect(s.results.pageSize).toBe(200)
    expect(s.formatting.keywordCase).toBe('lower')
  })

  it('repairs a hand-edited file on read and write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'odg-settings-'))
    const file = join(dir, 'app.json')
    await writeFile(file, JSON.stringify({ settings: { editor: { fontSize: 'huge' }, results: { pageSize: 0 } } }))
    const { svc } = await open(dir)
    expect(svc.get().editor.fontSize).toBe(DEFAULT_SETTINGS.editor.fontSize)
    expect(svc.get().results.pageSize).toBe(10)
    await svc.set({ theme: 'solarized-light' })
    const stored = JSON.parse(await readFile(file, 'utf8')).settings
    expect(stored.editor.fontSize).toBe(DEFAULT_SETTINGS.editor.fontSize)
    expect(stored.theme).toBe('solarized-light')
  })
})
