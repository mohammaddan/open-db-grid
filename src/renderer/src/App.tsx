import { useEffect } from 'react'
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels'
import { TitleBar } from './components/TitleBar'
import { TopToolbar } from './components/TopToolbar'
import { ConnectionSidebar } from './components/ConnectionSidebar'
import { ExplorerPanel } from './components/ExplorerPanel'
import { EditorArea } from './components/EditorArea'
import { StatusBar } from './components/StatusBar'
import { CommandPalette } from './components/CommandPalette'
import { ConfirmDialog } from './components/ConfirmDialog'
import { PromptDialog } from './components/PromptDialog'
import { QueryHistoryPanel } from './components/QueryHistoryPanel'
import { SavedQueriesPanel } from './components/SavedQueriesPanel'
import { ConnectionFormDialog } from './components/ConnectionFormDialog'
import { Toasts } from './components/Toasts'
import { SettingsDialog } from './components/SettingsDialog'
import { ImportDialog } from './components/ImportDialog'
import { TableDesigner } from './components/TableDesigner'
import { SchemaDiffDialog } from './components/SchemaDiffDialog'
import { ExportTablesDialog } from './components/ExportTablesDialog'
import { TableFromFileDialog } from './components/TableFromFileDialog'
import { useConnectionsStore } from './state/connections'
import { useSettingsStore } from './state/settings'
import { useUpdatesStore } from './state/updates'
import { useEditorStore } from './state/editor'
import { setupShortcuts } from './lib/shortcuts'
import { PANEL_IDS } from './lib/storageKeys'
import { useActiveConnection, useEnvironment } from './lib/environment'

export function App(): JSX.Element {
  const initConnections = useConnectionsStore((s) => s.init)
  const loadSettings = useSettingsStore((s) => s.load)

  useEffect(() => {
    void initConnections()
    void loadSettings()
    const disposers = setupShortcuts()
    disposers.push(useUpdatesStore.getState().init())
    return () => disposers.forEach((d) => d())
  }, [initConnections, loadSettings])

  // refresh txn states + open-connection badges for auto-opened connections
  useEffect(() => {
    const timer = setInterval(() => {
      for (const connId of Object.keys(useEditorStore.getState().txnState)) {
        void useEditorStore.getState().refreshTxnState(connId)
      }
      void useConnectionsStore.getState().refreshOpen()
    }, 5000)
    return () => clearInterval(timer)
  }, [])

  // production: tint the window in the connection's color (Settings → Appearance)
  const tint = useSettingsStore((s) => s.settings.appearance.productionTint)
  const env = useEnvironment(useActiveConnection())
  const prod = env?.kind === 'production' && tint !== 'off' ? env : null

  return (
    <div
      className="app"
      data-env={prod ? 'production' : undefined}
      data-env-tint={prod ? tint : undefined}
      style={prod ? ({ '--env-color': prod.color } as React.CSSProperties) : undefined}
    >
      <TitleBar />
      <TopToolbar />
      <div className="app-main">
        <PanelGroup direction="horizontal" autoSaveId={PANEL_IDS.main}>
          <Panel defaultSize={26} minSize={16} maxSize={40}>
            <PanelGroup direction="vertical" autoSaveId={PANEL_IDS.left}>
              <Panel defaultSize={50} minSize={25}>
                <ConnectionSidebar />
              </Panel>
              <PanelResizeHandle className="resize-h" />
              <Panel defaultSize={50} minSize={15}>
                <ExplorerPanel />
              </Panel>
            </PanelGroup>
          </Panel>
          <PanelResizeHandle className="resize-v" />
          <Panel minSize={40}>
            <EditorArea />
          </Panel>
        </PanelGroup>
      </div>
      <StatusBar />
      <CommandPalette />
      <QueryHistoryPanel />
      <SavedQueriesPanel />
      <ConnectionFormDialog />
      <SettingsDialog />
      <ImportDialog />
      <TableDesigner />
      <SchemaDiffDialog />
      <ExportTablesDialog />
      <TableFromFileDialog />
      <ConfirmDialog />
      <PromptDialog />
      <Toasts />
    </div>
  )
}