import {
  Component,
  lazy,
  Suspense,
  type ComponentType,
  type ErrorInfo,
  type LazyExoticComponent,
  type ReactNode,
} from 'react'
import { BookOpen, FileWarning, LoaderCircle, RotateCcw } from 'lucide-react'
import type { FileHandler, ViewerProps } from '../core/services/fileHandlers'
import type { PaneSnapshot } from '../core/services/tabs'
import { useCordis } from '../core/hooks/useCordis'
import { shortcutLabel } from '../lib/format'
import { FarledgeMark } from './FarledgeMark'
import { PaneIdContext } from './PaneContext'

/** One lazy React component per registered handler; resolved through handler.loadViewer(). */
const viewerCache = new Map<string, LazyExoticComponent<ComponentType<ViewerProps>>>()

function getLazyViewer(handler: FileHandler): LazyExoticComponent<ComponentType<ViewerProps>> {
  let cached = viewerCache.get(handler.id)
  if (!cached) {
    cached = lazy(() =>
      handler.loadViewer().then((module) => ({ default: module.default })),
    )
    viewerCache.set(handler.id, cached)
  }
  return cached
}

interface BoundaryState {
  error: Error | null
}

class ViewerErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[farledge] viewer crashed', error, info)
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex h-full w-full items-center justify-center p-8">
          <div className="animate-fade-in flex w-full max-w-md flex-col items-center rounded-xl border border-border bg-panel/80 px-8 py-9 text-center shadow-xl shadow-black/20">
            <div className="mb-3.5 flex h-11 w-11 items-center justify-center rounded-xl bg-danger/10 text-danger">
              <FileWarning size={21} strokeWidth={1.7} />
            </div>
            <h2 className="text-[14.5px] font-medium text-text">This viewer ran into a problem</h2>
            <p className="mt-1.5 max-w-[320px] break-words text-[12px] leading-relaxed text-muted">
              {this.state.error.message || 'Unexpected error while rendering the file.'}
            </p>
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="mt-5 inline-flex items-center gap-1.5 rounded-lg bg-white/[0.07] px-3 py-1.5 text-[12px] font-medium text-text transition-colors hover:bg-white/[0.11]"
            >
              <RotateCcw size={12.5} />
              Try again
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

function ViewerLoading({ label }: { label: string }) {
  return (
    <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
      <LoaderCircle size={14} className="animate-spin" />
      Loading {label}…
    </div>
  )
}

function WelcomePanel() {
  const key = (shortcut: string) => (
    <kbd className="rounded border border-border-strong bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-muted">
      {shortcutLabel(shortcut)}
    </kbd>
  )
  return (
    <div className="flex h-full w-full items-center justify-center p-8">
      <div className="animate-fade-in flex max-w-sm flex-col items-center text-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-border bg-panel/80 shadow-lg shadow-black/20">
          <FarledgeMark size={36} />
        </div>
        <h2 className="mt-4 text-[15px] font-medium text-text">Pick a file to begin</h2>
        <p className="mt-1.5 max-w-[300px] text-[12.5px] leading-relaxed text-muted">
          Choose any file in the Explorer. Markdown, images and code open in dedicated readers;
          everything else gets a clean info card.
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-[11.5px] text-muted">
          <span className="inline-flex items-center gap-1.5">
            <BookOpen size={12} className="text-faint" />
            {key('Mod+E')} Read / Edit
          </span>
          <span className="inline-flex items-center gap-1.5">
            {key('Mod+S')} Save
          </span>
          <span className="inline-flex items-center gap-1.5">
            {key('Mod+O')} Open folder
          </span>
        </div>
      </div>
    </div>
  )
}

function EmptyPanePanel({ isActive }: { isActive: boolean }) {
  return (
    <div className="flex h-full w-full items-center justify-center p-6">
      <div className="animate-fade-in flex max-w-xs flex-col items-center text-center">
        <p className={`text-[13px] font-medium ${isActive ? 'text-text/85' : 'text-muted'}`}>
          Empty pane
        </p>
        <p className="mt-1 text-[11.5px] leading-relaxed text-faint">
          Click a file in Explorer or drag a tab here to view it side by side.
        </p>
      </div>
    </div>
  )
}

export interface ViewerHostProps {
  paneId: string
  pane: PaneSnapshot
  isActivePane: boolean
  isSplit: boolean
}

export function ViewerHost({ paneId, pane, isActivePane, isSplit }: ViewerHostProps) {
  const ctx = useCordis()
  const activeTab = pane.tabs.find((tab) => tab.id === pane.activeTabId)

  if (!activeTab) {
    return isSplit ? <EmptyPanePanel isActive={isActivePane} /> : <WelcomePanel />
  }

  const handler = ctx.fileHandlers.get(activeTab.handlerId)
  if (!handler) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted">
        No viewer registered for this file type.
      </div>
    )
  }

  const Viewer = getLazyViewer(handler)

  return (
    <div className="flex h-full w-full flex-col">
      {activeTab.externalChange && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-warning/25 bg-warning/10 px-4 py-1.5 text-[11.5px] text-warning">
          <span className="min-w-0 truncate">
            This file changed on disk while you have unsaved edits.
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void ctx.commands.execute('tabs.compareExternal')}
              className="rounded-md bg-warning/20 px-2 py-0.5 text-[11px] font-medium text-warning transition-colors hover:bg-warning/30"
            >
              Compare
            </button>
            <button
              type="button"
              onClick={() => ctx.tabs.reloadTab(activeTab.id, activeTab.root)}
              className="rounded-md bg-warning/20 px-2 py-0.5 text-[11px] font-medium text-warning transition-colors hover:bg-warning/30"
            >
              Reload from Disk
            </button>
            <button
              type="button"
              onClick={() => void ctx.tabs.dismissExternalChange(activeTab.id, activeTab.root)}
              className="rounded-md px-2 py-0.5 text-[11px] text-muted transition-colors hover:bg-hover hover:text-text"
            >
              Keep Mine
            </button>
          </div>
        </div>
      )}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <PaneIdContext.Provider value={paneId}>
          <ViewerErrorBoundary key={`${paneId}:${activeTab.id}:${handler.id}`}>
            <Suspense fallback={<ViewerLoading label={handler.label} />}>
              <Viewer key={`${paneId}:${activeTab.id}`} ctx={ctx} tab={activeTab} />
            </Suspense>
          </ViewerErrorBoundary>
        </PaneIdContext.Provider>
      </div>
    </div>
  )
}
