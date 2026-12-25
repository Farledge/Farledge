import { useEffect, useState } from 'react'
import { AppWindow, FolderOpen, X } from 'lucide-react'
import { useCordis, useWorkspace } from '../core/hooks/useCordis'
import { confirmAction } from '../core/dialog'
import type { RecentProject, SavedWorkspace } from '../core/services/workspace'
import { shortcutLabel } from '../lib/format'
import {
  RecentProjectsSection,
  WorkspaceListsEmpty,
  WorkspaceNotice,
  WorkspacesSection,
  workspaceMatchesRoots,
} from './WorkspaceLists'

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

export function WorkspaceSwitcherModal() {
  const ctx = useCordis()
  const workspace = useWorkspace()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // Refresh the lists each time the switcher opens.
  useEffect(() => {
    if (!workspace.switcherOpen) return
    setError(null)
    ctx.workspace.refreshRecent()
    void ctx.workspace.refreshWorkspaces()
  }, [ctx, workspace.switcherOpen])

  useEffect(() => {
    if (!workspace.switcherOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      const target = event.target
      if (
        target instanceof HTMLElement &&
        target.closest('input, textarea, [contenteditable="true"]')
      ) {
        return
      }
      event.preventDefault()
      event.stopPropagation()
      ctx.workspace.closeSwitcher()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [workspace.switcherOpen, ctx])

  if (!workspace.switcherOpen || !workspace.activeRoot) return null

  const openFolder = async () => {
    setError(null)
    setBusy(true)
    const before = ctx.workspace.getSnapshot()
    const previousRoots = new Set(before.openProjects.map((project) => project.root))
    const previousActive = before.activeRoot
    try {
      await ctx.commands.execute('workspace.openFolder')
      const next = ctx.workspace.getSnapshot()
      const added = next.openProjects.some((project) => !previousRoots.has(project.root))
      if (added || next.activeRoot !== previousActive) ctx.workspace.closeSwitcher()
    } finally {
      setBusy(false)
    }
  }

  const openNewWindow = async () => {
    setError(null)
    try {
      await ctx.workspace.openInNewWindow()
      ctx.workspace.closeSwitcher()
    } catch (reason) {
      setError(errorText(reason))
    }
  }

  const openWorkspaceRow = async (saved: SavedWorkspace) => {
    setError(null)
    const snapshot = ctx.workspace.getSnapshot()
    const openRoots = snapshot.openProjects.map((project) => project.root)
    if (workspaceMatchesRoots(saved.roots, openRoots)) {
      ctx.workspace.closeSwitcher()
      return
    }
    const targetRoots = new Set(saved.roots)
    const closingRoots = openRoots.filter((root) => !targetRoots.has(root))
    if (closingRoots.some((root) => ctx.tabs.hasDirtyTabs(root))) {
      const confirmed = await confirmAction(
        'Switch workspace and discard unsaved changes in projects that will close?',
        { title: 'Switch Workspace', okLabel: 'Discard & Switch' },
      )
      if (!confirmed) return
    }
    const opened = await ctx.workspace.switchToWorkspace(saved.id)
    if (opened > 0) ctx.workspace.closeSwitcher()
  }

  const openWorkspaceInNewWindow = async (saved: SavedWorkspace) => {
    setError(null)
    await ctx.workspace.openWorkspaceInNewWindow(saved.id)
    ctx.workspace.closeSwitcher()
  }

  const openRecent = async (project: RecentProject) => {
    setError(null)
    await ctx.workspace.openProject(project.root)
    ctx.workspace.closeSwitcher()
  }

  const openRecentInNewWindow = async (project: RecentProject) => {
    setError(null)
    await ctx.workspace.openInNewWindow(project.root)
    ctx.workspace.closeSwitcher()
  }

  const quickButtonClass =
    'inline-flex h-7 items-center gap-1.5 rounded-lg border border-border bg-white/[0.03] px-2.5 text-[11.5px] font-medium text-muted transition-colors hover:bg-white/[0.06] hover:text-text disabled:opacity-60'

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1.5px]"
      onClick={() => ctx.workspace.closeSwitcher()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Workspaces"
        onClick={(event) => event.stopPropagation()}
        style={{ colorScheme: 'dark' }}
        className="animate-fade-in flex max-h-[min(720px,calc(100vh-32px))] w-full max-w-[640px] flex-col overflow-hidden rounded-2xl border border-border-strong bg-panel/95 text-[13px] text-text shadow-2xl shadow-black/50 backdrop-blur-xl"
      >
        <header className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-[15px] font-semibold tracking-tight text-text">Workspaces</h1>
              <kbd className="rounded border border-border-strong bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-faint">
                {shortcutLabel('Mod+Shift+W')}
              </kbd>
            </div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-muted">
              Switch or open a saved workspace or recent project.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void openFolder()}
              disabled={busy}
              className={quickButtonClass}
            >
              <FolderOpen size={12} />
              Open Folder
            </button>
            <button
              type="button"
              title={`New Window (${shortcutLabel('Mod+Shift+N')})`}
              onClick={() => void openNewWindow()}
              className={quickButtonClass}
            >
              <AppWindow size={12} />
              New Window
            </button>
            <button
              type="button"
              title="Close (Esc)"
              aria-label="Close workspaces"
              onClick={() => ctx.workspace.closeSwitcher()}
              className="icon-button h-7 w-7"
            >
              <X size={15} />
            </button>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="flex flex-col gap-4">
            <WorkspaceNotice
              notice={workspace.workspaceNotice}
              onDismiss={() => ctx.workspace.clearWorkspaceNotice()}
            />
            {error && (
              <p className="rounded-lg border border-danger/25 bg-danger/10 px-3 py-2 text-[11.5px] text-danger">
                {error}
              </p>
            )}
            {workspace.workspaces.length === 0 && workspace.recent.length === 0 ? (
              <WorkspaceListsEmpty onOpenFolder={() => void openFolder()} />
            ) : (
              <>
                <WorkspacesSection
                  workspaces={workspace.workspaces}
                  activeRoots={workspace.openProjects.map((project) => project.root)}
                  onOpen={openWorkspaceRow}
                  onOpenInNewWindow={openWorkspaceInNewWindow}
                  onError={setError}
                />
                <RecentProjectsSection
                  recent={workspace.recent}
                  onOpen={openRecent}
                  onOpenInNewWindow={openRecentInNewWindow}
                  onError={setError}
                />
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
