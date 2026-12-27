import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { useCordis, useTabs } from '../core/hooks/useCordis'
import type { PaneSnapshot } from '../core/services/tabs'
import { clampSplitRatio, type LayoutNode, type PaneSplitNode } from '../core/services/paneLayout'
import { TabBar } from './TabBar'
import { ViewerHost } from './ViewerHost'
import { useTabDrag, type DropZone } from './tabDrag'

const DROP_OVERLAY_CLASSES: Record<DropZone, string> = {
  center: 'inset-2',
  left: 'inset-y-2 left-2 w-[calc(50%-0.75rem)]',
  right: 'inset-y-2 right-2 w-[calc(50%-0.75rem)]',
  top: 'inset-x-2 top-2 h-[calc(50%-0.75rem)]',
  bottom: 'inset-x-2 bottom-2 h-[calc(50%-0.75rem)]',
}

function PaneDropOverlay({ paneId }: { paneId: string }) {
  const drag = useTabDrag()
  if (!drag || drag.hoverTarget?.kind !== 'pane' || drag.hoverTarget.paneId !== paneId) {
    return null
  }
  const { zone } = drag.hoverTarget
  return (
    <div className="pointer-events-none absolute inset-0 z-30">
      <div
        className={`absolute rounded-lg border border-accent/55 bg-accent/12 transition-all duration-100 ${DROP_OVERLAY_CLASSES[zone]}`}
      />
    </div>
  )
}

function DragGhost() {
  const drag = useTabDrag()
  if (!drag) return null
  return (
    <div
      style={{ transform: `translate(${drag.clientX + 12}px, ${drag.clientY + 12}px)` }}
      className="pointer-events-none fixed top-0 left-0 z-50 flex max-w-[200px] items-center rounded-md border border-accent/45 bg-elevated/95 px-2.5 py-1 text-[11.5px] font-medium text-text shadow-xl shadow-black/40 backdrop-blur-sm"
    >
      <span className="truncate">{drag.name}</span>
    </div>
  )
}

function EditorPane({
  pane,
  isActive,
  isSplit,
}: {
  pane: PaneSnapshot
  isActive: boolean
  isSplit: boolean
}) {
  const ctx = useCordis()

  const handleFocusPane = () => {
    if (!isActive) ctx.tabs.focusPane(pane.id)
  }

  return (
    <section
      aria-label={isSplit ? 'Editor pane' : undefined}
      onPointerDownCapture={handleFocusPane}
      onFocusCapture={handleFocusPane}
      className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col bg-app"
    >
      <TabBar
        paneId={pane.id}
        pane={pane}
        isActivePane={isActive}
        isSplit={isSplit}
      />
      <div
        data-farledge-pane-body={pane.id}
        className="relative min-h-0 flex-1 overflow-hidden"
      >
        <ViewerHost
          paneId={pane.id}
          pane={pane}
          isActivePane={isActive}
          isSplit={isSplit}
        />
        <PaneDropOverlay paneId={pane.id} />
      </div>
    </section>
  )
}

