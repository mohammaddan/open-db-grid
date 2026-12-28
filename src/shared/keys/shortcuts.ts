// Keyboard shortcuts: the action list, default keys, the canonical combo
// format ("Ctrl+Shift+E"), keys we refuse, conflicts, and how saved overrides
// combine with the defaults. Pure: used by settings validation, the renderer
// and tests.

export const ACTION_IDS = [
  'execute',
  'executeAll',
  'executeSelection',
  'format',
  'newQuery',
  'closeTab',
  'palette',
  'searchConnections',
  'newConnection',
  'refreshExplorer',
  'history',
  'begin',
  'commit',
  'rollback',
  'explain',
  'explainAnalyze',
  'settings',
  'importData',
  'toggleOneTransaction',
  'openPlan',
  'editTable',
  'newTable',
  'compareSchemas',
  'exportTables',
  'tableFromFile'
] as const

export type ActionId = (typeof ACTION_IDS)[number]

export const isActionId = (v: unknown): v is ActionId => typeof v === 'string' && (ACTION_IDS as readonly string[]).includes(v)

/** built-in keys; an action may have none */
export const DEFAULT_SHORTCUTS: Record<ActionId, string[]> = {
  execute: ['Ctrl+Enter'],
  executeAll: ['Ctrl+Shift+Enter'],
  executeSelection: ['Ctrl+Alt+Enter'],
  format: ['Ctrl+Shift+F'],
  newQuery: ['Ctrl+T'],
  closeTab: ['Ctrl+W'],
  palette: ['Ctrl+Shift+P'],
  searchConnections: ['Ctrl+F'],
  newConnection: ['Ctrl+Shift+N'],
  refreshExplorer: ['Ctrl+Shift+R'],
  history: ['Ctrl+Shift+H'],
  begin: [],
  commit: [],
  rollback: [],
  explain: ['Ctrl+Shift+E'],
  explainAnalyze: ['Ctrl+Shift+A'],
  settings: ['Ctrl+,'],
  importData: [],
  toggleOneTransaction: [],
  editTable: [],
  newTable: [],
  compareSchemas: [],
  exportTables: [],
  tableFromFile: [],
  openPlan: []
}

/** user changes: an action's full key list (empty = no key); absent = defaults */
export type ShortcutOverrides = Partial<Record<ActionId, string[]>>

// ---------------------------------------------------------------------------
// Combos
// ---------------------------------------------------------------------------

export interface Combo {
  ctrl: boolean
  alt: boolean
  shift: boolean
  key: string
}

const NAMED_KEYS = [
  'Enter', 'Escape', 'Tab', 'Space', 'Backspace', 'Delete', 'Insert', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'
]
const PUNCTUATION = [',', '.', '/', ';', "'", '[', ']', '\\', '-', '=', '`']
const isFunctionKey = (k: string): boolean => /^F([1-9]|1[0-9]|2[0-4])$/.test(k)

/** "a" → "A", "esc" → "Escape"; null when not a key we support */
function canonicalKey(raw: string): string | null {
  if (raw.length === 1) {
    if (/[a-z0-9]/i.test(raw)) return raw.toUpperCase()
    return PUNCTUATION.includes(raw) ? raw : null
  }
  const lower = raw.toLowerCase()
  if (lower === 'esc') return 'Escape'
  if (lower === 'return') return 'Enter'
  if (lower === 'up' || lower === 'down' || lower === 'left' || lower === 'right') {
    return 'Arrow' + lower[0].toUpperCase() + lower.slice(1)
  }
  const named = NAMED_KEYS.find((k) => k.toLowerCase() === lower)
  if (named) return named
  const f = raw.toUpperCase()
  return isFunctionKey(f) ? f : null
}

/** "ctrl+shift+e" → { ctrl, shift, key: "E" }; null when invalid */
export function parseCombo(text: string): Combo | null {
  if (typeof text !== 'string' || text.trim() === '') return null
  // the key itself may be "+": split on "+" that has something after it
  const parts = text.trim().split(/\+(?=.)/)
  const combo: Combo = { ctrl: false, alt: false, shift: false, key: '' }
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim()
    const lower = p.toLowerCase()
    if (i < parts.length - 1) {
      if (lower === 'ctrl' || lower === 'control' || lower === 'mod' || lower === 'cmd' || lower === 'meta') combo.ctrl = true
      else if (lower === 'alt' || lower === 'option') combo.alt = true
      else if (lower === 'shift') combo.shift = true
      else return null
    } else {
      const key = canonicalKey(p)
      if (!key) return null
      combo.key = key
    }
  }
  return combo
}

