import { describe, expect, it } from 'vitest'
import { computeDropZone, computeTabInsertIndex, dropZoneToSplit } from './tabDrag'

describe('tabDrag helpers', () => {
  const rect = { left: 100, top: 200, width: 400, height: 300 }

  it('classifies drop zones for center and all four edges', () => {
    expect(computeDropZone(rect, 300, 350)).toBe('center')
    expect(computeDropZone(rect, 110, 350)).toBe('left')
    expect(computeDropZone(rect, 490, 350)).toBe('right')
    expect(computeDropZone(rect, 300, 210)).toBe('top')
    expect(computeDropZone(rect, 300, 490)).toBe('bottom')
  })

  it('picks the closest edge near corners', () => {
    expect(computeDropZone(rect, 104, 230)).toBe('left')
    expect(computeDropZone(rect, 140, 204)).toBe('top')
  })

  it('handles degenerate rectangles safely', () => {
    expect(computeDropZone({ left: 0, top: 0, width: 0, height: 0 }, 0, 0)).toBe('center')
  })

  it('maps drop zones to split directions and sides', () => {
    expect(dropZoneToSplit('center')).toBeNull()
    expect(dropZoneToSplit('left')).toEqual({ splitDirection: 'horizontal', splitSide: 'first' })
    expect(dropZoneToSplit('right')).toEqual({ splitDirection: 'horizontal', splitSide: 'second' })
    expect(dropZoneToSplit('top')).toEqual({ splitDirection: 'vertical', splitSide: 'first' })
    expect(dropZoneToSplit('bottom')).toEqual({ splitDirection: 'vertical', splitSide: 'second' })
  })

  it('computes tab insertion indices from midpoint crossings', () => {
    const rects = [
      { left: 0, width: 100 },
      { left: 100, width: 100 },
      { left: 200, width: 100 },
    ]
    expect(computeTabInsertIndex(rects, 10)).toBe(0)
    expect(computeTabInsertIndex(rects, 60)).toBe(1)
    expect(computeTabInsertIndex(rects, 149)).toBe(1)
    expect(computeTabInsertIndex(rects, 151)).toBe(2)
    expect(computeTabInsertIndex(rects, 290)).toBe(3)
    expect(computeTabInsertIndex([], 50)).toBe(0)
  })
})
