import { describe, expect, it } from 'vitest'
import {
  EMPTY_SELECTION,
  getOrderedSelectedPaths,
  hasSelectedPath,
  pruneSelectionUnder,
  selectRange,
  selectSingle,
  toggleSelection,
} from './treeSelection'

const within = (path: string, root: string) =>
  path === root || path.startsWith(`${root}/`)

describe('selection basics', () => {
  it('creates a single selection and checks membership by project', () => {
    const selection = selectSingle('/project', '/project/a.txt')
    expect(selection).toEqual({
      projectRoot: '/project',
      paths: ['/project/a.txt'],
      anchor: '/project/a.txt',
    })
    expect(hasSelectedPath(selection, '/project', '/project/a.txt')).toBe(true)
    expect(hasSelectedPath(selection, '/project', '/project/b.txt')).toBe(false)
    expect(hasSelectedPath(selection, '/other', '/project/a.txt')).toBe(false)
  })
})

describe('toggleSelection', () => {
  it('adds and removes paths while updating the anchor', () => {
    let selection = selectSingle('/project', '/project/a.txt')
    selection = toggleSelection(selection, '/project', '/project/b.txt')
    expect(selection).toEqual({
      projectRoot: '/project',
      paths: ['/project/a.txt', '/project/b.txt'],
      anchor: '/project/b.txt',
    })
    selection = toggleSelection(selection, '/project', '/project/a.txt')
    expect(selection).toEqual({
      projectRoot: '/project',
      paths: ['/project/b.txt'],
      anchor: '/project/a.txt',
    })
  })

  it('returns EMPTY_SELECTION when the last selected path is deselected', () => {
    const selection = selectSingle('/project', '/project/a.txt')
    expect(toggleSelection(selection, '/project', '/project/a.txt')).toEqual(EMPTY_SELECTION)
  })

  it('resets to a single selection when switching projects', () => {
    const selection = {
      projectRoot: '/project',
      paths: ['/project/a.txt', '/project/b.txt'],
      anchor: '/project/a.txt',
    }
    expect(toggleSelection(selection, '/other', '/other/c.txt')).toEqual(
      selectSingle('/other', '/other/c.txt'),
    )
  })
})

describe('selectRange', () => {
  const visible = ['/project/a', '/project/b', '/project/c', '/project/d']

  it('selects a forward range and preserves the anchor', () => {
    const selection = selectSingle('/project', '/project/a')
    expect(selectRange(selection, '/project', '/project/c', visible)).toEqual({
      projectRoot: '/project',
      paths: ['/project/a', '/project/b', '/project/c'],
      anchor: '/project/a',
    })
  })

  it('selects a backward range and preserves the anchor', () => {
    const selection = selectSingle('/project', '/project/c')
    expect(selectRange(selection, '/project', '/project/a', visible)).toEqual({
      projectRoot: '/project',
      paths: ['/project/a', '/project/b', '/project/c'],
      anchor: '/project/c',
    })
  })

  it('falls back to a single selection across projects or when anchor/target is missing', () => {
    expect(
      selectRange(
        { projectRoot: '/other', paths: ['/other/a'], anchor: '/other/a' },
        '/project',
        '/project/b',
        visible,
      ),
    ).toEqual(selectSingle('/project', '/project/b'))
    expect(selectRange(EMPTY_SELECTION, '/project', '/project/b', visible)).toEqual(
      selectSingle('/project', '/project/b'),
    )
    const withAnchor = selectSingle('/project', '/project/a')
    expect(selectRange(withAnchor, '/project', '/project/missing', visible)).toEqual(
      selectSingle('/project', '/project/missing'),
    )
  })
})

describe('pruneSelectionUnder', () => {
  it('removes the deleted path and its descendants', () => {
    const selection = {
      projectRoot: '/project',
      paths: ['/project/src/a.ts', '/project/src', '/project/docs/readme.md'],
      anchor: '/project/docs/readme.md',
    }
    expect(pruneSelectionUnder(selection, '/project', '/project/src', within)).toEqual({
      projectRoot: '/project',
      paths: ['/project/docs/readme.md'],
      anchor: '/project/docs/readme.md',
    })
  })

  it('resets the anchor when the anchor itself was removed', () => {
    const selection = {
      projectRoot: '/project',
      paths: ['/project/src/a.ts', '/project/docs/readme.md', '/project/notes.txt'],
      anchor: '/project/src/a.ts',
    }
    expect(pruneSelectionUnder(selection, '/project', '/project/src', within)).toEqual({
      projectRoot: '/project',
      paths: ['/project/docs/readme.md', '/project/notes.txt'],
      anchor: '/project/docs/readme.md',
    })
  })

  it('returns EMPTY_SELECTION when every selected path is removed and ignores other projects', () => {
    const selection = selectSingle('/project', '/project/src/a.ts')
    expect(pruneSelectionUnder(selection, '/project', '/project/src', within)).toEqual(
      EMPTY_SELECTION,
    )
    expect(pruneSelectionUnder(selection, '/other', '/other/src', within)).toBe(selection)
  })
})

describe('getOrderedSelectedPaths', () => {
  it('orders selected paths by visible order and appends off-screen selections', () => {
    const selection = {
      projectRoot: '/project',
      paths: [
        '/project/collapsed/child.ts',
        '/project/c',
        '/project/a',
      ],
      anchor: '/project/a',
    }
    expect(
      getOrderedSelectedPaths(selection, '/project', [
        '/project/a',
        '/project/b',
        '/project/c',
      ]),
    ).toEqual(['/project/a', '/project/c', '/project/collapsed/child.ts'])
  })

  it('returns an empty list for another project', () => {
    const selection = selectSingle('/project', '/project/a')
    expect(getOrderedSelectedPaths(selection, '/other', ['/project/a'])).toEqual([])
  })
})
