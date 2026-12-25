import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ClipboardPaste, Copy, ExternalLink, FileCode, FilePlus2, FolderOpen, FolderPlus, Link2, Pencil, RefreshCw, Trash2 } from 'lucide-react'
import { useCordis } from '../../core/hooks/useCordis'
import {
  buildContextMenuActions,
  clampMenuPosition,
  type TreeContextMenuActionId,
  type TreeContextMenuIcon,
  type TreeContextMenuTarget,
} from './treeContextMenu'

export interface TreeContextMenuProps {
  target: TreeContextMenuTarget
  x: number
  y: number
  canPaste?: boolean
  copyCount?: number
  isMac?: boolean
  scroller?: HTMLElement | null
  onAction: (actionId: TreeContextMenuActionId, target: TreeContextMenuTarget) => void
  onClose: () => void
}

const actionIcons: Record<TreeContextMenuIcon, typeof FilePlus2> = {
  'file-plus': FilePlus2,
  'folder-plus': FolderPlus,
  'external-link': ExternalLink,
  'folder-open': FolderOpen,
  copy: Copy,
  paste: ClipboardPaste,
  link: Link2,
  'file-code': FileCode,
  pencil: Pencil,
  trash: Trash2,
  refresh: RefreshCw,
}

export function TreeContextMenu({
  target,
  x,
  y,
  canPaste = false,
  copyCount,
  isMac = false,
  scroller = null,
  onAction,
  onClose,
}: TreeContextMenuProps) {
  const ctx = useCordis()
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [position, setPosition] = useState({ x, y })
  const actions = useMemo(
    () => buildContextMenuActions(target.kind, { canPaste, copyCount, isMac }),
    [target.kind, canPaste, copyCount, isMac],
  )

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
  }, [x, y, target, actions])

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

  // Escape closes; arrow keys cycle focus through the menu items.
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
      const items = Array.from(
        menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
      )
      if (items.length === 0) return
      event.preventDefault()
      const activeIndex = items.indexOf(document.activeElement as HTMLButtonElement)
      const nextIndex =
        event.key === 'ArrowDown'
          ? activeIndex < 0
            ? 0
            : (activeIndex + 1) % items.length
          : activeIndex < 0
            ? items.length - 1
            : (activeIndex - 1 + items.length) % items.length
      items[nextIndex]?.focus()
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [])

  // Scrolling the tree (or the window) would detach the fixed menu from its row.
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
      if (target.projectRoot === closedRoot) closeRef.current()
    })
  }, [ctx, target.projectRoot])

  const handleItemClick = (id: TreeContextMenuActionId) => {
    closeRef.current()
    onAction(id, target)
  }

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label="File tree actions"
      className="fixed z-50 min-w-[168px] rounded-lg border border-border-strong bg-panel/95 p-1 shadow-xl shadow-black/40 backdrop-blur-md"
      style={{ left: position.x, top: position.y }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {actions.map((action) => {
        const Icon = actionIcons[action.icon]
        return (
          <div key={action.id}>
            {action.separatorBefore && <div role="separator" className="my-1 h-px bg-border" />}
            <button
              type="button"
              role="menuitem"
              disabled={Boolean(action.disabled)}
              onClick={() => {
                if (action.disabled) return
                handleItemClick(action.id)
              }}
              className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[calc(12px*var(--ui-scale,1))] outline-none disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent ${
                action.danger
                  ? 'text-danger hover:bg-danger/15 focus-visible:bg-danger/15'
                  : 'text-text hover:bg-hover focus-visible:bg-hover'
              }`}
            >
              <Icon
                size={13.5}
                strokeWidth={1.8}
                className={`shrink-0 ${action.danger ? 'text-danger/90' : 'text-muted'}`}
              />
              <span className="min-w-0 flex-1 truncate">{action.label}</span>
            </button>
          </div>
        )
      })}
    </div>,
    document.body,
  )
}
