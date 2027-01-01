import { Camera, ChevronRight, CircleSlash, History, LoaderCircle, TriangleAlert } from 'lucide-react'
import { useCheckpoints, useCordis, useTabs } from '../../core/hooks/useCordis'
import type { CheckpointSummary, RestoreProblem } from '../../core/ipc/checkpoints'
import { countOf, restoreSummary } from '../../lib/checkpointText'
import { formatDate, formatRelativeTime } from '../../lib/format'
import { ChangesView } from './ChangesView'
import { Notice, OperationProgress, PrimaryButton, QuietButton } from './parts'

const PROBLEMS_SHOWN = 20

export function CheckpointsView() {
  const ctx = useCordis()
  const state = useCheckpoints()
  const tabs = useTabs()
  const { overview, operation, result, target } = state

  if (!overview) {
    return state.loadError ? (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-5 text-center">
        <TriangleAlert size={19} strokeWidth={1.7} className="text-danger" />
        <p className="selectable max-w-[230px] text-[calc(11.5px*var(--ui-scale,1))] leading-relaxed break-words text-muted">
          {state.loadError}
        </p>
        <QuietButton onClick={() => void ctx.checkpoints.refresh()}>Try again</QuietButton>
      </div>
    ) : (
      <div className="flex h-full items-center justify-center gap-2 text-[calc(12px*var(--ui-scale,1))] text-muted">
        <LoaderCircle size={14} className="animate-spin" />
        Loading checkpoints…
      </div>
    )
  }

  const isOff = state.settings?.enabled === false || !overview.project.enabled
  const unsavedCount = state.root ? (tabs.dirtyCounts.get(state.root) ?? 0) : 0
  const isBusy = operation !== null

  return (
    <div className="flex h-full min-h-0 flex-col">
      {!target && (
        <div className="shrink-0 border-b border-border px-3 py-2.5">
          {isOff ? (
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex min-w-0 items-center gap-1.5 text-[calc(11.5px*var(--ui-scale,1))] text-muted">
                <CircleSlash size={12} className="shrink-0" />
                {state.settings?.enabled === false
                  ? 'Checkpoints are off'
                  : 'Off for this project'}
              </span>
              <QuietButton onClick={() => ctx.settings.open()}>Settings</QuietButton>
            </div>
          ) : (
            <div className="flex flex-col">
              <PrimaryButton disabled={isBusy} onClick={() => void ctx.checkpoints.save()}>
                <Camera size={12.5} />
                Save checkpoint
              </PrimaryButton>
              {unsavedCount > 0 && (
                <p className="mt-2 text-[calc(11px*var(--ui-scale,1))] leading-relaxed text-warning">
                  Unsaved edits in {countOf(unsavedCount, 'tab')} won’t be included.
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {operation && (
        <OperationProgress operation={operation} onCancel={() => ctx.checkpoints.cancel()} />
      )}

      {overview.restoreInterrupted && !isBusy && target?.type !== 'recovery' && (
        <Notice
          tone="warning"
          actions={
            <>
              <QuietButton
                onClick={() => void ctx.checkpoints.open({ type: 'recovery', choice: 'finish' })}
              >
                Finish…
              </QuietButton>
              <QuietButton
                onClick={() => void ctx.checkpoints.open({ type: 'recovery', choice: 'undo' })}
              >
                Undo…
              </QuietButton>
              <QuietButton onClick={() => void ctx.checkpoints.dismissInterrupted()}>
                Keep as is…
              </QuietButton>
            </>
          }
        >
          A restore stopped before it was done, so some files may be restored and others not.
        </Notice>
      )}

      {state.actionError && (
        <Notice tone="danger" onDismiss={() => ctx.checkpoints.dismissError()}>
          {state.actionError}
        </Notice>
      )}

      {result && !isBusy && (
        <Notice
          tone={result.failed.length > 0 || result.changed.length > 0 ? 'warning' : 'neutral'}
          onDismiss={() => ctx.checkpoints.dismissResult()}
          actions={
            result.done > 0 && (
              <QuietButton
                onClick={() => {
                  const id = result.undo
                  ctx.checkpoints.dismissResult()
                  void ctx.checkpoints.open({ type: 'checkpoint', id })
                }}
              >
                Undo…
              </QuietButton>
            )
          }
        >
          {restoreSummary(result)}
          <ProblemList title="Failed" items={result.failed} />
          <ProblemList
            title="Not touched, because they changed in the meantime"
            items={result.changed}
          />
          <ProblemList title="Added later, left in the folder" items={result.leftInPlace} />
        </Notice>
      )}

      {state.loadError && (
        <Notice tone="danger">This list may be out of date. {state.loadError}</Notice>
      )}

      {target ? (
        <ChangesView />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto py-1.5">
          {overview.checkpoints.length === 0 && overview.unreadable === 0 && (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-white/[0.045] text-muted">
                <History size={19} strokeWidth={1.7} />
              </div>
              <div className="text-[calc(12.5px*var(--ui-scale,1))] font-medium text-text/90">
                No checkpoints yet
              </div>
              <p className="max-w-[220px] text-[calc(11.5px*var(--ui-scale,1))] leading-relaxed text-muted">
                A checkpoint keeps a copy of this folder, so you can see what changed later and
                put files back.
              </p>
            </div>
          )}
          {overview.checkpoints.map((checkpoint) => (
            <CheckpointRow
              key={checkpoint.id}
              checkpoint={checkpoint}
              disabled={isBusy}
              onOpen={() =>
                void ctx.checkpoints.open({ type: 'checkpoint', id: checkpoint.id })
              }
            />
          ))}
          {overview.unreadable > 0 && (
            <p className="px-3 py-2 text-[calc(11px*var(--ui-scale,1))] leading-relaxed text-warning">
              {countOf(overview.unreadable, 'checkpoint')} can’t be read and can’t be restored.
            </p>
          )}
        </div>
      )}
    </div>
  )
}

function CheckpointRow({
  checkpoint,
  disabled,
  onOpen,
}: {
  checkpoint: CheckpointSummary
  disabled: boolean
  onOpen: () => void
}) {
  const date = formatDate(checkpoint.createdMs)
  return (
    <button
      type="button"
      disabled={disabled}
      title={`${date} — see what changed since`}
      onClick={onOpen}
      className="group mx-1.5 flex w-[calc(100%-12px)] items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors enabled:hover:bg-hover disabled:opacity-60"
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-1.5 text-[calc(12px*var(--ui-scale,1))]">
          <span className="truncate font-medium text-text/90">{date}</span>
          <span className="shrink-0 text-[calc(10.5px*var(--ui-scale,1))] text-faint">
            {formatRelativeTime(checkpoint.createdMs)}
          </span>
        </div>
        <div className="mt-0.5 flex flex-wrap gap-x-2 text-[calc(11px*var(--ui-scale,1))] text-muted">
          {checkpoint.origin === 'beforeRestore' && <span>Before a restore</span>}
          <span>{countOf(checkpoint.protected, 'file')}</span>
          {checkpoint.notProtected > 0 && (
            <span className="text-warning">
              {checkpoint.notProtected.toLocaleString()} not protected
            </span>
          )}
        </div>
      </div>
      <ChevronRight
        size={13}
        className="shrink-0 text-faint transition-colors group-hover:text-muted"
      />
    </button>
  )
}

function ProblemList({ title, items }: { title: string; items: RestoreProblem[] }) {
  if (items.length === 0) return null
  return (
    <div className="mt-1.5">
      <div className="text-muted">{title}:</div>
      <ul className="max-h-40 overflow-y-auto">
        {items.slice(0, PROBLEMS_SHOWN).map((item) => (
          <li key={item.path} className="break-words">
            {item.path}
            {item.message && <span className="text-muted"> — {item.message}</span>}
          </li>
        ))}
      </ul>
      {items.length > PROBLEMS_SHOWN && (
        <div className="text-muted">
          …and {(items.length - PROBLEMS_SHOWN).toLocaleString()} more
        </div>
      )}
    </div>
  )
}
