import { create } from 'zustand'
import { DEFAULT_SETTINGS, mergeSettings } from '@shared/models/settings'
import type { AppSettings, SettingsPatch, ThemeName } from '@shared/models/settings'
import { useUiStore } from './ui'

interface SettingsState {
  settings: AppSettings
  loaded: boolean
  load: () => Promise<void>
  /** applied at once, then saved; a failed save rolls the change back */
  patch: (p: SettingsPatch) => Promise<void>
  setTheme: (theme: ThemeName) => Promise<void>
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settings: DEFAULT_SETTINGS,
  loaded: false,

  async load() {
    try {
      const s = await window.api.settings.get()
      set({ settings: s, loaded: true })
      applyTheme(s.theme)
    } catch {
      set({ loaded: true })
    }
  },

  async patch(p) {
    const before = get().settings
    const optimistic = mergeSettings(before, p)
    set({ settings: optimistic })
    applyTheme(optimistic.theme)
    try {
      const saved = await window.api.settings.set(p)
      set({ settings: saved })
      applyTheme(saved.theme)
    } catch (err) {
      set({ settings: before })
      applyTheme(before.theme)
      const message = err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err)
      useUiStore.getState().pushToast('error', 'Could not save settings: ' + message)
    }
  },

  async setTheme(theme) {
    await get().patch({ theme })
  }
}))

/** the page size new result tabs start with */
export function defaultPageSize(): number {
  return useSettingsStore.getState().settings.results.pageSize
}

export function applyTheme(theme: ThemeName): void {
  const norm = theme === 'dark' ? 'cyber-dark' : theme
  document.documentElement.dataset.theme = norm
}
