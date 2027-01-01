import { useMemo, useState } from 'react'
import { ArrowLeft, Check, ChevronDown, ChevronRight, Folder, RefreshCw } from 'lucide-react'
import { useCheckpoints, useCordis, useSettings } from '../../core/hooks/useCordis'
import { explorerRowHeightFromUi } from '../../core/services/settings'
import {
  BLOCKED_REASONS,
  SKIP_REASONS,
  changeRows,
  countOf,
  type ChangeRow,
} from '../../lib/checkpointText'
import { basename, dirname, formatDate } from '../../lib/format'
import { openCompareTab } from '../compare'
import { VirtualRows } from '../explorer/VirtualRows'
import { Notice, PrimaryButton, QuietButton } from './parts'

const CHANGE_LABELS: Record<ChangeRow['change'], { text: string; className: string }> = {
  added: { text: 'Added', className: 'text-success' },
  edited: { text: 'Edited', className: 'text-accent' },
  deleted: { text: 'Deleted', className: 'text-danger' },
  permissions: { text: 'Permissions', className: 'text-muted' },
}

const TEXT = 'text-[calc(11.5px*var(--ui-scale,1))]'

/** What is different from the opened checkpoint, and ways to put it back. */
export function ChangesView() {
  const ctx = useCordis()
  const { settings } = useSettings()
  const { root, target, changes, overview, operation, isOutdated } = useCheckpoints()
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null)
  const rows = useMemo(() => changeRows(changes?.steps ?? []), [changes])

  if (!target || !overview) return null
  const isRecovery = target.type === 'recovery'
  const compare = (path: string) => {
    if (!root || !changes) return
    const checkpoint = overview.checkpoints.find((item) => item.id === changes.checkpoint)
    openCompareTab(ctx, root, {
      checkpoint: changes.checkpoint,
      createdMs: checkpoint?.createdMs ?? null,
      path,
    })
  }
  const summary =
    target.type === 'checkpoint'
      ? overview.checkpoints.find((item) => item.id === target.id)
      : undefined
  const title = isRecovery
    ? target.choice === 'finish'
      ? 'Finish the interrupted restore'
      : 'Undo the interrupted restore'
    : summary
      ? formatDate(summary.createdMs)
      : 'Checkpoint'
  // An interrupted restore has to be settled before anything else.
  const canRestore = operation === null && (isRecovery || !overview.restoreInterrupted)
  const restorable = rows.filter((row) => row.change !== 'added' || overview.hasTrash)

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border px-2">
        <button
          type="button"
          title="Back to all checkpoints"
          aria-label="Back to all checkpoints"
          disabled={operation?.kind === 'restoring'}
          onClick={() => ctx.checkpoints.close()}
          className="icon-button h-6 w-6 shrink-0 disabled:opacity-40"
        >
          <ArrowLeft size={13.5} />
        </button>
        <span
          className="min-w-0 flex-1 truncate text-[calc(12px*var(--ui-scale,1))] font-medium text-text/90"
          title={title}
        >
          {title}
        </span>
        <button
          type="button"
          title="Compare again"
          aria-label="Compare again"
          disabled={operation !== null}
          onClick={() => void ctx.checkpoints.reloadChanges()}
          className="icon-button h-6 w-6 shrink-0 disabled:opacity-40"
        >
          <RefreshCw size={12.5} />
        </button>
      </div>

      {!changes ? (
        <div className="min-h-0 flex-1" />
      ) : (
        <>
          {isOutdated && operation === null && (
            <Notice
              tone="neutral"
              actions={
                <QuietButton onClick={() => void ctx.checkpoints.reloadChanges()}>
                  Compare again
                </QuietButton>
              }
            >
              Files changed after this list was made.
            </Notice>
          )}

          {(restorable.length > 0 || isRecovery) && (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
              <span className={`min-w-0 truncate text-muted ${TEXT}`}>
                {countOf(rows.length, 'change')}
              </span>
              <PrimaryButton
                disabled={!canRestore}
                onClick={() => void ctx.checkpoints.restore(null)}
              >
                {!isRecovery
                  ? 'Restore all…'
                  : target.choice === 'finish'
                    ? 'Finish restore…'
                    : 'Undo restore…'}
              </PrimaryButton>
            </div>
          )}

          <div ref={setScroller} className="min-h-0 flex-1 overflow-y-auto py-1.5">
            {rows.length === 0 && changes.blocked.length === 0 && (
              <div
                className={`flex items-center gap-1.5 px-3 py-2 leading-relaxed text-muted ${TEXT}`}
              >
                <Check size={13} className="shrink-0 text-success" />
                {changes.notProtected.length > 0
                  ? 'Nothing changed that Farledge can see.'
                  : 'Nothing changed since this checkpoint.'}
              </div>
            )}
            <VirtualRows
              rows={rows}
              scroller={scroller}
              rowHeight={explorerRowHeightFromUi(settings.ui.fontSize)}
              isPinned={() => false}
              renderRow={(row) => (
                <ChangeRowItem
                  row={row}
                  action={
                    isRecovery || (row.change === 'added' && !overview.hasTrash)
                      ? null
                      : row.change === 'added'
                        ? 'Trash…'
                        : 'Restore…'
                  }
                  disabled={!canRestore}
                  onCompare={() => compare(row.path)}
                  onRestore={() => void ctx.checkpoints.restore([row.index])}
                />
              )}
            />

            {changes.blocked.length > 0 && (
              <Details
                title={`${countOf(changes.blocked.length, 'changed item')} can’t be restored`}
                tone="warning"
                startOpen
                items={changes.blocked.map((item) => ({
                  path: item.path,
                  note: BLOCKED_REASONS[item.reason],
                }))}
              />
            )}
            {changes.notProtected.length > 0 && (
              <Details
                title={`${countOf(changes.notProtected.length, 'item')} not protected`}
                tone="warning"
                items={changes.notProtected.map((item) => ({
                  path: item.path,
                  note: BLOCKED_REASONS[item.reason],
                }))}
              />
            )}
            {changes.skipped.length > 0 && (
              <Details
                title={`${countOf(changes.skipped.length, 'skipped folder')}`}
                items={changes.skipped.map((item) => ({
                  path: item.path,
                  note: SKIP_REASONS[item.reason],
                }))}
              />
            )}
            {summary && (
              <p className="px-3 py-2 text-[calc(11px*var(--ui-scale,1))] text-faint">
                {countOf(summary.protected, 'file')} protected in this checkpoint
              </p>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function ChangeRowItem({
  row,
  action,
  disabled,
  onCompare,
  onRestore,
}: {
  row: ChangeRow
  action: string | null
  disabled: boolean
  onCompare: () => void
  onRestore: () => void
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

function Details({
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
