// One-time move of renderer storage from the old "dbforge" keys.

import { describe, expect, it } from 'vitest'
import { LEGACY_KEYS, STORAGE_KEYS, migrateLegacyStorage, type StorageLike } from '@shared/storageKeys'

class MemoryStorage implements StorageLike {
  data = new Map<string, string>()
  getItem(k: string): string | null {
    return this.data.has(k) ? (this.data.get(k) as string) : null
  }
  setItem(k: string, v: string): void {
    this.data.set(k, v)
  }
  removeItem(k: string): void {
    this.data.delete(k)
  }
}

describe('migrateLegacyStorage', () => {
  it('moves every old key to its new name', () => {
    const s = new MemoryStorage()
    LEGACY_KEYS.forEach(([from], i) => s.setItem(from, 'v' + i))
    const moved = migrateLegacyStorage(s)
    expect(moved).toHaveLength(LEGACY_KEYS.length)
    LEGACY_KEYS.forEach(([from, to], i) => {
      expect(s.getItem(to)).toBe('v' + i)
      expect(s.getItem(from)).toBeNull()
    })
  })

  it('never overwrites a value already saved under the new name', () => {
    const s = new MemoryStorage()
    s.setItem('dbforge_editor_sessions_v1', 'old')
    s.setItem(STORAGE_KEYS.editorSessions, 'new')
    expect(migrateLegacyStorage(s)).toEqual([])
    expect(s.getItem(STORAGE_KEYS.editorSessions)).toBe('new')
    expect(s.getItem('dbforge_editor_sessions_v1')).toBeNull()
  })

  it('does nothing the second time and leaves other keys alone', () => {
    const s = new MemoryStorage()
    s.setItem('dbforge_last_selected_connection', 'c1')
    s.setItem('unrelated', 'x')
    migrateLegacyStorage(s)
    const snapshot = new Map(s.data)
    expect(migrateLegacyStorage(s)).toEqual([])
    expect(s.data).toEqual(snapshot)
    expect(s.getItem('unrelated')).toBe('x')
  })

  it('keeps the old key if the new one cannot be written', () => {
    const s = new MemoryStorage()
    s.setItem('dbforge_editor_sessions_v1', 'tabs')
    s.setItem = () => {
      throw new Error('QuotaExceededError')
    }
    expect(migrateLegacyStorage(s)).toEqual([])
    expect(s.getItem('dbforge_editor_sessions_v1')).toBe('tabs')
  })
})
