// Shortcut model: combo spelling, key events, refused keys, saved overrides,
// conflicts and how changes are stored.

import { describe, expect, it } from 'vitest'
import {
  ACTION_IDS,
  DEFAULT_SHORTCUTS,
  comboFromEvent,
  conflictFor,
  normalizeCombo,
  normalizeOverrides,
  refusedReason,
  resolveShortcuts,
  shortcutIndex,
  withShortcut
} from '@shared/keys/shortcuts'

const ev = (key: string, code: string, mods: Partial<{ ctrl: boolean; alt: boolean; shift: boolean; meta: boolean }> = {}) => ({
  key,
  code,
  ctrlKey: !!mods.ctrl,
  altKey: !!mods.alt,
  shiftKey: !!mods.shift,
  metaKey: !!mods.meta
})

describe('combos', () => {
  it('spells combos one way', () => {
    expect(normalizeCombo('shift+ctrl+e')).toBe('Ctrl+Shift+E')
    expect(normalizeCombo('Mod-Enter'.replace('-', '+'))).toBe('Ctrl+Enter')
    expect(normalizeCombo('alt+f5')).toBe('Alt+F5')
    expect(normalizeCombo('ctrl+,')).toBe('Ctrl+,')
    expect(normalizeCombo('ctrl+esc')).toBe('Ctrl+Escape')
    expect(normalizeCombo('ctrl+')).toBeNull()
    expect(normalizeCombo('hyper+x')).toBeNull()
    expect(normalizeCombo('ctrl+é')).toBeNull()
  })

  it('reads key events by physical key', () => {
    expect(comboFromEvent(ev('E', 'KeyE', { ctrl: true, shift: true }))).toBe('Ctrl+Shift+E')
    // Shift changes the character, not the shortcut
    expect(comboFromEvent(ev('<', 'Comma', { ctrl: true, shift: true }))).toBe('Ctrl+Shift+,')
    // other keyboard layouts: the key in the same place
    expect(comboFromEvent(ev('ф', 'KeyA', { ctrl: true }))).toBe('Ctrl+A')
    // other Latin layouts: the typed letter, like the editor and copy/paste see it
    expect(comboFromEvent(ev('z', 'KeyW', { ctrl: true }))).toBe('Ctrl+Z') // AZERTY
    expect(comboFromEvent(ev(',', 'KeyW', { ctrl: true }))).toBe('Ctrl+,') // Dvorak
    expect(comboFromEvent(ev('&', 'Digit1', { ctrl: true }))).toBe('Ctrl+1') // AZERTY digits
    expect(comboFromEvent(ev('Enter', 'NumpadEnter', { ctrl: true }))).toBe('Ctrl+Enter')
    expect(comboFromEvent(ev('F5', 'F5'))).toBe('F5')
    expect(comboFromEvent(ev('Control', 'ControlLeft', { ctrl: true }))).toBeNull()
    // macOS: Cmd is the Ctrl of shortcuts
    expect(comboFromEvent(ev('e', 'KeyE', { meta: true }), true)).toBe('Ctrl+E')
  })

  it('refuses keys needed for typing, editing and closing', () => {
    expect(refusedReason('E')).toMatch(/needed for typing/)
    expect(refusedReason('Shift+E')).toMatch(/needed for typing/)
    expect(refusedReason('Enter')).toMatch(/needed for typing/)
    expect(refusedReason('ArrowUp')).toMatch(/moving around/)
    expect(refusedReason('Ctrl+C')).toBe('Ctrl+C is kept for copy.')
    expect(refusedReason('Ctrl+Shift+Z')).toBe('Ctrl+Shift+Z is kept for redo.')
    expect(refusedReason('Ctrl+Escape')).toMatch(/closing dialogs/)
    expect(refusedReason('Alt+Tab')).toMatch(/moving between fields/)
    expect(refusedReason('F5')).toBeNull()
    expect(refusedReason('Ctrl+Shift+A')).toBeNull()
    expect(refusedReason('Alt+Enter')).toBeNull()
  })
})

describe('defaults', () => {
  it('every action has a default list and no two actions share a key', () => {
    const seen = new Map<string, string>()
    for (const id of ACTION_IDS) {
      expect(Array.isArray(DEFAULT_SHORTCUTS[id])).toBe(true)
      for (const k of DEFAULT_SHORTCUTS[id]) {
        expect(normalizeCombo(k)).toBe(k)
        expect(refusedReason(k)).toBeNull()
        expect(seen.get(k)).toBeUndefined()
        seen.set(k, id)
      }
    }
  })
})

