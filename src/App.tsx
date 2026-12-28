import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { ChevronsDownUp, ChevronsUpDown, Folder, Plus, X } from 'lucide-react'
import { useCordis, useUiSlots, useWorkspace } from './core/hooks/useCordis'
import { EmptyState } from './components/EmptyState'
import { ActivityRail } from './components/ActivityRail'
import { EditorSplitLayout } from './components/EditorSplitLayout'
import { BottomPanels } from './components/BottomPanels'
import { StatusBar } from './components/StatusBar'
import { SettingsModal } from './components/SettingsModal'
import { WorkspaceSwitcherModal } from './components/WorkspaceSwitcherModal'
import { AnnotationComposerModal } from './components/AnnotationComposerModal'
import { basename, shortcutLabel } from './lib/format'
import { setWindowTitle } from './core/ipc/window'

const SIDEBAR_WIDTH_KEY = 'farledge.sidebar.width'
const MIN_SIDEBAR_WIDTH = 200
const MAX_SIDEBAR_WIDTH = 480
const DEFAULT_SIDEBAR_WIDTH = 272

function readStoredWidth(): number {
  try {
    const raw = Number(globalThis.localStorage?.getItem(SIDEBAR_WIDTH_KEY))
    if (Number.isFinite(raw) && raw >= MIN_SIDEBAR_WIDTH && raw <= MAX_SIDEBAR_WIDTH) return raw
  } catch {
    // ignore
  }
  return DEFAULT_SIDEBAR_WIDTH
}

