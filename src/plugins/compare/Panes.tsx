import type { ReactNode, Ref } from 'react'
import type { FileVersion } from '../../core/ipc/checkpoints'
import { formatDate } from '../../lib/format'
import { describeVersion } from './versions'

export type Side = 'before' | 'after'

/** Names both sides. Shared by every view, so switching does not move them. */
export function SideLabels({ createdMs }: { createdMs: number | null }) {
  return (
    <div className="grid shrink-0 grid-cols-2 border-b border-border bg-panel/30 text-[10.5px] font-medium text-muted">
      <div className="flex min-w-0 items-center gap-1.5 border-r border-border px-4 py-1">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger/80" />
        <span className="truncate">Checkpoint · {formatDate(createdMs)}</span>
      </div>
      <div className="flex min-w-0 items-center gap-1.5 px-4 py-1">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success/80" />
        Now
      </div>
    </div>
  )
}

export function Pane({
  side,
  className = '',
  scrollRef,
  onScroll,
  children,
}: {
  side: Side
  className?: string
  scrollRef?: Ref<HTMLDivElement>
  onScroll?: () => void
  children: ReactNode
}) {
  return (
    <div
      ref={scrollRef}
      onScroll={onScroll}
      data-side={side}
      className={`compare-pane h-full min-w-0 overflow-auto ${
        side === 'before' ? 'border-r border-border' : ''
      } ${className}`}
    >
      {children}
    </div>
  )
}

export function VersionNote({
  version,
  side,
  action,
}: {
  version: FileVersion
  side: Side
  action?: ReactNode
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 p-8 text-center text-[12.5px] leading-relaxed text-muted">
      {describeVersion(version, side)}
      {action}
    </div>
  )
}
