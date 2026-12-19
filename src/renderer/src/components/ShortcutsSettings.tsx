// Settings → Shortcuts: every command with its keys. Click "+" and press a
// combination to add one; a key another command uses asks before moving it.

import { useEffect, useMemo, useState } from 'react'
import { Plus, RotateCcw, Search, X } from 'lucide-react'
import { useSettingsStore } from '@renderer/state/settings'
import { actions, suspendShortcuts } from '@renderer/lib/shortcuts'
import {
  ACTION_IDS,
  EDITOR_KEYS,
  comboFromEvent,
  conflictFor,
  refusedReason,
  resolveShortcuts,
  withShortcut,
  type ActionId
} from '@shared/keys/shortcuts'

type Notice = { action: ActionId; kind: 'error' | 'info'; text: string }
type Pending = { action: ActionId; combo: string; from: ActionId }

export function ShortcutsSettings(): JSX.Element {
  const overrides = useSettingsStore((s) => s.settings.shortcuts)
  const patch = useSettingsStore((s) => s.patch)
  const bindings = useMemo(() => resolveShortcuts(overrides), [overrides])
  const [query, setQuery] = useState('')
  const [recording, setRecording] = useState<ActionId | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)

  const save = (next: typeof overrides): void => void patch({ shortcuts: next })

  // while recording: the next key press is the new shortcut, nothing else sees it
  useEffect(() => {
    if (!recording) return
    suspendShortcuts(true)
    const onKey = (e: KeyboardEvent): void => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
        setRecording(null)
        return
      }
      const combo = comboFromEvent(e, navigator.platform.toUpperCase().includes('MAC'))
      if (!combo) return // a modifier on its own: keep waiting
      const refused = refusedReason(combo)
      if (refused) {
        setNotice({ action: recording, kind: 'error', text: refused })
        return
      }
      setRecording(null)
      if (bindings[recording].includes(combo)) {
        setNotice({ action: recording, kind: 'info', text: `${combo} is already set for this command.` })
        return
      }
      const owner = conflictFor(bindings, combo, recording)
      if (owner) {
        setPending({ action: recording, combo, from: owner })
        setNotice(null)
        return
      }
      save(withShortcut(overrides, { type: 'add', action: recording, combo }))
      setNotice(
        EDITOR_KEYS[combo]
          ? { action: recording, kind: 'info', text: `In the SQL editor, ${combo} now runs this instead of ${EDITOR_KEYS[combo]}.` }
          : null
      )
    }
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      suspendShortcuts(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording, bindings, overrides])

  const q = query.trim().toLowerCase()
  const shown = ACTION_IDS.filter(
    (id) => !q || actions[id].title.toLowerCase().includes(q) || bindings[id].some((k) => k.toLowerCase().includes(q))
  )

  return (
    <section className="shortcuts-settings">
      <h3>Shortcuts</h3>
      <div className="shortcuts-search">
        <Search size={12} />
        <input
          placeholder="Search commands or keys…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search shortcuts"
        />
      </div>
      <div className="shortcuts-list" role="list">
        {shown.map((id) => {
          const changed = overrides[id] !== undefined
          return (
            <div key={id} className={'shortcut-row' + (recording === id ? ' recording' : '')} role="listitem">
              <div className="shortcut-main">
                <span className="shortcut-title">
                  {actions[id].title}
                  {changed && <span className="shortcut-changed" title="Changed from the default">•</span>}
                </span>
                <span className="shortcut-keys">
                  {bindings[id].map((k) => (
                    <span key={k} className="shortcut-key">
                      <kbd>{k}</kbd>
                      <button
                        type="button"
                        title={`Remove ${k}`}
                        aria-label={`Remove ${k} from ${actions[id].title}`}
                        onClick={() => {
                          save(withShortcut(overrides, { type: 'remove', action: id, combo: k }))
                          setNotice(null)
                        }}
                      >
                        <X size={10} />
                      </button>
                    </span>
                  ))}
                  {bindings[id].length === 0 && recording !== id && <span className="shortcut-none">No key</span>}
                  {recording === id ? (
                    <span className="shortcut-recording">Press keys… (Esc cancels)</span>
                  ) : (
                    <button
                      type="button"
                      className="btn icon-only shortcut-add"
                      title="Add a shortcut"
                      aria-label={`Add a shortcut for ${actions[id].title}`}
                      onClick={() => {
                        setPending(null)
                        setNotice(null)
                        setRecording(id)
                      }}
                    >
                      <Plus size={12} />
                    </button>
                  )}
                  {changed && (
                    <button
                      type="button"
                      className="btn icon-only shortcut-add"
                      title="Back to the default keys"
                      aria-label={`Reset ${actions[id].title}`}
                      onClick={() => {
                        save(withShortcut(overrides, { type: 'reset', action: id }))
                        setNotice(null)
                      }}
                    >
                      <RotateCcw size={12} />
                    </button>
                  )}
                </span>
              </div>
              {pending?.action === id && (
                <div className="shortcut-notice conflict">
                  <span>
                    <kbd>{pending.combo}</kbd> is used by <strong>{actions[pending.from].title}</strong>.
                  </span>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => {
                      save(withShortcut(overrides, { type: 'add', action: id, combo: pending.combo, from: pending.from }))
                      setPending(null)
                    }}
                  >
                    Move it here
                  </button>
                  <button type="button" className="btn" onClick={() => setPending(null)}>
                    Cancel
                  </button>
                </div>
              )}
              {notice?.action === id && <div className={'shortcut-notice ' + notice.kind}>{notice.text}</div>}
            </div>
          )
        })}
        {shown.length === 0 && <div className="settings-hint">No command matches “{query}”.</div>}
      </div>
      <p className="settings-hint">
        Shortcuts work everywhere, including the SQL editor. The editor keeps its own text keys (find, comment, move
        line…) unless you give one of them to a command here.
      </p>
    </section>
  )
}
