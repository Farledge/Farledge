import { describe, expect, it } from 'vitest'
import {
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  clampSplitRatio,
  collectPaneIds,
  containsPane,
  createSingleLayout,
  findAdjacentPane,
  removeLeaf,
  splitLeaf,
  updateSplitRatio,
  type LayoutNode,
} from './paneLayout'

describe('paneLayout', () => {
  it('creates and inspects a single-pane layout', () => {
    const layout = createSingleLayout('pane-1')
    expect(collectPaneIds(layout)).toEqual(['pane-1'])
    expect(containsPane(layout, 'pane-1')).toBe(true)
    expect(containsPane(layout, 'pane-2')).toBe(false)
    expect(findAdjacentPane(layout, 'pane-1')).toBeNull()
  })

  it('splits a leaf horizontally and vertically in order', () => {
    const single = createSingleLayout('pane-1')
    const h = splitLeaf(single, 'pane-1', 'pane-2', 'horizontal', 'split-1')
    expect(h).toEqual({
      type: 'split',
      id: 'split-1',
      direction: 'horizontal',
      ratio: 0.5,
      first: { type: 'leaf', paneId: 'pane-1' },
      second: { type: 'leaf', paneId: 'pane-2' },
    })

    const nested = splitLeaf(h, 'pane-2', 'pane-3', 'vertical', 'split-2', 'first', 0.4)
    expect(collectPaneIds(nested)).toEqual(['pane-1', 'pane-3', 'pane-2'])
    expect(containsPane(nested, 'pane-3')).toBe(true)
  })

  it('removes a leaf and promotes its sibling cleanly', () => {
    let layout: LayoutNode = createSingleLayout('pane-1')
    layout = splitLeaf(layout, 'pane-1', 'pane-2', 'horizontal', 'split-1')
    layout = splitLeaf(layout, 'pane-2', 'pane-3', 'vertical', 'split-2')

    const withoutMiddle = removeLeaf(layout, 'pane-2')
    expect(withoutMiddle).not.toBeNull()
    expect(collectPaneIds(withoutMiddle!)).toEqual(['pane-1', 'pane-3'])

    const onlyOne = removeLeaf(withoutMiddle!, 'pane-1')
    expect(onlyOne).toEqual({ type: 'leaf', paneId: 'pane-3' })
    expect(removeLeaf(onlyOne!, 'pane-3')).toBeNull()
  })

  it('clamps split ratios and leaves untouched nodes referentially equal', () => {
    expect(clampSplitRatio(0.01)).toBe(MIN_SPLIT_RATIO)
    expect(clampSplitRatio(0.99)).toBe(MAX_SPLIT_RATIO)
    expect(clampSplitRatio(Number.NaN)).toBe(0.5)

    const single = createSingleLayout('pane-1')
    const h = splitLeaf(single, 'pane-1', 'pane-2', 'horizontal', 'split-1')
    const resized = updateSplitRatio(h, 'split-1', 0.7)
    expect(resized.type === 'split' && resized.ratio).toBe(0.7)
    expect(updateSplitRatio(resized, 'split-1', 0.7)).toBe(resized)
    expect(updateSplitRatio(resized, 'missing', 0.3)).toBe(resized)
  })

  it('finds an adjacent pane before removing a target', () => {
    let layout: LayoutNode = createSingleLayout('pane-1')
    layout = splitLeaf(layout, 'pane-1', 'pane-2', 'horizontal', 'split-1')
    layout = splitLeaf(layout, 'pane-2', 'pane-3', 'vertical', 'split-2')

    expect(findAdjacentPane(layout, 'pane-1')).toBe('pane-2')
    expect(findAdjacentPane(layout, 'pane-2')).toBe('pane-1')
    expect(findAdjacentPane(layout, 'pane-3')).toBe('pane-2')
    expect(findAdjacentPane(layout, 'missing')).toBeNull()
  })
})
