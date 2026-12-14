// Checks GitHub releases for a newer version.
//  - AppImage: downloads in the background; installs only when the user clicks
//    "Restart to update".
//  - .deb / other packages: check only; the user installs from the release page
//    (the package manager owns the files and installing needs root).
//  - unpackaged (dev): disabled.
// electron-updater is injected through UpdaterLike so this file stays testable
// without Electron.

import {
  releaseUrlFor,
  type InstallKind,
  type UpdateState
} from '@shared/models/updates'

export interface UpdaterLike {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  checkForUpdates(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
  on(event: 'checking-for-update', cb: () => void): unknown
  on(event: 'update-available', cb: (info: { version: string }) => void): unknown
  on(event: 'update-not-available', cb: (info: { version: string }) => void): unknown
  on(event: 'download-progress', cb: (p: { percent: number }) => void): unknown
  on(event: 'update-downloaded', cb: (info: { version: string }) => void): unknown
  on(event: 'error', cb: (err: Error) => void): unknown
}

export interface UpdateServiceDeps {
  kind: InstallKind
  currentVersion: string
  /** created lazily: electron-updater is never loaded for dev builds */
  createUpdater: () => UpdaterLike
  autoCheckEnabled: () => boolean
  /** saves app data before the running file is replaced */
  persist: () => Promise<void>
  /** install did not happen after persist (the app keeps running) */
  onInstallFailed?: () => void
  onChange: (state: UpdateState) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => { cancel: () => void }
}

export const FIRST_CHECK_DELAY_MS = 10_000
export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

/** short, user-facing text for updater errors */
export function describeUpdateError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|net::ERR_/i.test(msg)) {
    return 'Could not reach GitHub. Check your internet connection.'
  }
  if (/\b404\b|latest-linux\.yml/i.test(msg)) {
    return 'No update information was found for this release.'
  }
  if (/EACCES|EPERM|EROFS/i.test(msg)) {
    return 'The app file cannot be replaced here. Download the new version from the release page.'
  }
  const first = msg.split('\n')[0]
  return first.length > 200 ? first.slice(0, 200) + '…' : first
}

export class UpdateService {
  private state: UpdateState
  private updater: UpdaterLike | null = null
  private timer: { cancel: () => void } | null = null
  private inFlight: Promise<UpdateState> | null = null
  /** a check's rejection and its 'error' event describe the same failure */
  private errorSeen = false
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => { cancel: () => void }

  constructor(private readonly deps: UpdateServiceDeps) {
    this.now = deps.now ?? Date.now
    this.setTimer =
      deps.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms)
        t.unref?.()
        return { cancel: () => clearTimeout(t) }
      })
    this.state = {
      status: deps.kind === 'dev' ? 'disabled' : 'idle',
      kind: deps.kind,
      currentVersion: deps.currentVersion,
      releaseUrl: releaseUrlFor()
    }
  }

  getState(): UpdateState {
    return { ...this.state }
  }

  /** schedules the first background check and the periodic ones */
  start(): void {
    if (this.deps.kind === 'dev') return
    this.schedule(FIRST_CHECK_DELAY_MS)
  }

  stop(): void {
    this.timer?.cancel()
    this.timer = null
  }

  /** manual checks run even when automatic checks are off */
  async check(manual = false): Promise<UpdateState> {
    if (this.deps.kind === 'dev') return this.getState()
    // nothing to check once an update is ready or on its way
    if (this.state.status === 'downloaded' || this.state.status === 'downloading') return this.getState()
    if (this.inFlight) return this.inFlight
    if (!manual && !this.deps.autoCheckEnabled()) return this.getState()

    this.inFlight = (async () => {
      const updater = this.ensureUpdater()
      this.errorSeen = false
      this.set({ status: 'checking', error: undefined })
      try {
        await updater.checkForUpdates()
      } catch (err) {
        if (!this.errorSeen) this.fail(err)
      } finally {
        // a check that ended without any event (e.g. no publish config) is not left spinning
        if (this.state.status === 'checking') this.set({ status: 'idle', lastCheckedAt: this.now() })
        this.inFlight = null
      }
      return this.getState()
    })()
    return this.inFlight
  }

  /** AppImage only: save app data, replace the file and start the new version */
  async install(): Promise<{ ok: boolean; error?: string }> {
    if (this.deps.kind !== 'appimage' || this.state.status !== 'downloaded' || !this.updater) {
      return { ok: false, error: 'No downloaded update to install.' }
    }
    try {
      await this.deps.persist()
      this.errorSeen = false
      // install failures are reported synchronously through the 'error' event
      this.updater.quitAndInstall(true, true)
      if (this.errorSeen) {
        this.deps.onInstallFailed?.()
        return { ok: false, error: this.state.error }
      }
      this.stop()
      return { ok: true }
    } catch (err) {
      this.deps.onInstallFailed?.()
      const error = describeUpdateError(err)
      this.set({ status: 'error', error })
      return { ok: false, error }
    }
  }

  // -------------------------------------------------------------------------

  private schedule(ms: number): void {
    this.timer?.cancel()
    this.timer = this.setTimer(() => {
      void this.check(false).finally(() => this.schedule(CHECK_INTERVAL_MS))
    }, ms)
  }

  private ensureUpdater(): UpdaterLike {
    if (this.updater) return this.updater
    const u = this.deps.createUpdater()
    // nothing installs without a click, and packages are never downloaded
    u.autoInstallOnAppQuit = false
    u.autoDownload = this.deps.kind === 'appimage'
    u.on('checking-for-update', () => this.set({ status: 'checking' }))
    u.on('update-available', (info) =>
      this.set({
        status: this.deps.kind === 'appimage' ? 'downloading' : 'available',
        latestVersion: info.version,
        percent: this.deps.kind === 'appimage' ? 0 : undefined,
        lastCheckedAt: this.now(),
        releaseUrl: releaseUrlFor(info.version)
      })
    )
    u.on('update-not-available', () =>
      this.set({ status: 'up-to-date', latestVersion: undefined, lastCheckedAt: this.now(), releaseUrl: releaseUrlFor() })
    )
    u.on('download-progress', (p) => {
      if (this.state.status === 'downloading') this.set({ percent: Math.round(p.percent) })
    })
    u.on('update-downloaded', (info) =>
      this.set({ status: 'downloaded', latestVersion: info.version, percent: 100, releaseUrl: releaseUrlFor(info.version) })
    )
    u.on('error', (err) => this.fail(err))
    this.updater = u
    return u
  }

  private fail(err: unknown): void {
    this.errorSeen = true
    // a failed download keeps the offer visible: the release page still works
    if (this.state.status === 'downloading') {
      this.set({ status: 'available', percent: undefined, error: describeUpdateError(err) })
      return
    }
    this.set({ status: 'error', error: describeUpdateError(err), lastCheckedAt: this.now() })
  }

  private set(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch }
    this.deps.onChange(this.getState())
  }
}
