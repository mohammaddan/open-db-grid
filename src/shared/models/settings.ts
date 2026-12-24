import type { ExportNull } from './result'
import { normalizeOverrides, type ShortcutOverrides } from '../keys/shortcuts'

export type ThemeName =
  | 'cyber-dark'
  | 'midnight-sapphire'
  | 'linear-titanium'
  | 'amber-carbon'
  | 'emerald-matrix'
  | 'dracula-amethyst'
  | 'nordic-frost'
  | 'tokyo-night'
  | 'catppuccin-mocha'
  | 'gruvbox-dark'
  | 'solarized-dark'
  | 'monokai-pro'
  | 'github-dark'
  | 'rose-pine-dawn'
  | 'solarized-light'
  | 'light'
  | 'dark'

export interface ThemeDefinition {
  id: ThemeName
  name: string
  category: 'Dark' | 'Light'
  accentColor: string
  secondaryAccent: string
  previewBg: string
  description: string
}

export const AVAILABLE_THEMES: ThemeDefinition[] = [
  {
    id: 'cyber-dark',
    name: 'Obsidian Cyber',
    category: 'Dark',
    accentColor: '#06b6d4',
    secondaryAccent: '#8b5cf6',
    previewBg: '#0b0f17',
    description: 'Deep obsidian space slate with neon electric cyan and vivid violet accents.'
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    category: 'Dark',
    accentColor: '#7aa2f7',
    secondaryAccent: '#bb9af7',
    previewBg: '#1a1b26',
    description: 'Sleek Tokyo nightscapes with cool indigo slate, neon cyan, electric blue, and purple.'
  },
  {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    category: 'Dark',
    accentColor: '#cba6f7',
    secondaryAccent: '#89b4fa',
    previewBg: '#1e1e2e',
    description: 'Soothing pastel mocha palette with velvety mauve, lavender, peach, and soft teal accents.'
  },
  {
    id: 'midnight-sapphire',
    name: 'Midnight Sapphire',
    category: 'Dark',
    accentColor: '#38bdf8',
    secondaryAccent: '#3b82f6',
    previewBg: '#070d1a',
    description: 'Deep oceanic midnight navy with luminous sapphire blue and sky highlights.'
  },
  {
    id: 'linear-titanium',
    name: 'Linear Titanium',
    category: 'Dark',
    accentColor: '#10b981',
    secondaryAccent: '#6366f1',
    previewBg: '#121316',
    description: 'Minimalist matte titanium graphite with emerald green and cool steel accents.'
  },
  {
    id: 'monokai-pro',
    name: 'Monokai Pro',
    category: 'Dark',
    accentColor: '#ffd866',
    secondaryAccent: '#ff6188',
    previewBg: '#221f22',
    description: 'Sleek matte charcoal with vibrant Monokai spectrum yellow, pink, mint, and cyan.'
  },
  {
    id: 'dracula-amethyst',
    name: 'Dracula Amethyst',
    category: 'Dark',
    accentColor: '#e879f9',
    secondaryAccent: '#a855f7',
    previewBg: '#13111c',
    description: 'Gothic deep amethyst purple night with vibrant orchid magenta and lilac.'
  },
  {
    id: 'gruvbox-dark',
    name: 'Gruvbox Dark',
    category: 'Dark',
    accentColor: '#fe8019',
    secondaryAccent: '#fabd2f',
    previewBg: '#282828',
    description: 'Warm retro groove with rich earthy charcoal, bright amber orange, forest olive, and gold.'
  },
  {
    id: 'nordic-frost',
    name: 'Nordic Frost',
    category: 'Dark',
    accentColor: '#88c0d0',
    secondaryAccent: '#81a1c1',
    previewBg: '#14171e',
    description: 'Arctic glacial slate with crystalline frosty cyan and polar blue tones.'
  },
  {
    id: 'solarized-dark',
    name: 'Solarized Dark',
    category: 'Dark',
    accentColor: '#2aa198',
    secondaryAccent: '#268bd2',
    previewBg: '#002b36',
    description: 'Timeless optical-engineered solarized palette with deep cyan-teal and amber highlights.'
  },
  {
    id: 'emerald-matrix',
    name: 'Emerald Matrix',
    category: 'Dark',
    accentColor: '#00e676',
    secondaryAccent: '#10b981',
    previewBg: '#07100d',
    description: 'High-contrast cyber matrix dark with vivid fluorescent emerald highlights.'
  },
  {
    id: 'amber-carbon',
    name: 'Amber Carbon',
    category: 'Dark',
    accentColor: '#f59e0b',
    secondaryAccent: '#fbbf24',
    previewBg: '#141416',
    description: 'Warm carbon charcoal slate with radiant amber gold and brass highlights.'
  },
  {
    id: 'github-dark',
    name: 'GitHub Dark',
    category: 'Dark',
    accentColor: '#58a6ff',
    secondaryAccent: '#bc8cff',
    previewBg: '#0d1117',
    description: 'Crisp GitHub-inspired developer dark slate with vivid blue, green, and coral highlights.'
  },
  {
    id: 'light',
    name: 'Clean Light',
    category: 'Light',
    accentColor: '#0284c7',
    secondaryAccent: '#7c3aed',
    previewBg: '#f8fafc',
    description: 'Ultra-crisp high-contrast daylight theme with azure blue accents.'
  },
  {
    id: 'rose-pine-dawn',
    name: 'Rosé Pine Dawn',
    category: 'Light',
    accentColor: '#d7827e',
    secondaryAccent: '#907aa9',
    previewBg: '#faf4ed',
    description: 'Warm, cozy parchment daylight theme with soft rose, pine teal, iris, and gold hues.'
  },
  {
    id: 'solarized-light',
    name: 'Solarized Light',
    category: 'Light',
    accentColor: '#268bd2',
    secondaryAccent: '#2aa198',
    previewBg: '#fdf6e3',
    description: 'Precision-engineered solarized daylight palette with warm ivory paper, azure, and cyan.'
  }
]

