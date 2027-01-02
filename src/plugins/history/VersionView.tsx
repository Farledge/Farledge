import { useMemo, useState, type ReactNode } from 'react'
import { ArrowLeft, Check, LoaderCircle, RefreshCw } from 'lucide-react'
import { useCordis, useHistory, useSettings } from '../../core/hooks/useCordis'
import type { HistoryBlocked, HistoryStep } from '../../core/ipc/history'
import { explorerRowHeightFromUi } from '../../core/services/settings'
import { countOf } from '../../lib/checkpointText'
import { formatDate } from '../../lib/format'
import { blockedReason, versionReason } from '../../lib/historyText'
import { Notice, PrimaryButton, QuietButton } from '../checkpoints/parts'
import { ChangeRowItem, Details } from '../checkpoints/rows'
import { openCompareTab } from '../compare'
import { VirtualRows } from '../explorer/VirtualRows'

const TEXT = 'text-[calc(11.5px*var(--ui-scale,1))]'

function Header({ title, children }: { title: string; children?: ReactNode }) {
  const ctx = useCordis()
  const { operation, target } = useHistory()
  const label = target && target.type !== 'recovery' ? 'Back to the version' : 'Back to all versions'
  return (
    <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border px-2">
      <button
        type="button"
        title={label}
        aria-label={label}
        disabled={operation?.kind === 'restoring'}
        onClick={() => ctx.history.back()}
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
      {children}
    </div>
  )
}

/** The files of a list, with what is not in the history below them. */
function Files({
  steps,
  blocked,
  blockedTitle,
  empty,
  renderRow,
}: {
  steps: readonly HistoryStep[]
  blocked: readonly HistoryBlocked[]
  blockedTitle: string
  empty: string
  renderRow: (row: HistoryStep & { key: string; index: number }) => ReactNode
}) {
  const { settings: app } = useSettings()
  const { settings } = useHistory()
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null)
  const rows = useMemo(
    () => steps.map((step, index) => ({ ...step, index, key: step.path })),
    [steps],
  )
  return (
    <div ref={setScroller} className="min-h-0 flex-1 overflow-y-auto py-1.5">
      {rows.length === 0 && blocked.length === 0 && (
        <div className={`flex items-center gap-1.5 px-3 py-2 leading-relaxed text-muted ${TEXT}`}>
          <Check size={13} className="shrink-0 text-success" />
          {empty}
        </div>
      )}
      <VirtualRows
        rows={rows}
        scroller={scroller}
        rowHeight={explorerRowHeightFromUi(app.ui.fontSize)}
        isPinned={() => false}
        renderRow={renderRow}
      />
      {blocked.length > 0 && (
        <Details
          title={`${countOf(blocked.length, 'changed file')} ${blockedTitle}`}
          tone="warning"
          startOpen
          items={blocked.map((item) => ({
            path: item.path,
            note: blockedReason(item.reason, settings?.maxFile),
          }))}
        />
      )}
    </div>
  )
}

/** What the opened version changed. */
export function VersionView() {
  const ctx = useCordis()
  const { root, opened, changes, overview, operation } = useHistory()
  const version = overview?.versions.find((item) => item.id === opened)
  if (!root || !overview || !version) return null
  const date = formatDate(version.savedMs)
  const previous = overview.versions.find((item) => item.id === changes?.previous)
  const canRestore = operation === null && !overview.restoreInterrupted
  const canUndo = changes !== null && changes.steps.length > 0

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Header title={version.name || date} />
      <div className="flex shrink-0 flex-col gap-2 border-b border-border px-3 py-2">
        <p className={`text-muted ${TEXT}`}>
          {version.name && `${date} · `}
          {versionReason(version)}
        </p>
        {!overview.usesGit && (
          <div className="flex flex-wrap gap-1.5">
            {canUndo && (
              <QuietButton
                disabled={!canRestore}
                onClick={() => void ctx.history.openPlan({ type: 'undo', id: version.id })}
              >
                Undo these changes…
              </QuietButton>
            )}
            <QuietButton
              disabled={!canRestore}
              onClick={() => void ctx.history.openPlan({ type: 'return', id: version.id })}
            >
              Go back to this version…
            </QuietButton>
          </div>
        )}
      </div>
      {!changes ? (
        <div className={`flex items-center gap-2 px-3 py-3 text-muted ${TEXT}`}>
          <LoaderCircle size={12} className="animate-spin" />
          Comparing…
        </div>
      ) : changes.previous === null ? (
        <p className={`px-3 py-3 leading-relaxed text-muted ${TEXT}`}>
          The oldest version, with {countOf(changes.fileCount, 'file')}. There is no earlier one to
          compare it with.
        </p>
      ) : (
        <>
          <p className={`shrink-0 px-3 pt-2 text-muted ${TEXT}`}>
            {countOf(changes.steps.length, 'change')} since the version before
          </p>
          <Files
            steps={changes.steps}
            blocked={changes.blocked}
            blockedTitle="not in the history"
            empty="No files changed."
            renderRow={(row) => (
              <ChangeRowItem
                row={row}
                action={null}
                onCompare={() =>
                  openCompareTab(ctx, root, {
                    checkpoint: changes.previous as string,
                    createdMs: previous?.savedMs ?? null,
                    path: row.path,
                    history: { after: version.id, afterMs: version.savedMs },
                  })
                }
              />
            )}
          />
        </>
      )}
    </div>
  )
}

