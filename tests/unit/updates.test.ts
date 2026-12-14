// UpdateService state machine against a fake electron-updater.

import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import {
  CHECK_INTERVAL_MS,
  FIRST_CHECK_DELAY_MS,
  UpdateService,
  describeUpdateError,
  type UpdaterLike
} from '@main/services/UpdateService'
import { isReleaseUrl, releaseUrlFor, type InstallKind, type UpdateState } from '@shared/models/updates'

type Script = (u: FakeUpdater) => void | Promise<void>

class FakeUpdater extends EventEmitter implements UpdaterLike {
  autoDownload = true
  autoInstallOnAppQuit = true
  checks = 0
  installs: Array<[boolean | undefined, boolean | undefined]> = []
  script: Script = () => undefined
  installScript: (u: FakeUpdater) => void = () => undefined
  async checkForUpdates(): Promise<unknown> {
    this.checks++
    this.emit('checking-for-update')
    await this.script(this)
    return null
  }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void {
    this.installs.push([isSilent, isForceRunAfter])
    this.installScript(this)
  }
}

function setup(kind: InstallKind = 'appimage', autoCheck = true) {
  const updater = new FakeUpdater()
  const states: UpdateState[] = []
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = []
  const persist = vi.fn(async () => undefined)
  const onInstallFailed = vi.fn()
  const created = vi.fn(() => updater)
  const svc = new UpdateService({
    kind,
    currentVersion: '0.12.0',
    createUpdater: created,
    autoCheckEnabled: () => autoCheck,
    persist,
    onInstallFailed,
    onChange: (s) => states.push(s),
    now: () => 1000,
    setTimer: (fn, ms) => {
      const t = { fn, ms, cancelled: false }
      timers.push(t)
      return { cancel: () => (t.cancelled = true) }
    }
  })
  return { svc, updater, states, timers, persist, onInstallFailed, created }
}

