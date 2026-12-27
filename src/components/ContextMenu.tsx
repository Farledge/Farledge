import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { LucideIcon } from 'lucide-react'
import { useCordis } from '../core/hooks/useCordis'
import { shortcutLabel } from '../lib/format'
import { clampMenuPosition } from '../plugins/explorer/treeContextMenu'

export interface ContextMenuItem<TId extends string = string> {
  id: TId
  label: string
  icon: LucideIcon
  separatorBefore?: boolean
  disabled?: boolean
  danger?: boolean
  shortcut?: string
}

export interface ContextMenuProps<TId extends string = string> {
  projectRoot: string
  ariaLabel: string
  items: readonly ContextMenuItem<TId>[]
  x: number
  y: number
  scroller?: HTMLElement | null
  minWidthClassName?: string
  onAction: (actionId: TId) => void
  onClose: () => void
}

export function ContextMenu<TId extends string>({
  projectRoot,
  ariaLabel,
  items,
  x,
  y,
  scroller = null,
  minWidthClassName = 'min-w-[168px]',
  onAction,
  onClose,
}: ContextMenuProps<TId>) {
  const ctx = useCordis()
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [position, setPosition] = useState({ x, y })

  const closeRef = useRef(onClose)
  closeRef.current = onClose

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!menu) return
    const rect = menu.getBoundingClientRect()
    setPosition(
      clampMenuPosition(
        { x, y },
        { width: rect.width, height: rect.height },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    )
  }, [x, y, items])

  // Close when pointer goes down outside the menu.
  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const menu = menuRef.current
      if (menu && event.target instanceof Node && menu.contains(event.target)) return
      closeRef.current()
    }
    window.addEventListener('pointerdown', handlePointerDown, true)
    return () => window.removeEventListener('pointerdown', handlePointerDown, true)
  }, [])

  // Escape closes; arrow keys cycle focus through enabled menu items.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeRef.current()
        return
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      const menu = menuRef.current
      if (!menu) return
      const menuItems = Array.from(
        menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
      )
      if (menuItems.length === 0) return
      event.preventDefault()
      const activeIndex = menuItems.indexOf(document.activeElement as HTMLButtonElement)
      const nextIndex =
        event.key === 'ArrowDown'
          ? activeIndex < 0
            ? 0
            : (activeIndex + 1) % menuItems.length
          : activeIndex < 0
            ? menuItems.length - 1
            : (activeIndex - 1 + menuItems.length) % menuItems.length
      menuItems[nextIndex]?.focus()
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [])

  // Scrolling the owning scroller (or the window) would detach the fixed menu.
  useEffect(() => {
    const handleScroll = () => closeRef.current()
    if (scroller) {
      scroller.addEventListener('scroll', handleScroll, { passive: true })
      return () => scroller.removeEventListener('scroll', handleScroll)
    }
    window.addEventListener('scroll', handleScroll, true)
    return () => window.removeEventListener('scroll', handleScroll, true)
  }, [scroller])

  useEffect(() => {
    const handleDismiss = () => closeRef.current()
    window.addEventListener('resize', handleDismiss)
    window.addEventListener('blur', handleDismiss)
    return () => {
      window.removeEventListener('resize', handleDismiss)
      window.removeEventListener('blur', handleDismiss)
    }
  }, [])

  useEffect(() => {
    return ctx.workspace.onProjectClose((closedRoot) => {
      if (projectRoot === closedRoot) closeRef.current()
    })
  }, [ctx, projectRoot])

  const handleItemClick = (id: TId) => {
    closeRef.current()
    onAction(id)
  }

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={ariaLabel}
      className={`fixed z-50 ${minWidthClassName} rounded-lg border border-border-strong bg-panel/95 p-1 shadow-xl shadow-black/40 backdrop-blur-md`}
      style={{ left: position.x, top: position.y }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {items.map((item) => {
        const Icon = item.icon
        return (
          <div key={item.id}>
            {item.separatorBefore && <div role="separator" className="my-1 h-px bg-border" />}
            <button
              type="button"
              role="menuitem"
              disabled={Boolean(item.disabled)}
              onClick={() => {
                if (item.disabled) return
                handleItemClick(item.id)
              }}
              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[calc(12px*var(--ui-scale,1))] outline-none disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent ${
                item.danger
                  ? 'text-danger hover:bg-danger/15 focus-visible:bg-danger/15'
                  : 'text-text hover:bg-hover focus-visible:bg-hover'
              }`}
            >
              <Icon
                size={13.5}
                strokeWidth={1.8}
                className={`shrink-0 ${item.danger ? 'text-danger/90' : 'text-muted'}`}
              />
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.shortcut && (
                <span className="ml-3 shrink-0 text-[calc(10.5px*var(--ui-scale,1))] text-faint">
                  {shortcutLabel(item.shortcut)}
                </span>
              )}
            </button>
          </div>
        )
      })}
    </div>,
    document.body,
  )
}