/** What would be put back, and buttons to do it. */
export function PlanView() {
  const ctx = useCordis()
  const { root, target, plan, overview, operation, isOutdated } = useHistory()
  if (!root || !target || !overview) return null
  const isRecovery = target.type === 'recovery'
  const version = isRecovery
    ? undefined
    : overview.versions.find((item) => item.id === target.id)
  const name = version && (version.name || formatDate(version.savedMs))
  const title = isRecovery
    ? target.choice === 'finish'
      ? 'Finish putting files back'
      : 'Undo what was put back'
    : target.type === 'undo'
      ? `Undo: ${name}`
      : `Go back to: ${name}`
  const source = overview.versions.find((item) => item.id === plan?.version)
  const canRestore = operation === null && (isRecovery || !overview.restoreInterrupted)
  const possible = (plan?.steps ?? []).filter(
    (step) => step.change !== 'added' || overview.hasTrash,
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Header title={title}>
        <button
          type="button"
          title="Compare again"
          aria-label="Compare again"
          disabled={operation !== null}
          onClick={() => void ctx.history.reloadPlan()}
          className="icon-button h-6 w-6 shrink-0 disabled:opacity-40"
        >
          <RefreshCw size={12.5} />
        </button>
      </Header>
      {plan && (
        <>
          {isOutdated && operation === null && (
            <Notice
              tone="neutral"
              actions={
                <QuietButton onClick={() => void ctx.history.reloadPlan()}>
                  Compare again
                </QuietButton>
              }
            >
              Files changed after this list was made.
            </Notice>
          )}
          {(possible.length > 0 || isRecovery) && (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
              <span className={`min-w-0 truncate text-muted ${TEXT}`}>
                {countOf(plan.steps.length, 'file')} different now
              </span>
              <PrimaryButton disabled={!canRestore} onClick={() => void ctx.history.restore(null)}>
                {isRecovery
                  ? target.choice === 'finish'
                    ? 'Finish…'
                    : 'Undo…'
                  : target.type === 'undo'
                    ? 'Undo all…'
                    : 'Go back…'}
              </PrimaryButton>
            </div>
          )}
          <Files
            steps={plan.steps}
            blocked={plan.blocked}
            blockedTitle="can’t be put back"
            empty={
              target.type === 'undo'
                ? 'Nothing to undo. These files are as they were before.'
                : 'Nothing to do. All files in the history are as they were then.'
            }
            renderRow={(row) => (
              <ChangeRowItem
                row={row}
                note={row.changedLater ? 'Changed later' : undefined}
                action={
                  isRecovery || (row.change === 'added' && !overview.hasTrash)
                    ? null
                    : row.change === 'added'
                      ? 'Trash…'
                      : 'Put back…'
                }
                disabled={!canRestore}
                onCompare={() =>
                  openCompareTab(ctx, root, {
                    checkpoint: plan.version,
                    createdMs: source?.savedMs ?? null,
                    path: row.path,
                    history: { after: null, afterMs: null },
                  })
                }
                onRestore={() => void ctx.history.restore([row.index])}
              />
            )}
          />
        </>
      )}
    </div>
  )
}
