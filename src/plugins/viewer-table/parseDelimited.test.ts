import { describe, expect, it } from 'vitest'
import { parseDelimited } from './parseDelimited'

describe('parseDelimited', () => {
  it('returns no rows for empty input', () => {
    expect(parseDelimited('', ',')).toEqual([])
    expect(parseDelimited('\uFEFF', ',')).toEqual([])
  })

  it('parses simple comma rows and ignores a trailing newline', () => {
    expect(parseDelimited('a,b\n1,2\n', ',')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
    expect(parseDelimited('a,b\n1,2', ',')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
  })

  it('parses tab delimiters', () => {
    expect(parseDelimited('name\tage\nAda\t36\n', '\t')).toEqual([
      ['name', 'age'],
      ['Ada', '36'],
    ])
  })

  it('handles CRLF and CR line endings', () => {
    expect(parseDelimited('a,b\r\n1,2\r\n', ',')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
    expect(parseDelimited('a,b\r1,2\r', ',')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
  })

  it('supports quoted fields with delimiters, newlines, quotes and tabs', () => {
    const csv = 'id,note\n1,"hello, world"\n2,"line one\nline two"\n3,"she said ""hi"""\n4,"a\tb"\n'
    expect(parseDelimited(csv, ',')).toEqual([
      ['id', 'note'],
      ['1', 'hello, world'],
      ['2', 'line one\nline two'],
      ['3', 'she said "hi"'],
      ['4', 'a\tb'],
    ])
  })

  it('supports quoted empty fields and keeps trailing empty cells', () => {
    expect(parseDelimited('a,b,c\n"",2,\n', ',')).toEqual([
      ['a', 'b', 'c'],
      ['', '2', ''],
    ])
    expect(parseDelimited('a,b,\n', ',')).toEqual([['a', 'b', '']])
    expect(parseDelimited('"",""\n', ',')).toEqual([['', '']])
    expect(parseDelimited('","\n', ',')).toEqual([[',']])
  })

  it('normalizes uneven rows to the widest row', () => {
    expect(parseDelimited('a,b,c\n1\n2,3\n', ',')).toEqual([
      ['a', 'b', 'c'],
      ['1', '', ''],
      ['2', '3', ''],
    ])
  })

  it('strips a leading UTF-8 BOM and keeps literal quotes in unquoted fields', () => {
    expect(parseDelimited('\uFEFFname,val\n5" pipe,ok\n', ',')).toEqual([
      ['name', 'val'],
      ['5" pipe', 'ok'],
    ])
  })

  it('skips blank lines between records and recovers from an unterminated quote', () => {
    expect(parseDelimited('a\n\nb\n', ',')).toEqual([['a'], ['b']])
    expect(parseDelimited('a,"unterminated\nstill inside', ',')).toEqual([
      ['a', 'unterminated\nstill inside'],
    ])
  })
})
