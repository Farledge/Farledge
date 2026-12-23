import { describe, expect, it } from 'vitest'
import { formatDuration } from './mediaFormat'

describe('formatDuration', () => {
  it('returns an em dash for null, non-finite and negative values', () => {
    expect(formatDuration(null)).toBe('—')
    expect(formatDuration(Number.NaN)).toBe('—')
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe('—')
    expect(formatDuration(Number.NEGATIVE_INFINITY)).toBe('—')
    expect(formatDuration(-1)).toBe('—')
    expect(formatDuration(-0.5)).toBe('—')
  })

  it('formats seconds as m:ss', () => {
    expect(formatDuration(0)).toBe('0:00')
    expect(formatDuration(5)).toBe('0:05')
    expect(formatDuration(59)).toBe('0:59')
    expect(formatDuration(60)).toBe('1:00')
    expect(formatDuration(65)).toBe('1:05')
    expect(formatDuration(3599)).toBe('59:59')
  })

  it('formats hours as h:mm:ss', () => {
    expect(formatDuration(3600)).toBe('1:00:00')
    expect(formatDuration(3661)).toBe('1:01:01')
    expect(formatDuration(7322)).toBe('2:02:02')
    expect(formatDuration(36000)).toBe('10:00:00')
  })

  it('rounds fractional seconds', () => {
    expect(formatDuration(1.4)).toBe('0:01')
    expect(formatDuration(1.6)).toBe('0:02')
    expect(formatDuration(59.6)).toBe('1:00')
  })
})
