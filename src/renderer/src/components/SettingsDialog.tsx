// Settings window: every user preference in one place. Changes apply at once
// and are saved through the settings store (validated in main as well).

import { useEffect, useMemo, useState } from 'react'
import { Check, Code2, Download, Keyboard, Palette, RotateCcw, Shield, Table2, Type, X } from 'lucide-react'
import { ShortcutsSettings } from './ShortcutsSettings'
import { useUpdatesStore } from '@renderer/state/updates'
import type { UpdateState } from '@shared/models/updates'
import { useUiStore } from '@renderer/state/ui'
import { useSettingsStore } from '@renderer/state/settings'
import {
  AVAILABLE_THEMES,
  DEFAULT_SETTINGS,
  INDENT_OPTIONS,
  SETTINGS_LIMITS,
  type KeywordCase,
  type ProductionTint
} from '@shared/models/settings'
import type { ExportNull } from '@shared/models/result'
import { formatSql } from '@shared/sql/formatter'

type SectionId = 'editor' | 'results' | 'formatting' | 'safety' | 'shortcuts' | 'appearance' | 'updates'

const SECTIONS: Array<{ id: SectionId; label: string; icon: JSX.Element }> = [
  { id: 'editor', label: 'Editor', icon: <Type size={14} /> },
  { id: 'results', label: 'Results', icon: <Table2 size={14} /> },
  { id: 'formatting', label: 'Formatting', icon: <Code2 size={14} /> },
  { id: 'safety', label: 'Safety', icon: <Shield size={14} /> },
  { id: 'shortcuts', label: 'Shortcuts', icon: <Keyboard size={14} /> },
  { id: 'appearance', label: 'Appearance', icon: <Palette size={14} /> },
  { id: 'updates', label: 'Updates', icon: <Download size={14} /> }
]

const PREVIEW_SQL =
  "select u.id, u.name, count(o.id) as orders from users u left join orders o on o.user_id = u.id where u.active = true group by u.id, u.name order by orders desc limit 10; select now();"

/**
 * Number input that keeps what is being typed and commits on blur / Enter,
 * clamped to its limits (so typing "14" never passes through a clamped "9").
 */
function NumberField(props: {
  id: string
  value: number
  min: number
  max: number
  step?: number
  suffix?: string
  onCommit: (n: number) => void
}): JSX.Element {
  const [draft, setDraft] = useState(String(props.value))
  useEffect(() => setDraft(String(props.value)), [props.value])
  const commit = (): void => {
    const n = Number(draft)
    if (!Number.isFinite(n) || draft.trim() === '') {
      setDraft(String(props.value))
      return
    }
    const clamped = Math.min(props.max, Math.max(props.min, Math.round(n)))
    setDraft(String(clamped))
    if (clamped !== props.value) props.onCommit(clamped)
  }
  return (
    <span className="settings-number">
      <input
        id={props.id}
        type="number"
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
        }}
      />
      {props.suffix && <span className="settings-suffix">{props.suffix}</span>}
      <span className="settings-range">
        {props.min.toLocaleString()}–{props.max.toLocaleString()}
      </span>
    </span>
  )
}

function Toggle(props: {
  id: string
  checked: boolean
  label: string
  hint: string
  onChange: (v: boolean) => void
}): JSX.Element {
  return (
    <label className="settings-toggle" htmlFor={props.id}>
      <input
        id={props.id}
        type="checkbox"
        checked={props.checked}
        onChange={(e) => props.onChange(e.target.checked)}
      />
      <span className="settings-toggle-text">
        <span className="settings-toggle-label">{props.label}</span>
        <span className="settings-hint">{props.hint}</span>
      </span>
    </label>
  )
}

