/** Lines `fromA..toA` were replaced by lines `fromB..toB`. Ends are exclusive. */
export interface Hunk {
  fromA: number
  toA: number
  fromB: number
  toB: number
}

/** Above this many combinations, a stretch without landmarks counts as replaced. */
const MAX_COMBINATIONS = 1_000_000

type Pair = [a: number, b: number]

/** Longest run of pairs that increases on both sides. `pairs` is sorted by `a`. */
function longestIncreasing(pairs: Pair[]): Pair[] {
  const ends: number[] = []
  const previous: number[] = []
  pairs.forEach(([, b], index) => {
    let low = 0
    let high = ends.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (pairs[ends[middle]][1] < b) low = middle + 1
      else high = middle
    }
    previous[index] = low > 0 ? ends[low - 1] : -1
    ends[low] = index
  })
  const result: Pair[] = []
  for (let index = ends.at(-1) ?? -1; index >= 0; index = previous[index]) {
    result.push(pairs[index])
  }
  return result.reverse()
}

/** Pairs of lines that occur exactly once on each side of the given stretch. */
function landmarks(a: readonly string[], b: readonly string[], range: Hunk): Pair[] {
  const seen = new Map<string, { a: number; b: number; isUnique: boolean }>()
  for (let index = range.fromA; index < range.toA; index += 1) {
    const entry = seen.get(a[index])
    if (entry) entry.isUnique = false
    else seen.set(a[index], { a: index, b: -1, isUnique: true })
  }
  for (let index = range.fromB; index < range.toB; index += 1) {
    const entry = seen.get(b[index])
    if (!entry) continue
    if (entry.b >= 0) entry.isUnique = false
    entry.b = index
  }
  const pairs: Pair[] = []
  for (const entry of seen.values()) {
    if (entry.isUnique && entry.b >= 0) pairs.push([entry.a, entry.b])
  }
  return longestIncreasing(pairs)
}

function longestCommon(a: readonly string[], b: readonly string[], range: Hunk): Pair[] {
  const rows = range.toA - range.fromA
  const columns = range.toB - range.fromB
  const width = columns + 1
  const lengths = new Uint32Array((rows + 1) * width)
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = columns - 1; j >= 0; j -= 1) {
      lengths[i * width + j] =
        a[range.fromA + i] === b[range.fromB + j]
          ? lengths[(i + 1) * width + j + 1] + 1
          : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1])
    }
  }
  const pairs: Pair[] = []
  let i = 0
  let j = 0
  while (i < rows && j < columns) {
    if (a[range.fromA + i] === b[range.fromB + j]) {
      pairs.push([range.fromA + i, range.fromB + j])
      i += 1
      j += 1
    } else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) i += 1
    else j += 1
  }
  return pairs
}

/**
 * Finds which lines stayed the same, and returns everything between them.
 * Lines that occur once on both sides are matched first, which keeps large
 * inputs fast and avoids lining up unrelated blank lines.
 */
export function alignLines(a: readonly string[], b: readonly string[]): Hunk[] {
  const hunks: Hunk[] = []
  const pending: Hunk[] = [{ fromA: 0, toA: a.length, fromB: 0, toB: b.length }]
  while (pending.length > 0) {
    let { fromA, toA, fromB, toB } = pending.pop()!
    while (fromA < toA && fromB < toB && a[fromA] === b[fromB]) {
      fromA += 1
      fromB += 1
    }
    while (fromA < toA && fromB < toB && a[toA - 1] === b[toB - 1]) {
      toA -= 1
      toB -= 1
    }
    const range = { fromA, toA, fromB, toB }
    if (fromA === toA && fromB === toB) continue
    let pairs: Pair[] = []
    if (fromA < toA && fromB < toB) {
      pairs = landmarks(a, b, range)
      if (pairs.length === 0 && (toA - fromA) * (toB - fromB) <= MAX_COMBINATIONS) {
        pairs = longestCommon(a, b, range)
      }
    }
    if (pairs.length === 0) {
      hunks.push(range)
      continue
    }
    let previous: Pair = [fromA - 1, fromB - 1]
    for (const next of [...pairs, [toA, toB] as Pair]) {
      pending.push({
        fromA: previous[0] + 1,
        toA: next[0],
        fromB: previous[1] + 1,
        toB: next[1],
      })
      previous = next
    }
  }
  return hunks.sort((x, y) => x.fromA - y.fromA || x.fromB - y.fromB)
}