describe('UpdateService', () => {
  it('is disabled for dev builds and never loads the updater', async () => {
    const { svc, created, timers } = setup('dev')
    svc.start()
    const s = await svc.check(true)
    expect(s.status).toBe('disabled')
    expect(created).not.toHaveBeenCalled()
    expect(timers).toHaveLength(0)
  })

  it('reports up to date', async () => {
    const { svc, updater } = setup()
    updater.script = (u) => void u.emit('update-not-available', { version: '0.12.0' })
    const s = await svc.check(true)
    expect(s.status).toBe('up-to-date')
    expect(s.lastCheckedAt).toBe(1000)
  })

  it('AppImage: downloads, then waits for a click to install', async () => {
    const { svc, updater, persist } = setup('appimage')
    updater.script = (u) => {
      u.emit('update-available', { version: '0.13.0' })
      u.emit('download-progress', { percent: 41.6 })
    }
    let s = await svc.check(true)
    expect(updater.autoDownload).toBe(true)
    expect(updater.autoInstallOnAppQuit).toBe(false)
    expect(s.status).toBe('downloading')
    expect(s.percent).toBe(42)
    expect(s.releaseUrl).toBe(releaseUrlFor('0.13.0'))

    updater.emit('update-downloaded', { version: '0.13.0' })
    s = svc.getState()
    expect(s.status).toBe('downloaded')
    expect(updater.installs).toHaveLength(0)

    // no new check while an update is waiting
    await svc.check(true)
    expect(updater.checks).toBe(1)

    const res = await svc.install()
    expect(res.ok).toBe(true)
    expect(persist).toHaveBeenCalledTimes(1)
    expect(updater.installs).toEqual([[true, true]])
  })

  it('package installs only announce the version and never download', async () => {
    const { svc, updater } = setup('package')
    updater.script = (u) => void u.emit('update-available', { version: '0.13.0' })
    const s = await svc.check(true)
    expect(updater.autoDownload).toBe(false)
    expect(updater.autoInstallOnAppQuit).toBe(false)
    expect(s.status).toBe('available')
    const res = await svc.install()
    expect(res.ok).toBe(false)
    expect(updater.installs).toHaveLength(0)
  })

  it('reports an offline check once, as a short message', async () => {
    const { svc, updater, states } = setup()
    updater.script = (u) => {
      const err = new Error('net::ERR_INTERNET_DISCONNECTED')
      u.emit('error', err)
      throw err
    }
    const s = await svc.check(true)
    expect(s.status).toBe('error')
    expect(s.error).toBe('Could not reach GitHub. Check your internet connection.')
    expect(states.filter((x) => x.status === 'error')).toHaveLength(1)
  })

  it('a failed download keeps the release offer', async () => {
    const { svc, updater } = setup('appimage')
    updater.script = (u) => {
      u.emit('update-available', { version: '0.13.0' })
      u.emit('error', new Error('connect ETIMEDOUT 1.2.3.4:443'))
    }
    const s = await svc.check(true)
    expect(s.status).toBe('available')
    expect(s.latestVersion).toBe('0.13.0')
    expect(s.error).toMatch(/Could not reach GitHub/)
  })

  it('an install that fails is reported and the app keeps its normal quit', async () => {
    const { svc, updater, onInstallFailed } = setup('appimage')
    updater.script = (u) => {
      u.emit('update-available', { version: '0.13.0' })
      u.emit('update-downloaded', { version: '0.13.0' })
    }
    await svc.check(true)
    updater.installScript = (u) => void u.emit('error', new Error("EACCES: permission denied, unlink '/opt/x.AppImage'"))
    const res = await svc.install()
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/cannot be replaced/)
    expect(onInstallFailed).toHaveBeenCalledTimes(1)
  })

  it('shares one check between concurrent callers', async () => {
    const { svc, updater } = setup()
    let release!: () => void
    updater.script = (u) =>
      new Promise<void>((r) => {
        release = () => {
          u.emit('update-not-available', { version: '0.12.0' })
          r()
        }
      })
    const a = svc.check(true)
    const b = svc.check(true)
    release()
    await Promise.all([a, b])
    expect(updater.checks).toBe(1)
  })

  it('background checks follow the setting; manual checks always run', async () => {
    const off = setup('appimage', false)
    off.svc.start()
    expect(off.timers[0].ms).toBe(FIRST_CHECK_DELAY_MS)
    off.timers[0].fn()
    await new Promise((r) => setTimeout(r, 0))
    expect(off.created).not.toHaveBeenCalled()
    // rescheduled every 6 hours
    expect(off.timers[1].ms).toBe(CHECK_INTERVAL_MS)
    await off.svc.check(true)
    expect(off.updater.checks).toBe(1)

    const on = setup('appimage', true)
    on.updater.script = (u) => void u.emit('update-not-available', { version: '0.12.0' })
    on.svc.start()
    on.timers[0].fn()
    await new Promise((r) => setTimeout(r, 0))
    expect(on.updater.checks).toBe(1)
  })
})

describe('update helpers', () => {
  it('only release pages of this repo can be opened', () => {
    expect(isReleaseUrl(releaseUrlFor('1.0.0'))).toBe(true)
    expect(isReleaseUrl(releaseUrlFor())).toBe(true)
    expect(isReleaseUrl('https://github.com/mohammaddan/open-db-grid/releasesX')).toBe(false)
    expect(isReleaseUrl('https://evil.example/https://github.com/mohammaddan/open-db-grid/releases')).toBe(false)
    expect(isReleaseUrl('file:///etc/passwd')).toBe(false)
  })

  it('keeps error text short', () => {
    expect(describeUpdateError(new Error('HttpError: 404 Not Found latest-linux.yml'))).toMatch(/No update information/)
    expect(describeUpdateError('x'.repeat(500)).length).toBeLessThan(210)
  })
})
