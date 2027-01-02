import { describe, expect, it } from 'vitest'
import type { Comparison, FileVersion } from '../../core/ipc/checkpoints'
import { markChanges } from './markChanges'
import { compareTables } from './tableChanges'
import {
  compareViews,
  describeVersion,
  isOpenable,
  onlyLineEndingsDiffer,
  versionLabel,
} from './versions'

const text = (content: string): FileVersion => ({ type: 'text', size: content.length, content })
const compared = (before: FileVersion, after: FileVersion): Comparison => ({
  before,
  after,
  isSame: false,
})

describe('compareTables', () => {
  const states = (before: string[][], after: string[][]) =>
    compareTables(before, after).rows.map((row) => `${row.state} ${row.number}`)
  const header = ['name', 'price', 'note']

  it('marks single cells of edited rows', () => {
    const table = compareTables(
      [header, ['tea', '3', 'hot'], ['ice', '1', '']],
      [header, ['tea', '4', 'hot'], ['ice', '1', '']],
    )
    expect(table.rows.map((row) => row.state)).toEqual(['edited', 'same'])
    expect(table.rows[0].cells.map((cell) => cell.isEdited)).toEqual([false, true, false])
    expect(table.rows[0].cells[1]).toMatchObject({ before: '3', after: '4' })
  })

  it('tells an edit next to a removed row apart', () => {
    expect(
      states(
        [header, ['gone', '9', 'x'], ['tea', '3', 'hot']],
        [header, ['tea', '4', 'hot'], ['new', '7', 'y']],
      ),
    ).toEqual(['removed 1', 'edited 1', 'added 2'])
  })

  it('does not call every row edited when a column was added or removed', () => {
    const table = compareTables(
      [['name', 'price'], ['tea', '3'], ['ice', '1']],
      [['name', 'size', 'price'], ['tea', 'L', '3'], ['ice', 'S', '1']],
    )
    expect(table.columns.map((column) => column.state)).toEqual(['same', 'added', 'same'])
    expect(table.rows.map((row) => row.state)).toEqual(['same', 'same'])
    expect(table.rows[0].cells.map((cell) => cell.after)).toEqual(['tea', 'L', '3'])
  })

  it('recognizes a renamed column', () => {
    const table = compareTables([['name', 'price'], ['tea', '3']], [['name', 'cost'], ['tea', '3']])
    expect(table.columns[1]).toEqual({ state: 'same', before: 'price', after: 'cost' })
    expect(table.rows[0].state).toBe('same')
  })

  it('handles tables that are empty on one side', () => {
    expect(states([], [header, ['tea', '3', '']])).toEqual(['added 1'])
    expect(states([header, ['tea', '3', '']], [])).toEqual(['removed 1'])
    expect(states([], [])).toEqual([])
  })
})

describe('markChanges', () => {
  const element = (tagName: string, start: number, end: number, children: unknown[] = []) => ({
    type: 'element',
    tagName,
    properties: {} as Record<string, unknown>,
    children,
    position: { start: { line: start }, end: { line: end } },
  })

  it('marks blocks and single list items, and wraps code', () => {
    const paragraph = element('p', 1, 2)
    const nested = element('li', 5, 5)
    const outer = element('li', 4, 5, [element('ul', 5, 5, [nested])])
    const first = element('li', 3, 3)
    const list = element('ul', 3, 5, [first, outer])
    const code = element('pre', 7, 9)
    const tree = { type: 'root', children: [paragraph, list, code] as unknown[] }
    markChanges([
      { from: 5, to: 6, index: 0 },
      { from: 8, to: 9, index: 1 },
    ])()(tree)
    expect(nested.properties).toMatchObject({ dataChange: 0, className: ['compare-changed'] })
    for (const untouched of [paragraph, list, first, outer]) {
      expect(untouched.properties).toEqual({})
    }
    expect(tree.children[2]).toMatchObject({
      tagName: 'div',
      properties: { dataChange: 1 },
      children: [code],
    })
  })

  it('does not mark anything where lines were only removed', () => {
    const paragraph = element('p', 1, 1)
    markChanges([{ from: 1, to: 1, index: 0 }])()({ type: 'root', children: [paragraph] })
    expect(paragraph.properties).toEqual({})
  })
})

describe('compareViews', () => {
  it('offers the best view for the format first', () => {
    const both = compared(text('a'), text('b'))
    expect(compareViews(both, 'md')).toEqual(['reading', 'text'])
    expect(compareViews(both, 'CSV')).toEqual(['table', 'text'])
    expect(compareViews(both, 'svg')).toEqual(['image', 'text'])
    expect(compareViews(both, null)).toEqual(['text'])
    expect(compareViews(compared({ type: 'missing' }, text('b')), 'md')).toContain('reading')
    expect(compareViews(compared(text('a'), text('b'.repeat(600_000))), 'md')).toEqual(['text'])
  })

  it('offers nothing when a side cannot be shown', () => {
    const unsaved: FileVersion = { type: 'notSaved', reason: 'tooLarge' }
    expect(compareViews(compared(unsaved, text('b')), 'md')).toEqual([])
    expect(compareViews(compared({ type: 'binary', size: 1 }, text('b')), 'txt')).toEqual([])
    expect(describeVersion(unsaved, 'before')).toContain('size limit')
  })

  it('knows what another app can open', () => {
    expect(isOpenable({ type: 'binary', size: 1 })).toBe(true)
    expect(isOpenable({ type: 'tooLarge', size: 1 })).toBe(true)
    expect(isOpenable({ type: 'missing' })).toBe(false)
    expect(isOpenable({ type: 'notSaved', reason: 'tooLarge' })).toBe(false)
    expect(versionLabel(new Date(2027, 0, 31, 9, 5).getTime())).toBe('2027-01-31 09.05')
  })

  it('notices when only line endings differ', () => {
    expect(onlyLineEndingsDiffer(compared(text('a\r\nb'), text('a\nb')))).toBe(true)
    expect(onlyLineEndingsDiffer(compared(text('a\r\nb'), text('a\nc')))).toBe(false)
  })
})
