import { useEffect, useState } from 'react'
import { Check, ChevronRight, GitBranch, History, LoaderCircle, TriangleAlert } from 'lucide-react'
import { useCordis, useHistory, useTabs } from '../../core/hooks/useCordis'
import type { HistoryVersion, NotIncludedList } from '../../core/ipc/history'
import type { HistoryOperation } from '../../core/services/history'
import { countOf, restoreSummary } from '../../lib/checkpointText'
import { formatBytes, formatDate, formatRelativeTime } from '../../lib/format'
import {
  OLD_VERSIONS,
  countOld,
  excludedReason,
  keptSince,
  notIncludedText,
  versionReason,
  type OldVersions,
} from '../../lib/historyText'
import {
  Notice,
  OperationProgress,
  PrimaryButton,
  ProblemList,
  QuietButton,
} from '../checkpoints/parts'
import { PlanView, VersionView } from './VersionView'

const VERSIONS_SHOWN = 200
const SMALL = 'text-[calc(11.5px*var(--ui-scale,1))] leading-relaxed'
const LINK = 'font-medium text-accent hover:underline disabled:text-faint disabled:no-underline'

export function HistoryView() {
  const ctx = useCordis()
  const { root, overview, operation, loadError, actionError, notIncluded, opened, target, result } =
    useHistory()

  // Also notices when the project started using Git.
  useEffect(() => {
    if (root) void ctx.history.refresh(root)
  }, [ctx, root])

  if (!overview) {
    return loadError ? (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-5 text-center">
        <TriangleAlert size={19} strokeWidth={1.7} className="text-danger" />
        <p className={`selectable max-w-[230px] break-words text-muted ${SMALL}`}>{loadError}</p>
        <div className="flex gap-1.5">
          <QuietButton onClick={() => void ctx.history.refresh()}>Try again</QuietButton>
          <QuietButton onClick={() => ctx.settings.open()}>Settings</QuietButton>
        </div>
      </div>
    ) : root ? (
      <div className="flex h-full items-center justify-center gap-2 text-[calc(12px*var(--ui-scale,1))] text-muted">
        <LoaderCircle size={14} className="animate-spin" />
        Loading history…
      </div>
    ) : null
  }

  const { versions, usesGit, isOn, problem } = overview
  const canSave = isOn && !usesGit
  const hasVersions = versions.length > 0
  const isList = !opened && !target

  return (
    <div className="flex h-full min-h-0 flex-col">
      {isList && canSave && !problem && <SaveVersion disabled={operation !== null} />}

      {operation && <Running operation={operation} />}

      {actionError && (
        <Notice tone="danger" onDismiss={() => ctx.history.dismissError()}>
          {actionError}
        </Notice>
      )}
      {overview.restoreInterrupted && !operation && target?.type !== 'recovery' && (
        <Notice
          tone="warning"
          actions={
            <>
              <QuietButton
                onClick={() => void ctx.history.openPlan({ type: 'recovery', choice: 'finish' })}
              >
                Finish…
              </QuietButton>
              <QuietButton
                onClick={() => void ctx.history.openPlan({ type: 'recovery', choice: 'undo' })}
              >
                Undo…
              </QuietButton>
              <QuietButton onClick={() => void ctx.history.dismissInterrupted()}>
                Keep as is…
              </QuietButton>
            </>
          }
        >
          Farledge stopped while putting files back, so some may be back and others not.
        </Notice>
      )}
      {result && !operation && (
        <Notice
          tone={result.failed.length > 0 || result.changed.length > 0 ? 'warning' : 'neutral'}
          onDismiss={() => ctx.history.dismissResult()}
          actions={
            result.done > 0 && (
              <QuietButton onClick={() => void ctx.history.openUndo()}>Undo…</QuietButton>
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
      {loadError && <Notice tone="danger">This list may be out of date. {loadError}</Notice>}
      {problem && (
        <Notice
          tone="danger"
          actions={<QuietButton onClick={() => ctx.settings.open()}>Settings</QuietButton>}
        >
          {problem}. You can delete it in the settings and start again. Your files are not affected.
        </Notice>
      )}

      {isList && usesGit && (hasVersions || isOn) && (
        <Notice
          tone="neutral"
          actions={
            <QuietButton onClick={() => ctx.uiSlots.requestSidebarView('git')}>
              Source Control
            </QuietButton>
          }
        >
          This project uses Git now, so Farledge no longer saves versions. Commit your changes with
          Git instead.
          {hasVersions && ' The versions below are kept.'}
        </Notice>
      )}
      {isList && !usesGit && !isOn && hasVersions && (
        <Notice
          tone="neutral"
          actions={
            <PrimaryButton
              disabled={operation !== null}
              onClick={() => void ctx.history.turnOn()}
            >
              Keep history
            </PrimaryButton>
          }
        >
          History is off for this folder. The versions below are kept.
        </Notice>
      )}

      {isList && canSave && hasVersions && notIncluded && <NotIncluded list={notIncluded} />}

      {target ? <PlanView /> : opened ? <VersionView /> : null}
      <div className={isList ? 'min-h-0 flex-1 overflow-y-auto py-1.5' : 'hidden'}>
        {hasVersions ? (
          <Versions key={root} versions={versions} />
        ) : usesGit ? (
          !isOn && <UsesGit />
        ) : isOn ? (
          !problem && !operation && <p className={`px-3 py-2 text-muted ${SMALL}`}>No versions yet.</p>
        ) : (
          <Offer />
        )}
      </div>

      {isList && hasVersions && <Footer />}
    </div>
  )
}

function Running({ operation }: { operation: HistoryOperation }) {
  const ctx = useCordis()
  const canCancel = operation.kind !== 'deleting' && operation.kind !== 'turningOn'
  return (
    <OperationProgress
      operation={operation}
      label={
        operation.kind === 'deleting'
          ? 'Deleting versions'
          : operation.kind === 'restoring'
            ? 'Putting files back'
            : undefined
      }
      onCancel={canCancel ? () => ctx.history.cancel() : undefined}
    />
  )
}

function SaveVersion({ disabled }: { disabled: boolean }) {
  const ctx = useCordis()
  const { root } = useHistory()
  const tabs = useTabs()
  const [name, setName] = useState('')
  const unsavedCount = root ? (tabs.dirtyCounts.get(root) ?? 0) : 0

  return (
    <form
      className="flex shrink-0 flex-col gap-2 border-b border-border px-3 py-2.5"
      onSubmit={(event) => {
        event.preventDefault()
        if (disabled) return
        void ctx.history.save(name).then((saved) => {
          if (saved) setName('')
        })
      }}
    >
      <input
        value={name}
        maxLength={200}
        spellCheck={false}
        placeholder="Name (optional)"
        aria-label="Name of the version"
        onChange={(event) => setName(event.target.value)}
        className="w-full rounded-lg border border-border bg-app/60 px-2.5 py-1.5 text-[calc(12px*var(--ui-scale,1))] text-text outline-none placeholder:text-faint focus:border-accent/50"
      />
      <PrimaryButton type="submit" disabled={disabled}>
        <Check size={12.5} />
        Save version
      </PrimaryButton>
      {unsavedCount > 0 && (
        <p className={`text-warning ${SMALL}`}>
          Unsaved edits in {countOf(unsavedCount, 'tab')} won’t be included.
        </p>
      )}
    </form>
  )
}

/** The question for a folder without a history. */
function Offer() {
  const ctx = useCordis()
  const { overview, settings, operation, notIncluded } = useHistory()
  const limit = settings ? formatBytes(settings.maxFile) : null
  const isBusy = operation !== null
  return (
    <div className="flex flex-col gap-3 px-4 py-4">
      <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-white/[0.045] text-muted">
        <History size={18} strokeWidth={1.7} />
      </div>
      <h2 className="text-[calc(13px*var(--ui-scale,1))] font-semibold text-text">
        Keep a history of this folder?
      </h2>
      <p className={`text-muted ${SMALL}`}>
        Farledge can save versions as you work, so earlier states of your files are not lost.
      </p>
      <p className={`text-muted ${SMALL}`}>
        Not all files are included{limit && `, for example files over ${limit}`}.{' '}
        {!notIncluded && (
          <button
            type="button"
            disabled={isBusy}
            onClick={() => void ctx.history.preview()}
            className={LINK}
          >
            See what’s not included
          </button>
        )}
      </p>
      {notIncluded && (
        <div className="overflow-hidden rounded-lg border border-border">
          <NotIncluded list={notIncluded} isPreview />
        </div>
      )}
      <p className={`text-muted ${SMALL}`}>
        Versions are kept until you delete them, and use space on this computer.
      </p>
      {overview && !overview.hasIgnoreFile && (
        <p className={`text-muted ${SMALL}`}>
          This adds a <span className="font-mono">.gitignore</span> file to the folder. It lists
          what to leave out, and you can edit it.
        </p>
      )}
      <PrimaryButton disabled={isBusy} onClick={() => void ctx.history.turnOn()}>
        Keep history
      </PrimaryButton>
    </div>
  )
}

function UsesGit() {
  const ctx = useCordis()
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-white/[0.045] text-muted">
        <GitBranch size={19} strokeWidth={1.7} />
      </div>
      <p className={`max-w-[220px] text-muted ${SMALL}`}>
        This project uses Git, so its history is your commits. Farledge never commits for you.
      </p>
      <QuietButton onClick={() => ctx.uiSlots.requestSidebarView('git')}>Source Control</QuietButton>
    </div>
  )
}

function NotIncluded({ list, isPreview = false }: { list: NotIncludedList; isPreview?: boolean }) {
  const ctx = useCordis()
  const { settings } = useHistory()
  const [isOpen, setIsOpen] = useState(isPreview)
  const text =
    isPreview && list.total > 0
      ? `${countOf(list.total, 'item')} would not be included.`
      : notIncludedText(list)
  const hasLarge = list.counts.some((item) => item.reason === 'tooLarge')
  return (
    <div className={`shrink-0 border-b border-border bg-white/[0.02] px-3 py-2 ${SMALL}`}>
      <div className="flex items-start justify-between gap-2">
        <span className={list.total > 0 ? 'text-text/90' : 'text-muted'}>{text}</span>
        {list.total > 0 && (
          <button
            type="button"
            aria-expanded={isOpen}
            onClick={() => setIsOpen(!isOpen)}
            className={`shrink-0 ${LINK}`}
          >
            {isOpen ? 'Hide' : 'Show'}
          </button>
        )}
      </div>
      {isOpen && list.total > 0 && (
        <div className="selectable mt-1.5 max-h-56 overflow-y-auto">
          {list.counts.map(({ reason, count }) => {
            const items = list.items.filter((item) => item.reason === reason)
            return (
              <section key={reason} className="mb-2 last:mb-0">
                <h3 className="text-muted">
                  {excludedReason(reason, settings?.maxFile)} · {count.toLocaleString()}
                </h3>
                <ul>
                  {items.map((item) => (
                    <li key={item.path} className="flex items-baseline gap-2 text-text/80">
                      <span className="min-w-0 flex-1 truncate" title={item.path}>
                        {item.path}
                        {item.isFolder && '/'}
                      </span>
                      {item.size !== null && reason === 'tooLarge' && (
                        <span className="shrink-0 text-faint tabular-nums">
                          {formatBytes(item.size)}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                {items.length < count && (
                  <div className="text-faint">
                    …and {(count - items.length).toLocaleString()} more
                  </div>
                )}
              </section>
            )
          })}
          {hasLarge && (
            <button type="button" onClick={() => ctx.settings.open()} className={LINK}>
              Change the size limit
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function Versions({ versions }: { versions: readonly HistoryVersion[] }) {
  const ctx = useCordis()
  const { operation } = useHistory()
  const [shown, setShown] = useState(VERSIONS_SHOWN)
  return (
    <>
      <ul>
        {versions.slice(0, shown).map((version) => {
          const date = formatDate(version.savedMs)
          return (
            <li key={version.id}>
              <button
                type="button"
                disabled={operation !== null}
                title={`${version.name ? `${version.name} · ` : ''}${date}`}
                onClick={() => void ctx.history.open(version.id)}
                className="group mx-1.5 flex w-[calc(100%-12px)] items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors enabled:hover:bg-hover disabled:opacity-60"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[calc(12px*var(--ui-scale,1))] font-medium text-text/90">
                    {version.name || date}
                  </div>
                  <div className="mt-0.5 flex flex-wrap gap-x-2 text-[calc(11px*var(--ui-scale,1))] text-muted">
                    <span>{formatRelativeTime(version.savedMs)}</span>
                    <span>{versionReason(version)}</span>
                  </div>
                </div>
                <ChevronRight
                  size={13}
                  className="shrink-0 text-faint transition-colors group-hover:text-muted"
                />
              </button>
            </li>
          )
        })}
      </ul>
      {versions.length > shown && (
        <div className="px-3 py-2">
          <QuietButton onClick={() => setShown(shown + VERSIONS_SHOWN)}>Show more</QuietButton>
        </div>
      )}
    </>
  )
}

function Footer() {
  const ctx = useCordis()
  const { overview, operation, isChoosingOld } = useHistory()
  const [choice, setChoice] = useState<OldVersions>('90')
  if (!overview) return null
  const count = countOld(overview.versions, keptSince(choice, Date.now()))
  const isBusy = operation !== null

  return (
    <div className={`shrink-0 border-t border-border px-3 py-2 text-muted ${SMALL}`}>
      <p>
        Versions are kept until you delete them. Using {formatBytes(overview.usedBytes)}.{' '}
        {!isChoosingOld && (
          <button
            type="button"
            disabled={isBusy || overview.versions.length < 2}
            onClick={() => ctx.history.chooseOld(true)}
            className={LINK}
          >
            Delete old versions…
          </button>
        )}
      </p>
      {isChoosingOld && (
        <div className="mt-2 flex flex-col gap-2">
          <label className="flex items-center justify-between gap-2">
            Delete versions
            <select
              value={choice}
              onChange={(event) => setChoice(event.target.value as OldVersions)}
              style={{ colorScheme: 'dark' }}
              className="min-w-0 rounded-lg border border-border bg-app/60 px-2 py-1 text-text outline-none focus:border-accent/50"
            >
              {OLD_VERSIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <p>
            {count === 0
              ? 'There are none to delete.'
              : `${countOf(count, 'version')} will be deleted for good. The latest one always stays.`}
          </p>
          <div className="flex gap-1.5">
            <QuietButton
              disabled={isBusy || count === 0}
              onClick={() => void ctx.history.removeOld(choice)}
            >
              Delete…
            </QuietButton>
            <QuietButton onClick={() => ctx.history.chooseOld(false)}>Cancel</QuietButton>
          </div>
        </div>
      )}
    </div>
  )
}
