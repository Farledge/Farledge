let activeDragCount = 0
let cursorOwners = new Map<symbol, string>()

function syncBodyCursor(): void {
  if (typeof document === 'undefined') return
  const last = [...cursorOwners.values()].at(-1)
  document.body.style.cursor = last ?? ''
}

/**
 * Ref-counted guard for pointer drags (tab drag, split resize). Keeps
 * `body.farledge-dragging` (disabling iframe pointer events) and text-selection
 * suppression active until every overlapping drag releases.
 */
export function acquireBodyDragLock(cursor?: string): () => void {
  if (typeof document === 'undefined') return () => undefined
  const token = Symbol('drag-lock')
  let released = false
  activeDragCount += 1
  if (activeDragCount === 1) {
    document.body.classList.add('farledge-dragging')
    document.body.style.userSelect = 'none'
  }
  if (cursor) {
    cursorOwners.set(token, cursor)
    syncBodyCursor()
  }

  return () => {
    if (released) return
    released = true
    if (cursor) {
      cursorOwners.delete(token)
      syncBodyCursor()
    }
    activeDragCount = Math.max(0, activeDragCount - 1)
    if (activeDragCount === 0) {
      document.body.classList.remove('farledge-dragging')
      document.body.style.userSelect = ''
      cursorOwners = new Map()
      syncBodyCursor()
    }
  }
}
