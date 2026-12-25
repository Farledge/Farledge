import { AppWindow, FolderPlus, Layers, Settings } from 'lucide-react'
import type { SidebarViewDef } from '../core/services/uiSlots'
import { shortcutLabel } from '../lib/format'
import { FarledgeMark } from './FarledgeMark'

interface ActivityRailProps {
  views: SidebarViewDef[]
  activeId: string | null
  sidebarOpen: boolean
  onSelect: (id: string) => void
  onOpenWorkspaces: () => void
  onOpenFolder: () => void
  onNewWindow: () => void
  onOpenSettings: () => void
}

export function ActivityRail({
  views,
  activeId,
  sidebarOpen,
  onSelect,
  onOpenWorkspaces,
  onOpenFolder,
  onNewWindow,
  onOpenSettings,
}: ActivityRailProps) {
  return (
    <nav
      aria-label="Activity"
      className="flex w-11 shrink-0 flex-col items-center gap-1 border-r border-border bg-[#0d0f13] py-2.5"
    >
      <button
        type="button"
        onClick={onOpenWorkspaces}
        title={`Workspaces (${shortcutLabel('Mod+Shift+W')})`}
        aria-label="Workspaces"
        className="mb-2 flex h-8 w-8 items-center justify-center rounded-lg transition-colors hover:bg-hover"
      >
        <FarledgeMark size={24} />
      </button>
      {views.map((view) => {
        const isActive = sidebarOpen && activeId === view.id
        const Icon = view.icon
        return (
          <button
            key={view.id}
            type="button"
            title={isActive ? `${view.title} — click to hide sidebar` : view.title}
            onClick={() => onSelect(view.id)}
            className={`relative flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
              isActive
                ? 'bg-white/[0.08] text-text'
                : 'text-faint hover:bg-hover hover:text-text'
            }`}
          >
            {isActive && (
              <span className="absolute top-1/2 -left-[10px] h-4 w-[2px] -translate-y-1/2 rounded-r-full bg-accent" />
            )}
            <Icon size={17} strokeWidth={1.75} />
          </button>
        )
      })}
      <div className="flex-1" />
      <button
        type="button"
        title={`Workspaces (${shortcutLabel('Mod+Shift+W')})`}
        aria-label="Workspaces"
        onClick={onOpenWorkspaces}
        className="flex h-8 w-8 items-center justify-center rounded-lg text-faint transition-colors hover:bg-hover hover:text-text"
      >
        <Layers size={16} strokeWidth={1.75} />
      </button>
      <button
        type="button"
        title={`Open Folder (${shortcutLabel('Mod+O')})`}
        onClick={onOpenFolder}
        className="flex h-8 w-8 items-center justify-center rounded-lg text-faint transition-colors hover:bg-hover hover:text-text"
      >
        <FolderPlus size={16} strokeWidth={1.75} />
      </button>
      <button
        type="button"
        title={`New Window (${shortcutLabel('Mod+Shift+N')})`}
        onClick={onNewWindow}
        className="flex h-8 w-8 items-center justify-center rounded-lg text-faint transition-colors hover:bg-hover hover:text-text"
      >
        <AppWindow size={16} strokeWidth={1.75} />
      </button>
      <button
        type="button"
        title={`Settings (${shortcutLabel('Mod+,')})`}
        onClick={onOpenSettings}
        className="flex h-8 w-8 items-center justify-center rounded-lg text-faint transition-colors hover:bg-hover hover:text-text"
      >
        <Settings size={16} strokeWidth={1.75} />
      </button>
    </nav>
  )
}
