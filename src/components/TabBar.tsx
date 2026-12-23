import type { MouseEvent } from 'react'
import { BookOpen, Pencil, Save, X } from 'lucide-react'
import { useCordis, useTabs } from '../core/hooks/useCordis'
import type { TabBadgeTone } from '../core/services/tabs'
import { shortcutLabel } from '../lib/format'
import { fileIconSpec } from './FileIcon'

const BADGE_TONES: Record<TabBadgeTone, string> = {
  accent: 'bg-accent/15 text-accent',
  warning: 'bg-warning/15 text-warning',
  info: 'bg-sky-400/15 text-sky-300',
  danger: 'bg-danger/15 text-danger',
  neutral: 'bg-white/[0.05] text-faint',
}

export function TabBar() {
  const ctx = useCordis()
  const tabs = useTabs()
  const activeTab = tabs.tabs.find((tab) => tab.id === tabs.activeTabId)
  const handler = activeTab ? ctx.fileHandlers.get(activeTab.handlerId) : undefined

  const handleAuxClick = (event: MouseEvent, id: string) => {
    if (event.button !== 1) return
    event.preventDefault()
    void ctx.tabs.closeTab(id)
  }

  return (
    <div className="flex h-10 shrink-0 items-stretch border-b border-border bg-panel/50">
      {tabs.tabs.length === 0 ? (
        <div className="flex flex-1 items-center px-4 text-[calc(11.5px*var(--ui-scale,1))] text-faint">No file open</div>
      ) : (
        <div className="no-scrollbar flex min-w-0 flex-1 items-stretch overflow-x-auto">
          {tabs.tabs.map((tab) => {
            const tabHandler = ctx.fileHandlers.get(tab.handlerId)
            const fileSpec = fileIconSpec(tab.name, tab.extension, false)
            const Icon = tabHandler?.icon ?? fileSpec.Icon
            const iconClassName = tabHandler?.icon
              ? (tabHandler.iconClassName ?? 'text-accent')
              : fileSpec.className
            const isActive = tab.id === tabs.activeTabId
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={isActive}
                title={tab.tooltip ?? tab.relativePath}
                onClick={() => ctx.tabs.setActive(tab.id)}
                onAuxClick={(event) => handleAuxClick(event, tab.id)}
                className={`group relative flex h-full min-w-[118px] max-w-[240px] shrink-0 cursor-default items-center gap-1.5 border-r border-border pr-1.5 pl-3 text-[calc(12.5px*var(--ui-scale,1))] transition-colors ${
                  isActive
                    ? 'bg-app text-text'
                    : 'text-muted hover:bg-hover hover:text-text'
                }`}
              >
                {isActive && (
                  <span className="pointer-events-none absolute inset-x-0 top-0 h-[1.5px] bg-accent/90" />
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
                    void ctx.tabs.closeTab(tab.id)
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

      {activeTab && handler?.canEdit && (
        <div className="flex shrink-0 items-center gap-1.5 border-l border-border px-2.5">
          <div className="flex items-center rounded-md border border-border bg-app/60 p-0.5">
            <button
              type="button"
              title="Read mode"
              onClick={() => ctx.tabs.setMode(activeTab.id, 'view')}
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
              onClick={() => ctx.tabs.setMode(activeTab.id, 'edit')}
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
              onClick={() => void ctx.tabs.saveTab(activeTab.id)}
              className="inline-flex items-center gap-1 rounded-md bg-accent/15 px-2 py-1 text-[calc(11px*var(--ui-scale,1))] font-medium text-accent transition-colors hover:bg-accent/25"
            >
              <Save size={11.5} />
              Save
            </button>
          )}
        </div>
      )}
    </div>
  )
}
