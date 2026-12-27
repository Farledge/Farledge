import { useMemo } from 'react'
import {
  ArrowLeftToLine,
  ArrowRightToLine,
  AtSign,
  CircleX,
  Columns2,
  CopyX,
  ExternalLink,
  FileCode,
  FolderOpen,
  Link2,
  RefreshCw,
  Rows2,
  X,
  type LucideIcon,
} from 'lucide-react'
import { ContextMenu, type ContextMenuItem } from './ContextMenu'
import {
  buildTabContextMenuActions,
  type TabContextMenuActionId,
  type TabContextMenuIcon,
} from './tabContextMenu'

export interface TabContextMenuProps {
  projectRoot: string
  tabIndex: number
  tabCount: number
  isFile: boolean
  isMac?: boolean
  isActive?: boolean
  x: number
  y: number
  scroller?: HTMLElement | null
  onAction: (actionId: TabContextMenuActionId) => void
  onClose: () => void
}

const actionIcons: Record<TabContextMenuIcon, LucideIcon> = {
  close: X,
  'close-others': CopyX,
  'close-left': ArrowLeftToLine,
  'close-right': ArrowRightToLine,
  'close-all': CircleX,
  'split-right': Columns2,
  'split-down': Rows2,
  link: Link2,
  'file-code': FileCode,
  'at-sign': AtSign,
  'folder-open': FolderOpen,
  'external-link': ExternalLink,
  refresh: RefreshCw,
}

export function TabContextMenu({
  projectRoot,
  tabIndex,
  tabCount,
  isFile,
  isMac = false,
  isActive = false,
  x,
  y,
  scroller = null,
  onAction,
  onClose,
}: TabContextMenuProps) {
  const items = useMemo<ContextMenuItem<TabContextMenuActionId>[]>(
    () =>
      buildTabContextMenuActions({ tabIndex, tabCount, isFile, isMac, isActive }).map(
        (action) => ({
          id: action.id,
          label: action.label,
          icon: actionIcons[action.icon],
          separatorBefore: action.separatorBefore,
          disabled: action.disabled,
          shortcut: action.shortcut,
        }),
      ),
    [tabIndex, tabCount, isFile, isMac, isActive],
  )

  return (
    <ContextMenu
      projectRoot={projectRoot}
      ariaLabel="Tab actions"
      items={items}
      x={x}
      y={y}
      scroller={scroller}
      minWidthClassName="min-w-[216px]"
      onAction={onAction}
      onClose={onClose}
    />
  )
}