export function formatCombo(c: Combo): string {
  return [c.ctrl && 'Ctrl', c.alt && 'Alt', c.shift && 'Shift', c.key].filter(Boolean).join('+')
}

/** canonical spelling, or null */
export function normalizeCombo(text: string): string | null {
  const c = parseCombo(text)
  return c ? formatCombo(c) : null
}

export interface KeyEventLike {
  key: string
  code?: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}

const CODE_PUNCTUATION: Record<string, string> = {
  Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']',
  Backslash: '\\', Minus: '-', Equal: '=', Backquote: '`'
}

/**
 * The combo a key press means, or null for a lone modifier. A typed Latin
 * letter or digit (or unshifted punctuation) is the key, as the browser and
 * the SQL editor see it: Ctrl+Z on AZERTY is Ctrl+Z, wherever Z sits. When
 * the character is something else (Cyrillic, Persian, "&" on AZERTY's 1, "<"
 * from Shift+,), the key's position decides: Ctrl+ф is Ctrl+A.
 */
export function comboFromEvent(e: KeyEventLike, mac = false): string | null {
  if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'OS', 'Hyper', 'Super'].includes(e.key)) return null
  let key: string | null = null
  const code = e.code ?? ''
  if (/^[a-z0-9]$/i.test(e.key)) key = e.key.toUpperCase()
  else if (!e.shiftKey && PUNCTUATION.includes(e.key)) key = e.key
  else if (/^Key[A-Z]$/.test(code)) key = code.slice(3)
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5)
  else if (CODE_PUNCTUATION[code]) key = CODE_PUNCTUATION[code]
  else if (code === 'NumpadEnter') key = 'Enter'
  else key = canonicalKey(e.key === ' ' ? 'Space' : e.key)
  if (!key) return null
  return formatCombo({ ctrl: mac ? e.metaKey : e.ctrlKey, alt: e.altKey, shift: e.shiftKey, key })
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/** text-editing keys every input and the SQL editor rely on */
const RESERVED: Record<string, string> = {
  'Ctrl+C': 'copy',
  'Ctrl+X': 'cut',
  'Ctrl+V': 'paste',
  'Ctrl+Z': 'undo',
  'Ctrl+Shift+Z': 'redo',
  'Ctrl+Y': 'redo',
  'Ctrl+A': 'select all'
}

/** why a combo can't be a shortcut, or null when it can */
export function refusedReason(text: string): string | null {
  const c = parseCombo(text)
  if (!c) return 'That key is not supported.'
  const combo = formatCombo(c)
  if (RESERVED[combo]) return `${combo} is kept for ${RESERVED[combo]}.`
  if (!c.ctrl && !c.alt && !isFunctionKey(c.key)) {
    return c.shift || c.key.length === 1 || ['Enter', 'Escape', 'Tab', 'Space', 'Backspace', 'Delete'].includes(c.key)
      ? 'Add Ctrl or Alt: this key is needed for typing.'
      : 'Add Ctrl or Alt: this key is needed for moving around.'
  }
  if (c.key === 'Escape') return 'Escape is kept for closing dialogs.'
  if (c.key === 'Tab' && !c.ctrl) return 'Tab is kept for moving between fields.'
  return null
}

// ---------------------------------------------------------------------------
// Overrides
// ---------------------------------------------------------------------------

/** saved overrides from disk: unknown actions, bad or refused keys and duplicates dropped */
export function normalizeOverrides(raw: unknown): ShortcutOverrides {
  const out: ShortcutOverrides = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const taken = new Set<string>()
  for (const [id, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!isActionId(id) || !Array.isArray(list)) continue
    const keys: string[] = []
    for (const item of list) {
      const combo = typeof item === 'string' ? normalizeCombo(item) : null
      // one action per key: the first saved one keeps it
      if (!combo || refusedReason(combo) || taken.has(combo)) continue
      taken.add(combo)
      keys.push(combo)
    }
    out[id] = keys
  }
  return out
}

/**
 * The keys in effect. An override replaces an action's defaults; a key the
 * user gave to one action is removed from any other action's defaults.
 */
export function resolveShortcuts(overrides: ShortcutOverrides): Record<ActionId, string[]> {
  const claimed = new Set<string>()
  for (const id of ACTION_IDS) for (const k of overrides[id] ?? []) claimed.add(k)
  const out = {} as Record<ActionId, string[]>
  for (const id of ACTION_IDS) {
    out[id] = overrides[id] ? [...overrides[id]!] : DEFAULT_SHORTCUTS[id].filter((k) => !claimed.has(k))
  }
  return out
}