export function App() {
  const ctx = useCordis()
  const workspace = useWorkspace()
  const slots = useUiSlots()

  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [activeSidebarId, setActiveSidebarId] = useState<string | null>(
    () => slots.sidebar[0]?.id ?? null,
  )
  const [sidebarWidth, setSidebarWidth] = useState(readStoredWidth)
  const sidebarWidthRef = useRef(sidebarWidth)
  sidebarWidthRef.current = sidebarWidth

  // Keep the selected sidebar view valid as plugins register or unload.
  useEffect(() => {
    if (slots.sidebar.length === 0) return
    if (!activeSidebarId || !slots.sidebar.some((view) => view.id === activeSidebarId)) {
      setActiveSidebarId(slots.sidebar[0].id)
    }
  }, [slots.sidebar, activeSidebarId])

  // Plugins (e.g. the Git branch status item) can request a sidebar view.
  useEffect(
    () =>
      ctx.uiSlots.onSidebarRequest((viewId) => {
        setActiveSidebarId(viewId)
        setSidebarOpen(true)
      }),
    [ctx],
  )

  // Keep the native window title in sync with the active project.
  useEffect(() => {
    const root = workspace.activeRoot
    const title = root ? `Farledge — ${basename(root)}` : 'Farledge'
    document.title = title
    void setWindowTitle(title)
  }, [workspace.activeRoot])

  if (!workspace.activeRoot) {
    return (
      <>
        <EmptyState />
        <SettingsModal />
        <WorkspaceSwitcherModal />
        <AnnotationComposerModal />
      </>
    )
  }

  const root = workspace.activeRoot
  const activeView = slots.sidebar.find((view) => view.id === activeSidebarId) ?? slots.sidebar[0]
  const SidebarComponent = activeView?.component
  const isExplorer = activeView?.id === 'explorer'
  const allProjectsExpanded =
    workspace.openProjects.length > 0 &&
    workspace.openProjects.every((project) =>
      workspace.expandedRoots.includes(project.root),
    )

  const handleSelectView = (id: string) => {
    if (id === activeSidebarId && sidebarOpen) {
      setSidebarOpen(false)
    } else {
      setActiveSidebarId(id)
      setSidebarOpen(true)
    }
  }

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = sidebarWidthRef.current
    let latest = startWidth
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const onMove = (moveEvent: PointerEvent) => {
      const next = Math.min(
        MAX_SIDEBAR_WIDTH,
        Math.max(MIN_SIDEBAR_WIDTH, Math.round(startWidth + moveEvent.clientX - startX)),
      )
      latest = next
      setSidebarWidth(next)
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      try {
        globalThis.localStorage?.setItem(SIDEBAR_WIDTH_KEY, String(latest))
      } catch {
        // ignore
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  return (
    <>
    <div className="flex h-full w-full flex-col overflow-hidden bg-app text-text">
      <div className="flex min-h-0 flex-1">
        <ActivityRail
          views={slots.sidebar}
          activeId={activeSidebarId}
          sidebarOpen={sidebarOpen}
          onSelect={handleSelectView}
          onOpenWorkspaces={() => void ctx.commands.execute('workspace.openSwitcher')}
          onOpenFolder={() => void ctx.commands.execute('workspace.openFolder')}
          onNewWindow={() => void ctx.commands.execute('workspace.newWindow')}
          onOpenSettings={() => void ctx.commands.execute('settings.open')}
        />

        {sidebarOpen && activeView && (
          <>
            <aside
              style={{ width: sidebarWidth }}
              className="flex min-h-0 min-w-0 shrink-0 flex-col border-r border-border bg-panel"
            >
              <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-[10.5px] font-semibold tracking-[0.09em] text-muted uppercase">
                    {activeView.title}
                  </span>
                  {isExplorer && workspace.openProjects.length > 1 && (
                    <span
                      title={`${workspace.openProjects.length} projects in workspace (auto-saved)`}
                      className="shrink-0 rounded-full bg-white/[0.06] px-1.5 py-px text-[9.5px] font-medium text-faint"
                    >
                      {workspace.openProjects.length}
                    </span>
                  )}
                </div>
                {isExplorer ? (
                  <div className="flex shrink-0 items-center gap-0.5">
                    {workspace.openProjects.length > 0 && (
                      <button
                        type="button"
                        title={
                          allProjectsExpanded
                            ? 'Collapse All Projects'
                            : 'Expand All Projects'
                        }
                        aria-label={
                          allProjectsExpanded
                            ? 'Collapse All Projects'
                            : 'Expand All Projects'
                        }
                        className="icon-button h-6 w-6"
                        onClick={() =>
                          ctx.workspace.setAllProjectsExpanded(!allProjectsExpanded)
                        }
                      >
                        {allProjectsExpanded ? (
                          <ChevronsDownUp size={13.5} />
                        ) : (
                          <ChevronsUpDown size={13.5} />
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      title={`Add Folder to Workspace (${shortcutLabel('Mod+O')})`}
                      aria-label="Add Folder to Workspace"
                      className="icon-button h-6 w-6"
                      onClick={() => void ctx.commands.execute('workspace.openFolder')}
                    >
                      <Plus size={13.5} />
                    </button>
                  </div>
                ) : (
                  <span
                    className="inline-flex max-w-[130px] shrink-0 items-center gap-1 rounded bg-white/[0.045] px-1.5 py-0.5 text-[10.5px] text-muted"
                    title={root}
                  >
                    <Folder size={10} className="shrink-0 text-sky-300/80" />
                    <span className="truncate">{basename(root)}</span>
                  </span>
                )}
              </div>
              {workspace.workspaceNotice && (
                <div className="flex shrink-0 items-start gap-2 border-b border-warning/25 bg-warning/10 px-3 py-2 text-[calc(11px*var(--ui-scale,1))] leading-snug text-warning">
                  <p className="min-w-0 flex-1">{workspace.workspaceNotice}</p>
                  <button
                    type="button"
                    title="Dismiss"
                    aria-label="Dismiss workspace notice"
                    onClick={() => ctx.workspace.clearWorkspaceNotice()}
                    className="icon-button -mr-1 h-5 w-5 shrink-0 text-warning/80 hover:bg-warning/10 hover:text-warning"
                  >
                    <X size={12} />
                  </button>
                </div>
              )}
              <div className="min-h-0 flex-1">
                {SidebarComponent ? (
                  <SidebarComponent />
                ) : (
                  <div className="flex h-full items-center justify-center px-4 text-center text-xs text-faint">
                    No sidebar views registered
                  </div>
                )}
              </div>
            </aside>

            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize sidebar"
              title="Drag to resize sidebar"
              onPointerDown={beginResize}
              className="group relative z-10 -mr-[3px] w-[6px] shrink-0 cursor-col-resize"
            >
              <div className="absolute inset-y-0 left-[2.5px] w-[1px] bg-transparent transition-colors group-hover:bg-accent/70 group-active:bg-accent" />
            </div>
          </>
        )}

        <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-app">
          <EditorSplitLayout />
          <BottomPanels />
        </main>
      </div>

      <StatusBar />
    </div>
    <SettingsModal />
    <WorkspaceSwitcherModal />
    <AnnotationComposerModal />
    </>
  )
}
