import { describe, expect, it } from 'vitest'
import { isPathWithin } from '../../lib/path'
import {
  buildContextMenuActions,
  clampMenuPosition,
  filterOutNestedPaths,
  toRelativeProjectPath,
} from './treeContextMenu'

describe('buildContextMenuActions', () => {
  it('offers full single-file actions with macOS labels', () => {
    expect(buildContextMenuActions('file', { isMac: true })).toEqual([
      {
        id: 'open-external',
        label: 'Open with Default App',
        icon: 'external-link',
        separatorBefore: false,
      },
      { id: 'reveal', label: 'Reveal in Finder', icon: 'folder-open', separatorBefore: false },
      { id: 'copy', label: 'Copy', icon: 'copy', separatorBefore: true },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'paste',
        separatorBefore: false,
        disabled: true,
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
        label: 'Move to Trash',
        icon: 'trash',
        separatorBefore: false,
        danger: true,
      },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ])
  })

  it('uses non-macOS labels and enabled Paste for a single file', () => {
    const actions = buildContextMenuActions('file', { canPaste: true, isMac: false })
    expect(actions.find((action) => action.id === 'reveal')?.label).toBe('Reveal in Folder')
    expect(actions.find((action) => action.id === 'paste')?.disabled).toBe(false)
    expect(actions.find((action) => action.id === 'trash')).toMatchObject({
      label: 'Delete',
      danger: true,
    })
  })

  it('formats multi-file actions for macOS', () => {
    expect(buildContextMenuActions('file', { canPaste: true, copyCount: 3, isMac: true })).toEqual([
      { id: 'copy', label: 'Copy 3 Items', icon: 'copy', separatorBefore: false },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'paste',
        separatorBefore: false,
        disabled: false,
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
        label: 'Move 3 Items to Trash',
        icon: 'trash',
        separatorBefore: true,
        danger: true,
      },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ])
  })

  it('formats multi-file delete labels for non-macOS', () => {
    const actions = buildContextMenuActions('file', { copyCount: 2, isMac: false })
    expect(actions.find((action) => action.id === 'copy')?.label).toBe('Copy 2 Items')
    expect(actions.find((action) => action.id === 'copy-path')?.label).toBe('Copy Paths')
    expect(actions.find((action) => action.id === 'trash')).toMatchObject({
      label: 'Delete 2 Items',
      danger: true,
    })
  })

  it('offers full single-folder actions with macOS labels', () => {
    expect(buildContextMenuActions('dir', { canPaste: true, isMac: true })).toEqual([
      { id: 'new-file', label: 'New File', icon: 'file-plus', separatorBefore: false },
      { id: 'new-folder', label: 'New Folder', icon: 'folder-plus', separatorBefore: false },
      { id: 'reveal', label: 'Reveal in Finder', icon: 'folder-open', separatorBefore: true },
      { id: 'copy', label: 'Copy', icon: 'copy', separatorBefore: true },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'paste',
        separatorBefore: false,
        disabled: false,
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
        label: 'Move to Trash',
        icon: 'trash',
        separatorBefore: false,
        danger: true,
      },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ])
  })

  it('uses non-macOS labels and disabled Paste for a single folder', () => {
    const actions = buildContextMenuActions('dir', { isMac: false })
    expect(actions.find((action) => action.id === 'reveal')?.label).toBe('Reveal in Folder')
    expect(actions.find((action) => action.id === 'paste')?.disabled).toBe(true)
    expect(actions.find((action) => action.id === 'trash')).toMatchObject({
      label: 'Delete',
      danger: true,
    })
  })

  it('formats multi-folder actions for macOS', () => {
    expect(buildContextMenuActions('dir', { canPaste: true, copyCount: 2, isMac: true })).toEqual([
      { id: 'new-file', label: 'New File', icon: 'file-plus', separatorBefore: false },
      { id: 'new-folder', label: 'New Folder', icon: 'folder-plus', separatorBefore: false },
      { id: 'copy', label: 'Copy 2 Items', icon: 'copy', separatorBefore: true },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'paste',
        separatorBefore: false,
        disabled: false,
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
        label: 'Move 2 Items to Trash',
        icon: 'trash',
        separatorBefore: true,
        danger: true,
      },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ])
  })

  it('formats multi-folder delete labels for non-macOS', () => {
    const actions = buildContextMenuActions('dir', { copyCount: 4, isMac: false })
    expect(actions.find((action) => action.id === 'copy')?.label).toBe('Copy 4 Items')
    expect(actions.find((action) => action.id === 'trash')).toMatchObject({
      label: 'Delete 4 Items',
      danger: true,
    })
  })

  it('offers project root actions with macOS labels', () => {
    expect(buildContextMenuActions('project', { isMac: true })).toEqual([
      { id: 'new-file', label: 'New File', icon: 'file-plus', separatorBefore: false },
      { id: 'new-folder', label: 'New Folder', icon: 'folder-plus', separatorBefore: false },
      { id: 'reveal', label: 'Reveal in Finder', icon: 'folder-open', separatorBefore: true },
      {
        id: 'paste',
        label: 'Paste',
        icon: 'paste',
        separatorBefore: true,
        disabled: true,
      },
      { id: 'copy-path', label: 'Copy Path', icon: 'link', separatorBefore: true },
      { id: 'reload', label: 'Reload', icon: 'refresh', separatorBefore: true },
    ])
  })

  it('offers project root actions with non-macOS labels and enabled Paste', () => {
    const actions = buildContextMenuActions('project', { canPaste: true, isMac: false })
    expect(actions.find((action) => action.id === 'reveal')?.label).toBe('Reveal in Folder')
    expect(actions.find((action) => action.id === 'paste')?.disabled).toBe(false)
    expect(actions.some((action) => action.id === 'trash')).toBe(false)
  })
})

describe('filterOutNestedPaths', () => {
  it('deduplicates and drops nested descendants while preserving parent order', () => {
    expect(
      filterOutNestedPaths(
        ['/p/src/a.ts', '/p/docs', '/p/src', '/p/src/a.ts', '/p/srcx'],
        isPathWithin,
      ),
    ).toEqual(['/p/docs', '/p/src', '/p/srcx'])
  })

  it('returns an empty list for empty input', () => {
    expect(filterOutNestedPaths([], isPathWithin)).toEqual([])
  })
})

describe('toRelativeProjectPath', () => {
  it('returns forward-slash relative paths inside the project', () => {
    expect(toRelativeProjectPath('/project', '/project/src/a.ts')).toBe('src/a.ts')
    expect(toRelativeProjectPath('/project/', '/project/src/a.ts')).toBe('src/a.ts')
    expect(toRelativeProjectPath('/project', '/project')).toBe('')
    expect(toRelativeProjectPath('C:\\project', 'C:\\project\\src\\a.ts')).toBe('src/a.ts')
    expect(toRelativeProjectPath('/', '/foo')).toBe('foo')
  })

  it('returns the original path when outside the project', () => {
    expect(toRelativeProjectPath('/project', '/other/file.ts')).toBe('/other/file.ts')
    expect(toRelativeProjectPath('/project', '/project-other/file.ts')).toBe(
      '/project-other/file.ts',
    )
    expect(toRelativeProjectPath('', '/anything')).toBe('/anything')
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
