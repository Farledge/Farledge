import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  GitBranch,
  GitCommitHorizontal,
  LoaderCircle,
  Minus,
  Plus,
  RefreshCw,
  Trash2,
  TriangleAlert,
  Undo2,
  X,
} from 'lucide-react'
import { useCordis, useGit, useWorkspace } from '../../core/hooks/useCordis'
import { confirmAction } from '../../core/dialog'
import type { GitDiffSection, GitStatusEntry } from '../../core/ipc/git'
import { describeGitEntry } from '../../core/services/git'
import { openDiffTab } from '../diff'
import { basename, formatRelativeTime, shortcutLabel } from '../../lib/format'
import { GitBadge } from '../../components/GitBadge'

type SectionKey = 'conflicts' | 'staged' | 'changes' | 'commits'

const DEFAULT_COLLAPSED: Record<SectionKey, boolean> = {
  conflicts: false,
  staged: false,
  changes: false,
  commits: true,
}

function displayPath(entry: GitStatusEntry): string {
  return entry.relativePath ?? entry.repoPath
}

function originalPath(entry: GitStatusEntry): string | null {
  if (!entry.origPath) return null
  return entry.origRelativePath ?? entry.origPath
}

interface SectionHeaderProps {
  title: string
  count?: number
  badgeClass?: string
  collapsed: boolean
  onToggle: () => void
  children?: ReactNode
}

function SectionHeader({
  title,
  count,
  badgeClass = 'bg-white/[0.06] text-muted',
  collapsed,
  onToggle,
  children,
}: SectionHeaderProps) {
  return (
    <div className="flex h-8 shrink-0 items-center gap-1 px-2 text-[calc(10.5px*var(--ui-scale,1))] font-semibold tracking-[0.08em] text-faint uppercase">
      <button
        type="button"
        title={collapsed ? `Expand ${title}` : `Collapse ${title}`}
        onClick={onToggle}
        className="inline-flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 transition-colors hover:text-muted"
      >
        {collapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
        <span className="truncate">{title}</span>
        {typeof count === 'number' && (
          <span
            className={`rounded-full px-1.5 py-px text-[calc(9.5px*var(--ui-scale,1))] font-semibold tracking-normal ${badgeClass}`}
          >
            {count}
          </span>
        )}
      </button>
      {children && (
        <div className="ml-auto flex shrink-0 items-center gap-0.5 text-[calc(10.5px*var(--ui-scale,1))] font-medium tracking-normal normal-case">
          {children}
        </div>
      )}
    </div>
  )
}

function textActionClass(disabled: boolean): string {
  return `rounded px-1.5 py-0.5 transition-colors ${
    disabled
      ? 'cursor-default text-faint/50'
      : 'text-muted hover:bg-hover hover:text-text'
  }`
}

interface SourceRowProps {
  entry: GitStatusEntry
  badgeCode?: string
  primary: string
  secondary?: string | null
  deleted?: boolean
  onOpen: () => void
  children?: ReactNode
}

function SourceRow({
  entry,
  badgeCode,
  primary,
  secondary,
  deleted = false,
  onOpen,
  children,
}: SourceRowProps) {
  const label = describeGitEntry(entry)
  return (
    <div
      role="button"
      tabIndex={0}
      title={secondary ? `${secondary} → ${primary}` : primary}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
        }
      }}
      className="group flex min-h-[30px] cursor-default items-center gap-2 rounded-md px-2 py-1 text-[calc(12px*var(--ui-scale,1))] outline-none transition-colors hover:bg-hover focus-visible:bg-hover"
    >
      <GitBadge code={badgeCode ?? entry.statusLabel} label={label} />
      <div className="min-w-0 flex-1">
        {secondary && (
          <div className="truncate font-mono text-[calc(10px*var(--ui-scale,1))] text-faint" title={secondary}>
            {secondary} →
          </div>
        )}
        <div
          className={`truncate font-mono text-[calc(11.5px*var(--ui-scale,1))] ${
            deleted ? 'text-muted line-through decoration-faint/60' : 'text-text/90'
          }`}
          title={primary}
        >
          {primary}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
        {children}
      </div>
    </div>
  )
}

