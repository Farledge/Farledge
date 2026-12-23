import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

/** Default height of every row; callers may override it (e.g. with UI font size). */
export const ROW_HEIGHT = 26
/** Rows kept ready beyond each edge of the viewport. */
const OVERSCAN = 10
/** The range moves in steps, so scrolling does not re-render on every row. */
const STEP = 8

interface Range {
  start: number
  end: number
}

/** `top` is where the list starts relative to the top of the viewport. */
export function visibleRange(
  top: number,
  viewportHeight: number,
  count: number,
  rowHeight = ROW_HEIGHT,
): Range {
  const clamp = (value: number) => Math.min(Math.max(value, 0), count)
  const first = Math.floor(-top / rowHeight) - OVERSCAN
  const last = Math.ceil((viewportHeight - top) / rowHeight) + OVERSCAN
  return {
    start: clamp(Math.floor(first / STEP) * STEP),
    end: clamp(Math.ceil(last / STEP) * STEP),
  }
}

interface VirtualRowsProps<T extends { key: string }> {
  rows: readonly T[]
  /** The scrolling ancestor; other content may sit above and below this list. */
  scroller: HTMLElement | null
  renderRow: (row: T) => ReactNode
  /** Rows that stay mounted off screen, e.g. an input holding typed text. */
  isPinned: (row: T) => boolean
  rowHeight?: number
}

/** Renders only the rows near the viewport of a shared scroll container. */
export function VirtualRows<T extends { key: string }>({
  rows,
  scroller,
  renderRow,
  isPinned,
  rowHeight = ROW_HEIGHT,
}: VirtualRowsProps<T>) {
  const listRef = useRef<HTMLDivElement | null>(null)
  /** Unmounting the focused row would throw keyboard users back to the start. */
  const focusedKeyRef = useRef<string | null>(null)
  const [range, setRange] = useState<Range>({ start: 0, end: 0 })
  const count = rows.length

  const measure = useCallback(() => {
    const list = listRef.current
    if (!list || !scroller) return
    const top = list.getBoundingClientRect().top - scroller.getBoundingClientRect().top
    const next = visibleRange(top, scroller.clientHeight, count, rowHeight)
    setRange((current) =>
      current.start === next.start && current.end === next.end ? current : next,
    )
  }, [scroller, count, rowHeight])

  // Content above may have grown or shrunk with any render of the tree.
  useLayoutEffect(measure)

  useLayoutEffect(() => {
    if (!scroller) return
    scroller.addEventListener('scroll', measure, { passive: true })
    const observer = new ResizeObserver(measure)
    observer.observe(scroller)
    return () => {
      scroller.removeEventListener('scroll', measure)
      observer.disconnect()
    }
  }, [scroller, measure])

  const mounted: ReactNode[] = []
  rows.forEach((row, index) => {
    const inRange = index >= range.start && index < range.end
    if (!inRange && row.key !== focusedKeyRef.current && !isPinned(row)) return
    mounted.push(
      <div
        key={row.key}
        className="absolute right-0 left-0"
        style={{ top: index * rowHeight, height: rowHeight }}
        onFocus={() => {
          focusedKeyRef.current = row.key
        }}
        onBlur={() => {
          focusedKeyRef.current = null
        }}
      >
        {renderRow(row)}
      </div>,
    )
  })

  return (
    <div ref={listRef} className="relative" style={{ height: count * rowHeight }}>
      {mounted}
    </div>
  )
}
