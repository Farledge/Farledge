import { describe, expect, it } from 'vitest'
import { detectLineEnding, withLineEnding } from './lineEndings'

describe('detectLineEnding', () => {
  it('detects LF line endings', () => {
    expect(detectLineEnding('one\ntwo\nthree')).toBe('\n')
    expect(detectLineEnding('one\ntwo')).toBe('\n')
  })

  it('detects CRLF line endings', () => {
    expect(detectLineEnding('one\r\ntwo\r\nthree')).toBe('\r\n')
  })

  it('detects lone CR line endings', () => {
    expect(detectLineEnding('one\rtwo\rthree')).toBe('\r')
  })

  it('returns the majority ending for mixed line endings', () => {
    expect(detectLineEnding('one\r\ntwo\nthree\r\nfour\r\n')).toBe('\r\n')
    expect(detectLineEnding('one\r\ntwo\nthree\nfour\n')).toBe('\n')
  })

  it('breaks ties by first seen ending', () => {
    expect(detectLineEnding('one\r\ntwo\n')).toBe('\r\n')
    expect(detectLineEnding('one\ntwo\r\n')).toBe('\n')
  })

  it('returns null for single-line or empty strings without newlines', () => {
    expect(detectLineEnding('single line')).toBeNull()
    expect(detectLineEnding('')).toBeNull()
  })
})

describe('withLineEnding', () => {
  it('keeps LF text unchanged when targeting LF', () => {
    const text = 'one\ntwo\n'
    expect(withLineEnding(text, '\n')).toBe(text)
  })

  it('converts LF to CRLF and CR', () => {
    expect(withLineEnding('one\ntwo\nthree', '\r\n')).toBe('one\r\ntwo\r\nthree')
    expect(withLineEnding('one\ntwo\nthree', '\r')).toBe('one\rtwo\rthree')
  })

  it('converts CRLF to LF and CR', () => {
    expect(withLineEnding('one\r\ntwo\r\nthree', '\n')).toBe('one\ntwo\nthree')
    expect(withLineEnding('one\r\ntwo\r\nthree', '\r')).toBe('one\rtwo\rthree')
  })

  it('converts CR to LF and CRLF', () => {
    expect(withLineEnding('one\rtwo\rthree', '\n')).toBe('one\ntwo\nthree')
    expect(withLineEnding('one\rtwo\rthree', '\r\n')).toBe('one\r\ntwo\r\nthree')
  })

  it('handles strings without newlines', () => {
    expect(withLineEnding('single line', '\r\n')).toBe('single line')
    expect(withLineEnding('single line', '\n')).toBe('single line')
  })
})
