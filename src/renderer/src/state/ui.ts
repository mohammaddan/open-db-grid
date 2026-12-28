import { create } from 'zustand'
import type { QueryErrorInfo } from '@shared/models/result'
import { unsupportedReason, type EngineFeature } from '@renderer/lib/engine'

export interface Toast {
  id: number
  kind: 'info' | 'error' | 'success'
  text: string
}

export interface ConfirmRequest {
  title: string
  message: string
  detail?: string
  confirmLabel?: string
  danger?: boolean
  onConfirm: () => void
}

export interface PromptRequest {
  title: string
  message?: string
  defaultValue?: string
  placeholder?: string
  confirmLabel?: string
  onConfirm: (value: string) => void
}

export interface ImportDialogRequest {
  connectionId: string
  target: { schema: string; table: string }
}

export interface TableFromFileRequest {
  connectionId: string
  schema: string
}

export interface DesignDialogRequest {
  connectionId: string
  schema: string
  /** undefined: create a new table in the schema */
  table?: string
}

export interface DiffDialogRequest {
  /** the schema to start from; the other side is picked in the dialog */
  connectionId: string | null
  schema: string
}

export interface ExportTablesDialogRequest {
  connectionId: string
  schema: string
}

interface UiState {
  paletteOpen: boolean
  historyOpen: boolean
  savedOpen: boolean
  settingsOpen: boolean
  importDialog: ImportDialogRequest | null
  /** a new table from a file; importBusy keeps this one open too */
  tableFromFile: TableFromFileRequest | null
  /** an import is running: the dialog must stay open */
  importBusy: boolean
  designDialog: DesignDialogRequest | null
  /** a table change is running: the designer or schema diff must stay open */
  designBusy: boolean
  /** the designer has edits that were not applied: closing asks first */
  designDirty: boolean
  /** bumped after the designer changed a table, so structure views reload */
  designVersion: number
  diffDialog: DiffDialogRequest | null
  exportDialog: ExportTablesDialogRequest | null
  /** tables are being exported: the dialog must stay open */
  exportBusy: boolean
  confirm: ConfirmRequest | null
  prompt: PromptRequest | null
  toasts: Toast[]
  connectionDialog: { connectionId: string | null } | null

  openPalette: () => void
  closePalette: () => void
  togglePalette: () => void
  openHistory: () => void
  closeHistory: () => void
  toggleHistory: () => void
  openSaved: () => void
  closeSaved: () => void
  openSettings: () => void
  closeSettings: () => void
  openImport: (req: ImportDialogRequest) => void
  closeImport: () => void
  openTableFromFile: (req: TableFromFileRequest) => void
  closeTableFromFile: () => void
  setImportBusy: (busy: boolean) => void
  openDesigner: (req: DesignDialogRequest) => void
  closeDesigner: () => void
  setDesignBusy: (busy: boolean) => void
  setDesignDirty: (dirty: boolean) => void
  bumpDesignVersion: () => void
  openDiff: (req: DiffDialogRequest) => void
  closeDiff: () => void
  openExportTables: (req: ExportTablesDialogRequest) => void
  closeExportTables: () => void
  setExportBusy: (busy: boolean) => void
  requestConfirm: (req: ConfirmRequest) => void
  dismissConfirm: () => void
  requestPrompt: (req: PromptRequest) => void
  dismissPrompt: () => void
  pushToast: (kind: Toast['kind'], text: string) => void
  dismissToast: (id: number) => void
  openConnectionDialog: (connectionId: string | null) => void
  closeConnectionDialog: () => void
}

/** a feature the connection's engine doesn't have: say so instead of opening it */
function refused(connectionId: string | null | undefined, feature: EngineFeature): boolean {
  const why = unsupportedReason(connectionId, feature)
  if (why) useUiStore.getState().pushToast('info', why)
  return why !== null
}