export function SourceControlView() {
  const ctx = useCordis()
  const git = useGit()
  const workspace = useWorkspace()
  const root = workspace.activeRoot

  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Record<SectionKey, boolean>>(DEFAULT_COLLAPSED)

  // Reset composer / UI state when switching projects.
  useEffect(() => {
    setMessage('')
    setBusy(null)
    setCollapsed(DEFAULT_COLLAPSED)
  }, [root])

  const toggleSection = (key: SectionKey) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const run = async (key: string, action: () => Promise<unknown>): Promise<void> => {
    if (busy) return
    setBusy(key)
    try {
      await action()
    } finally {
      setBusy(null)
    }
  }

  const status = git.status

  // ---- initial loading / fatal errors / non-repo --------------------------

  if (!status) {
    if (git.error) {
      return (
        <div className="flex h-full flex-col items-center justify-center gap-3 px-5 py-8 text-center">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-danger/10 text-danger">
            <TriangleAlert size={19} strokeWidth={1.7} />
          </div>
          <div>
            <div className="text-[calc(12.5px*var(--ui-scale,1))] font-medium text-text/90">Git is unavailable</div>
            <p className="mt-1 max-w-[230px] break-words text-[calc(11.5px*var(--ui-scale,1))] leading-relaxed text-muted">
              {git.error}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void ctx.git.refresh(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-white/[0.07] px-2.5 py-1.5 text-[calc(11.5px*var(--ui-scale,1))] font-medium text-text transition-colors hover:bg-white/[0.11]"
          >
            <RefreshCw size={12} />
            Retry
          </button>
        </div>
      )
    }
    return (
      <div className="flex h-full items-center justify-center gap-2 text-[calc(12px*var(--ui-scale,1))] text-muted">
        <LoaderCircle size={14} className="animate-spin" />
        Reading repository…
      </div>
    )
  }

  if (!status.isRepo) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 py-10 text-center">
        <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-white/[0.045] text-muted">
          <GitBranch size={19} strokeWidth={1.7} />
        </div>
        <div className="text-[calc(12.5px*var(--ui-scale,1))] font-medium text-text/90">Not a Git repository</div>
        <p className="max-w-[220px] text-[calc(11.5px*var(--ui-scale,1))] leading-relaxed text-muted">
          Open a folder inside a Git repository to see changes, stage files and commit.
        </p>
        <button
          type="button"
          title="Re-check this folder"
          onClick={() => void ctx.git.refresh(true)}
          className="mt-1 inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[calc(11.5px*var(--ui-scale,1))] text-muted transition-colors hover:bg-hover hover:text-text"
        >
          <RefreshCw size={12} className={git.loading ? 'animate-spin' : ''} />
          Check again
        </button>
      </div>
    )
  }

  // ---- derived sections ---------------------------------------------------

  const entries = status.entries
  const conflicts = entries.filter((entry) => entry.conflicted)
  const staged = entries.filter((entry) => entry.staged && !entry.conflicted)
  const changes = entries.filter(
    (entry) => !entry.conflicted && (entry.unstaged || entry.untracked),
  )

  const stagedPaths = staged.map((entry) => entry.repoPath)
  const changeStagePaths = changes.map((entry) => entry.repoPath)
  const trackedDiscardPaths = changes
    .filter((entry) => !entry.untracked && entry.unstaged)
    .map((entry) => entry.repoPath)
  const untrackedDiscardPaths = changes
    .filter((entry) => entry.untracked)
    .map((entry) => entry.repoPath)

  const branchLabel =
    status.branch ?? (status.headOid ? `detached @ ${status.headOid.slice(0, 7)}` : 'HEAD')
  const trimmedMessage = message.trim()
  const canCommit =
    trimmedMessage.length > 0 && staged.length > 0 && conflicts.length === 0 && !busy

  const openDiff = (entry: GitStatusEntry, section: GitDiffSection) => {
    const activeRoot = workspace.activeRoot
    if (!activeRoot) return
    const display = displayPath(entry)
    openDiffTab(
      ctx,
      activeRoot,
      {
        repoPath: entry.repoPath,
        relativePath: entry.relativePath,
        name: basename(display),
      },
      section,
    )
  }

  const submitCommit = async () => {
    if (!canCommit) return
    await run('commit', async () => {
      const ok = await ctx.git.commit(trimmedMessage)
      if (ok) setMessage('')
    })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      void submitCommit()
    }
    event.stopPropagation()
  }

  const discardEntry = async (entry: GitStatusEntry) => {
    const display = displayPath(entry)
    if (entry.untracked) {
      const ok = await confirmAction(
        `Delete untracked "${display}"? This cannot be undone.`,
        { title: 'Delete Untracked', danger: true, okLabel: 'Delete' },
      )
      if (!ok) return
      await run(`discard:${entry.repoPath}`, () => ctx.git.discard([], [entry.repoPath]))
    } else {
      const ok = await confirmAction(
        `Discard unstaged changes in "${display}"? This cannot be undone.`,
        { title: 'Discard Changes', danger: true, okLabel: 'Discard' },
      )
      if (!ok) return
      await run(`discard:${entry.repoPath}`, () =>
        ctx.git.discard([entry.repoPath], []),
      )
    }
  }

  const discardAllChanges = async () => {
    if (trackedDiscardPaths.length === 0 && untrackedDiscardPaths.length === 0) return
    const parts: string[] = []
    if (trackedDiscardPaths.length > 0) {
      parts.push(
        `${trackedDiscardPaths.length} modified ${trackedDiscardPaths.length === 1 ? 'file' : 'files'}`,
      )
    }
    if (untrackedDiscardPaths.length > 0) {
      parts.push(
        `${untrackedDiscardPaths.length} untracked ${untrackedDiscardPaths.length === 1 ? 'item' : 'items'}`,
      )
    }
    const ok = await confirmAction(
      `Discard ${parts.join(' and ')}? This cannot be undone.`,
      { title: 'Discard All Changes', danger: true, okLabel: 'Discard All' },
    )
    if (!ok) return
    await run('discard:all', () => ctx.git.discard(trackedDiscardPaths, untrackedDiscardPaths))
  }

  const commitHint =
    conflicts.length > 0
      ? 'Resolve conflicts before committing'
      : staged.length === 0
        ? entries.length === 0
          ? 'No changes to commit'
          : 'Stage changes to commit'
        : `${staged.length} staged ${staged.length === 1 ? 'file' : 'files'}`

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Repo header */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <GitBranch size={13} className="shrink-0 text-accent/90" />
          <span
            className="truncate text-[calc(12px*var(--ui-scale,1))] font-medium text-text/90"
            title={status.upstream ? `Tracking ${status.upstream}` : 'No upstream configured'}
          >
            {branchLabel}
          </span>
          {(status.ahead > 0 || status.behind > 0) && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-white/[0.05] px-1.5 py-px text-[calc(10px*var(--ui-scale,1))]">
              {status.ahead > 0 && (
                <span className="inline-flex items-center gap-0.5 text-success">
                  <ArrowUp size={9} />
                  {status.ahead}
                </span>
              )}
              {status.behind > 0 && (
                <span className="inline-flex items-center gap-0.5 text-warning">
                  <ArrowDown size={9} />
                  {status.behind}
                </span>
              )}
            </span>
          )}
        </div>
        <button
          type="button"
          title="Refresh status and recent commits"
          onClick={() => void ctx.git.refresh(true)}
          className="icon-button h-6 w-6"
        >
          <RefreshCw size={12.5} className={git.loading || git.logLoading ? 'animate-spin' : ''} />
        </button>
      </div>

      {/* Commit box */}
      <div className="shrink-0 border-b border-border px-3 py-2.5">
        <textarea
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={handleKeyDown}
          rows={2}
          spellCheck={false}
          placeholder="Describe your changes…"
          className="block w-full resize-none rounded-lg border border-border bg-app/70 px-2.5 py-2 text-[calc(12px*var(--ui-scale,1))] leading-relaxed text-text outline-none transition-colors placeholder:text-faint focus:border-accent/50 focus:ring-1 focus:ring-accent/20"
        />
        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="min-w-0 truncate text-[calc(10.5px*var(--ui-scale,1))] text-faint" title={shortcutLabel('Mod+Enter')}>
            {commitHint}
          </span>
          <button
            type="button"
            disabled={!canCommit}
            title={`Commit (${shortcutLabel('Mod+Enter')})`}
            onClick={() => void submitCommit()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-accent px-2.5 py-1.5 text-[calc(11.5px*var(--ui-scale,1))] font-semibold text-[#08111f] transition-all enabled:hover:brightness-110 disabled:cursor-default disabled:bg-white/[0.05] disabled:text-faint"
          >
            {busy === 'commit' ? (
              <LoaderCircle size={12} className="animate-spin" />
            ) : (
              <GitCommitHorizontal size={12.5} />
            )}
            Commit
          </button>
        </div>
        {git.actionError && (
          <div className="mt-2 flex items-start gap-1.5 rounded-md border border-danger/25 bg-danger/10 px-2 py-1.5 text-[calc(11px*var(--ui-scale,1))] leading-snug text-danger">
            <span className="min-w-0 flex-1 break-words selectable">{git.actionError}</span>
            <button
              type="button"
              title="Dismiss"
              className="shrink-0 rounded p-0.5 hover:bg-danger/15"
              onClick={() => ctx.git.clearActionError()}
            >
              <X size={11} />
            </button>
          </div>
        )}
      </div>

      {/* Changes + recent commits */}
      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto py-1.5">
        {entries.length === 0 && (
          <div className="animate-fade-in flex flex-col items-center justify-center gap-2 px-6 py-8 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-success/10 text-success">
              <Check size={18} strokeWidth={2} />
            </div>
            <div className="text-[calc(12.5px*var(--ui-scale,1))] font-medium text-text/90">Working tree clean</div>
            <p className="max-w-[200px] text-[calc(11.5px*var(--ui-scale,1))] leading-relaxed text-muted">
              No staged, unstaged or untracked changes.
            </p>
          </div>
        )}

        {conflicts.length > 0 && (
          <section>
            <SectionHeader
              title="Conflicts"
              count={conflicts.length}
              badgeClass="bg-danger/15 text-danger"
              collapsed={collapsed.conflicts}
              onToggle={() => toggleSection('conflicts')}
            />
            {!collapsed.conflicts && (
              <div className="px-1.5">
                {conflicts.map((entry) => (
                  <SourceRow
                    key={entry.repoPath}
                    entry={entry}
                    primary={displayPath(entry)}
                    onOpen={() => openDiff(entry, 'unstaged')}
                  >
                    <button
                      type="button"
                      title={`Stage resolved ${basename(displayPath(entry))}`}
                      disabled={busy !== null}
                      className="icon-button h-6 w-6"
                      onClick={(event) => {
                        event.stopPropagation()
                        void run(`stage:${entry.repoPath}`, () =>
                          ctx.git.stage([entry.repoPath]),
                        )
                      }}
                    >
                      <Plus size={12.5} />
                    </button>
                  </SourceRow>
                ))}
              </div>
            )}
          </section>
        )}

        {staged.length > 0 && (
          <section>
            <SectionHeader
              title="Staged Changes"
              count={staged.length}
              badgeClass="bg-accent/15 text-accent"
              collapsed={collapsed.staged}
              onToggle={() => toggleSection('staged')}
            >
              <button
                type="button"
                disabled={busy !== null}
                className={textActionClass(busy !== null)}
                onClick={() =>
                  void run('unstage:all', () => ctx.git.unstage(stagedPaths))
                }
              >
                Unstage All
              </button>
            </SectionHeader>
            {!collapsed.staged && (
              <div className="px-1.5">
                {staged.map((entry) => (
                  <SourceRow
                    key={entry.repoPath}
                    entry={entry}
                    badgeCode={entry.indexStatus || entry.statusLabel}
                    primary={displayPath(entry)}
                    secondary={originalPath(entry)}
                    deleted={entry.indexStatus === 'D'}
                    onOpen={() => openDiff(entry, 'staged')}
                  >
                    <button
                      type="button"
                      title={`Unstage ${basename(displayPath(entry))}`}
                      disabled={busy !== null}
                      className="icon-button h-6 w-6"
                      onClick={(event) => {
                        event.stopPropagation()
                        void run(`unstage:${entry.repoPath}`, () =>
                          ctx.git.unstage([entry.repoPath]),
                        )
                      }}
                    >
                      <Minus size={12.5} />
                    </button>
                  </SourceRow>
                ))}
              </div>
            )}
          </section>
        )}

        {changes.length > 0 && (
          <section>
            <SectionHeader
              title="Changes"
              count={changes.length}
              badgeClass="bg-warning/15 text-warning"
              collapsed={collapsed.changes}
              onToggle={() => toggleSection('changes')}
            >
              <button
                type="button"
                disabled={busy !== null}
                className={textActionClass(busy !== null)}
                onClick={() =>
                  void run('stage:all', () => ctx.git.stage(changeStagePaths))
                }
              >
                Stage All
              </button>
              <button
                type="button"
                disabled={busy !== null}
                className={textActionClass(busy !== null)}
                onClick={() => void discardAllChanges()}
              >
                Discard All
              </button>
            </SectionHeader>
            {!collapsed.changes && (
              <div className="px-1.5">
                {changes.map((entry) => {
                  const section: GitDiffSection = entry.untracked ? 'untracked' : 'unstaged'
                  const code = entry.untracked
                    ? 'U'
                    : entry.worktreeStatus === 'D'
                      ? 'D'
                      : entry.worktreeStatus === 'R'
                        ? 'R'
                        : 'M'
                  return (
                    <SourceRow
                      key={entry.repoPath}
                      entry={entry}
                      badgeCode={code}
                      primary={displayPath(entry)}
                      secondary={entry.untracked ? null : originalPath(entry)}
                      deleted={!entry.untracked && entry.worktreeStatus === 'D'}
                      onOpen={() => openDiff(entry, section)}
                    >
                      <button
                        type="button"
                        title={`Stage ${basename(displayPath(entry))}`}
                        disabled={busy !== null}
                        className="icon-button h-6 w-6"
                        onClick={(event) => {
                          event.stopPropagation()
                          void run(`stage:${entry.repoPath}`, () =>
                            ctx.git.stage([entry.repoPath]),
                          )
                        }}
                      >
                        <Plus size={12.5} />
                      </button>
                      <button
                        type="button"
                        title={
                          entry.untracked
                            ? `Delete untracked ${basename(displayPath(entry))}`
                            : `Discard changes in ${basename(displayPath(entry))}`
                        }
                        disabled={busy !== null}
                        className="icon-button h-6 w-6 hover:bg-danger/15 hover:text-danger"
                        onClick={(event) => {
                          event.stopPropagation()
                          void discardEntry(entry)
                        }}
                      >
                        {entry.untracked ? <Trash2 size={12} /> : <Undo2 size={12.5} />}
                      </button>
                    </SourceRow>
                  )
                })}
              </div>
            )}
          </section>
        )}

        <section className={entries.length > 0 ? 'mt-1 border-t border-border pt-1' : ''}>
          <SectionHeader
            title="Recent Commits"
            count={git.log.length > 0 ? git.log.length : undefined}
            collapsed={collapsed.commits}
            onToggle={() => toggleSection('commits')}
          >
            {git.logLoading && <LoaderCircle size={11} className="animate-spin text-faint" />}
          </SectionHeader>
          {!collapsed.commits && (
            <div className="px-1.5 pb-2">
              {git.log.length === 0 && !git.logLoading && (
                <div className="px-2.5 py-1.5 text-[calc(11.5px*var(--ui-scale,1))] text-faint">No commits yet</div>
              )}
              {git.log.map((commit) => (
                <div
                  key={commit.hash}
                  title={`${commit.subject}\n${commit.author} · ${commit.shortHash}`}
                  className="rounded-md px-2.5 py-1.5 transition-colors hover:bg-hover/70"
                >
                  <div className="truncate text-[calc(12px*var(--ui-scale,1))] text-text/90">{commit.subject}</div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[calc(10px*var(--ui-scale,1))] text-faint">
                    <span className="shrink-0 font-mono text-muted">{commit.shortHash}</span>
                    <span>·</span>
                    <span className="min-w-0 flex-1 truncate">{commit.author}</span>
                    <span className="shrink-0">{formatRelativeTime(commit.timestampMs)}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
