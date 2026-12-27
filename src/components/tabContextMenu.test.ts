import { describe, expect, it } from 'vitest'
import { buildTabContextMenuActions } from './tabContextMenu'

describe('buildTabContextMenuActions', () => {
  it('enables all close actions for a middle file tab on macOS', () => {
    const actions = buildTabContextMenuActions({
      tabIndex: 1,
      tabCount: 3,
      isFile: true,
      isMac: true,
      isActive: true,
    })

    expect(actions.map((action) => action.id)).toEqual([
      'close',
      'close-others',
      'close-left',
      'close-right',
      'close-all',
      'split-right',
      'split-down',
      'copy-path',
      'copy-relative-path',
      'copy-reference',
      'reveal',
      'open-external',
      'reload',
    ])

    expect(actions.find((action) => action.id === 'close')).toMatchObject({
      label: 'Close',
      shortcut: 'Mod+W',
    })
    expect(actions.find((action) => action.id === 'close-others')?.disabled).toBe(false)
    expect(actions.find((action) => action.id === 'close-left')?.disabled).toBe(false)
    expect(actions.find((action) => action.id === 'close-right')?.disabled).toBe(false)
    expect(actions.find((action) => action.id === 'close-all')?.disabled).toBe(false)
    expect(actions.find((action) => action.id === 'reveal')?.label).toBe('Reveal in Finder')
    expect(actions.find((action) => action.id === 'reload')?.label).toBe('Reload from Disk')
  })

  it('disables left/right/others appropriately for a single tab and uses non-macOS labels', () => {
    const actions = buildTabContextMenuActions({
      tabIndex: 0,
      tabCount: 1,
      isFile: true,
      isMac: false,
      isActive: false,
    })

    expect(actions.find((action) => action.id === 'close')?.shortcut).toBeUndefined()
    expect(actions.find((action) => action.id === 'split-right')?.shortcut).toBeUndefined()
    expect(actions.find((action) => action.id === 'copy-reference')?.shortcut).toBeUndefined()
    expect(actions.find((action) => action.id === 'close-others')?.disabled).toBe(true)
    expect(actions.find((action) => action.id === 'close-left')?.disabled).toBe(true)
    expect(actions.find((action) => action.id === 'close-right')?.disabled).toBe(true)
    expect(actions.find((action) => action.id === 'close-all')?.disabled).toBe(false)
    expect(actions.find((action) => action.id === 'reveal')?.label).toBe('Reveal in Folder')
  })

  it('disables close-left on first tab and close-right on last tab', () => {
    const first = buildTabContextMenuActions({ tabIndex: 0, tabCount: 3, isFile: true })
    expect(first.find((action) => action.id === 'close-left')?.disabled).toBe(true)
    expect(first.find((action) => action.id === 'close-right')?.disabled).toBe(false)

    const last = buildTabContextMenuActions({ tabIndex: 2, tabCount: 3, isFile: true })
    expect(last.find((action) => action.id === 'close-left')?.disabled).toBe(false)
    expect(last.find((action) => action.id === 'close-right')?.disabled).toBe(true)
  })

  it('omits file-only actions for non-file tabs', () => {
    const actions = buildTabContextMenuActions({
      tabIndex: 1,
      tabCount: 2,
      isFile: false,
      isMac: true,
    })

    expect(actions.some((action) => action.id === 'reveal')).toBe(false)
    expect(actions.some((action) => action.id === 'open-external')).toBe(false)
    expect(actions.some((action) => action.id === 'reload')).toBe(false)
    expect(actions.some((action) => action.id === 'copy-reference')).toBe(true)
    expect(actions.some((action) => action.id === 'close-all')).toBe(true)
  })

  it('marks group dividers and disables close-all when tabCount is 0', () => {
    const actions = buildTabContextMenuActions({ tabIndex: 0, tabCount: 0, isFile: true })
    expect(actions.find((action) => action.id === 'close-all')?.disabled).toBe(true)
    expect(
      actions.filter((action) => action.separatorBefore).map((action) => action.id),
    ).toEqual(['split-right', 'copy-path', 'reveal', 'reload'])
  })
})
