import { describe, expect, it } from 'vitest'
import { buildContextMenuActions, clampMenuPosition } from './treeContextMenu'

describe('buildContextMenuActions', () => {
  it('offers Copy, disabled Paste, and Reload for file nodes by default', () => {
    expect(buildContextMenuActions('file')).toEqual([
      { id: 'copy', label: 'Copy', icon: 'copy', separatorBefore: false },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'paste',
        separatorBefore: false,
        disabled: true,
      },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ])
  })

  it('enables Paste for file nodes when the clipboard has an item', () => {
    expect(buildContextMenuActions('file', { canPaste: true })).toEqual([
      { id: 'copy', label: 'Copy', icon: 'copy', separatorBefore: false },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'paste',
        separatorBefore: false,
        disabled: false,
      },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ])
  })

  it('offers New File, New Folder, Copy, disabled Paste, and Reload for folder nodes', () => {
    expect(buildContextMenuActions('dir')).toEqual([
      { id: 'new-file', label: 'New File', icon: 'file-plus', separatorBefore: false },
      { id: 'new-folder', label: 'New Folder', icon: 'folder-plus', separatorBefore: false },
      { id: 'copy', label: 'Copy', icon: 'copy', separatorBefore: true },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'paste',
        separatorBefore: false,
        disabled: true,
      },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ])
  })

  it('enables Paste for folder nodes when the clipboard has an item', () => {
    expect(buildContextMenuActions('dir', { canPaste: true })).toEqual([
      { id: 'new-file', label: 'New File', icon: 'file-plus', separatorBefore: false },
      { id: 'new-folder', label: 'New Folder', icon: 'folder-plus', separatorBefore: false },
      { id: 'copy', label: 'Copy', icon: 'copy', separatorBefore: true },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'paste',
        separatorBefore: false,
        disabled: false,
      },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ])
  })

  it('formats a multi-item copy label when copyCount is greater than 1', () => {
    const fileActions = buildContextMenuActions('file', { canPaste: true, copyCount: 3 })
    expect(fileActions.find((action) => action.id === 'copy')?.label).toBe('Copy 3 Items')
    const dirActions = buildContextMenuActions('dir', { canPaste: true, copyCount: 2 })
    expect(dirActions.find((action) => action.id === 'copy')?.label).toBe('Copy 2 Items')
  })

  it('keeps Copy for a single selected item or omitted copyCount', () => {
    expect(
      buildContextMenuActions('file', { copyCount: 1 }).find((action) => action.id === 'copy')
        ?.label,
    ).toBe('Copy')
    expect(
      buildContextMenuActions('dir').find((action) => action.id === 'copy')?.label,
    ).toBe('Copy')
  })

  it('offers New File, New Folder, disabled Paste, and Reload for the project root header', () => {
    expect(buildContextMenuActions('project')).toEqual([
      { id: 'new-file', label: 'New File', icon: 'file-plus', separatorBefore: false },
      { id: 'new-folder', label: 'New Folder', icon: 'folder-plus', separatorBefore: false },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'paste',
        separatorBefore: true,
        disabled: true,
      },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ])
  })

  it('enables Paste for the project root header when the clipboard has an item', () => {
    expect(buildContextMenuActions('project', { canPaste: true })).toEqual([
      { id: 'new-file', label: 'New File', icon: 'file-plus', separatorBefore: false },
      { id: 'new-folder', label: 'New Folder', icon: 'folder-plus', separatorBefore: false },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'paste',
        separatorBefore: true,
        disabled: false,
      },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ])
  })
})

describe('clampMenuPosition', () => {
  const menu = { width: 180, height: 120 }
  const viewport = { width: 1000, height: 800 }

  it('keeps a position that already fits', () => {
    expect(clampMenuPosition({ x: 120, y: 90 }, menu, viewport)).toEqual({ x: 120, y: 90 })
  })

  it('shifts left when overflowing the right edge', () => {
    expect(clampMenuPosition({ x: 950, y: 90 }, menu, viewport)).toEqual({ x: 812, y: 90 })
  })

  it('shifts up when overflowing the bottom edge', () => {
    expect(clampMenuPosition({ x: 120, y: 780 }, menu, viewport)).toEqual({ x: 120, y: 672 })
  })

  it('shifts both axes when overflowing right and bottom edges', () => {
    expect(clampMenuPosition({ x: 980, y: 790 }, menu, viewport)).toEqual({ x: 812, y: 672 })
  })

  it('keeps the margin when the pointer is near the top/left edge', () => {
    expect(clampMenuPosition({ x: 0, y: 0 }, menu, viewport)).toEqual({ x: 8, y: 8 })
  })

  it('never returns negative coordinates for a viewport smaller than the menu', () => {
    const tinyViewport = { width: 140, height: 90 }
    const result = clampMenuPosition({ x: 100, y: 70 }, menu, tinyViewport)
    expect(result.x).toBeGreaterThanOrEqual(0)
    expect(result.y).toBeGreaterThanOrEqual(0)
    expect(result).toEqual({ x: 8, y: 8 })
  })
})
