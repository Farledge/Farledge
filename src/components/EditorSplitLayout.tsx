import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { useCordis, useTabs } from '../core/hooks/useCordis'
import type { PaneSnapshot } from '../core/services/tabs'
import {
  clampSplitRatio,
  computeLayoutGeometry,
  type DividerGeometry,
  type NormalizedRect,
} from '../core/services/paneLayout'
import { TabBar } from './TabBar'
import { ViewerHost } from './ViewerHost'
import { acquireBodyDragLock } from './pointerDrag'
import { useTabDrag, type DropZone } from './tabDrag'

const DROP_OVERLAY_CLASSES: Record<DropZone, string> = {
  center: 'inset-2',
  left: 'inset-y-2 left-2 w-[calc(50%-0.75rem)]',
  right: 'inset-y-2 right-2 w-[calc(50%-0.75rem)]',
  top: 'inset-x-2 top-2 h-[calc(50%-0.75rem)]',
  bottom: 'inset-x-2 bottom-2 h-[calc(50%-0.75rem)]',
}

function PaneDropOverlay({ paneId, tabCount }: { paneId: string; tabCount: number }) {
  const drag = useTabDrag()
  if (!drag || drag.hoverTarget?.kind !== 'pane' || drag.hoverTarget.paneId !== paneId) {
    return null
  }
  const { zone } = drag.hoverTarget
  // Same-pane center drops and splitting a pane's sole tab off onto itself are no-ops.
  if (drag.sourcePaneId === paneId && (zone === 'center' || tabCount <= 1)) {
    return null
  }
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
  rect,
  isActive,
  isSplit,
}: {
  pane: PaneSnapshot
  rect: NormalizedRect
  isActive: boolean
  isSplit: boolean
}) {
  const ctx = useCordis()

  const handleFocusPane = () => {
    if (!isActive) ctx.tabs.focusPane(pane.id)
  }

  return (
    <section
      data-farledge-pane={pane.id}
      data-active-pane={isActive ? 'true' : 'false'}
      aria-label={isSplit ? 'Editor pane' : undefined}
      onPointerDownCapture={handleFocusPane}
      onFocusCapture={handleFocusPane}
      style={{
        left: `${rect.x * 100}%`,
        top: `${rect.y * 100}%`,
        width: `${rect.w * 100}%`,
        height: `${rect.h * 100}%`,
      }}
      className="absolute flex min-h-0 min-w-0 flex-col overflow-hidden bg-app"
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
        <PaneDropOverlay paneId={pane.id} tabCount={pane.tabs.length} />
      </div>
    </section>
  )
}

function SplitDivider({
  divider,
  onStartResize,
  onSetRatio,
}: {
  divider: DividerGeometry
  onStartResize: (divider: DividerGeometry, event: ReactPointerEvent<HTMLDivElement>) => void
  onSetRatio: (splitId: string, ratio: number) => void
}) {
  const isHorizontal = divider.direction === 'horizontal'
  const { branchRect, ratio } = divider

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 0.1 : 0.05
    if (isHorizontal) {
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        onSetRatio(divider.id, ratio - step)
        return
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault()
        onSetRatio(divider.id, ratio + step)
        return
      }
    } else {
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        onSetRatio(divider.id, ratio - step)
        return
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        onSetRatio(divider.id, ratio + step)
        return
      }
    }
    if (event.key === 'Enter' || event.key === ' ' || event.key === 'Home') {
      event.preventDefault()
      onSetRatio(divider.id, 0.5)
    }
  }

  const style = isHorizontal
    ? {
        left: `${(branchRect.x + branchRect.w * ratio) * 100}%`,
        top: `${branchRect.y * 100}%`,
        height: `${branchRect.h * 100}%`,
        width: 6,
        transform: 'translateX(-3px)',
      }
    : {
        left: `${branchRect.x * 100}%`,
        top: `${(branchRect.y + branchRect.h * ratio) * 100}%`,
        width: `${branchRect.w * 100}%`,
        height: 6,
        transform: 'translateY(-3px)',
      }

  return (
    <div
      role="separator"
      data-farledge-split-id={divider.id}
      tabIndex={0}
      aria-orientation={isHorizontal ? 'vertical' : 'horizontal'}
      aria-valuemin={15}
      aria-valuemax={85}
      aria-valuenow={Math.round(ratio * 100)}
      aria-label={isHorizontal ? 'Resize split panes horizontally' : 'Resize split panes vertically'}
      title="Drag to resize · Double-click to reset"
      style={style}
      onPointerDown={(event) => onStartResize(divider, event)}
      onKeyDown={handleKeyDown}
      onDoubleClick={() => onSetRatio(divider.id, 0.5)}
      className={`group absolute z-20 focus-visible:outline-none ${
        isHorizontal ? 'cursor-col-resize' : 'cursor-row-resize'
      }`}
    >
      <div
        className={`absolute bg-border transition-colors group-hover:bg-accent/70 group-focus-visible:bg-accent group-active:bg-accent ${
          isHorizontal ? 'inset-y-0 left-[2.5px] w-[1px]' : 'inset-x-0 top-[2.5px] h-[1px]'
        }`}
      />
    </div>
  )
}

