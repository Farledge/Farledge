import { describe, expect, it } from 'vitest'
import { alignLines } from './alignLines'

/** Applies the hunks to `a`; anything not covered must really be unchanged. */
function patched(a: string[], b: string[]): string[] {
  const result: string[] = []
  let position = 0
  for (const hunk of alignLines(a, b)) {
    result.push(...a.slice(position, hunk.fromA), ...b.slice(hunk.fromB, hunk.toB))
    position = hunk.toA
  }
  return [...result, ...a.slice(position)]
}

describe('alignLines', () => {
  it('finds insertions, deletions and replacements', () => {
    expect(alignLines([...'abc'], [...'abc'])).toEqual([])
    expect(alignLines([...'abc'], [...'aXbc'])).toEqual([{ fromA: 1, toA: 1, fromB: 1, toB: 2 }])
    expect(alignLines([...'abcd'], [...'aYd'])).toEqual([{ fromA: 1, toA: 3, fromB: 1, toB: 2 }])
    expect(alignLines([], ['a'])).toEqual([{ fromA: 0, toA: 0, fromB: 0, toB: 1 }])
  })

  it('keeps unique lines apart from repeated ones', () => {
    const before = ['', 'one', '', 'two', '']
    const after = ['', 'zero', '', 'one', '', 'two', '']
    expect(alignLines(before, after)).toHaveLength(1)
  })

  it('always describes a valid way from one to the other', () => {
    let seed = 7
    const random = (limit: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return Math.floor((seed / 2147483648) * limit)
    }
    for (let round = 0; round < 500; round += 1) {
      const variety = 2 + random(20)
      const make = () => Array.from({ length: random(25) }, () => String(random(variety)))
      const a = make()
      const b = random(2) ? make() : a.flatMap((line) => (random(5) ? [line] : [line, 'new']))
      expect(patched(a, b)).toEqual(b)
    }
  })

  it('stays fast for large inputs', () => {
    const a = Array.from({ length: 50_000 }, (_, index) => `line ${index}`)
    const b = a.filter((_, index) => index % 100 !== 0)
    const started = performance.now()
    expect(alignLines(a, b)).toHaveLength(500)
    alignLines(new Array(20_000).fill('x'), new Array(20_000).fill('y'))
    expect(performance.now() - started).toBeLessThan(2000)
  })
})