describe('overrides', () => {
  it('loading drops unknown actions, bad, refused and repeated keys', () => {
    expect(
      normalizeOverrides({
        format: ['ctrl+alt+l', 'nonsense', 'Ctrl+C', 'Ctrl+Alt+L'],
        bogus: ['Ctrl+B'],
        history: 'Ctrl+H',
        begin: ['Ctrl+Alt+L', 'F7'],
        commit: []
      })
    ).toEqual({ format: ['Ctrl+Alt+L'], begin: ['F7'], commit: [] })
    expect(normalizeOverrides(null)).toEqual({})
    expect(normalizeOverrides(['x'])).toEqual({})
  })

  it('a key given to one action leaves the other action’s defaults', () => {
    const b = resolveShortcuts({ begin: ['Ctrl+T'] })
    expect(b.begin).toEqual(['Ctrl+T'])
    expect(b.newQuery).toEqual([])
    expect(shortcutIndex(b).get('Ctrl+T')).toBe('begin')
    expect(conflictFor(b, 'Ctrl+W', 'begin')).toBe('closeTab')
    expect(conflictFor(b, 'Ctrl+W', 'closeTab')).toBeNull()
  })

  it('stores only real changes', () => {
    let o = withShortcut({}, { type: 'add', action: 'begin', combo: 'Ctrl+Alt+B' })
    expect(o).toEqual({ begin: ['Ctrl+Alt+B'] })
    o = withShortcut(o, { type: 'remove', action: 'begin', combo: 'Ctrl+Alt+B' })
    // begin has no default key, so an empty list is the default: nothing stored
    expect(o).toEqual({})
    o = withShortcut(o, { type: 'remove', action: 'format', combo: 'Ctrl+Shift+F' })
    expect(o).toEqual({ format: [] })
    o = withShortcut(o, { type: 'reset', action: 'format' })
    expect(o).toEqual({})
  })

  it('moving a key takes it from the other action', () => {
    const o = withShortcut({}, { type: 'add', action: 'begin', combo: 'Ctrl+T', from: 'newQuery' })
    expect(o).toEqual({ begin: ['Ctrl+T'], newQuery: [] })
    const b = resolveShortcuts(o)
    expect(b.begin).toEqual(['Ctrl+T'])
    expect(b.newQuery).toEqual([])
    // giving it back restores the defaults: nothing stored
    const back = withShortcut(o, { type: 'add', action: 'newQuery', combo: 'Ctrl+T', from: 'begin' })
    expect(back).toEqual({})
  })
})

describe('SQL editor keys', () => {
  it('are spelled canonically', async () => {
    const { EDITOR_KEYS } = await import('@shared/keys/shortcuts')
    for (const k of Object.keys(EDITOR_KEYS)) expect(normalizeCombo(k)).toBe(k)
  })

  it('stay with the editor unless the user assigns them', async () => {
    const { editorKeepsKey } = await import('@shared/keys/shortcuts')
    // the default Ctrl+F (search connections) does not take find away from the editor
    expect(editorKeepsKey('Ctrl+F', {})).toBe(true)
    expect(editorKeepsKey('Ctrl+F', { format: ['Ctrl+F'], searchConnections: [] })).toBe(false)
    // adding F2 to Search Connections keeps its default Ctrl+F away from the editor's find
    expect(editorKeepsKey('Ctrl+F', { searchConnections: ['Ctrl+F', 'F2'] })).toBe(true)
    // run keys are ours
    expect(editorKeepsKey('Ctrl+Enter', {})).toBe(false)
    expect(editorKeepsKey('Ctrl+/', { format: ['Ctrl+/'] })).toBe(false)
  })
})

describe('settings', () => {
  it('loads saved shortcuts and replaces them whole on change', async () => {
    const { normalizeSettings, mergeSettings } = await import('@shared/models/settings')
    const s = normalizeSettings({ shortcuts: { format: ['ctrl+alt+l'], nope: ['F2'] } })
    expect(s.shortcuts).toEqual({ format: ['Ctrl+Alt+L'] })
    expect(normalizeSettings({}).shortcuts).toEqual({})
    // a reset removes the key instead of merging it back in
    expect(mergeSettings(s, { shortcuts: {} }).shortcuts).toEqual({})
    expect(mergeSettings(s, { shortcuts: { begin: ['F7'] } }).shortcuts).toEqual({ begin: ['F7'] })
    // other sections still merge field by field
    expect(mergeSettings(s, { editor: { fontSize: 15 } }).shortcuts).toEqual({ format: ['Ctrl+Alt+L'] })
  })
})

describe('hints in the UI', () => {
  it('no component hard-codes a key: hints come from the bindings', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const dir = join(__dirname, '../../src/renderer/src/components')
    const offenders: string[] = []
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.tsx'))) {
      readFileSync(join(dir, f), 'utf8')
        .split('\n')
        .forEach((line, i) => {
          // comments may mention keys; strings and JSX may not
          if (/^\s*(\/\/|\*|\{\/\*)/.test(line)) return
          if (line.includes('*/')) return
          // the grid's cell editor has its own fixed key, not a command
          if (f === 'CellEditor.tsx' && line.includes('(Shift+Enter)')) return
          if (/\b(Ctrl|Alt|Shift)\+[A-Z0-9,↵]/.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim()}`)
        })
    }
    expect(offenders).toEqual([])
  })
})
