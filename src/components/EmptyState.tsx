import { useEffect, useState } from 'react'
import { AppWindow, FolderOpen, Settings } from 'lucide-react'
import { FarledgeMark } from './FarledgeMark'
import {
  RecentProjectsSection,
  WorkspaceNotice,
  WorkspacesSection,
} from './WorkspaceLists'
import { useCordis, useWorkspace } from '../core/hooks/useCordis'
import type { RecentProject, SavedWorkspace } from '../core/services/workspace'
import { shortcutLabel } from '../lib/format'

export function EmptyState() {
  const ctx = useCordis()
  const workspace = useWorkspace()
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // Another window may have updated recent projects or workspaces while we were hidden.
  useEffect(() => {
    ctx.workspace.refreshRecent()
    void ctx.workspace.refreshWorkspaces()
  }, [ctx])

  const openFolder = async () => {
    setError(null)
    setBusy(true)
    try {
      await ctx.commands.execute('workspace.openFolder')
    } finally {
      setBusy(false)
    }
  }

  const openNewWindow = async (root?: string) => {
    setError(null)
    try {
      await ctx.workspace.openInNewWindow(root)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    }
  }

  const openSavedWorkspace = async (saved: SavedWorkspace): Promise<void> => {
    setError(null)
    await ctx.workspace.openWorkspace(saved.id)
  }

  const openSavedWorkspaceInNewWindow = async (saved: SavedWorkspace): Promise<void> => {
    setError(null)
    await ctx.workspace.openWorkspaceInNewWindow(saved.id)
  }

  const openRecent = async (project: RecentProject): Promise<void> => {
    setError(null)
    await ctx.workspace.openProject(project.root)
  }

  const openRecentInNewWindow = async (project: RecentProject): Promise<void> => {
    setError(null)
    await ctx.workspace.openInNewWindow(project.root)
  }

  return (
    <div
      className="relative flex h-full w-full flex-col items-center overflow-y-auto bg-app px-6 py-10"
      style={{
        backgroundImage:
          'radial-gradient(ellipse 58% 42% at 50% 34%, rgba(110, 168, 254, 0.075), transparent 72%)',
      }}
    >
      <button
        type="button"
        title={`Settings (${shortcutLabel('Mod+,')})`}
        aria-label="Open settings"
        onClick={() => void ctx.commands.execute('settings.open')}
        className="icon-button absolute top-3 right-3 h-8 w-8"
      >
        <Settings size={16} strokeWidth={1.75} />
      </button>
      <div className="my-auto flex w-full max-w-[480px] animate-fade-in flex-col items-center">
        <FarledgeMark size={68} className="drop-shadow-2xl drop-shadow-black/40" />
        <h1 className="mt-5 text-[calc(26px*var(--ui-scale,1))] font-semibold tracking-[-0.025em] text-text">Farledge</h1>
        <p className="mt-2 max-w-[360px] text-center text-[calc(13px*var(--ui-scale,1))] leading-relaxed text-muted">
          A quiet desktop workbench for browsing, reading and lightly editing any kind of project.
        </p>

        <div className="mt-7 flex items-center gap-2">
          <button
            type="button"
            onClick={() => void openFolder()}
            disabled={busy}
            className="inline-flex items-center gap-2 rounded-xl bg-accent px-5 py-2.5 text-[calc(13px*var(--ui-scale,1))] font-semibold text-[#08111f] shadow-lg shadow-accent/15 transition-all hover:brightness-110 active:scale-[0.985] disabled:opacity-70"
          >
            <FolderOpen size={15} strokeWidth={2.1} />
            Open Folder
          </button>
          <button
            type="button"
            onClick={() => void openNewWindow()}
            title={`New Window (${shortcutLabel('Mod+Shift+N')})`}
            className="inline-flex items-center gap-2 rounded-xl border border-border bg-white/[0.04] px-3.5 py-2.5 text-[calc(12.5px*var(--ui-scale,1))] font-medium text-muted transition-colors hover:bg-white/[0.07] hover:text-text"
          >
            <AppWindow size={14} />
            New Window
          </button>
        </div>
        <p className="mt-2.5 text-[calc(11px*var(--ui-scale,1))] text-faint">
          or press{' '}
          <kbd className="ml-0.5 rounded border border-border-strong bg-white/[0.04] px-1.5 py-0.5 font-mono text-[calc(10px*var(--ui-scale,1))] text-muted">
            {shortcutLabel('Mod+O')}
          </kbd>
        </p>

        {error && (
          <p className="mt-4 max-w-[400px] rounded-lg border border-danger/25 bg-danger/10 px-3 py-2 text-center text-[calc(11.5px*var(--ui-scale,1))] text-danger">
            {error}
          </p>
        )}

        <WorkspaceNotice
          notice={workspace.workspaceNotice}
          onDismiss={() => ctx.workspace.clearWorkspaceNotice()}
          className="mt-4 w-full"
        />

        <WorkspacesSection
          className="mt-9 w-full"
          workspaces={workspace.workspaces}
          onOpen={openSavedWorkspace}
          onOpenInNewWindow={openSavedWorkspaceInNewWindow}
          onError={setError}
        />

        <RecentProjectsSection
          className="mt-9 w-full"
          recent={workspace.recent}
          onOpen={openRecent}
          onOpenInNewWindow={openRecentInNewWindow}
          onError={setError}
        />
      </div>

      <p className="mt-10 shrink-0 text-[calc(10.5px*var(--ui-scale,1))] tracking-wide text-faint/70">
        Local files only · Milestone 4
      </p>
    </div>
  )
}