export const useUiStore = create<UiState>((set) => ({
  paletteOpen: false,
  historyOpen: false,
  savedOpen: false,
  settingsOpen: false,
  importDialog: null,
  tableFromFile: null,
  importBusy: false,
  designDialog: null,
  designBusy: false,
  designDirty: false,
  designVersion: 0,
  diffDialog: null,
  exportDialog: null,
  exportBusy: false,
  confirm: null,
  prompt: null,
  toasts: [],
  connectionDialog: null,

  openPalette: () => set({ paletteOpen: true }),
  closePalette: () => set({ paletteOpen: false }),
  togglePalette: () => set((s) => ({ paletteOpen: !s.paletteOpen })),
  openHistory: () => set({ historyOpen: true }),
  closeHistory: () => set({ historyOpen: false }),
  toggleHistory: () => set((s) => ({ historyOpen: !s.historyOpen })),
  openSaved: () => set({ savedOpen: true }),
  closeSaved: () => set({ savedOpen: false }),
  openSettings: () => set({ settingsOpen: true, paletteOpen: false }),
  closeSettings: () => set({ settingsOpen: false }),
  openImport: (req) => {
    if (!refused(req.connectionId, 'import')) set({ importDialog: req, paletteOpen: false })
  },
  closeImport: () => set((s) => (s.importBusy ? {} : { importDialog: null })),
  openTableFromFile: (req) => {
    if (refused(req.connectionId, 'import')) return
    set((s) => (s.importBusy ? { paletteOpen: false } : { tableFromFile: req, paletteOpen: false }))
  },
  closeTableFromFile: () => set((s) => (s.importBusy ? {} : { tableFromFile: null })),
  setImportBusy: (busy) => set({ importBusy: busy }),
  openDesigner: (req) => {
    if (!refused(req.connectionId, 'designer')) set({ designDialog: req, paletteOpen: false })
  },
  closeDesigner: () =>
    set((s) => {
      if (s.designBusy) return {}
      if (!s.designDirty) return { designDialog: null }
      return {
        confirm: {
          title: 'Discard your table changes?',
          message: 'Your edits in the table designer have not been applied.',
          confirmLabel: 'Discard',
          danger: true,
          onConfirm: () => set({ designDialog: null, designDirty: false })
        }
      }
    }),
  setDesignBusy: (busy) => set({ designBusy: busy }),
  setDesignDirty: (dirty) => set({ designDirty: dirty }),
  bumpDesignVersion: () => set((s) => ({ designVersion: s.designVersion + 1 })),
  openDiff: (req) => {
    if (!refused(req.connectionId, 'diff')) set({ diffDialog: req, paletteOpen: false })
  },
  // MySQL applies from the dialog, with the designer's machinery
  closeDiff: () => set((s) => (s.designBusy ? {} : { diffDialog: null })),
  // one that runs keeps its dialog: progress and Stop are in it
  openExportTables: (req) => set((s) => (s.exportBusy ? { paletteOpen: false } : { exportDialog: req, paletteOpen: false })),
  closeExportTables: () => set((s) => (s.exportBusy ? {} : { exportDialog: null })),
  setExportBusy: (busy) => set({ exportBusy: busy }),
  requestConfirm: (req) => set({ confirm: req }),
  dismissConfirm: () => set({ confirm: null }),
  requestPrompt: (req) => set({ prompt: req }),
  dismissPrompt: () => set({ prompt: null }),
  pushToast: (kind, text) => {
    const id = Date.now() + Math.random()
    set((s) => ({ toasts: [...s.toasts, { id, kind, text }] }))
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
    }, 5000)
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  openConnectionDialog: (connectionId) => set({ connectionDialog: { connectionId } }),
  closeConnectionDialog: () => set({ connectionDialog: null })
}))

export function toastFromError(err: unknown): QueryErrorInfo {
  const info =
    err && typeof err === 'object' && 'message' in (err as Record<string, unknown>)
      ? (err as unknown as QueryErrorInfo)
      : { message: String(err) }
  return info
}