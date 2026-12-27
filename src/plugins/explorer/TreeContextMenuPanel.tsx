import { useMemo } from 'react'
import {
  ClipboardPaste,
  Copy,
  ExternalLink,
  FileCode,
  FilePlus2,
  FolderOpen,
  FolderPlus,
  Link2,
  Pencil,
  RefreshCw,
  Trash2,
  type LucideIcon,
} from 'lucide-react'
import { ContextMenu, type ContextMenuItem } from '../../components/ContextMenu'
import {
  buildContextMenuActions,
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

const actionIcons: Record<TreeContextMenuIcon, LucideIcon> = {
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
  const items = useMemo<ContextMenuItem<TreeContextMenuActionId>[]>(
    () =>
      buildContextMenuActions(target.kind, { canPaste, copyCount, isMac }).map((action) => ({
        id: action.id,
        label: action.label,
        icon: actionIcons[action.icon],
        separatorBefore: action.separatorBefore,
        disabled: action.disabled,
        danger: action.danger,
      })),
    [target.kind, canPaste, copyCount, isMac],
  )

  return (
    <ContextMenu
      projectRoot={target.projectRoot}
      ariaLabel="File tree actions"
      items={items}
      x={x}
      y={y}
      scroller={scroller}
      onAction={(id) => onAction(id, target)}
      onClose={onClose}
    />
  )
}
