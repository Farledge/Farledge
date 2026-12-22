import { ArrowDown, ArrowUp, GitBranch, GitCompare, TriangleAlert } from 'lucide-react'
import { useCordis, useGit } from '../../core/hooks/useCordis'

/** Status-bar branch item. Clicking it opens/focuses the Source Control sidebar. */
export function BranchStatusItem() {
  const ctx = useCordis()
  const git = useGit()
  const status = git.status

  const openSourceControl = () => ctx.uiSlots.requestSidebarView('git')

  if (!status && git.error) {
    return (
      <button
        type="button"
        title={git.error}
        onClick={openSourceControl}
        className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-warning transition-colors hover:bg-hover"
      >
        <TriangleAlert size={11} />
        Git unavailable
      </button>
    )
  }

  if (!status) return null

  if (!status.isRepo) {
    return (
      <button
        type="button"
        title="Open Source Control — this folder is not a Git repository"
        onClick={openSourceControl}
        className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-faint transition-colors hover:bg-hover hover:text-muted"
      >
        <GitBranch size={11} />
        No repository
      </button>
    )
  }

  const branchLabel =
    status.branch ?? (status.headOid ? `detached@${status.headOid.slice(0, 7)}` : 'HEAD')
  const changedCount = status.entries.length

  return (
    <button
      type="button"
      title={`Source Control — ${status.upstream ? `tracking ${status.upstream}` : 'no upstream configured'}`}
      onClick={openSourceControl}
      className="inline-flex min-w-0 items-center gap-1.5 rounded px-1.5 py-0.5 transition-colors hover:bg-hover"
    >
      <GitBranch size={11.5} className="shrink-0 text-accent/90" />
      <span className="max-w-[150px] truncate font-medium text-text/85">{branchLabel}</span>
      {status.ahead > 0 && (
        <span className="inline-flex shrink-0 items-center gap-0.5 text-success" title={`${status.ahead} ahead`}>
          <ArrowUp size={10} />
          {status.ahead}
        </span>
      )}
      {status.behind > 0 && (
        <span className="inline-flex shrink-0 items-center gap-0.5 text-warning" title={`${status.behind} behind`}>
          <ArrowDown size={10} />
          {status.behind}
        </span>
      )}
      <span
        className={`inline-flex shrink-0 items-center gap-1 ${changedCount > 0 ? 'text-muted' : 'text-faint/70'}`}
        title={`${changedCount} changed ${changedCount === 1 ? 'file' : 'files'}`}
      >
        <GitCompare size={11} />
        {changedCount}
      </span>
    </button>
  )
}
