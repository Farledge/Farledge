/**
 * Pointer-based tab drag-and-drop helpers and transient drag state.
 *
 * Avoids HTML5 drag-and-drop quirks inside macOS WKWebView while providing
 * crisp drop-zone overlays and insertion markers across split panes.
 */

import { useSyncExternalStore } from 'react'
import type { SplitDirection, SplitSide } from '../core/services/paneLayout'

export type DropZone = 'center' | 'left' | 'right' | 'top' | 'bottom'

export interface RectLike {
  left: number
  top: number
  width: number
  height: number
}

export type TabDropTarget =
  | { kind: 'tabbar'; paneId: string; insertIndex: number }
  | { kind: 'pane'; paneId: string; zone: DropZone }

export interface ActiveTabDrag {
  tabId: string
  name: string
  root: string
  sourcePaneId: string
  clientX: number
  clientY: number
  hoverTarget: TabDropTarget | null
}

const EDGE_FRACTION = 0.24
export const DRAG_THRESHOLD_PX = 6

export function computeDropZone(rect: RectLike, clientX: number, clientY: number): DropZone {
  if (rect.width <= 0 || rect.height <= 0) return 'center'
  const nx = (clientX - rect.left) / rect.width
  const ny = (clientY - rect.top) / rect.height
  const leftDist = nx
  const rightDist = 1 - nx
  const topDist = ny
  const bottomDist = 1 - ny

  const candidates: Array<{ zone: DropZone; dist: number }> = [
    { zone: 'left', dist: leftDist },
    { zone: 'right', dist: rightDist },
    { zone: 'top', dist: topDist },
    { zone: 'bottom', dist: bottomDist },
  ]
  const closest = candidates.reduce((best, current) =>
    current.dist < best.dist ? current : best,
  )
  return closest.dist <= EDGE_FRACTION ? closest.zone : 'center'
}

export function dropZoneToSplit(
  zone: DropZone,
): { splitDirection: SplitDirection; splitSide: SplitSide } | null {
  switch (zone) {
    case 'left':
      return { splitDirection: 'horizontal', splitSide: 'first' }
    case 'right':
      return { splitDirection: 'horizontal', splitSide: 'second' }
    case 'top':
      return { splitDirection: 'vertical', splitSide: 'first' }
    case 'bottom':
      return { splitDirection: 'vertical', splitSide: 'second' }
    default:
      return null
  }
}

export function computeTabInsertIndex(
  rects: ReadonlyArray<{ left: number; width: number }>,
  clientX: number,
): number {
  for (let i = 0; i < rects.length; i += 1) {
    const rect = rects[i]
    if (clientX < rect.left + rect.width / 2) return i
  }
  return rects.length
}

// ---- transient reactive store ---------------------------------------------

let currentDrag: ActiveTabDrag | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch (error) {
      console.error('[farledge] tab drag listener failed', error)
    }
  }
}

export function subscribeTabDrag(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getTabDrag(): ActiveTabDrag | null {
  return currentDrag
}

export function setTabDrag(next: ActiveTabDrag | null): void {
  currentDrag = next
  emit()
}

export function useTabDrag(): ActiveTabDrag | null {
  return useSyncExternalStore(subscribeTabDrag, getTabDrag, getTabDrag)
}

export function findDropTargetAt(clientX: number, clientY: number): TabDropTarget | null {
  if (typeof document === 'undefined' || !document.elementsFromPoint) return null
  const elements = document.elementsFromPoint(clientX, clientY)
  for (const el of elements) {
    if (!(el instanceof HTMLElement)) continue
    const tabbarPaneId = el.getAttribute('data-farledge-tabbar')
    if (tabbarPaneId) {
      const tabEls = [...el.querySelectorAll<HTMLElement>('[data-farledge-tab-id]')]
      const rects = tabEls.map((node) => {
        const rect = node.getBoundingClientRect()
        return { left: rect.left, width: rect.width }
      })
      return {
        kind: 'tabbar',
        paneId: tabbarPaneId,
        insertIndex: computeTabInsertIndex(rects, clientX),
      }
    }
    const bodyPaneId = el.getAttribute('data-farledge-pane-body')
    if (bodyPaneId) {
      const rect = el.getBoundingClientRect()
      return {
        kind: 'pane',
        paneId: bodyPaneId,
        zone: computeDropZone(rect, clientX, clientY),
      }
    }
  }
  return null
}
