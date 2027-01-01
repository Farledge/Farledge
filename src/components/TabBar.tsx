import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { BookOpen, Columns2, Pencil, Rows2, Save, X } from 'lucide-react'
import { confirmAction } from '../core/dialog'
import { useCordis } from '../core/hooks/useCordis'
import { openExternal, revealInFolder } from '../core/ipc/fs'
import type { PaneSnapshot, Tab, TabBadgeTone } from '../core/services/tabs'
import { copyToClipboard, formatFileRef } from '../lib/contextFormat'
import { isMacPlatform, shortcutLabel } from '../lib/format'
import { fileIconSpec } from './FileIcon'
import { TabContextMenu } from './TabContextMenuPanel'
import { acquireBodyDragLock } from './pointerDrag'
import type { TabContextMenuActionId } from './tabContextMenu'
import {
  DRAG_THRESHOLD_PX,
  dropZoneToSplit,
  findDropTargetAt,
  getTabDrag,
  setTabDrag,
  useTabDrag,
} from './tabDrag'

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

interface TabContextMenuState {
  tabId: string
  x: number
  y: number
}

const BADGE_TONES: Record<TabBadgeTone, string> = {
  accent: 'bg-accent/15 text-accent',
  warning: 'bg-warning/15 text-warning',
  info: 'bg-sky-400/15 text-sky-300',
  danger: 'bg-danger/15 text-danger',
  neutral: 'bg-white/[0.05] text-faint',
}

export interface TabBarProps {
  paneId: string
  pane: PaneSnapshot
  isActivePane: boolean
  isSplit: boolean
}

