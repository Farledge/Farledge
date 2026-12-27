import { Check, TriangleAlert } from 'lucide-react'
import { useCordis, useTabs, useUiSlots, useWorkspace } from '../core/hooks/useCordis'
import { basename, shortcutLabel } from '../lib/format'
import { fileIconSpec } from './FileIcon'

export function StatusBar() {
  const ctx = useCordis()
  const workspace = useWorkspace()
  const tabs = useTabs()
  const slots = useUiSlots()

  const root = workspace.activeRoot
  const watcherError = root ? (workspace.watcherErrors[root] ?? null) : null
  const activePane = tabs.panes.find((pane) => pane.id === tabs.activePaneId)
  const activeTab =
    activePane?.tabs.find((tab) => tab.id === activePane.activeTabId) ??
    tabs.tabs.find((tab) => tab.id === tabs.activeTabId)
  const handler = activeTab ? ctx.fileHandlers.get(activeTab.handlerId) : undefined
  const fileSpec = activeTab
    ? fileIconSpec(activeTab.name, activeTab.extension, false)
    : null
  const FileIcon = handler?.icon ?? fileSpec?.Icon
  const fileIconClass = handler?.icon
    ? (handler.iconClassName ?? 'text-accent')
    : fileSpec?.className
  const customStatusLabel = activeTab ? (handler?.statusLabel?.(activeTab) ?? null) : null
  const isFile = activeTab ? activeTab.kind === 'file' && handler?.isFile !== false : false

  const leftItems = slots.status.filter((item) => item.align === 'left')
  const rightItems = slots.status.filter((item) => item.align === 'right')

  return (
    <footer className="flex h-6 shrink-0 items-center justify-between gap-3 border-t border-border bg-[#0d0f13] px-3 text-[calc(11px*var(--ui-scale,1))] text-muted">
      <div className="flex min-w-0 items-center gap-2">
        <span className="inline-flex min-w-0 items-center gap-1.5" title={root ?? undefined}>
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success/80" />
          <span className="max-w-[170px] truncate font-medium text-text/80">
            {root ? basename(root) : 'No project'}
          </span>
        </span>

        {watcherError && (
          <span
            className="inline-flex shrink-0 items-center text-warning"
            title={watcherError}
          >
            <TriangleAlert size={11} />
          </span>
        )}

        {activeTab && (
          <>
            <span className="shrink-0 text-faint">/</span>
            <span className="inline-flex min-w-0 items-center gap-1.5" title={activeTab.path}>
              {FileIcon && (
                <FileIcon
                  size={11.5}
                  strokeWidth={1.7}
                  className={`shrink-0 ${fileIconClass}`}
                />
              )}
              <span className="max-w-[260px] truncate font-mono text-[calc(10.5px*var(--ui-scale,1))] text-text/80">
                {activeTab.relativePath}
              </span>
            </span>
            {customStatusLabel ? (
              <span className="shrink-0 rounded bg-accent-soft px-1.5 py-px text-[calc(10px*var(--ui-scale,1))] text-accent">
                {customStatusLabel}
              </span>
            ) : isFile ? (
              <>
                {handler?.canEdit && (
                  <span className="shrink-0 rounded bg-white/[0.05] px-1.5 py-px text-[calc(10px*var(--ui-scale,1))] text-muted">
                    {activeTab.mode === 'edit' ? 'Editing' : 'Read'}
                  </span>
                )}
                {tabs.saveError ? (
                  <button
                    type="button"
                    title={`${tabs.saveError} — click to dismiss`}
                    onClick={() => ctx.tabs.clearSaveError()}
                    className="max-w-[280px] shrink-0 truncate rounded bg-danger/12 px-1.5 py-px text-[calc(10.5px*var(--ui-scale,1))] text-danger hover:bg-danger/20"
                  >
                    Save failed
                  </button>
                ) : activeTab.dirty ? (
                  <span className="inline-flex shrink-0 items-center gap-1 text-warning">
                    <span className="h-1.5 w-1.5 rounded-full bg-warning" />
                    Unsaved
                    <span className="text-faint">· {shortcutLabel('Mod+S')}</span>
                  </span>
                ) : (
                  <span className="inline-flex shrink-0 items-center gap-1 text-muted/80">
                    <Check size={11} className="text-success/80" />
                    Saved
                  </span>
                )}
              </>
            ) : null}
          </>
        )}

        {leftItems.map((item) => {
          const ItemComponent = item.component
          return (
            <span key={item.id} className="flex shrink-0 items-center">
              <ItemComponent />
            </span>
          )
        })}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {tabs.notice && (
          <span
            key={tabs.notice}
            title={tabs.notice}
            className="animate-fade-in inline-flex max-w-[280px] shrink-0 items-center gap-1 truncate rounded-md bg-white/[0.05] px-2 py-0.5 text-[calc(10.5px*var(--ui-scale,1))] text-muted"
          >
            <Check size={10.5} className="shrink-0 text-success/80" />
            <span className="truncate">{tabs.notice}</span>
          </span>
        )}
        {rightItems.map((item) => {
          const ItemComponent = item.component
          return (
            <span key={item.id} className="flex items-center">
              <ItemComponent />
            </span>
          )
        })}
        <span className="text-faint">UTF-8</span>
      </div>
    </footer>
  )
}
