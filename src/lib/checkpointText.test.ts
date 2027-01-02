import { describe, expect, it } from 'vitest'
import type { ChangeStep } from '../core/ipc/checkpoints'
import {
  changeRows,
  overwriteQuestion,
  progressFraction,
  progressText,
  restoreQuestion,
  stepsIncluded,
} from './checkpointText'

function step(path: string, change: ChangeStep['change'], isDirectory = false): ChangeStep {
  return { path, change, isDirectory }
}

const steps = [
  step('docs', 'deleted', true),
  step('docs/a', 'deleted'),
  step('docs-old', 'deleted', true),
  step('b', 'edited'),
  step('new', 'added', true),
]

describe('changeRows', () => {
  it('hides deleted folders whose contents are listed, keeping original positions', () => {
    expect(changeRows(steps).map((row) => [row.path, row.index])).toEqual([
      ['docs/a', 1],
      ['docs-old', 2],
      ['b', 3],
      ['new', 4],
    ])
  })
})

describe('stepsIncluded', () => {
  it('includes the contents of a chosen folder but not similar names', () => {
    expect(stepsIncluded(steps, [0]).map((item) => item.path)).toEqual(['docs', 'docs/a'])
    expect(stepsIncluded(steps, null)).toHaveLength(5)
    expect(stepsIncluded(steps, [99])).toEqual([])
  })
})

describe('restoreQuestion', () => {
  it('says what happens to added items', () => {
    const withTrash = restoreQuestion(steps, true)
    expect(withTrash).toContain('Put 3 items back')
    expect(withTrash).toContain('“new”, not in this checkpoint, will move to the Trash')
    expect(restoreQuestion(steps, false)).toContain('“new” stays in the folder')
    expect(restoreQuestion([steps[4]], true)).toContain('Move “new” to the Trash?')
  })

  it('names a single item and mentions that it can be undone', () => {
    const text = restoreQuestion([step('b', 'edited')], true)
    expect(text).toContain('“b”')
    expect(text).toContain('undo')
  })
})

describe('overwriteQuestion', () => {
  it('lists a few files and counts the rest', () => {
    const text = overwriteQuestion(Array.from({ length: 9 }, (_, index) => `f${index}`))
    expect(text).toContain('• f5')
    expect(text).not.toContain('• f6')
    expect(text).toContain('and 3 more')
  })
})

describe('progress', () => {
  it('has no fraction until the total is known, then prefers bytes', () => {
    const base = { items: 9, bytes: 10, totalBytes: 100 } as const
    expect(progressFraction(null)).toBeNull()
    expect(progressFraction({ ...base, phase: 'scanning', totalItems: null })).toBeNull()
    expect(progressFraction({ ...base, phase: 'saving', totalItems: 10 })).toBe(0.1)
    expect(progressFraction({ ...base, phase: 'comparing', totalItems: 10, totalBytes: 0 })).toBe(
      0.9,
    )
    expect(progressText({ ...base, phase: 'saving', totalItems: 10 })).toContain('9 of 10')
  })
})
