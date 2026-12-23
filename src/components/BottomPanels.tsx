import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { ChevronDown } from 'lucide-react'
import { useCordis, useUiSlots } from '../core/hooks/useCordis'

const HEIGHT_KEY = 'farledge.bottomPanel.height'
const DEFAULT_HEIGHT = 260
const MIN_HEIGHT = 140
const MAX_HEIGHT_RATIO = 0.65

function minHeight(): number {
  return MIN_HEIGHT
}

function maxHeight(): number {
  if (typeof window === 'undefined') return 600
  return Math.max(MIN_HEIGHT, Math.round(window.innerHeight * MAX_HEIGHT_RATIO))
}

function readStoredHeight(): number {
  try {
    const raw = Number(globalThis.localStorage?.getItem(HEIGHT_KEY))
    if (Number.isFinite(raw) && raw >= MIN_HEIGHT) return raw
  } catch {
    // ignore storage failures
  }
  return DEFAULT_HEIGHT
}

/**
 * Bottom panel host (Terminal in M3, future problems/output panels).
 *
 * Panels are lazy-mounted only after first open and then kept alive while
 * hidden, so PTY sessions, scrollback and running processes survive collapse
 * and tab switches. Height is resizable and persisted locally.
 */
export function BottomPanels() {
  const ctx = useCordis()
  const slots = useUiSlots()
  const [height, setHeight] = useState(readStoredHeight)
  const heightRef = useRef(height)
  heightRef.current = height
  const [mountedIds, setMountedIds] = useState<ReadonlySet<string>>(() => new Set())

  const panels = slots.bottom
  const open = slots.bottomOpen && panels.length > 0
  const activeId =
    slots.activeBottomId && panels.some((panel) => panel.id === slots.activeBottomId)
      ? slots.activeBottomId
      : (panels[0]?.id ?? null)

  // Lazy-mount panels the first time they become active.
  useEffect(() => {
    if (!open || !activeId) return
    setMountedIds((previous) => {
      if (previous.has(activeId)) return previous
      const next = new Set(previous)
      next.add(activeId)
      return next
    })
  }, [open, activeId])

  // Drop ids for panels that are no longer registered.
  useEffect(() => {
    setMountedIds((previous) => {
      const registered = new Set(panels.map((panel) => panel.id))
      let changed = false
      for (const id of previous) {
        if (!registered.has(id)) changed = true
      }
      if (!changed) return previous
      const next = new Set<string>()
      for (const id of previous) if (registered.has(id)) next.add(id)
      return next
    })
  }, [panels])

  if (panels.length === 0) return null

  const renderIds = new Set(mountedIds)
  if (open && activeId) renderIds.add(activeId)
  // Nothing has ever been opened yet: stay completely unmounted (lazy chunk).
  if (renderIds.size === 0) return null

  const beginResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const startY = event.clientY
    const startHeight = heightRef.current
    let latest = startHeight
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'

    const onMove = (moveEvent: PointerEvent) => {
      const next = Math.min(
        maxHeight(),
        Math.max(minHeight(), Math.round(startHeight - (moveEvent.clientY - startY))),
      )
      latest = next
      setHeight(next)
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      try {
        globalThis.localStorage?.setItem(HEIGHT_KEY, String(latest))
      } catch {
        // ignore
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const showHostTabs = panels.length > 1

  // Keep one stable DOM tree so mounted panels are never unmounted when the
  // panel is collapsed; hidden panels simply stay in the tree with display:none.
  return (
    <div className={open ? 'flex shrink-0 flex-col' : 'hidden'} aria-hidden={!open}>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize bottom panel"
        title="Drag to resize panel"
        onPointerDown={beginResize}
        className={`group relative z-10 -mt-[2px] h-[6px] w-full shrink-0 cursor-row-resize ${
          open ? '' : 'hidden'
        }`}
      >
        <div className="absolute inset-x-0 top-[2px] h-[1px] bg-transparent transition-colors group-hover:bg-accent/70 group-active:bg-accent" />
      </div>

      <section
        className={`min-h-0 flex-col overflow-hidden border-t border-border bg-panel ${
          open ? 'flex' : 'hidden'
        }`}
        style={{ height: `${height}px`, maxHeight: '65vh' }}
      >
        {showHostTabs && (
          <div className="flex h-8 shrink-0 items-center gap-0.5 border-b border-border bg-[#0f1115] px-2">
            {panels.map((panel) => {
              const active = panel.id === activeId
              return (
                <button
                  key={panel.id}
                  type="button"
                  onClick={() => ctx.uiSlots.openBottomPanel(panel.id)}
                  className={`inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-[calc(11px*var(--ui-scale,1))] font-medium transition-colors ${
                    active
                      ? 'bg-white/[0.08] text-text'
                      : 'text-muted hover:bg-hover hover:text-text'
                  }`}
                >
                  {panel.title}
                </button>
              )
            })}
            <div className="flex-1" />
            <button
              type="button"
              title="Collapse panel"
              className="icon-button h-6 w-6"
              onClick={() => ctx.uiSlots.closeBottomPanel()}
            >
              <ChevronDown size={13} />
            </button>
          </div>
        )}

        <div className="relative min-h-0 flex-1 overflow-hidden">
          {panels
            .filter((panel) => renderIds.has(panel.id))
            .map((panel) => {
              const Panel = panel.component
              const visible = panel.id === activeId
              return (
                <div
                  key={panel.id}
                  className={visible ? 'h-full w-full' : 'hidden'}
                  aria-hidden={!visible}
                >
                  <Panel />
                </div>
              )
            })}
        </div>
      </section>
    </div>
  )
}