/** combo → the action it runs */
export function shortcutIndex(bindings: Record<ActionId, string[]>): Map<string, ActionId> {
  const index = new Map<string, ActionId>()
  for (const id of ACTION_IDS) for (const k of bindings[id]) if (!index.has(k)) index.set(k, id)
  return index
}

/** the action already using a combo, other than `except` */
export function conflictFor(bindings: Record<ActionId, string[]>, combo: string, except?: ActionId): ActionId | null {
  for (const id of ACTION_IDS) if (id !== except && bindings[id].includes(combo)) return id
  return null
}

/**
 * New overrides after giving `combo` to `action` (taking it from `from`, if
 * set) or removing it. Lists equal to the defaults are dropped, so later
 * changes to defaults still reach users who never changed that action.
 */
export function withShortcut(
  overrides: ShortcutOverrides,
  change:
    | { type: 'add'; action: ActionId; combo: string; from?: ActionId | null }
    | { type: 'remove'; action: ActionId; combo: string }
    | { type: 'reset'; action: ActionId }
): ShortcutOverrides {
  const current = resolveShortcuts(overrides)
  const next: ShortcutOverrides = { ...overrides }
  const set = (id: ActionId, keys: string[]): void => {
    next[id] = keys
  }
  if (change.type === 'reset') {
    delete next[change.action]
  } else if (change.type === 'remove') {
    set(change.action, current[change.action].filter((k) => k !== change.combo))
  } else {
    if (change.from) set(change.from, current[change.from].filter((k) => k !== change.combo))
    if (!current[change.action].includes(change.combo)) set(change.action, [...current[change.action], change.combo])
  }
  // drop lists that are just the defaults again (and keep them in effect)
  for (const id of ACTION_IDS) {
    const list = next[id]
    if (list && sameKeys(list, DEFAULT_SHORTCUTS[id]) && sameKeys(resolveShortcuts({ ...next, [id]: undefined })[id], list)) {
      delete next[id]
    }
  }
  return next
}

const sameKeys = (a: string[], b: string[]): boolean => a.length === b.length && a.every((k, i) => k === b[i])

/** how a combo is shown: "Ctrl+Shift+E", Enter as ↵ when compact */
export function displayCombo(combo: string, compact = false): string {
  return compact ? combo.replace(/Enter$/, '↵') : combo
}

// ---------------------------------------------------------------------------
// The SQL editor's own keys
// ---------------------------------------------------------------------------

/** text keys of the SQL editor (CodeMirror); they stay with the editor unless the user assigns them */
export const EDITOR_KEYS: Record<string, string> = {
  'Ctrl+F': 'find',
  'Ctrl+G': 'find next',
  'Ctrl+Shift+G': 'find previous',
  F3: 'find next',
  'Shift+F3': 'find previous',
  'Ctrl+Shift+L': 'select all matches',
  'Ctrl+Alt+G': 'go to line',
  'Ctrl+D': 'select next match',
  'Ctrl+U': 'undo selection',
  'Alt+U': 'redo selection',
  'Ctrl+I': 'select enclosing syntax',
  'Ctrl+[': 'indent less',
  'Ctrl+]': 'indent more',
  'Ctrl+Alt+\\': 'indent selection',
  'Ctrl+Shift+K': 'delete line',
  'Ctrl+Shift+\\': 'go to matching bracket',
  'Ctrl+/': 'toggle comment',
  'Alt+Shift+A': 'toggle block comment',
  'Ctrl+M': 'toggle Tab focus mode',
  'Ctrl+Space': 'autocomplete',
  'Alt+L': 'select line',
  'Alt+ArrowUp': 'move line up',
  'Alt+ArrowDown': 'move line down',
  'Alt+Shift+ArrowUp': 'copy line up',
  'Alt+Shift+ArrowDown': 'copy line down',
  'Ctrl+Alt+ArrowUp': 'add cursor above',
  'Ctrl+Alt+ArrowDown': 'add cursor below',
  'Ctrl+Shift+[': 'fold',
  'Ctrl+Shift+]': 'unfold',
  'Ctrl+Alt+[': 'fold all',
  'Ctrl+Alt+]': 'unfold all'
}

/** inside the SQL editor: does the editor handle this key instead of a shortcut? */
export function editorKeepsKey(combo: string, overrides: ShortcutOverrides): boolean {
  const name = EDITOR_KEYS[normalizeCombo(combo) ?? combo]
  if (!name) return false
  // only a key the user chose themselves (not a default kept in a changed list) takes it from the editor
  return !ACTION_IDS.some((id) => overrides[id]?.includes(combo) && !DEFAULT_SHORTCUTS[id].includes(combo))
}
