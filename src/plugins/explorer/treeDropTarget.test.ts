import { describe, expect, it } from 'vitest'
import {
  dragDropPositionToCssPoint,
  formatImportNotice,
  isSameDropTarget,
  physicalToCssPoint,
  resolveDropTargetFromElement,
} from './treeDropTarget'

function fakeDropElement(projectRoot: string, dir: string): Element {
  return {
    closest: () => ({
      dataset: { dropProject: projectRoot, dropDir: dir },
    }),
  } as unknown as Element
}

describe('physicalToCssPoint', () => {
  it('divides physical pixels by the device pixel ratio', () => {
    expect(physicalToCssPoint({ x: 200, y: 100 }, 2)).toEqual({ x: 100, y: 50 })
  })

  it('falls back to a ratio of 1 for invalid values', () => {
    expect(physicalToCssPoint({ x: 30, y: 40 }, 0)).toEqual({ x: 30, y: 40 })
    expect(physicalToCssPoint({ x: 30, y: 40 }, -2)).toEqual({ x: 30, y: 40 })
    expect(physicalToCssPoint({ x: 30, y: 40 }, Number.NaN)).toEqual({ x: 30, y: 40 })
    expect(physicalToCssPoint({ x: 30, y: 40 }, Number.POSITIVE_INFINITY)).toEqual({
      x: 30,
      y: 40,
    })
  })
})

describe('dragDropPositionToCssPoint', () => {
  it('leaves macOS logical coordinates unchanged even on Retina displays', () => {
    expect(dragDropPositionToCssPoint({ x: 200, y: 100 }, 2, true)).toEqual({
      x: 200,
      y: 100,
    })
  })

  it('divides non-macOS physical coordinates by the device pixel ratio', () => {
    expect(dragDropPositionToCssPoint({ x: 200, y: 100 }, 2, false)).toEqual({
      x: 100,
      y: 50,
    })
  })

  it('falls back safely for invalid ratios on non-macOS', () => {
    expect(dragDropPositionToCssPoint({ x: 30, y: 40 }, 0, false)).toEqual({ x: 30, y: 40 })
  })
})

describe('formatImportNotice', () => {
  it('names a single imported item', () => {
    expect(formatImportNotice('Pasted', [{ name: 'a.txt' }])).toBe('Pasted "a.txt"')
    expect(formatImportNotice('Imported', [{ name: 'folder' }])).toBe('Imported "folder"')
  })

  it('counts multiple items and zero items', () => {
    expect(formatImportNotice('Imported', [{ name: 'a' }, { name: 'b' }])).toBe(
      'Imported 2 items',
    )
    expect(formatImportNotice('Pasted', [])).toBe('Pasted 0 items')
  })
})

describe('resolveDropTargetFromElement', () => {
  it('prefers the closest explicit drop target', () => {
    const element = fakeDropElement('/project', '/project/src')
    expect(resolveDropTargetFromElement(element, null, '/other')).toEqual({
      projectRoot: '/project',
      dir: '/project/src',
    })
  })

  it('resolves the exact folder when elementFromPoint hits a child icon or label', () => {
    const folderRow = { dataset: { dropProject: '/project', dropDir: '/project/src/nested' } }
    const selectors: string[] = []
    const childIcon = {
      closest: (selector: string) => {
        selectors.push(selector)
        return folderRow
      },
    } as unknown as Element
    expect(resolveDropTargetFromElement(childIcon, null, '/project')).toEqual({
      projectRoot: '/project',
      dir: '/project/src/nested',
    })
    expect(selectors).toEqual(['[data-drop-dir][data-drop-project]'])
  })

  it('falls back to the active root inside the tree scroller', () => {
    const scroller = { contains: (node: unknown) => node === element } as unknown as HTMLElement
    const element = { closest: () => null } as unknown as Element
    expect(resolveDropTargetFromElement(element, scroller, '/project')).toEqual({
      projectRoot: '/project',
      dir: '/project',
    })
  })

  it('returns null outside the scroller or without an active root', () => {
    const element = { closest: () => null } as unknown as Element
    const scroller = { contains: () => false } as unknown as HTMLElement
    expect(resolveDropTargetFromElement(element, scroller, '/project')).toBeNull()
    expect(resolveDropTargetFromElement(element, scroller, null)).toBeNull()
    expect(resolveDropTargetFromElement(null, scroller, '/project')).toBeNull()
  })
})

describe('isSameDropTarget', () => {
  it('compares target identity by value', () => {
    expect(isSameDropTarget(null, null)).toBe(true)
    expect(isSameDropTarget({ projectRoot: '/a', dir: '/a' }, null)).toBe(false)
    expect(isSameDropTarget({ projectRoot: '/a', dir: '/a' }, { projectRoot: '/a', dir: '/a' })).toBe(
      true,
    )
    expect(isSameDropTarget({ projectRoot: '/a', dir: '/a' }, { projectRoot: '/a', dir: '/a/b' })).toBe(
      false,
    )
  })
})
