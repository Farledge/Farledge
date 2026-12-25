import type { DirEntry } from '../../core/ipc/fs'

export type TreeContextMenuKind = 'project' | 'dir' | 'file'

export type TreeContextMenuActionId = 'new-file' | 'new-folder' | 'reload'

export type TreeContextMenuIcon = 'file-plus' | 'folder-plus' | 'refresh'

export interface TreeContextMenuActionDescriptor {
  id: TreeContextMenuActionId
  label: string
  icon: TreeContextMenuIcon
  /** Draw a divider above this item. */
  separatorBefore: boolean
}

export type TreeContextMenuTarget =
  | { kind: 'project'; projectRoot: string; dir: string }
  | { kind: 'dir'; projectRoot: string; dir: string }
  | { kind: 'file'; projectRoot: string; entry: DirEntry }

export interface TreeContextMenuState {
  target: TreeContextMenuTarget
  x: number
  y: number
}

export interface Point {
  x: number
  y: number
}

export interface Size {
  width: number
  height: number
}

export const CONTEXT_MENU_VIEWPORT_MARGIN = 8

export function buildContextMenuActions(kind: TreeContextMenuKind): TreeContextMenuActionDescriptor[] {
  if (kind === 'file') {
    return [{ id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: false }]
  }
  return [
    { id: 'new-file', label: 'New File', icon: 'file-plus', separatorBefore: false },
    { id: 'new-folder', label: 'New Folder', icon: 'folder-plus', separatorBefore: false },
    { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
  ]
}

/**
 * Keep a floating menu inside the viewport with an 8px margin. If the viewport
 * is smaller than the menu, the margin wins so coordinates never go negative.
 */
export function clampMenuPosition(
  point: Point,
  menuSize: Size,
  viewportSize: Size,
  margin = CONTEXT_MENU_VIEWPORT_MARGIN,
): Point {
  const maxX = Math.max(margin, viewportSize.width - menuSize.width - margin)
  const maxY = Math.max(margin, viewportSize.height - menuSize.height - margin)
  return {
    x: Math.min(Math.max(point.x, margin), maxX),
    y: Math.min(Math.max(point.y, margin), maxY),
  }
}