export type KeywordCase = 'upper' | 'lower' | 'preserve'

export interface FormattingSettings {
  indent: string
  keywordCase: KeywordCase
  linesBetweenQueries: number
}

export interface ProtectionSettings {
  /** show a confirmation dialog before dangerous statements (DROP/TRUNCATE/DELETE-no-where) */
  confirmDangerous: boolean
  /** when true, DROP/TRUNCATE are refused outright from the editor on every connection */
  blockDestructiveDDL: boolean
}

export interface ResultSettings {
  pageSize: number
  /** results keep at most this many loaded pages in the grid */
  maxLoadedRows: number
  fetchMoreThreshold: number
  /** NULL in CSV and TSV exports: an empty cell or the word NULL */
  exportNull: ExportNull
}

export interface EditorSettings {
  fontSize: number
  tabSize: number
  /** when false, results are read-only for ALL connections */
  allowResultEditing: boolean
  /** Run All wraps a script in one transaction (each tab can change it) */
  oneTransaction: boolean
}

export type ProductionTint = 'frame' | 'band' | 'off'

export interface AppearanceSettings {
  /** production tabs: band across the top and a frame, the band only, or nothing */
  productionTint: ProductionTint
  /** a prod/production tag tints the window like the production box */
  tintFromTags: boolean
}

export interface UpdateSettings {
  /** check GitHub releases at start and every few hours */
  autoCheck: boolean
}

export interface AppSettings {
  version: number
  theme: ThemeName
  formatting: FormattingSettings
  protection: ProtectionSettings
  results: ResultSettings
  editor: EditorSettings
  appearance: AppearanceSettings
  updates: UpdateSettings
  /** keyboard shortcuts the user changed (absent actions use the defaults) */
  shortcuts: ShortcutOverrides
  /** last-active connection shown in the sidebar */
  lastActiveConnectionId?: string
  /** sidebar section widths (px) */
  layout: {
    sidebarWidth: number
    explorerWidth: number
    editorResultSplit: number
  }
}

export const DEFAULT_SETTINGS: AppSettings = {
  version: 1,
  theme: 'dark',
  formatting: { indent: '    ', keywordCase: 'upper', linesBetweenQueries: 2 },
  protection: { confirmDangerous: true, blockDestructiveDDL: false },
  results: { pageSize: 500, maxLoadedRows: 500_000, fetchMoreThreshold: 200, exportNull: 'empty' },
  editor: { fontSize: 13, tabSize: 4, allowResultEditing: true, oneTransaction: false },
  appearance: { productionTint: 'frame', tintFromTags: true },
  updates: { autoCheck: true },
  shortcuts: {},
  layout: { sidebarWidth: 300, explorerWidth: 280, editorResultSplit: 55 }
}
// ---------------------------------------------------------------------------
// Validation: every settings write and read goes through normalizeSettings,
// so a hand-edited file, an old version or a bad patch can't break the app.
// ---------------------------------------------------------------------------

/** a change to some settings: any section may carry only the fields that change */
export type SettingsPatch = {
  [K in keyof AppSettings]?: AppSettings[K] extends object ? Partial<AppSettings[K]> : AppSettings[K]
}

export const SETTINGS_LIMITS = {
  fontSize: { min: 9, max: 28 },
  tabSize: { min: 1, max: 8 },
  pageSize: { min: 10, max: 5000 },
  maxLoadedRows: { min: 1000, max: 5_000_000 },
  linesBetweenQueries: { min: 0, max: 5 }
} as const