export function TabBar({ paneId, pane, isActivePane, isSplit }: TabBarProps) {
  const ctx = useCordis()
  const drag = useTabDrag()
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const cleanupDragRef = useRef<(() => void) | null>(null)
  const [contextMenu, setContextMenu] = useState<TabContextMenuState | null>(null)

  useEffect(() => {
    return () => {
      cleanupDragRef.current?.()
      cleanupDragRef.current = null
    }
  }, [])
  const activeTab = pane.tabs.find((tab) => tab.id === pane.activeTabId)
  const handler = activeTab ? ctx.fileHandlers.get(activeTab.handlerId) : undefined

  const hoverInsertIndex =
    drag && drag.hoverTarget?.kind === 'tabbar' && drag.hoverTarget.paneId === paneId
      ? drag.hoverTarget.insertIndex
      : null

  const closeContextMenu = useCallback(() => {
    setContextMenu(null)
  }, [])

  const handleAuxClick = (event: MouseEvent, tab: Tab) => {
    if (event.button !== 1) return
    event.preventDefault()
    void ctx.tabs.closeTab(tab.id, false, tab.root, paneId)
  }

  const handleTabContextMenu = (event: MouseEvent, tab: Tab) => {
    event.preventDefault()
    event.stopPropagation()
    setContextMenu({ tabId: tab.id, x: event.clientX, y: event.clientY })
  }

  const contextMenuTabIndex = contextMenu
    ? pane.tabs.findIndex((item) => item.id === contextMenu.tabId)
    : -1
  const contextMenuTab = contextMenuTabIndex >= 0 ? pane.tabs[contextMenuTabIndex] : undefined
  const contextMenuHandler = contextMenuTab
    ? ctx.fileHandlers.get(contextMenuTab.handlerId)
    : undefined
  const contextMenuIsFile = contextMenuTab
    ? contextMenuTab.kind === 'file' && contextMenuHandler?.isFile !== false
    : false

  const handleContextMenuAction = (actionId: TabContextMenuActionId, tab: Tab) => {
    if (actionId === 'close') {
      void ctx.tabs.closeTab(tab.id, false, tab.root, paneId)
      return
    }
    if (actionId === 'close-others') {
      void ctx.tabs.closeOthers(tab.id, tab.root, paneId)
      return
    }
    if (actionId === 'close-left') {
      void ctx.tabs.closeLeft(tab.id, tab.root, paneId)
      return
    }
    if (actionId === 'close-right') {
      void ctx.tabs.closeRight(tab.id, tab.root, paneId)
      return
    }
    if (actionId === 'close-all') {
      void ctx.tabs.closeAll(tab.root, paneId)
      return
    }
    if (actionId === 'split-right') {
      ctx.tabs.splitPane('horizontal', { paneId, tabId: tab.id, root: tab.root, mode: 'duplicate' })
      return
    }
    if (actionId === 'split-down') {
      ctx.tabs.splitPane('vertical', { paneId, tabId: tab.id, root: tab.root, mode: 'duplicate' })
      return
    }
    if (actionId === 'copy-path') {
      void copyToClipboard(tab.path).then((ok) => {
        ctx.tabs.showNotice(ok ? 'Copied path' : 'Could not copy to clipboard')
      })
      return
    }
    if (actionId === 'copy-relative-path') {
      void copyToClipboard(tab.relativePath).then((ok) => {
        ctx.tabs.showNotice(ok ? 'Copied relative path' : 'Could not copy to clipboard')
      })
      return
    }
    if (actionId === 'copy-reference') {
      const ref = formatFileRef(tab.relativePath, ctx.tabs.getSelection(tab.id, tab.root, paneId))
      void copyToClipboard(ref).then((ok) => {
        ctx.tabs.showNotice(ok ? `Copied ${ref}` : 'Could not copy to clipboard')
      })
      return
    }
    if (actionId === 'reveal') {
      void revealInFolder(tab.root, tab.path).catch((reason) => {
        ctx.tabs.showNotice(errorText(reason))
      })
      return
    }
    if (actionId === 'open-external') {
      void openExternal(tab.root, tab.path).catch((reason) => {
        ctx.tabs.showNotice(errorText(reason))
      })
      return
    }
    if (actionId === 'reload') {
      if (tab.dirty) {
        void confirmAction(`Discard unsaved changes and reload "${tab.name}" from disk?`, {
          title: 'Unsaved Changes',
          okLabel: 'Discard & Reload',
          cancelLabel: 'Keep Open',
          danger: true,
        }).then((ok) => {
          if (ok) ctx.tabs.reloadTab(tab.id, tab.root)
        })
        return
      }
      ctx.tabs.reloadTab(tab.id, tab.root)
    }
  }

  const handleTabPointerDown = (event: ReactPointerEvent<HTMLDivElement>, tab: Tab) => {
    if (event.button !== 0) return
    // Ignore clicks on the close button.
    if (event.target instanceof Element && event.target.closest('button')) return

    cleanupDragRef.current?.()

    const pointerId = event.pointerId
    const startX = event.clientX
    const startY = event.clientY
    let dragging = false
    let finished = false
    // Disable iframe pointer-events immediately so a fast swipe within the first
    // few pixels cannot lose pointermove/pointerup into an adjacent HTML preview.
    const releaseDragLock = acquireBodyDragLock()

    const finish = (cancelled: boolean) => {
      if (finished) return
      finished = true
      cleanupDragRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('keydown', onKeyDown)
      releaseDragLock()
      const latest = getTabDrag()
      const ownsDrag = latest?.tabId === tab.id && latest.sourcePaneId === paneId
      if (dragging || ownsDrag) setTabDrag(null)
      if (!dragging || cancelled || !latest?.hoverTarget) return

      const target = latest.hoverTarget
      if (target.kind === 'tabbar') {
        ctx.tabs.moveTabToPane(latest.tabId, target.paneId, {
          sourcePaneId: latest.sourcePaneId,
          targetIndex: target.insertIndex,
          root: latest.root,
        })
      } else {
        const split = dropZoneToSplit(target.zone)
        ctx.tabs.moveTabToPane(latest.tabId, target.paneId, {
          sourcePaneId: latest.sourcePaneId,
          ...(split ?? {}),
          root: latest.root,
        })
      }
    }

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      const dx = moveEvent.clientX - startX
      const dy = moveEvent.clientY - startY
      if (!dragging) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
        dragging = true
        setContextMenu(null)
      }
      const hoverTarget = findDropTargetAt(moveEvent.clientX, moveEvent.clientY)
      setTabDrag({
        tabId: tab.id,
        name: tab.name,
        root: tab.root,
        sourcePaneId: paneId,
        clientX: moveEvent.clientX,
        clientY: moveEvent.clientY,
        hoverTarget,
      })
    }

    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return
      finish(false)
    }
    const onCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== pointerId) return
      finish(true)
    }
    const onBlur = () => finish(true)
    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault()
        finish(true)
      }
    }

    cleanupDragRef.current = () => finish(true)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onBlur)
    window.addEventListener('keydown', onKeyDown)
  }

  return (
    <div
      data-farledge-tabbar={paneId}
      onContextMenu={(event) => event.preventDefault()}
      className={`flex h-10 shrink-0 items-stretch border-b border-border transition-colors ${
        isSplit && isActivePane ? 'bg-panel/75' : 'bg-panel/50'
      }`}
    >
      {pane.tabs.length === 0 ? (
        <div className="flex min-w-0 flex-1 items-center px-4 text-[calc(11.5px*var(--ui-scale,1))] text-faint">
          No file open
        </div>
      ) : (
        <div
          ref={scrollerRef}
          className="no-scrollbar relative flex min-w-0 flex-1 items-stretch overflow-x-auto"
        >
          {pane.tabs.map((tab, index) => {
            const tabHandler = ctx.fileHandlers.get(tab.handlerId)
            const fileSpec = fileIconSpec(tab.name, tab.extension, false)
            const Icon = tabHandler?.icon ?? fileSpec.Icon
            const iconClassName = tabHandler?.icon
              ? (tabHandler.iconClassName ?? 'text-accent')
              : fileSpec.className
            const isActive = tab.id === pane.activeTabId
            const showInsertBefore = hoverInsertIndex === index
            const showInsertAfter =
              hoverInsertIndex === pane.tabs.length && index === pane.tabs.length - 1
            const isDragged = drag?.tabId === tab.id && drag.sourcePaneId === paneId
            return (
              <div
                key={tab.id}
                role="tab"
                data-farledge-tab-id={tab.id}
                aria-selected={isActive}
                title={tab.tooltip ?? tab.relativePath}
                onClick={() => ctx.tabs.setActive(tab.id, tab.root, paneId)}
                onAuxClick={(event) => handleAuxClick(event, tab)}
                onContextMenu={(event) => handleTabContextMenu(event, tab)}
                onPointerDown={(event) => handleTabPointerDown(event, tab)}
                className={`group relative flex h-full min-w-[112px] max-w-[240px] shrink-0 cursor-default items-center gap-1.5 border-r border-border pr-1.5 pl-3 text-[calc(12.5px*var(--ui-scale,1))] transition-colors ${
                  isActive
                    ? isActivePane
                      ? 'bg-app text-text'
                      : 'bg-app/80 text-text/75'
                    : 'text-muted hover:bg-hover hover:text-text'
                } ${isDragged ? 'opacity-45' : ''}`}
              >
                {showInsertBefore && (
                  <span className="pointer-events-none absolute inset-y-1 left-0 z-20 w-[2px] rounded-full bg-accent" />
                )}
                {showInsertAfter && (
                  <span className="pointer-events-none absolute inset-y-1 right-0 z-20 w-[2px] rounded-full bg-accent" />
                )}
                {isActive && (
                  <span
                    className={`pointer-events-none absolute inset-x-0 top-0 h-[1.5px] ${
                      isActivePane ? 'bg-accent/90' : 'bg-white/20'
                    }`}
                  />
                )}
                <Icon size={13.5} strokeWidth={1.7} className={`shrink-0 ${iconClassName}`} />
                <span className="min-w-0 flex-1 truncate">{tab.name}</span>
                {tab.badge && (
                  <span
                    className={`shrink-0 rounded px-1 py-px text-[calc(9px*var(--ui-scale,1))] font-medium tracking-wide uppercase ${
                      BADGE_TONES[tab.badgeTone ?? 'neutral']
                    }`}
                  >
                    {tab.badge}
                  </span>
                )}
                {tab.externalChange && (
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger/85"
                    title="Changed on disk"
                  />
                )}
                {tab.dirty && (
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning"
                    title="Unsaved changes"
                  />
                )}
                <button
                  type="button"
                  title={tab.dirty ? 'Close (unsaved changes)' : 'Close'}
                  onClick={(event) => {
                    event.stopPropagation()
                    void ctx.tabs.closeTab(tab.id, false, tab.root, paneId)
                  }}
                  className={`icon-button h-5 w-5 shrink-0 ${
                    isActive
                      ? 'opacity-70 hover:bg-white/[0.08] hover:opacity-100'
                      : 'opacity-0 group-hover:opacity-80 focus-visible:opacity-100'
                  }`}
                >
                  <X size={12} />
                </button>
              </div>
            )
          })}
        </div>
      )}

      <div className="flex shrink-0 items-center gap-1 border-l border-border px-2">
        {activeTab && handler?.canEdit && (
          <div className="mr-0.5 flex items-center gap-1.5">
            <div className="flex items-center rounded-md border border-border bg-app/60 p-0.5">
              <button
                type="button"
                title="Read mode"
                onClick={() => ctx.tabs.setMode(activeTab.id, 'view', activeTab.root, paneId)}
                className={`inline-flex items-center gap-1 rounded-[5px] px-2 py-0.5 text-[calc(11px*var(--ui-scale,1))] font-medium transition-colors ${
                  activeTab.mode === 'view'
                    ? 'bg-white/[0.09] text-text'
                    : 'text-muted hover:text-text'
                }`}
              >
                <BookOpen size={11.5} />
                Read
              </button>
              <button
                type="button"
                title={`Edit mode (${shortcutLabel('Mod+E')})`}
                onClick={() => ctx.tabs.setMode(activeTab.id, 'edit', activeTab.root, paneId)}
                className={`inline-flex items-center gap-1 rounded-[5px] px-2 py-0.5 text-[calc(11px*var(--ui-scale,1))] font-medium transition-colors ${
                  activeTab.mode === 'edit'
                    ? 'bg-accent-soft text-accent'
                    : 'text-muted hover:text-text'
                }`}
              >
                <Pencil size={11.5} />
                Edit
              </button>
            </div>
            {activeTab.dirty && (
              <button
                type="button"
                title={`Save (${shortcutLabel('Mod+S')})`}
                onClick={() => void ctx.tabs.saveTab(activeTab.id, activeTab.root)}
                className="inline-flex items-center gap-1 rounded-md bg-accent/15 px-2 py-1 text-[calc(11px*var(--ui-scale,1))] font-medium text-accent transition-colors hover:bg-accent/25"
              >
                <Save size={11.5} />
                Save
              </button>
            )}
          </div>
        )}

        <button
          type="button"
          title={`Split Right (${shortcutLabel('Mod+\\')})`}
          aria-label="Split editor right"
          onClick={() => ctx.tabs.splitPane('horizontal', { paneId })}
          className="icon-button h-6 w-6"
        >
          <Columns2 size={13} />
        </button>
        <button
          type="button"
          title={`Split Down (${shortcutLabel('Mod+Shift+\\')})`}
          aria-label="Split editor down"
          onClick={() => ctx.tabs.splitPane('vertical', { paneId })}
          className="icon-button h-6 w-6"
        >
          <Rows2 size={13} />
        </button>
        {isSplit && (
          <button
            type="button"
            title="Close Pane"
            aria-label="Close pane"
            onClick={() => void ctx.tabs.closePane(paneId)}
            className="icon-button h-6 w-6"
          >
            <X size={13} />
          </button>
        )}
      </div>

      {contextMenu && contextMenuTab && (
        <TabContextMenu
          projectRoot={contextMenuTab.root}
          tabIndex={contextMenuTabIndex}
          tabCount={pane.tabs.length}
          isFile={contextMenuIsFile}
          isMac={isMacPlatform()}
          isActive={isActivePane && contextMenuTab.id === pane.activeTabId}
          x={contextMenu.x}
          y={contextMenu.y}
          scroller={scrollerRef.current}
          onAction={(actionId) => handleContextMenuAction(actionId, contextMenuTab)}
          onClose={closeContextMenu}
        />
      )}
    </div>
  )
}
