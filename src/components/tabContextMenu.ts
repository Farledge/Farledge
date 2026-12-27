export type TabContextMenuActionId =
  | 'close'
  | 'close-others'
  | 'close-left'
  | 'close-right'
  | 'close-all'
  | 'split-right'
  | 'split-down'
  | 'copy-path'
  | 'copy-relative-path'
  | 'copy-reference'
  | 'reveal'
  | 'open-external'
  | 'reload'

export type TabContextMenuIcon =
  | 'close'
  | 'close-others'
  | 'close-left'
  | 'close-right'
  | 'close-all'
  | 'split-right'
  | 'split-down'
  | 'link'
  | 'file-code'
  | 'at-sign'
  | 'folder-open'
  | 'external-link'
  | 'refresh'

export interface TabContextMenuActionDescriptor {
  id: TabContextMenuActionId
  label: string
  icon: TabContextMenuIcon
  /** Draw a divider above this item. */
  separatorBefore: boolean
  disabled?: boolean
  shortcut?: string
}

export interface BuildTabContextMenuOptions {
  tabIndex: number
  tabCount: number
  isFile: boolean
  isMac?: boolean
  isActive?: boolean
}

export function buildTabContextMenuActions(
  options: BuildTabContextMenuOptions,
): TabContextMenuActionDescriptor[] {
  const { tabIndex, tabCount, isFile, isMac = false, isActive = false } = options
  const hasOthers = tabCount > 1
  const hasLeft = tabIndex > 0
  const hasRight = tabIndex >= 0 && tabIndex < tabCount - 1

  const actions: TabContextMenuActionDescriptor[] = [
    {
      id: 'close',
      label: 'Close',
      icon: 'close',
      separatorBefore: false,
      ...(isActive ? { shortcut: 'Mod+W' } : {}),
    },
    {
      id: 'close-others',
      label: 'Close Others',
      icon: 'close-others',
      separatorBefore: false,
      disabled: !hasOthers,
    },
    {
      id: 'close-left',
      label: 'Close to the Left',
      icon: 'close-left',
      separatorBefore: false,
      disabled: !hasLeft,
    },
    {
      id: 'close-right',
      label: 'Close to the Right',
      icon: 'close-right',
      separatorBefore: false,
      disabled: !hasRight,
    },
    {
      id: 'close-all',
      label: 'Close All',
      icon: 'close-all',
      separatorBefore: false,
      disabled: tabCount === 0,
    },
    {
      id: 'split-right',
      label: 'Split Right',
      icon: 'split-right',
      separatorBefore: true,
      ...(isActive ? { shortcut: 'Mod+\\' } : {}),
    },
    {
      id: 'split-down',
      label: 'Split Down',
      icon: 'split-down',
      separatorBefore: false,
      ...(isActive ? { shortcut: 'Mod+Shift+\\' } : {}),
    },
    {
      id: 'copy-path',
      label: 'Copy Path',
      icon: 'link',
      separatorBefore: true,
    },
    {
      id: 'copy-relative-path',
      label: 'Copy Relative Path',
      icon: 'file-code',
      separatorBefore: false,
    },
    {
      id: 'copy-reference',
      label: 'Copy Reference',
      icon: 'at-sign',
      separatorBefore: false,
      ...(isActive ? { shortcut: 'Mod+Shift+C' } : {}),
    },
  ]

  if (isFile) {
    actions.push(
      {
        id: 'reveal',
        label: isMac ? 'Reveal in Finder' : 'Reveal in Folder',
        icon: 'folder-open',
        separatorBefore: true,
      },
      {
        id: 'open-external',
        label: 'Open with Default App',
        icon: 'external-link',
        separatorBefore: false,
      },
      {
        id: 'reload',
        label: 'Reload from Disk',
        icon: 'refresh',
        separatorBefore: true,
      },
    )
  }

  return actions
}
