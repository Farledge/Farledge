import { useState } from 'react'
import { ChevronDown, ChevronRight, Folder } from 'lucide-react'
import type { ChangeRow } from '../../lib/checkpointText'
import { basename, dirname } from '../../lib/format'

const CHANGE_LABELS: Record<ChangeRow['change'], { text: string; className: string }> = {
  added: { text: 'Added', className: 'text-success' },
  edited: { text: 'Edited', className: 'text-accent' },
  deleted: { text: 'Deleted', className: 'text-danger' },
  permissions: { text: 'Permissions', className: 'text-muted' },
}

const TEXT = 'text-[calc(11.5px*var(--ui-scale,1))]'

export function ChangeRowItem({
  row,
  note,
  action,
  disabled,
  onCompare,
  onRestore,
}: {
  row: ChangeRow
  note?: string
  action: string | null
  disabled?: boolean
  onCompare: () => void
  onRestore?: () => void
}) {
  const label = CHANGE_LABELS[row.change]
  const folder = dirname(row.path)
  const name = (
    <>
      <span className={row.change === 'deleted' ? 'text-muted line-through' : 'text-text/90'}>
        {basename(row.path)}
      </span>
      {folder && <span className="ml-1.5 text-faint">{folder}</span>}
    </>
  )
  return (
    <div
      title={row.path}
      className={`group mx-1.5 flex h-full items-center gap-2 rounded-md px-2 hover:bg-hover ${TEXT}`}
    >
      {row.isDirectory && <Folder size={12} className="shrink-0 text-sky-300/80" />}
      {row.isDirectory ? (
        <span className="min-w-0 flex-1 truncate">{name}</span>
      ) : (
        <button
          type="button"
          title={`${row.path} — compare versions`}
          onClick={onCompare}
          className="h-full min-w-0 flex-1 truncate text-left"
        >
          {name}
        </button>
      )}
      {note && <span className="shrink-0 text-warning">{note}</span>}
      <span className={`shrink-0 ${label.className}`}>{label.text}</span>
      {action && (
        <button
          type="button"
          disabled={disabled}
          aria-label={`${action.replace('…', '')} ${row.path}`}
          onClick={onRestore}
          className="w-0 shrink-0 overflow-hidden rounded text-muted opacity-0 transition-opacity group-hover:w-auto group-hover:px-1.5 group-hover:opacity-100 focus-visible:w-auto focus-visible:px-1.5 focus-visible:opacity-100 enabled:hover:bg-white/[0.08] enabled:hover:text-text disabled:text-faint"
        >
          {action}
        </button>
      )}
    </div>
  )
}

const DETAILS_STEP = 100

export function Details({
  title,
  items,
  tone,
  startOpen = false,
}: {
  title: string
  items: { path: string; note: string }[]
  tone?: 'warning'
  startOpen?: boolean
}) {
  const [isOpen, setIsOpen] = useState(startOpen)
  const [limit, setLimit] = useState(DETAILS_STEP)
  return (
    <section className={`mt-1.5 px-1.5 ${TEXT}`}>
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
        className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left transition-colors hover:bg-hover ${
          tone === 'warning' ? 'text-warning' : 'text-muted'
        }`}
      >
        {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        {title}
      </button>
      {isOpen && (
        <ul className="px-2 pb-1">
          {items.slice(0, limit).map((item) => (
            <li key={item.path} className="py-1 pl-4 leading-snug">
              <div className="truncate text-text/85" title={item.path}>
                {item.path}
              </div>
              <div className="text-[calc(10.5px*var(--ui-scale,1))] text-faint">{item.note}</div>
            </li>
          ))}
          {items.length > limit && (
            <li className="pl-4">
              <button
                type="button"
                onClick={() => setLimit(limit + DETAILS_STEP)}
                className="rounded px-1 py-0.5 text-muted hover:bg-hover hover:text-text"
              >
                Show more ({(items.length - limit).toLocaleString()} left)
              </button>
            </li>
          )}
        </ul>
      )}
    </section>
  )
}
