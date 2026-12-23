import { describe, expect, it } from 'vitest'
import {
  buildColumnLabels,
  computeColumnCount,
  filterRows,
  parseNumericCell,
  sortRows,
} from './tableUtils'

describe('parseNumericCell', () => {
  it('parses finite numeric cells', () => {
    expect(parseNumericCell('42')).toBe(42)
    expect(parseNumericCell(' -3.5 ')).toBe(-3.5)
    expect(parseNumericCell('0')).toBe(0)
    expect(parseNumericCell('1e3')).toBe(1000)
    expect(parseNumericCell('+5')).toBe(5)
  })

  it('rejects empty, non-numeric and non-finite cells', () => {
    expect(parseNumericCell('')).toBeNull()
    expect(parseNumericCell('   ')).toBeNull()
    expect(parseNumericCell('abc')).toBeNull()
    expect(parseNumericCell('12abc')).toBeNull()
    expect(parseNumericCell('1,000')).toBeNull()
    expect(parseNumericCell('Infinity')).toBeNull()
    expect(parseNumericCell('NaN')).toBeNull()
  })
})

describe('computeColumnCount', () => {
  it('returns zero for empty input and the widest row otherwise', () => {
    expect(computeColumnCount([])).toBe(0)
    expect(computeColumnCount([[], []])).toBe(0)
    expect(computeColumnCount([['a'], ['a', 'b', 'c'], ['x', 'y']])).toBe(3)
  })
})

describe('buildColumnLabels', () => {
  it('uses the first row as headers when headerRow is on', () => {
    const rows = [
      ['Name', 'Age', ''],
      ['Ada', '36', 'x'],
    ]
    expect(buildColumnLabels(rows, true)).toEqual(['Name', 'Age', 'Column 3'])
    expect(buildColumnLabels(rows, true, 3)).toEqual(['Name', 'Age', 'Column 3'])
  })

  it('generates default column labels when headerRow is off', () => {
    const rows = [
      ['Name', 'Age'],
      ['Ada', '36'],
    ]
    expect(buildColumnLabels(rows, false)).toEqual(['Column 1', 'Column 2'])
    expect(buildColumnLabels(rows, false, 4)).toEqual([
      'Column 1',
      'Column 2',
      'Column 3',
      'Column 4',
    ])
  })

  it('handles empty input and headers shorter than the table', () => {
    expect(buildColumnLabels([], true)).toEqual([])
    expect(buildColumnLabels([], false)).toEqual([])
    expect(buildColumnLabels([['A'], ['B', 'C']], true)).toEqual(['A', 'Column 2'])
  })
})

describe('filterRows', () => {
  const rows = [
    ['Ada', 'London', 'Engineer'],
    ['Grace', 'New York', 'Admiral'],
    ['Linus', 'Helsinki', 'Kernel'],
  ]

  it('filters case-insensitively across all columns', () => {
    expect(filterRows(rows, 'ada')).toEqual([rows[0]])
    expect(filterRows(rows, 'ENGINEER')).toEqual([rows[0]])
    expect(filterRows(rows, '  york ')).toEqual([rows[1]])
    expect(filterRows(rows, 'helsinki')).toEqual([rows[2]])
  })

  it('returns the original rows for an empty query or no matches', () => {
    expect(filterRows(rows, '')).toBe(rows)
    expect(filterRows(rows, '   ')).toBe(rows)
    expect(filterRows(rows, 'missing')).toEqual([])
  })

  it('does not match empty cells against a non-empty query', () => {
    expect(filterRows([['', 'ok'], ['', '']], 'ok')).toEqual([['', 'ok']])
    expect(filterRows([['', ''], ['a', '']], 'a')).toEqual([['a', '']])
  })
})

describe('sortRows', () => {
  it('returns the input untouched without a sort', () => {
    const rows = [
      ['b', '2'],
      ['a', '10'],
    ]
    expect(sortRows(rows, null)).toBe(rows)
  })

  it('sorts numeric columns numerically in both directions', () => {
    const rows = [
      ['a', '10'],
      ['b', '2'],
      ['c', '1'],
      ['d', '20'],
    ]
    expect(sortRows(rows, { col: 1, dir: 'asc' }).map((row) => row[0])).toEqual([
      'c',
      'b',
      'a',
      'd',
    ])
    expect(sortRows(rows, { col: 1, dir: 'desc' }).map((row) => row[0])).toEqual([
      'd',
      'a',
      'b',
      'c',
    ])
  })

  it('sorts non-numeric columns lexicographically', () => {
    const rows = [
      ['cherry', '1'],
      ['apple', '2'],
      ['banana', '3'],
    ]
    expect(sortRows(rows, { col: 0, dir: 'asc' }).map((row) => row[0])).toEqual([
      'apple',
      'banana',
      'cherry',
    ])
    expect(sortRows(rows, { col: 0, dir: 'desc' }).map((row) => row[0])).toEqual([
      'cherry',
      'banana',
      'apple',
    ])
  })

  it('handles empty and missing cells without dropping rows', () => {
    const rows = [
      ['only'],
      ['b', '2'],
      ['a', '1'],
      ['c'],
    ]
    const sorted = sortRows(rows, { col: 1, dir: 'asc' })
    expect(sorted.map((row) => row[1] ?? '')).toEqual(['', '', '1', '2'])
    expect(sorted).toHaveLength(rows.length)
    expect(sorted).toContainEqual(['only'])
    expect(sorted).toContainEqual(['c'])
  })

  it('falls back to locale comparison when values are mixed or non-numeric', () => {
    const rows = [
      ['a', '10'],
      ['b', 'apple'],
      ['c', '2'],
    ]
    expect(sortRows(rows, { col: 1, dir: 'asc' }).map((row) => row[0])).toEqual([
      'c',
      'a',
      'b',
    ])
  })

  it('does not mutate the input array', () => {
    const rows = [
      ['b', '2'],
      ['a', '1'],
    ]
    const snapshot = rows.map((row) => [...row])
    const sorted = sortRows(rows, { col: 1, dir: 'asc' })
    expect(sorted).not.toBe(rows)
    expect(rows).toEqual(snapshot)
  })
})
