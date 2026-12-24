import { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react'
import { createPortal } from 'react-dom'

export interface ContextMenuItem {
  label: string
  action?: () => void
  danger?: boolean
  disabled?: boolean
  /** draw a divider above this item (the item itself is still shown) */
  separatorBefore?: boolean
  /** optional icon rendered before the label */
  icon?: React.ReactNode
}

export interface ContextMenuState {
  x: number
  y: number
  items: ContextMenuItem[]
}

export function useContextMenu(): {
  menu: ContextMenuState | null
  /** `at`: where to open instead of at the pointer (a keyboard click has none) */
  open: (e: React.MouseEvent, items: ContextMenuItem[], at?: { x: number; y: number }) => void
  close: () => void
} {
  const [menu, setMenu] = useState<ContextMenuState | null>(null)

  const open = useCallback((e: React.MouseEvent, items: ContextMenuItem[], at?: { x: number; y: number }) => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: at?.x ?? e.clientX, y: at?.y ?? e.clientY, items })
  }, [])

  const close = useCallback(() => setMenu(null), [])

  useEffect(() => {
    const dismiss = (): void => setMenu(null)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setMenu(null)
    }
    window.addEventListener('mousedown', dismiss)
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', dismiss)
    window.addEventListener('resize', dismiss)
    // any scroll (capture: inner panels too) would detach the menu from its target
    window.addEventListener('scroll', dismiss, true)
    return () => {
      window.removeEventListener('mousedown', dismiss)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', dismiss)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('scroll', dismiss, true)
    }
  }, [])

  return { menu, open, close }
}

const EDGE = 6

export function ContextMenuView({
  menu,
  onClose
}: {
  menu: ContextMenuState
  onClose: () => void
}): JSX.Element | null {
  const ref = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  // Measure after layout and keep the menu inside the window (flip near edges).
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const { width, height } = el.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    let left = menu.x
    let top = menu.y
    if (left + width > vw - EDGE) left = Math.max(EDGE, menu.x - width)
    if (top + height > vh - EDGE) top = Math.max(EDGE, vh - height - EDGE)
    setPos({ left, top })
  }, [menu])

  if (!menu) return null
  return createPortal(
    <div
      ref={ref}
      className="ctx-menu"
      role="menu"
      style={{
        left: pos?.left ?? menu.x,
        top: pos?.top ?? menu.y,
        visibility: pos ? 'visible' : 'hidden'
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.items.map((item, i) => (
        <div key={i} className="ctx-entry">
          {item.separatorBefore && i > 0 && <div className="ctx-sep" role="separator" />}
          <button
            role="menuitem"
            className={['ctx-item', item.danger ? 'danger' : '', item.disabled ? 'disabled' : '']
              .filter(Boolean)
              .join(' ')}
            disabled={item.disabled}
            onClick={() => {
              onClose()
              item.action?.()
            }}
          >
            {item.icon && <span className="ctx-icon">{item.icon}</span>}
            <span className="ctx-label">{item.label}</span>
          </button>
        </div>
      ))}
    </div>,
    document.body
  )
}
