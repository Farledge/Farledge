import { useMemo, useState } from 'react'
import { ArrowLeft, Check, RefreshCw } from 'lucide-react'
import { useCheckpoints, useCordis, useSettings } from '../../core/hooks/useCordis'
import { explorerRowHeightFromUi } from '../../core/services/settings'
import {
  BLOCKED_REASONS,
  SKIP_REASONS,
  changeRows,
  countOf,
} from '../../lib/checkpointText'
import { formatDate } from '../../lib/format'
import { openCompareTab } from '../compare'
import { VirtualRows } from '../explorer/VirtualRows'
import { ChangeRowItem, Details } from './rows'
import { Notice, PrimaryButton, QuietButton } from './parts'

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
