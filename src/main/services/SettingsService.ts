import type { JsonStore } from '@main/persistence/Store'
import { mergeSettings, normalizeSettings } from '@shared/models/settings'
import type { AppSettings, SettingsPatch } from '@shared/models/settings'
import type { AppData } from './AppData'

export class SettingsService {
  constructor(private readonly store: JsonStore<AppData>) {}

  /** stored settings, completed with defaults and checked */
  get(): AppSettings {
    return normalizeSettings(this.store.data.settings)
  }

  /** merges per section and validates; the stored file is always complete */
  async set(patch: SettingsPatch): Promise<AppSettings> {
    this.store.data.settings = mergeSettings(this.get(), patch)
    await this.store.save()
    return this.get()
  }
}
