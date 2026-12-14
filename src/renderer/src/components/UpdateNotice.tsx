// Status-bar notice for a new version: "ready, restart" for AppImage,
// "available" (opens the release page) for packages. Hidden otherwise.

import { ArrowUpCircle, Download, Loader2 } from 'lucide-react'
import { useUpdatesStore } from '@renderer/state/updates'

export function UpdateNotice(): JSX.Element | null {
  const state = useUpdatesStore((s) => s.state)
  const install = useUpdatesStore((s) => s.install)
  const openRelease = useUpdatesStore((s) => s.openRelease)
  if (!state) return null

  if (state.status === 'downloading') {
    return (
      <span className="status-item update-notice muted" title={`Downloading version ${state.latestVersion}`}>
        <Loader2 size={11} className="spin" /> Update {state.percent ?? 0}%
      </span>
    )
  }
  if (state.status === 'downloaded') {
    return (
      <button
        type="button"
        className="status-item update-notice ready"
        title={`Version ${state.latestVersion} is downloaded. Installs it and restarts the app.`}
        onClick={install}
      >
        <ArrowUpCircle size={12} /> v{state.latestVersion} ready · Restart to update
      </button>
    )
  }
  if (state.status === 'available') {
    return (
      <button
        type="button"
        className="status-item update-notice"
        title={`Version ${state.latestVersion} is available. Opens the release page.`}
        onClick={openRelease}
      >
        <Download size={12} /> v{state.latestVersion} available
      </button>
    )
  }
  return null
}
