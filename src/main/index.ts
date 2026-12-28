// Electron main entry point. Bootstraps the app store, credential store,
// services, IPC, and the application window.

import { app, BrowserWindow, clipboard, shell } from 'electron'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { JsonStore, storeFilePath } from '@main/persistence/Store'
import { CredentialStore } from '@main/persistence/CredentialStore'
import { passwordStoreFor } from '@main/persistence/passwordStore'
import { defaultAppData } from '@main/services/AppData'
import type { AppData } from '@main/services/AppData'
import { ConnectionService } from '@main/services/ConnectionService'
import { QueryService } from '@main/services/QueryService'
import { ExplorerService } from '@main/services/ExplorerService'
import { TransactionService } from '@main/services/TransactionService'
import { HistoryService, SavedQueriesService } from '@main/services/HistoryService'
import { SettingsService } from '@main/services/SettingsService'
import { UpdateService, type UpdaterLike } from '@main/services/UpdateService'
import { ImportService } from '@main/services/ImportService'
import { IPC } from '@shared/ipc/channels'
import type { InstallKind } from '@shared/models/updates'
import { registerIpc, type AppServices } from '@main/ipc'

// must be decided before the app is ready; an explicit switch wins
const passwordStore = passwordStoreFor(process.platform, process.env.XDG_CURRENT_DESKTOP)
if (passwordStore && !app.commandLine.hasSwitch('password-store')) {
  app.commandLine.appendSwitch('password-store', passwordStore)
}

let mainWindow: BrowserWindow | null = null

async function createWindow(): Promise<void> {
  mainWindow = new BrowserWindow({
    width: 1500,
    height: 940,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    backgroundColor: '#0b0f17',
    title: 'OpenDBGrid',
    icon: join(__dirname, '../../resources/icon.png'),
    frame: false,
    titleBarStyle: 'hidden',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())
  mainWindow.on('maximize', () => mainWindow?.webContents.send('window:maximized-change', true))
  mainWindow.on('unmaximize', () => mainWindow?.webContents.send('window:maximized-change', false))
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    await mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    await mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// ---------------------------------------------------------------------------

let store: JsonStore<AppData> | null = null
let credentials: CredentialStore | null = null
let services: AppServices | null = null
let sweepTimer: NodeJS.Timeout | null = null
let appReady = false
let updates: UpdateService | null = null
/** set once the app data was saved for an update restart */
let persistedForUpdate = false

function installKind(): InstallKind {
  if (!app.isPackaged || process.env.ODG_DISABLE_UPDATES === '1') return 'dev'
  if (process.env.APPIMAGE) return 'appimage'
  // .deb/.rpm builds carry this marker; electron-updater reads it too
  if (existsSync(join(process.resourcesPath, 'package-type'))) return 'package'
  // an unpacked folder or unknown format: the updater can't act on it
  return 'dev'
}

async function bootstrap(): Promise<void> {
  const dataDir = app.getPath('userData')
  store = new JsonStore<AppData>(storeFilePath(dataDir), defaultAppData)
  const data = await store.load()

  // credential store: unwrap the app key from the store file (if any)
  credentials = new CredentialStore(data.key ?? null)
  if (credentials.available && !data.key) {
    const wrapped = credentials.initKey()
    if (wrapped) {
      data.key = wrapped
      await store.save()
    }
  }
  credentials.loadPersisted(data.credentials)

  const connections = new ConnectionService(store, credentials)
  const history = new HistoryService(store, connections)
  const queries = new QueryService(
    connections,
    history,
    (progress) => {
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send(IPC.exportProgress, progress)
    },
    // here, not in the window: a page may only write to the clipboard while it has the focus
    (text) => clipboard.writeText(text),
    (progress) => {
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send(IPC.exportTablesProgress, progress)
    }
  )
  const explorer = new ExplorerService(connections)
  const transactions = new TransactionService(connections)
  const saved = new SavedQueriesService(store)
  const settings = new SettingsService(store)

  updates = new UpdateService({
    kind: installKind(),
    currentVersion: app.getVersion(),
    // loaded only for packaged builds
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    createUpdater: () => require('electron-updater').autoUpdater as UpdaterLike,
    autoCheckEnabled: () => settings.get().updates.autoCheck,
    persist: async () => {
      await persistOnExit()
      persistedForUpdate = true
    },
    onInstallFailed: () => {
      persistedForUpdate = false
    },
    onChange: (state) => {
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send(IPC.updatesChanged, state)
    }
  })

  const imports = new ImportService(connections, (progress) => {
    for (const w of BrowserWindow.getAllWindows()) w.webContents.send(IPC.importProgress, progress)
  })

  services = { connections, queries, explorer, transactions, history, saved, settings, updates, imports }
  registerIpc(services)

  // background sweep: close cursor sessions idle > 15 min
  sweepTimer = setInterval(() => {
    void connections.sweepIdleCursors(15 * 60 * 1000).catch(() => undefined)
  }, 60_000)

  appReady = true
  updates.start()
}

app.whenReady().then(async () => {
  await bootstrap()
  await createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

async function persistOnExit(): Promise<void> {
  if (!store || !credentials || !appReady) return
  try {
    // holds encrypted secrets only: memory-only ones are never in it, and saved
    // ones survive a run in which the keyring could not be opened
    store.data.credentials = credentials.toPersisted()
    await store.save()
  } catch (err) {
    console.warn('[main] could not persist app data on exit:', err)
  }
}

app.on('before-quit', (event) => {
  // synchronous guard: allow async persist then quit
  if (sweepTimer) clearInterval(sweepTimer)
  updates?.stop()
  // an update restart already saved; the new version may be reading the file now
  if (persistedForUpdate) return
  event.preventDefault()
  // a query still running would keep its server connection after the app is gone
  const closed = Promise.race([
    services?.connections.closeAll().catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 4_000))
  ])
  void Promise.all([persistOnExit(), closed]).finally(() => {
    app.exit(0)
  })
})

app.on('will-quit', () => {
  if (sweepTimer) clearInterval(sweepTimer)
})