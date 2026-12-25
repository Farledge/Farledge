import { describe, expect, it } from 'vitest'
import { buildContextMenuActions, clampMenuPosition } from './treeContextMenu'

describe('buildContextMenuActions', () => {
  it('only offers Reload for file nodes', () => {
    expect(buildContextMenuActions('file')).toEqual([
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: false },
    ])
  })

  it('offers New File, New Folder, and Reload for folder nodes', () => {
    expect(buildContextMenuActions('dir')).toEqual([
      { id: 'new-file', label: 'New File', icon: 'file-plus', separatorBefore: false },
      { id: 'new-folder', label: 'New Folder', icon: 'folder-plus', separatorBefore: false },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ])
  })

  it('offers the same creation actions for the project root header', () => {
    expect(buildContextMenuActions('project')).toEqual([
      { id: 'new-file', label: 'New File', icon: 'file-plus', separatorBefore: false },
      { id: 'new-folder', label: 'New Folder', icon: 'folder-plus', separatorBefore: false },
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
