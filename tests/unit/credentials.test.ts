// Saved passwords must be there after a restart, on any desktop and however the
// app ended, and must never reach the disk when nothing can encrypt them.

import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/** a keyring: what one key wrapped, only the same key unwraps */
const keyring = vi.hoisted(() => ({ available: true, key: 'k1' }))
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => keyring.available,
    encryptString: (s: string) => Buffer.from(`${keyring.key}:${s}`),
    decryptString: (b: Buffer) => {
      const s = b.toString()
      if (!s.startsWith(keyring.key + ':')) throw new Error('cannot decrypt')
      return s.slice(keyring.key.length + 1)
    }
  }
}))

import { CredentialStore } from '@main/persistence/CredentialStore'
import { passwordStoreFor } from '@main/persistence/passwordStore'
import { JsonStore } from '@main/persistence/Store'
import { defaultAppData, type AppData } from '@main/services/AppData'
import { ConnectionService } from '@main/services/ConnectionService'
import type { DbConnection } from '@shared/models/connection'

let file: string
/** what the app does at startup */
async function start() {
  const store = new JsonStore<AppData>(file, defaultAppData)
  const data = await store.load()
  const credentials = new CredentialStore(data.key ?? null)
  credentials.loadPersisted(data.credentials)
  return { credentials, connections: new ConnectionService(store, credentials) }
}
const conn = { id: 'c1', name: 'c', driver: 'postgresql', config: {} } as unknown as DbConnection
const passwordAfterRestart = async (): Promise<string | null> => {
  const { credentials, connections } = await start()
  const id = connections.get('c1')?.secretId
  return id ? credentials.get(id) : null
}

beforeEach(async () => {
  keyring.available = true
  keyring.key = 'k1'
  file = join(await mkdtemp(join(tmpdir(), 'odg-cred-')), 'app-store.json')
})

describe('saved passwords', () => {
  it('survive a restart even when the app never exits cleanly', async () => {
    await (await start()).connections.save({ connection: conn, password: 's3cret' })
    expect(await readFile(file, 'utf8')).not.toContain('s3cret')
    expect(await passwordAfterRestart()).toBe('s3cret')
  })

  it('can be saved again after the old key became unreadable', async () => {
    await (await start()).connections.save({ connection: conn, password: 'one' })
    keyring.key = 'k2'
    expect(await passwordAfterRestart()).toBeNull()
    await (await start()).connections.save({ connection: conn, password: 'two' })
    expect(await passwordAfterRestart()).toBe('two')
  })

  it('come back when the keyring was only missing for one run', async () => {
    await (await start()).connections.save({ connection: conn, password: 'one' })
    keyring.available = false
    const { credentials } = await start()
    expect(Object.keys(credentials.toPersisted())).toHaveLength(1)
    keyring.available = true
    expect(await passwordAfterRestart()).toBe('one')
  })

  it('stay in memory without a keyring, and never as plain text on disk', async () => {
    keyring.available = false
    const { connections, credentials } = await start()
    const saved = await connections.save({ connection: conn, password: 's3cret' })
    expect(connections.savesPasswords).toBe(false)
    expect(await credentials.get(saved.secretId!)).toBe('s3cret')
    expect(await readFile(file, 'utf8')).not.toContain('s3cret')
    expect(await passwordAfterRestart()).toBeNull()
  })
})

describe('password store choice', () => {
  it('asks for the keyring only where Chromium would not', () => {
    for (const d of ['niri', 'sway', 'Hyprland', 'LXQt', '', undefined]) {
      expect(passwordStoreFor('linux', d)).toBe('gnome-libsecret')
    }
    for (const d of ['GNOME', 'ubuntu:GNOME', 'KDE', 'X-Cinnamon', 'XFCE']) {
      expect(passwordStoreFor('linux', d)).toBeUndefined()
    }
    expect(passwordStoreFor('darwin', undefined)).toBeUndefined()
  })
})