export function SettingsDialog(): JSX.Element | null {
  const open = useUiStore((s) => s.settingsOpen)
  const close = useUiStore((s) => s.closeSettings)
  const settings = useSettingsStore((s) => s.settings)
  const patch = useSettingsStore((s) => s.patch)
  const [section, setSection] = useState<SectionId>('editor')

  const preview = useMemo(
    () => formatSql({ sql: PREVIEW_SQL, dialect: 'postgresql', settings: settings.formatting }).trimEnd(),
    [settings.formatting]
  )

  if (!open) return null

  const d = DEFAULT_SETTINGS
  const resetSection = (): void => {
    if (section === 'editor') void patch({ editor: d.editor })
    if (section === 'results') void patch({ results: d.results })
    if (section === 'formatting') void patch({ formatting: d.formatting })
    if (section === 'safety') void patch({ protection: d.protection })
    if (section === 'appearance') void patch({ theme: d.theme, appearance: d.appearance })
    if (section === 'updates') void patch({ updates: d.updates })
    if (section === 'shortcuts') void patch({ shortcuts: {} })
  }
  const resetAll = (): void => {
    useUiStore.getState().requestConfirm({
      title: 'Reset all settings?',
      message: 'Editor, results, formatting, safety, shortcuts, updates, theme and production tint go back to their defaults.',
      confirmLabel: 'Reset all',
      onConfirm: () =>
        void patch({
          editor: d.editor,
          results: d.results,
          formatting: d.formatting,
          protection: d.protection,
          updates: d.updates,
          shortcuts: {},
          theme: d.theme,
          appearance: d.appearance
        })
    })
  }

  const L = SETTINGS_LIMITS
  const currentTheme = settings.theme === 'dark' ? 'cyber-dark' : settings.theme

  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <div
        className="modal settings-dialog"
        role="dialog"
        aria-label="Settings"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="settings-header">
          <span className="settings-title">Settings</span>
          <span className="settings-saved">
            <Check size={12} /> Changes apply and save immediately
          </span>
          <button type="button" className="btn icon-only" onClick={close} title="Close (Esc)">
            <X size={14} />
          </button>
        </div>

        <div className="settings-body">
          <nav className="settings-nav">
            {SECTIONS.map((s) => (
              <button
                key={s.id}
                type="button"
                className={'settings-nav-item' + (section === s.id ? ' active' : '')}
                onClick={() => setSection(s.id)}
              >
                {s.icon}
                {s.label}
              </button>
            ))}
          </nav>

          <div className="settings-content">
            {section === 'editor' && (
              <section>
                <h3>Editor</h3>
                <div className="settings-row">
                  <label htmlFor="set-font">Font size</label>
                  <NumberField
                    id="set-font"
                    value={settings.editor.fontSize}
                    {...L.fontSize}
                    suffix="px"
                    onCommit={(fontSize) => void patch({ editor: { fontSize } })}
                  />
                </div>
                <div className="settings-row">
                  <label htmlFor="set-tab">Tab size</label>
                  <select
                    id="set-tab"
                    value={settings.editor.tabSize}
                    onChange={(e) => void patch({ editor: { tabSize: Number(e.target.value) } })}
                  >
                    {[...new Set([2, 4, 8, settings.editor.tabSize])]
                      .sort((a, b) => a - b)
                      .map((n) => (
                        <option key={n} value={n}>
                          {n} spaces
                        </option>
                      ))}
                  </select>
                </div>
                <Toggle
                  id="set-edit"
                  checked={settings.editor.allowResultEditing}
                  label="Allow editing results"
                  hint="Edit cells, add and delete rows in results that map to one table with a primary key. Turn off to make every result read-only."
                  onChange={(allowResultEditing) => void patch({ editor: { allowResultEditing } })}
                />
                <Toggle
                  id="set-onetxn"
                  checked={settings.editor.oneTransaction}
                  label="Run scripts as one transaction"
                  hint="Run All commits every statement together, or nothing if one fails. Locks are held until the script ends. Each tab can change it with the One transaction button; scripts with their own BEGIN and COMMIT run as written."
                  onChange={(oneTransaction) => void patch({ editor: { oneTransaction } })}
                />
              </section>
            )}

            {section === 'results' && (
              <section>
                <h3>Results</h3>
                <div className="settings-row">
                  <label htmlFor="set-page">Rows per page</label>
                  <NumberField
                    id="set-page"
                    value={settings.results.pageSize}
                    {...L.pageSize}
                    onCommit={(pageSize) => void patch({ results: { pageSize } })}
                  />
                </div>
                <p className="settings-hint indent">
                  Used by new table tabs and by query tabs on their first run. Tabs already showing results keep their size; change it in the page bar.
                </p>
                <div className="settings-row">
                  <label htmlFor="set-max">Max loaded rows</label>
                  <NumberField
                    id="set-max"
                    value={settings.results.maxLoadedRows}
                    min={Math.max(L.maxLoadedRows.min, settings.results.pageSize)}
                    max={L.maxLoadedRows.max}
                    step={1000}
                    onCommit={(maxLoadedRows) => void patch({ results: { maxLoadedRows } })}
                  />
                </div>
                <p className="settings-hint indent">
                  &ldquo;Load more&rdquo; stops here to keep the app responsive. Export a result to get every row.
                </p>
                <div className="settings-row">
                  <label htmlFor="set-null">NULL in CSV and TSV exports</label>
                  <select
                    id="set-null"
                    value={settings.results.exportNull}
                    onChange={(e) => void patch({ results: { exportNull: e.target.value as ExportNull } })}
                  >
                    <option value="empty">Empty cell</option>
                    <option value="word">The word NULL</option>
                  </select>
                </div>
                <p className="settings-hint indent">
                  An empty cell is imported as NULL again; empty text is written as &quot;&quot;. The word NULL is imported as text.
                </p>
              </section>
            )}

            {section === 'formatting' && (
              <section>
                <h3>Formatting</h3>
                <div className="settings-row">
                  <label htmlFor="set-indent">Indent</label>
                  <select
                    id="set-indent"
                    value={settings.formatting.indent}
                    onChange={(e) => void patch({ formatting: { indent: e.target.value } })}
                  >
                    {INDENT_OPTIONS.map((o) => (
                      <option key={o.label} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="settings-row">
                  <label htmlFor="set-case">Keyword case</label>
                  <select
                    id="set-case"
                    value={settings.formatting.keywordCase}
                    onChange={(e) =>
                      void patch({ formatting: { keywordCase: e.target.value as KeywordCase } })
                    }
                  >
                    <option value="upper">UPPER</option>
                    <option value="lower">lower</option>
                    <option value="preserve">As typed</option>
                  </select>
                </div>
                <div className="settings-row">
                  <label htmlFor="set-lines">Blank lines between queries</label>
                  <NumberField
                    id="set-lines"
                    value={settings.formatting.linesBetweenQueries}
                    {...L.linesBetweenQueries}
                    onCommit={(linesBetweenQueries) => void patch({ formatting: { linesBetweenQueries } })}
                  />
                </div>
                <div className="settings-preview-label">Preview</div>
                <pre className="settings-preview" style={{ tabSize: settings.editor.tabSize }}>
                  {preview}
                </pre>
              </section>
            )}

            {section === 'safety' && (
              <section>
                <h3>Safety</h3>
                <Toggle
                  id="set-confirm"
                  checked={settings.protection.confirmDangerous}
                  label="Confirm dangerous statements"
                  hint="Ask before running DROP, TRUNCATE, or DELETE / UPDATE without WHERE, and before deleting rows in the grid."
                  onChange={(confirmDangerous) => void patch({ protection: { confirmDangerous } })}
                />
                <Toggle
                  id="set-block"
                  checked={settings.protection.blockDestructiveDDL}
                  label="Block DROP and TRUNCATE"
                  hint="Refuse DROP and TRUNCATE from the editor on every connection."
                  onChange={(blockDestructiveDDL) => void patch({ protection: { blockDestructiveDDL } })}
                />
                <p className="settings-hint">
                  Production connections always ask before anything that changes data, and read-only connections
                  never allow it. Those are set per connection.
                </p>
              </section>
            )}

            {section === 'shortcuts' && <ShortcutsSettings />}

            {section === 'updates' && (
              <UpdatesSection
                autoCheck={settings.updates.autoCheck}
                onAutoCheck={(autoCheck) => void patch({ updates: { autoCheck } })}
              />
            )}

            {section === 'appearance' && (
              <section>
                <h3>Appearance</h3>
                <div className="settings-themes">
                  {AVAILABLE_THEMES.map((th) => (
                    <button
                      key={th.id}
                      type="button"
                      className={'settings-theme' + (currentTheme === th.id ? ' active' : '')}
                      onClick={() => void patch({ theme: th.id })}
                      title={th.description}
                    >
                      <span className="settings-theme-swatch" style={{ backgroundColor: th.previewBg }}>
                        <span style={{ backgroundColor: th.accentColor }} />
                        <span style={{ backgroundColor: th.secondaryAccent }} />
                      </span>
                      <span className="settings-theme-name">{th.name}</span>
                      <span className="settings-theme-cat">{th.category}</span>
                      {currentTheme === th.id && <Check size={13} className="settings-theme-check" />}
                    </button>
                  ))}
                </div>
                <h3 className="settings-subhead">Production connections</h3>
                <div className="settings-row">
                  <label htmlFor="set-prodtint">Window tint</label>
                  <select
                    id="set-prodtint"
                    value={settings.appearance.productionTint}
                    onChange={(e) => void patch({ appearance: { productionTint: e.target.value as ProductionTint } })}
                  >
                    <option value="frame">Band and frame</option>
                    <option value="band">Band only</option>
                    <option value="off">Off</option>
                  </select>
                </div>
                <span className="settings-hint indent">
                  While the active tab runs on a production connection, a band in its color crosses the top of the
                  window and a frame goes around it. Production tabs keep a colored top edge either way.
                </span>
                <Toggle
                  id="set-prodtags"
                  checked={settings.appearance.tintFromTags}
                  label="Treat prod/production tags as production"
                  hint="A connection tagged prod or production is tinted like one marked production. Only the production box asks before running statements."
                  onChange={(tintFromTags) => void patch({ appearance: { tintFromTags } })}
                />
              </section>
            )}
          </div>
        </div>

        <div className="settings-footer">
          <button type="button" className="btn" onClick={resetSection}>
            <RotateCcw size={12} /> Reset {SECTIONS.find((s) => s.id === section)?.label}
          </button>
          <button type="button" className="btn" onClick={resetAll}>
            Reset all
          </button>
          <div className="spacer" />
          <button type="button" className="btn primary" onClick={close}>
            Done
          </button>
        </div>
      </div>
    </div>
  )
}

function statusLine(s: UpdateState): string {
  switch (s.status) {
    case 'disabled':
      return 'Updates are off in development builds.'
    case 'idle':
      return 'Not checked yet.'
    case 'checking':
      return 'Checking…'
    case 'up-to-date':
      return 'You have the latest version.'
    case 'available':
      return s.error
        ? `Version ${s.latestVersion} is available. The download failed: ${s.error}`
        : `Version ${s.latestVersion} is available.`
    case 'downloading':
      return `Downloading version ${s.latestVersion}… ${s.percent ?? 0}%`
    case 'downloaded':
      return `Version ${s.latestVersion} is downloaded. Restart to update.`
    case 'error':
      return `Last check failed: ${s.error ?? 'unknown error'}`
  }
}

function UpdatesSection(props: { autoCheck: boolean; onAutoCheck: (v: boolean) => void }): JSX.Element {
  const state = useUpdatesStore((s) => s.state)
  const checking = useUpdatesStore((s) => s.checking)
  const checkNow = useUpdatesStore((s) => s.checkNow)
  const install = useUpdatesStore((s) => s.install)
  const openRelease = useUpdatesStore((s) => s.openRelease)
  const disabled = !state || state.status === 'disabled'
  const busy = checking || state?.status === 'checking' || state?.status === 'downloading'

  return (
    <section>
      <h3>Updates</h3>
      <div className="settings-row">
        <span className="settings-label">Current version</span>
        <span className="settings-value">{state?.currentVersion ?? '—'}</span>
      </div>
      <div className="settings-row">
        <span className="settings-label">Installed as</span>
        <span className="settings-value">
          {state?.kind === 'appimage'
            ? 'AppImage: updates download in the background and install when you restart'
            : state?.kind === 'package'
            ? 'System package (.deb): new versions are announced; install them from the release page'
            : 'Development build'}
        </span>
      </div>
      <div className="settings-row">
        <span className="settings-label">Status</span>
        <span className="settings-value">
          {state ? statusLine(state) : '—'}
          {state?.lastCheckedAt && (
            <span className="settings-hint">Last checked {new Date(state.lastCheckedAt).toLocaleString()}</span>
          )}
        </span>
      </div>
      <div className="settings-actions">
        <button type="button" className="btn" disabled={disabled || busy} onClick={() => void checkNow()}>
          {busy ? 'Checking…' : 'Check now'}
        </button>
        {state?.status === 'downloaded' && (
          <button type="button" className="btn primary" onClick={install}>
            Restart to update
          </button>
        )}
        {(state?.status === 'available' || state?.status === 'downloaded' || state?.status === 'error') && (
          <button type="button" className="btn" onClick={openRelease}>
            Open release page
          </button>
        )}
      </div>
      <Toggle
        id="set-autoupdate"
        checked={props.autoCheck}
        label="Check for updates automatically"
        hint="Checks this app's GitHub releases shortly after start and every 6 hours. Nothing is installed without your click."
        onChange={props.onAutoCheck}
      />
    </section>
  )
}