export const INDENT_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '  ', label: '2 spaces' },
  { value: '    ', label: '4 spaces' },
  { value: '\t', label: 'Tab' }
]

const KEYWORD_CASES: KeywordCase[] = ['upper', 'lower', 'preserve']
const PRODUCTION_TINTS: ProductionTint[] = ['frame', 'band', 'off']

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function int(v: unknown, fallback: number, lim: { min: number; max: number }): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(lim.max, Math.max(lim.min, Math.round(n)))
}

const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback)

export function isThemeName(v: unknown): v is ThemeName {
  return v === 'dark' || AVAILABLE_THEMES.some((t) => t.id === v)
}

/** a complete, valid AppSettings from anything (missing or bad fields take the default) */
export function normalizeSettings(raw: unknown): AppSettings {
  const d = DEFAULT_SETTINGS
  const r = isObj(raw) ? raw : {}
  const ed = isObj(r.editor) ? r.editor : {}
  const res = isObj(r.results) ? r.results : {}
  const fmt = isObj(r.formatting) ? r.formatting : {}
  const pro = isObj(r.protection) ? r.protection : {}
  const lay = isObj(r.layout) ? r.layout : {}
  const upd = isObj(r.updates) ? r.updates : {}
  const app = isObj(r.appearance) ? r.appearance : {}

  const pageSize = int(res.pageSize, d.results.pageSize, SETTINGS_LIMITS.pageSize)
  const indent = INDENT_OPTIONS.some((o) => o.value === fmt.indent) ? (fmt.indent as string) : d.formatting.indent
  const out: AppSettings = {
    version: d.version,
    theme: isThemeName(r.theme) ? r.theme : d.theme,
    formatting: {
      indent,
      keywordCase: KEYWORD_CASES.includes(fmt.keywordCase as KeywordCase)
        ? (fmt.keywordCase as KeywordCase)
        : d.formatting.keywordCase,
      linesBetweenQueries: int(fmt.linesBetweenQueries, d.formatting.linesBetweenQueries, SETTINGS_LIMITS.linesBetweenQueries)
    },
    protection: {
      confirmDangerous: bool(pro.confirmDangerous, d.protection.confirmDangerous),
      blockDestructiveDDL: bool(pro.blockDestructiveDDL, d.protection.blockDestructiveDDL)
    },
    results: {
      pageSize,
      // never below one page
      maxLoadedRows: Math.max(pageSize, int(res.maxLoadedRows, d.results.maxLoadedRows, SETTINGS_LIMITS.maxLoadedRows)),
      fetchMoreThreshold: int(res.fetchMoreThreshold, d.results.fetchMoreThreshold, { min: 0, max: 10_000 }),
      exportNull: res.exportNull === 'word' ? 'word' : 'empty'
    },
    editor: {
      fontSize: int(ed.fontSize, d.editor.fontSize, SETTINGS_LIMITS.fontSize),
      tabSize: int(ed.tabSize, d.editor.tabSize, SETTINGS_LIMITS.tabSize),
      allowResultEditing: bool(ed.allowResultEditing, d.editor.allowResultEditing),
      oneTransaction: bool(ed.oneTransaction, d.editor.oneTransaction)
    },
    appearance: {
      productionTint: PRODUCTION_TINTS.includes(app.productionTint as ProductionTint)
        ? (app.productionTint as ProductionTint)
        : d.appearance.productionTint,
      tintFromTags: bool(app.tintFromTags, d.appearance.tintFromTags)
    },
    updates: {
      autoCheck: bool(upd.autoCheck, d.updates.autoCheck)
    },
    shortcuts: normalizeOverrides(r.shortcuts),
    layout: {
      sidebarWidth: int(lay.sidebarWidth, d.layout.sidebarWidth, { min: 120, max: 2000 }),
      explorerWidth: int(lay.explorerWidth, d.layout.explorerWidth, { min: 120, max: 2000 }),
      editorResultSplit: int(lay.editorResultSplit, d.layout.editorResultSplit, { min: 5, max: 95 })
    }
  }
  if (typeof r.lastActiveConnectionId === 'string') out.lastActiveConnectionId = r.lastActiveConnectionId
  return out
}

/** apply a patch section by section: changing one field keeps its siblings */
export function mergeSettings(current: AppSettings, patch: SettingsPatch | unknown): AppSettings {
  if (!isObj(patch)) return normalizeSettings(current)
  const next: Record<string, unknown> = { ...current }
  for (const [key, value] of Object.entries(patch)) {
    const cur = (current as unknown as Record<string, unknown>)[key]
    // shortcuts are replaced whole: a merge could never remove a key
    next[key] = key !== 'shortcuts' && isObj(cur) && isObj(value) ? { ...cur, ...value } : value
  }
  return normalizeSettings(next)
}
