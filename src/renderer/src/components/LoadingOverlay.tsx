// Busy overlay for panes waiting on the database: spinner, label, elapsed
// time and an optional Cancel. Fades in after a short delay so fast queries
// don't flash it.

import { useEffect, useState } from 'react'
import { Loader2, Square } from 'lucide-react'

interface Props {
  label: string
  onCancel?: () => void
}

const SHOW_DELAY_MS = 150

export function LoadingOverlay({ label, onCancel }: Props): JSX.Element | null {
  const [startedAt] = useState(() => Date.now())
  const [now, setNow] = useState(startedAt)

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 100)
    return () => clearInterval(timer)
  }, [])

  const elapsed = now - startedAt
  if (elapsed < SHOW_DELAY_MS) return null

  return (
    <div className="loading-overlay" role="status" aria-live="polite">
      <div className="loading-card">
        <Loader2 size={18} className="spin loading-icon" />
        <span className="loading-label">{label}</span>
        {elapsed >= 1000 && (
          <span className="loading-elapsed">{(elapsed / 1000).toFixed(1)} s</span>
        )}
        {onCancel && (
          <button className="btn loading-cancel" onClick={onCancel} title="Cancel the running query">
            <Square size={10} fill="currentColor" /> Cancel
          </button>
        )}
      </div>
    </div>
  )
}
