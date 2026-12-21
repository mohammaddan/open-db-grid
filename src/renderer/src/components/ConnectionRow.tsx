import { useDraggable, useDroppable } from '@dnd-kit/core'
import { Database, Loader2, Pencil, Server, ShieldCheck } from 'lucide-react'
import type { DbConnection, ConnectionColor } from '@shared/models/connection'

interface Props {
  connection: DbConnection
  depth: number
  connected: boolean
  connecting?: boolean
  selected: boolean
  color: ConnectionColor
  onSelect: () => void
  onDoubleClick: () => void
  onContextMenu: (e: React.MouseEvent) => void
  onEdit: () => void
}

/** A connection row: draggable (move into a group) + droppable (move to its group). */
export function ConnectionRow({
  connection,
  depth,
  connected,
  connecting,
  selected,
  color,
  onSelect,
  onDoubleClick,
  onContextMenu,
  onEdit
}: Props): JSX.Element {
  const drag = useDraggable({
    id: connection.id,
    data: { kind: 'connection', groupId: connection.groupId }
  })
  const drop = useDroppable({
    id: `conn:${connection.id}`,
    data: { kind: 'connection-drop', groupId: connection.groupId }
  })

  const mysql = connection.driver === 'mysql'
  const cls = [
    'tree-row',
    'conn-row',
    connected ? 'connected' : '',
    selected ? 'selected' : '',
    drop.isOver ? 'dnd-over' : ''
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div
      ref={(el) => {
        drag.setNodeRef(el)
        drop.setNodeRef(el)
      }}
      className={cls}
      style={{ paddingLeft: 8 + depth * 14, opacity: drag.isDragging ? 0.4 : 1 }}
      onClick={onSelect}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      {...drag.attributes}
      {...drag.listeners}
      title={`${mysql ? 'MySQL' : 'PostgreSQL'} · ${connection.config.host}:${connection.config.port}/${connection.config.database}`}
    >
      {connection.accessMode === 'read-only' ? (
        <ShieldCheck size={12} className="icon" style={{ color: 'var(--readonly)' }} />
      ) : mysql ? (
        <Database size={12} className="icon" style={{ color: color.value }} />
      ) : (
        <Server size={12} className="icon" style={{ color: color.value }} />
      )}
      <span className="dot" style={{ background: color.value }} />
      <span className="label">{connection.name}</span>
      {mysql && <span className="tag engine-tag" title="MySQL">MySQL</span>}
      {connection.production && <span className="tag prod">prod</span>}
      {connection.accessMode === 'read-only' && <span className="readonly-badge">read only</span>}
      {connecting ? (
        <Loader2 size={11} className="spin conn-connecting" aria-label="Connecting" />
      ) : (
        connected && <span className="badge">●</span>
      )}
      <button
        className="row-edit"
        title="Edit connection"
        // keep the click from starting a drag or selecting the row
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation()
          onEdit()
        }}
      >
        <Pencil size={11} />
      </button>
    </div>
  )
}