export function EditorSplitLayout() {
  const ctx = useCordis()
  const tabs = useTabs()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const cleanupResizeRef = useRef<(() => void) | null>(null)
  // Keep pointer-drag previews local so high-frequency moves never emit Cordis snapshots.
  const [dragState, setDragState] = useState<{ splitId: string; ratio: number } | null>(null)

  useEffect(() => {
    return () => {
      cleanupResizeRef.current?.()
      cleanupResizeRef.current = null
    }
  }, [])

  const ratioOverrides = useMemo(() => {
    if (!dragState) return undefined
    return new Map([[dragState.splitId, dragState.ratio]])
  }, [dragState])

  const geometry = useMemo(
    () => computeLayoutGeometry(tabs.layout, ratioOverrides),
    [tabs.layout, ratioOverrides],
  )

  useEffect(() => {
    if (!dragState) return
    if (!geometry.dividers.some((item) => item.id === dragState.splitId)) {
      cleanupResizeRef.current?.()
    }
  }, [dragState, geometry.dividers])

  const isSplit = tabs.panes.length > 1

  const beginResize = (divider: DividerGeometry, event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()

    const container = containerRef.current
    if (!container) return
    const containerRect = container.getBoundingClientRect()
    const isHorizontal = divider.direction === 'horizontal'
    const origin = isHorizontal
      ? containerRect.left + divider.branchRect.x * containerRect.width
      : containerRect.top + divider.branchRect.y * containerRect.height
    const total = isHorizontal
      ? divider.branchRect.w * containerRect.width
      : divider.branchRect.h * containerRect.height
    if (total <= 0) return

    cleanupResizeRef.current?.()

    const target = event.currentTarget
    const pointerId = event.pointerId
    try {
      target.setPointerCapture(pointerId)
    } catch {
      // ignore if capture is unavailable (e.g. synthetic events)
    }

    let latestRatio = divider.ratio
    let finished = false
    setDragState({ splitId: divider.id, ratio: latestRatio })
    const releaseDragLock = acquireBodyDragLock(isHorizontal ? 'col-resize' : 'row-resize')

    const finish = (commitRatio: boolean) => {
      if (finished) return
      finished = true
      cleanupResizeRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onBlur)
      target.removeEventListener('lostpointercapture', onLostCapture)
      try {
        if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId)
      } catch {
        // ignore
      }
      releaseDragLock()
      setDragState(null)
      if (commitRatio) ctx.tabs.setSplitRatio(divider.id, latestRatio)
    }

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      const pos = isHorizontal ? moveEvent.clientX : moveEvent.clientY
      latestRatio = clampSplitRatio((pos - origin) / total)
      setDragState({ splitId: divider.id, ratio: latestRatio })
    }

    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return
      finish(true)
    }
    const onCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== pointerId) return
      finish(false)
    }
    const onLostCapture = (captureEvent: PointerEvent) => {
      if (captureEvent.pointerId !== pointerId) return
      finish(false)
    }
    const onBlur = () => finish(false)

    cleanupResizeRef.current = () => finish(false)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onBlur)
    target.addEventListener('lostpointercapture', onLostCapture)
  }

  const paneRectMap = new Map<string, NormalizedRect>()
  for (const item of geometry.panes) paneRectMap.set(item.paneId, item.rect)

  return (
    <div ref={containerRef} className="relative min-h-0 flex-1 overflow-hidden">
      {tabs.panes.map((pane) => {
        const rect = paneRectMap.get(pane.id)
        if (!rect) return null
        return (
          <EditorPane
            key={pane.id}
            pane={pane}
            rect={rect}
            isActive={pane.id === tabs.activePaneId}
            isSplit={isSplit}
          />
        )
      })}
      {geometry.dividers.map((divider) => (
        <SplitDivider
          key={divider.id}
          divider={divider}
          onStartResize={beginResize}
          onSetRatio={(splitId, ratio) => ctx.tabs.setSplitRatio(splitId, ratio)}
        />
      ))}
      <DragGhost />
    </div>
  )
}