function SplitBranch({
  node,
  paneMap,
  activePaneId,
  isSplit,
}: {
  node: PaneSplitNode
  paneMap: ReadonlyMap<string, PaneSnapshot>
  activePaneId: string
  isSplit: boolean
}) {
  const ctx = useCordis()
  const containerRef = useRef<HTMLDivElement | null>(null)
  // Keep pointer-drag previews local so high-frequency moves never emit Cordis snapshots.
  const [dragRatio, setDragRatio] = useState<number | null>(null)
  const isHorizontal = node.direction === 'horizontal'
  const effectiveRatio = dragRatio ?? node.ratio

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    event.stopPropagation()
    const container = containerRef.current
    if (!container) return
    const rect = container.getBoundingClientRect()
    const total = isHorizontal ? rect.width : rect.height
    if (total <= 0) return

    const origin = isHorizontal ? rect.left : rect.top
    let latestRatio = node.ratio
    setDragRatio(latestRatio)
    document.body.style.cursor = isHorizontal ? 'col-resize' : 'row-resize'
    document.body.style.userSelect = 'none'

    const onMove = (moveEvent: PointerEvent) => {
      const pos = isHorizontal ? moveEvent.clientX : moveEvent.clientY
      latestRatio = clampSplitRatio((pos - origin) / total)
      setDragRatio(latestRatio)
    }

    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      setDragRatio(null)
      ctx.tabs.setSplitRatio(node.id, latestRatio)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const handleSeparatorKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.1 : 0.05
    if (isHorizontal) {
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        ctx.tabs.setSplitRatio(node.id, node.ratio - step)
        return
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault()
        ctx.tabs.setSplitRatio(node.id, node.ratio + step)
        return
      }
    } else {
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        ctx.tabs.setSplitRatio(node.id, node.ratio - step)
        return
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        ctx.tabs.setSplitRatio(node.id, node.ratio + step)
        return
      }
    }
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Home') {
      event.preventDefault()
      ctx.tabs.setSplitRatio(node.id, 0.5)
    }
  }

  return (
    <div
      ref={containerRef}
      className={`flex h-full min-h-0 w-full min-w-0 flex-1 ${
        isHorizontal ? 'flex-row' : 'flex-col'
      }`}
    >
      <div
        style={{
          flexBasis: `${effectiveRatio * 100}%`,
          flexGrow: 0,
          flexShrink: 0,
        }}
        className="flex min-h-0 min-w-0 overflow-hidden"
      >
        <LayoutNodeView
          node={node.first}
          paneMap={paneMap}
          activePaneId={activePaneId}
          isSplit={isSplit}
        />
      </div>

      <div
        role="separator"
        tabIndex={0}
        aria-orientation={isHorizontal ? 'vertical' : 'horizontal'}
        aria-valuemin={15}
        aria-valuemax={85}
        aria-valuenow={Math.round(effectiveRatio * 100)}
        aria-label={isHorizontal ? 'Resize split panes horizontally' : 'Resize split panes vertically'}
        title="Drag to resize · Double-click to reset"
        onPointerDown={beginResize}
        onKeyDown={handleSeparatorKeyDown}
        onDoubleClick={() => ctx.tabs.setSplitRatio(node.id, 0.5)}
        className={`group relative z-20 shrink-0 focus-visible:outline-none ${
          isHorizontal
            ? '-mx-[2.5px] w-[6px] cursor-col-resize'
            : '-my-[2.5px] h-[6px] cursor-row-resize'
        }`}
      >
        <div
          className={`absolute bg-border transition-colors group-hover:bg-accent/70 group-focus-visible:bg-accent group-active:bg-accent ${
            isHorizontal
              ? 'inset-y-0 left-[2.5px] w-[1px]'
              : 'inset-x-0 top-[2.5px] h-[1px]'
          }`}
        />
      </div>

      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        <LayoutNodeView
          node={node.second}
          paneMap={paneMap}
          activePaneId={activePaneId}
          isSplit={isSplit}
        />
      </div>
    </div>
  )
}

function LayoutNodeView({
  node,
  paneMap,
  activePaneId,
  isSplit,
}: {
  node: LayoutNode
  paneMap: ReadonlyMap<string, PaneSnapshot>
  activePaneId: string
  isSplit: boolean
}) {
  if (node.type === 'leaf') {
    const pane = paneMap.get(node.paneId)
    if (!pane) return null
    return (
      <EditorPane
        pane={pane}
        isActive={pane.id === activePaneId}
        isSplit={isSplit}
      />
    )
  }

  return (
    <SplitBranch
      node={node}
      paneMap={paneMap}
      activePaneId={activePaneId}
      isSplit={isSplit}
    />
  )
}

export function EditorSplitLayout() {
  const tabs = useTabs()
  const paneMap = new Map<string, PaneSnapshot>()
  for (const pane of tabs.panes) paneMap.set(pane.id, pane)
  const isSplit = tabs.panes.length > 1

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      <LayoutNodeView
        node={tabs.layout}
        paneMap={paneMap}
        activePaneId={tabs.activePaneId}
        isSplit={isSplit}
      />
      <DragGhost />
    </div>
  )
}
