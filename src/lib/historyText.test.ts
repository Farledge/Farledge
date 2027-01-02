import { describe, expect, it } from 'vitest'
import type { HistoryVersion } from '../core/ipc/history'
import { countOld, excludedReason, keptSince, notIncludedText } from './historyText'

const DAY = 24 * 60 * 60 * 1000
const NOW = 1000 * DAY

function versions(...daysAgo: number[]): HistoryVersion[] {
  return daysAgo.map((days) => ({
    id: String(days),
    savedMs: NOW - days * DAY,
    reason: 'manual',
    name: '',
  }))
}

describe('old versions', () => {
  it('counts the ones that go, and never the latest', () => {
    const list = versions(1, 40, 100, 400)
    expect(countOld(list, keptSince('30', NOW))).toBe(3)
    expect(countOld(list, keptSince('90', NOW))).toBe(2)
    expect(countOld(list, keptSince('365', NOW))).toBe(1)
    expect(countOld(list, keptSince('allButLatest', NOW))).toBe(3)
    expect(countOld(versions(400, 500), keptSince('30', NOW))).toBe(1)
    expect(countOld([], null)).toBe(0)
  })

  it('keeps everything after the oldest kept version, as the backend does', () => {
    // The clock was wrong for the second one.
    expect(countOld(versions(1, 400, 10, 50), keptSince('30', NOW))).toBe(1)
  })
})

it('always says whether files are left out', () => {
  expect(notIncludedText({ total: 0, counts: [], items: [] })).toBe('All files are included.')
  expect(notIncludedText({ total: 1, counts: [], items: [] })).toBe(
    'Not all files are included. 1 item can’t be restored.',
  )
  expect(excludedReason('tooLarge', 50 * 1024 ** 2)).toBe('Over 50 MB')
})
