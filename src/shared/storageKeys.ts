// Renderer localStorage keys, and the one-time move from the old "dbforge"
// names so open tabs, layout and the selected connection survive the rename.
// The renderer runs the move in lib/storageKeys.ts.

export const STORAGE_KEYS = {
  editorSessions: 'odg_editor_sessions_v1',
  lastSelectedConnection: 'odg_last_selected_connection'
} as const

/** autoSaveId values for react-resizable-panels (stored as `react-resizable-panels:<id>`) */
export const PANEL_IDS = {
  main: 'odg-main',
  left: 'odg-left',
  editorSplit: 'odg-editor-split'
} as const

const PANEL_PREFIX = 'react-resizable-panels:'

/** old key → new key */
export const LEGACY_KEYS: ReadonlyArray<readonly [string, string]> = [
  ['dbforge_editor_sessions_v1', STORAGE_KEYS.editorSessions],
  ['dbforge_last_selected_connection', STORAGE_KEYS.lastSelectedConnection],
  [PANEL_PREFIX + 'dbforge-main', PANEL_PREFIX + PANEL_IDS.main],
  [PANEL_PREFIX + 'dbforge-left', PANEL_PREFIX + PANEL_IDS.left],
  [PANEL_PREFIX + 'dbforge-editor-split', PANEL_PREFIX + PANEL_IDS.editorSplit]
]

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/**
 * Copies each old key to its new name unless the new one already exists, then
 * removes the old key. Safe to run any number of times. Returns the keys moved.
 */
export function migrateLegacyStorage(storage: StorageLike): string[] {
  const moved: string[] = []
  for (const [from, to] of LEGACY_KEYS) {
    try {
      const value = storage.getItem(from)
      if (value === null) continue
      if (storage.getItem(to) === null) {
        storage.setItem(to, value)
        moved.push(to)
      }
      storage.removeItem(from)
    } catch {
      // storage full or unavailable: keep the old key, try again next start
    }
  }
  return moved
}

