import { create } from 'zustand'
import type { UpdateState } from '@shared/models/updates'
import { useUiStore } from './ui'
import { pendingChangeCount, useEditorStore } from './editor'

interface UpdatesStore {
  state: UpdateState | null
  checking: boolean
  init: () => () => void
  /** "Check now": reports the outcome in a toast */
  checkNow: () => Promise<void>
  /** asks first, naming unsaved grid edits and open transactions */
  install: () => void
  openRelease: () => void
}

export const useUpdatesStore = create<UpdatesStore>((set, get) => ({
  state: null,
  checking: false,

  init() {
    void window.api.updates
      .state()
      .then((state) => set({ state }))
      .catch(() => undefined)
    return window.api.updates.onChange((state) => set({ state }))
  },

  async checkNow() {
    set({ checking: true })
    const toast = useUiStore.getState().pushToast
    try {
      const s = await window.api.updates.check()
      set({ state: s })
      if (s.status === 'up-to-date') toast('success', `You have the latest version (${s.currentVersion}).`)
      else if (s.status === 'error') toast('error', 'Update check failed: ' + (s.error ?? 'unknown error'))
      else if (s.status === 'available' && s.error) toast('error', 'Download failed: ' + s.error)
      else if (s.status === 'available') toast('info', `Version ${s.latestVersion} is available.`)
      else if (s.status === 'downloading') toast('info', `Downloading version ${s.latestVersion}…`)
      else if (s.status === 'downloaded') toast('info', `Version ${s.latestVersion} is ready. Restart to update.`)
    } catch (err) {
      toast('error', 'Update check failed: ' + (err instanceof Error ? err.message : String(err)))
    } finally {
      set({ checking: false })
    }
  },

  install() {
    const version = get().state?.latestVersion ?? 'the new version'
    const editor = useEditorStore.getState()
    const unsavedTabs = editor.tabs.filter((t) => pendingChangeCount(t) > 0).length
    const openTxns = Object.values(editor.txnState).filter((s) => s === 'open').length
    const losses: string[] = []
    if (unsavedTabs > 0) losses.push(`unsaved grid edits in ${unsavedTabs} tab${unsavedTabs > 1 ? 's' : ''}`)
    if (openTxns > 0) losses.push(`${openTxns} open transaction${openTxns > 1 ? 's' : ''} (rolled back)`)
    useUiStore.getState().requestConfirm({
      title: `Restart to update to ${version}?`,
      message:
        losses.length > 0
          ? `You will lose ${losses.join(' and ')}. Your query tabs and their SQL are kept.`
          : 'Your query tabs and their SQL are kept. Connections reopen when you use them.',
      confirmLabel: 'Restart now',
      danger: losses.length > 0,
      onConfirm: () =>
        void window.api.updates.install().then((res) => {
          if (!res.ok) {
            useUiStore
              .getState()
              .pushToast('error', 'Could not install the update: ' + (res.error ?? 'unknown error') + ' Use the release page instead.')
          }
        })
    })
  },

  openRelease() {
    const url = get().state?.releaseUrl
    if (url) void window.api.updates.openRelease(url)
  }
}))
