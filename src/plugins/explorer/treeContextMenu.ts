import type { DirEntry } from '../../core/ipc/fs'

export type TreeContextMenuKind = 'project' | 'dir' | 'file'

export type TreeContextMenuActionId =
  | 'new-file'
  | 'new-folder'
  | 'open-external'
  | 'reveal'
  | 'copy'
  | 'paste'
  | 'copy-path'
  | 'copy-relative-path'
  | 'rename'
  | 'trash'
  | 'reload'

export type TreeContextMenuIcon =
  | 'file-plus'
  | 'folder-plus'
  | 'external-link'
  | 'folder-open'
  | 'copy'
  | 'paste'
  | 'link'
  | 'file-code'
  | 'pencil'
  | 'trash'
  | 'refresh'

export interface TreeContextMenuActionDescriptor {
  id: TreeContextMenuActionId
  label: string
  icon: TreeContextMenuIcon
  /** Draw a divider above this item. */
  separatorBefore: boolean
  disabled?: boolean
  danger?: boolean
}

export interface ExplorerClipboardItem {
  projectRoot: string
  path: string
  name: string
  isDir: boolean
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

/** Drop paths nested under another selected path (and duplicates), keeping order. */
export function filterOutNestedPaths(
  paths: readonly string[],
  isWithin: (candidate: string, parent: string) => boolean,
): string[] {
  const unique = Array.from(new Set(paths))
  return unique.filter(
    (path) => !unique.some((other) => other !== path && isWithin(path, other)),
  )
}

/** Forward-slash path relative to the project root, or the original path when outside. */
export function toRelativeProjectPath(projectRoot: string, fullPath: string): string {
  if (!projectRoot) return fullPath
  const normalizedRoot = projectRoot.replace(/\\/g, '/').replace(/\/+$/, '')
  const normalizedFull = fullPath.replace(/\\/g, '/')
  if (normalizedRoot && normalizedFull === normalizedRoot) return ''
  const prefix = normalizedRoot ? `${normalizedRoot}/` : '/'
  if (!normalizedFull.startsWith(prefix)) return fullPath
  return normalizedFull.slice(prefix.length)
}

export function buildContextMenuActions(
  kind: TreeContextMenuKind,
  options?: { canPaste?: boolean; copyCount?: number; isMac?: boolean },
): TreeContextMenuActionDescriptor[] {
  const canPaste = options?.canPaste ?? false
  const count = options?.copyCount && options.copyCount > 1 ? options.copyCount : 1
  const isMulti = count > 1
  const isMac = options?.isMac ?? false
  const trashLabel = isMac
    ? isMulti
      ? `Move ${count} Items to Trash`
      : 'Move to Trash'
    : isMulti
      ? `Delete ${count} Items`
      : 'Delete'
  const revealLabel = isMac ? 'Reveal in Finder' : 'Reveal in Folder'
  const copyLabel = isMulti ? `Copy ${count} Items` : 'Copy'

  if (kind === 'file') {
    if (!isMulti) {
      return [
        {
          id: 'open-external',
          label: 'Open with Default App',
          icon: 'external-link',
          separatorBefore: false,
        },
        { id: 'reveal', label: revealLabel, icon: 'folder-open', separatorBefore: false },
        { id: 'copy', label: 'Copy', icon: 'copy', separatorBefore: true },
        {
          id: 'paste',
          label: 'Paste',
          icon: 'paste',
          separatorBefore: false,
          disabled: !canPaste,
        },
        { id: 'copy-path', label: 'Copy Path', icon: 'link', separatorBefore: true },
        {
          id: 'copy-relative-path',
          label: 'Copy Relative Path',
          icon: 'file-code',
          separatorBefore: false,
        },
        { id: 'rename', label: 'Rename', icon: 'pencil', separatorBefore: true },
        {
          id: 'trash',
          label: trashLabel,
          icon: 'trash',
          separatorBefore: false,
          danger: true,
        },
        { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
      ]
    }
    return [
      { id: 'copy', label: copyLabel, icon: 'copy', separatorBefore: false },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'paste',
        separatorBefore: false,
        disabled: !canPaste,
      },
      { id: 'copy-path', label: 'Copy Paths', icon: 'link', separatorBefore: true },
      {
        id: 'copy-relative-path',
        label: 'Copy Relative Paths',
        icon: 'file-code',
        separatorBefore: false,
      },
      {
        id: 'trash',
        label: trashLabel,
        icon: 'trash',
        separatorBefore: true,
        danger: true,
      },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ]
  }

  if (kind === 'dir') {
    if (!isMulti) {
      return [
        { id: 'new-file', label: 'New File', icon: 'file-plus', separatorBefore: false },
        { id: 'new-folder', label: 'New Folder', icon: 'folder-plus', separatorBefore: false },
        { id: 'reveal', label: revealLabel, icon: 'folder-open', separatorBefore: true },
        { id: 'copy', label: 'Copy', icon: 'copy', separatorBefore: true },
        {
          id: 'paste',
          label: 'Paste',
          icon: 'paste',
          separatorBefore: false,
          disabled: !canPaste,
        },
        { id: 'copy-path', label: 'Copy Path', icon: 'link', separatorBefore: true },
        {
          id: 'copy-relative-path',
          label: 'Copy Relative Path',
          icon: 'file-code',
          separatorBefore: false,
        },
        { id: 'rename', label: 'Rename', icon: 'pencil', separatorBefore: true },
        {
          id: 'trash',
          label: trashLabel,
          icon: 'trash',
          separatorBefore: false,
          danger: true,
        },
        { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
      ]
    }
    return [
      { id: 'new-file', label: 'New File', icon: 'file-plus', separatorBefore: false },
      { id: 'new-folder', label: 'New Folder', icon: 'folder-plus', separatorBefore: false },
      { id: 'copy', label: copyLabel, icon: 'copy', separatorBefore: true },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'paste',
        separatorBefore: false,
        disabled: !canPaste,
      },
      { id: 'copy-path', label: 'Copy Paths', icon: 'link', separatorBefore: true },
      {
        id: 'copy-relative-path',
        label: 'Copy Relative Paths',
        icon: 'file-code',
        separatorBefore: false,
      },
      {
        id: 'trash',
        label: trashLabel,
        icon: 'trash',
        separatorBefore: true,
        danger: true,
      },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ]
  }

  return [
    { id: 'new-file', label: 'New File', icon: 'file-plus', separatorBefore: false },
    { id: 'new-folder', label: 'New Folder', icon: 'folder-plus', separatorBefore: false },
    { id: 'reveal', label: revealLabel, icon: 'folder-open', separatorBefore: true },
    {
      id: 'paste',
      label: 'Paste',
      icon: 'paste',
      separatorBefore: true,
      disabled: !canPaste,
    },
    { id: 'copy-path', label: 'Copy Path', icon: 'link', separatorBefore: true },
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
