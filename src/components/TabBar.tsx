import type { MouseEvent, PointerEvent as ReactPointerEvent } from 'react'
import { BookOpen, Columns2, Pencil, Rows2, Save, X } from 'lucide-react'
import { useCordis } from '../core/hooks/useCordis'
import type { PaneSnapshot, Tab, TabBadgeTone } from '../core/services/tabs'
import { shortcutLabel } from '../lib/format'
import { fileIconSpec } from './FileIcon'
import {
  DRAG_THRESHOLD_PX,
  dropZoneToSplit,
  findDropTargetAt,
  getTabDrag,
  setTabDrag,
  useTabDrag,
} from './tabDrag'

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
  const activeTab = pane.tabs.find((tab) => tab.id === pane.activeTabId)
  const handler = activeTab ? ctx.fileHandlers.get(activeTab.handlerId) : undefined

  const hoverInsertIndex =
    drag && drag.hoverTarget?.kind === 'tabbar' && drag.hoverTarget.paneId === paneId
      ? drag.hoverTarget.insertIndex
      : null

  const handleAuxClick = (event: MouseEvent, tab: Tab) => {
    if (event.button !== 1) return
    event.preventDefault()
    void ctx.tabs.closeTab(tab.id, false, tab.root, paneId)
  }

  const handleTabPointerDown = (event: ReactPointerEvent<HTMLDivElement>, tab: Tab) => {
    if (event.button !== 0) return
    // Ignore clicks on the close button.
    if (event.target instanceof Element && event.target.closest('button')) return

    const startX = event.clientX
    const startY = event.clientY
    let dragging = false

    const finish = (cancelled: boolean) => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKeyDown)
      document.body.style.userSelect = ''
      const latest = getTabDrag()
      setTabDrag(null)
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
      const dx = moveEvent.clientX - startX
      const dy = moveEvent.clientY - startY
      if (!dragging) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
        dragging = true
        document.body.style.userSelect = 'none'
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

    const onUp = () => finish(false)
    const onCancel = () => finish(true)
    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') {
        keyEvent.preventDefault()
        finish(true)
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKeyDown)
  }

  return (
    <div
      data-farledge-tabbar={paneId}
      className={`flex h-10 shrink-0 items-stretch border-b border-border transition-colors ${
        isSplit && isActivePane ? 'bg-panel/75' : 'bg-panel/50'
      }`}
    >
      {pane.tabs.length === 0 ? (
        <div className="flex min-w-0 flex-1 items-center px-4 text-[calc(11.5px*var(--ui-scale,1))] text-faint">
          No file open
        </div>
      ) : (
        <div className="no-scrollbar relative flex min-w-0 flex-1 items-stretch overflow-x-auto">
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
    </div>
  )
}
