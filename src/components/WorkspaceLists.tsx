import { useEffect, useRef, useState } from 'react'
import { ExternalLink, FolderOpen, Layers, Pencil, Pin, X } from 'lucide-react'
import { useCordis } from '../core/hooks/useCordis'
import type { RecentProject, SavedWorkspace } from '../core/services/workspace'
import { basename, formatRelativeTime } from '../lib/format'

/** Order-independent key for a set of project roots. */
export function workspaceRootsSignature(roots: readonly string[]): string {
  const unique = Array.from(new Set(roots.filter((root) => root.length > 0)))
  unique.sort()
  return unique.join('\0')
}

/** True when `workspaceRoots` is the same project set as `activeRoots`. */
export function workspaceMatchesRoots(
  workspaceRoots: readonly string[],
  activeRoots: readonly string[] | undefined,
): boolean {
  if (!activeRoots || activeRoots.length === 0) return false
  return workspaceRootsSignature(workspaceRoots) === workspaceRootsSignature(activeRoots)
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

export function WorkspaceNotice({
  notice,
  onDismiss,
  className = '',
}: {
  notice: string | null
  onDismiss: () => void
  className?: string
}) {
  if (!notice) return null
  return (
    <div
      className={`${className} flex items-start gap-2.5 rounded-lg border border-warning/25 bg-warning/10 px-3 py-2 text-[calc(11.5px*var(--ui-scale,1))] text-warning`}
    >
      <p className="min-w-0 flex-1 text-left leading-relaxed">{notice}</p>
      <button
        type="button"
        title="Dismiss"
        aria-label="Dismiss workspace notice"
        onClick={onDismiss}
        className="icon-button -mr-1 h-5 w-5 shrink-0 text-warning/80 hover:bg-warning/10 hover:text-warning"
      >
        <X size={12} />
      </button>
    </div>
  )
}

interface WorkspacesSectionProps {
  workspaces: SavedWorkspace[]
  /** Roots currently open in this window, used to highlight the active workspace. */
  activeRoots?: readonly string[]
  onOpen: (workspace: SavedWorkspace) => void | Promise<void>
  onOpenInNewWindow: (workspace: SavedWorkspace) => void | Promise<void>
  onError?: (message: string) => void
  className?: string
}

export function WorkspacesSection({
  workspaces,
  activeRoots,
  onOpen,
  onOpenInNewWindow,
  onError,
  className = 'w-full',
}: WorkspacesSectionProps) {
  const ctx = useCordis()
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const renameInputRef = useRef<HTMLInputElement | null>(null)
  const renameSettledRef = useRef(false)

  useEffect(() => {
    if (!renamingId) return
    const input = renameInputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [renamingId])

  if (workspaces.length === 0) return null

  const reportError = (reason: unknown) => {
    const message = errorText(reason)
    if (onError) onError(message)
    else console.error('[farledge] workspace list action failed', message)
  }

  const openWorkspace = async (saved: SavedWorkspace) => {
    try {
      await onOpen(saved)
    } catch (reason) {
      reportError(reason)
    }
  }

  const openWorkspaceInNewWindow = async (saved: SavedWorkspace) => {
    try {
      await onOpenInNewWindow(saved)
    } catch (reason) {
      reportError(reason)
    }
  }

  const removeSavedWorkspace = async (id: string) => {
    if (renamingId === id) {
      renameSettledRef.current = true
      setRenamingId(null)
      setRenameValue('')
    }
    try {
      await ctx.workspace.removeWorkspace(id)
    } catch (reason) {
      reportError(reason)
    }
  }

  const beginRename = (saved: SavedWorkspace) => {
    renameSettledRef.current = false
    setRenamingId(saved.id)
    setRenameValue(saved.name)
  }

  const cancelRename = () => {
    renameSettledRef.current = true
    setRenamingId(null)
    setRenameValue('')
  }

  const commitRename = async (saved: SavedWorkspace) => {
    if (renameSettledRef.current) return
    renameSettledRef.current = true
    const trimmed = renameValue.trim()
    setRenamingId(null)
    setRenameValue('')
    if (!trimmed || trimmed === saved.name) return
    try {
      await ctx.workspace.renameWorkspace(saved.id, trimmed)
    } catch (reason) {
      reportError(reason)
    }
  }

  return (
    <div className={className}>
      <div className="mb-2 flex items-center justify-between px-1">
        <span className="text-[calc(10.5px*var(--ui-scale,1))] font-semibold tracking-[0.12em] text-faint uppercase">
          Workspaces
        </span>
        <span className="text-[calc(10.5px*var(--ui-scale,1))] text-faint/80">
          {workspaces.length} {workspaces.length === 1 ? 'workspace' : 'workspaces'}
        </span>
      </div>
      <div className="overflow-hidden rounded-xl border border-border bg-panel/70 backdrop-blur-sm">
        {workspaces.map((saved, index) => {
          const isRenaming = renamingId === saved.id
          const isCurrent = workspaceMatchesRoots(saved.roots, activeRoots)
          const folders = saved.roots.map((root) => basename(root) || root)
          const folderLabel = folders.join(' · ')
          return (
            <div
              key={saved.id}
              role="button"
              tabIndex={isRenaming ? -1 : 0}
              onClick={() => {
                if (!isRenaming) void openWorkspace(saved)
              }}
              onKeyDown={(event) => {
                if (isRenaming) return
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  void openWorkspace(saved)
                }
              }}
              className={`group flex cursor-default items-center gap-3 px-3.5 py-2.5 outline-none transition-colors hover:bg-hover focus-visible:bg-hover ${
                index > 0 ? 'border-t border-border/70' : ''
              }`}
            >
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/[0.09] text-accent/85">
                <Layers size={15} strokeWidth={1.8} />
              </div>
              <div className="min-w-0 flex-1">
                {isRenaming ? (
                  <input
                    ref={renameInputRef}
                    value={renameValue}
                    onChange={(event) => setRenameValue(event.target.value)}
                    onClick={(event) => event.stopPropagation()}
                    onBlur={() => void commitRename(saved)}
                    onKeyDown={(event) => {
                      event.stopPropagation()
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        void commitRename(saved)
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        cancelRename()
                      }
                    }}
                    spellCheck={false}
                    autoComplete="off"
                    aria-label={`Rename ${saved.name}`}
                    className="h-6 w-full min-w-0 rounded-[5px] border border-accent/60 bg-app px-1.5 text-[calc(12.5px*var(--ui-scale,1))] text-text outline-none focus:ring-1 focus:ring-accent/30"
                  />
                ) : (
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[calc(12.5px*var(--ui-scale,1))] font-medium text-text">
                      {saved.name}
                    </span>
                    {saved.pinned && (
                      <Pin
                        size={10.5}
                        strokeWidth={2}
                        className="shrink-0 text-accent/80"
                        aria-label="Pinned workspace"
                      />
                    )}
                    {isCurrent && (
                      <span
                        title="Currently open in this window"
                        className="shrink-0 rounded-full border border-accent/25 bg-accent/10 px-1.5 py-px text-[calc(9.5px*var(--ui-scale,1))] font-medium text-accent/90"
                      >
                        Current
                      </span>
                    )}
                  </div>
                )}
                <div
                  className="truncate font-mono text-[calc(10.5px*var(--ui-scale,1))] text-faint"
                  title={saved.roots.join('\n')}
                >
                  {folderLabel}
                </div>
              </div>
              <span className="shrink-0 text-[calc(10.5px*var(--ui-scale,1))] text-faint">
                {formatRelativeTime(saved.lastOpenedAt)}
              </span>
              {!isRenaming && (
                <>
                  <button
                    type="button"
                    title={`Rename "${saved.name}"`}
                    aria-label={`Rename ${saved.name}`}
                    onClick={(event) => {
                      event.stopPropagation()
                      beginRename(saved)
                    }}
                    className="icon-button h-6 w-6 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                  >
                    <Pencil size={12} />
                  </button>
                  <button
                    type="button"
                    title={`Open "${saved.name}" in a new window`}
                    aria-label={`Open ${saved.name} in a new window`}
                    onClick={(event) => {
                      event.stopPropagation()
                      void openWorkspaceInNewWindow(saved)
                    }}
                    className="icon-button h-6 w-6 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
                  >
                    <ExternalLink size={12} />
                  </button>
                  <button
                    type="button"
                    title={`Remove "${saved.name}" from workspaces`}
                    aria-label={`Remove ${saved.name} from workspaces`}
                    onClick={(event) => {
                      event.stopPropagation()
                      void removeSavedWorkspace(saved.id)
                    }}
                    className="icon-button h-6 w-6 opacity-0 group-hover:opacity-100 hover:bg-danger/15 hover:text-danger focus-visible:opacity-100"
                  >
                    <X size={12} />
                  </button>
                </>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

interface RecentProjectsSectionProps {
  recent: RecentProject[]
  onOpen: (project: RecentProject) => void | Promise<void>
  onOpenInNewWindow: (project: RecentProject) => void | Promise<void>
  onError?: (message: string) => void
  className?: string
}

export function RecentProjectsSection({
  recent,
  onOpen,
  onOpenInNewWindow,
  onError,
  className = 'w-full',
}: RecentProjectsSectionProps) {
  const ctx = useCordis()
  if (recent.length === 0) return null

  const reportError = (reason: unknown) => {
    const message = errorText(reason)
    if (onError) onError(message)
    else console.error('[farledge] recent projects action failed', message)
  }

  const openRecent = async (project: RecentProject) => {
    try {
      await onOpen(project)
    } catch (reason) {
      reportError(reason)
    }
  }

  const openRecentInNewWindow = async (project: RecentProject) => {
    try {
      await onOpenInNewWindow(project)
    } catch (reason) {
      reportError(reason)
    }
  }

  return (
    <div className={className}>
      <div className="mb-2 flex items-center justify-between px-1">
        <span className="text-[calc(10.5px*var(--ui-scale,1))] font-semibold tracking-[0.12em] text-faint uppercase">
          Recent projects
        </span>
        <span className="text-[calc(10.5px*var(--ui-scale,1))] text-faint/80">
          {recent.length} {recent.length === 1 ? 'folder' : 'folders'}
        </span>
      </div>
      <div className="overflow-hidden rounded-xl border border-border bg-panel/70 backdrop-blur-sm">
        {recent.map((project, index) => (
          <div
            key={project.root}
            role="button"
            tabIndex={0}
            onClick={() => void openRecent(project)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                void openRecent(project)
              }
            }}
            className={`group flex cursor-default items-center gap-3 px-3.5 py-2.5 outline-none transition-colors hover:bg-hover focus-visible:bg-hover ${
              index > 0 ? 'border-t border-border/70' : ''
            }`}
          >
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/[0.045] text-sky-300/85">
              <FolderOpen size={15} strokeWidth={1.8} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[calc(12.5px*var(--ui-scale,1))] font-medium text-text">
                {project.name}
              </div>
              <div
                className="truncate font-mono text-[calc(10.5px*var(--ui-scale,1))] text-faint"
                title={project.root}
              >
                {project.root}
              </div>
            </div>
            <span className="shrink-0 text-[calc(10.5px*var(--ui-scale,1))] text-faint">
              {formatRelativeTime(project.lastOpenedAt)}
            </span>
            <button
              type="button"
              title={`Open "${project.name}" in a new window`}
              aria-label={`Open ${project.name} in a new window`}
              onClick={(event) => {
                event.stopPropagation()
                void openRecentInNewWindow(project)
              }}
              className="icon-button h-6 w-6 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            >
              <ExternalLink size={12} />
            </button>
            <button
              type="button"
              title={`Remove "${project.name}" from recent projects`}
              aria-label={`Remove ${project.name} from recent projects`}
              onClick={(event) => {
                event.stopPropagation()
                ctx.workspace.removeRecent(project.root)
              }}
              className="icon-button h-6 w-6 opacity-0 group-hover:opacity-100 hover:bg-danger/15 hover:text-danger focus-visible:opacity-100"
            >
              <X size={12} />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

export function WorkspaceListsEmpty({ onOpenFolder }: { onOpenFolder: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-border bg-panel/70 px-6 py-10 text-center backdrop-blur-sm">
      <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent/[0.09] text-accent/85">
        <Layers size={18} strokeWidth={1.8} />
      </div>
      <p className="mt-3 text-[calc(12.5px*var(--ui-scale,1))] font-medium text-text">
        No saved workspaces yet
      </p>
      <p className="mt-1 max-w-[320px] text-[calc(11px*var(--ui-scale,1))] leading-relaxed text-faint">
        Open two or more folders in a window and they will be remembered here automatically.
      </p>
      <button
        type="button"
        onClick={onOpenFolder}
        className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-1.5 text-[calc(12px*var(--ui-scale,1))] font-semibold text-[#08111f] transition-all hover:brightness-110 active:scale-[0.985]"
      >
        <FolderOpen size={13} strokeWidth={2.1} />
        Open Folder
      </button>
    </div>
  )
}
