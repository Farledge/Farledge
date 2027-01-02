import { alignLines } from '../../lib/alignLines'

export type ColumnState = 'same' | 'added' | 'removed'
export type RowState = 'same' | 'edited' | 'added' | 'removed'

export interface ComparedColumn {
  state: ColumnState
  before: string
  after: string
}

export interface ComparedCell {
  before: string
  after: string
  /** The row exists on both sides, and this cell is different. */
  isEdited: boolean
}

export interface ComparedRow {
  state: RowState
  /** 1-based, not counting the header; of the old table for removed rows. */
  number: number
  cells: ComparedCell[]
}

export interface ComparedTable {
  columns: ComparedColumn[]
  rows: ComparedRow[]
}

/** Column positions on each side; `-1` where it does not exist. */
type ColumnPair = [before: number, after: number]

/** Rows that share less than this are shown as removed and added instead. */
const MIN_SIMILARITY = 0.3
const MAX_COMBINATIONS = 40_000

/** Every index on either side once: pairs are kept, the rest stands alone. */
function pairColumns(before: string[], after: string[]): ColumnPair[] {
  const pairs: ColumnPair[] = []
  let a = 0
  let b = 0
  const keepUntil = (end: number) => {
    while (a < end) pairs.push([a++, b++])
  }
  for (const hunk of alignLines(before, after)) {
    keepUntil(hunk.fromA)
    // As many as before: renamed rather than replaced.
    if (hunk.toA - hunk.fromA === hunk.toB - hunk.fromB) {
      keepUntil(hunk.toA)
      continue
    }
    while (a < hunk.toA) pairs.push([a++, -1])
    while (b < hunk.toB) pairs.push([-1, b++])
  }
  keepUntil(before.length)
  return pairs
}

/** Share of equal cells among those filled in on either side. */
function similarity(before: string[], after: string[], shared: ColumnPair[]): number {
  let filled = 0
  let equal = 0
  for (const [a, b] of shared) {
    if (!before[a] && !after[b]) continue
    filled += 1
    if (before[a] === after[b]) equal += 1
  }
  return filled === 0 ? 0 : equal / filled
}

/** Which old row became which new one, in order, within a changed stretch. */
function pairRows(
  before: string[][],
  after: string[][],
  shared: ColumnPair[],
): [number, number][] {
  const score = (i: number, j: number) => {
    const value = similarity(before[i], after[j], shared)
    return value >= MIN_SIMILARITY ? value : 0
  }
  const pairs: [number, number][] = []
  if (before.length * after.length > MAX_COMBINATIONS) {
    for (let i = 0; i < Math.min(before.length, after.length); i += 1) {
      if (score(i, i) > 0) pairs.push([i, i])
    }
    return pairs
  }
  const best = before.map(() => new Float64Array(after.length + 1))
  best.push(new Float64Array(after.length + 1))
  const scores = before.map((_, i) => after.map((_, j) => score(i, j)))
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      const paired = scores[i][j] > 0 ? scores[i][j] + best[i + 1][j + 1] : 0
      best[i][j] = Math.max(paired, best[i + 1][j], best[i][j + 1])
    }
  }
  let i = 0
  let j = 0
  while (i < before.length && j < after.length) {
    if (scores[i][j] > 0 && best[i][j] === scores[i][j] + best[i + 1][j + 1]) {
      pairs.push([i, j])
      i += 1
      j += 1
    } else if (best[i][j] === best[i + 1][j]) i += 1
    else j += 1
  }
  return pairs
}

/** The first row of each table is taken as its column names. */
export function compareTables(before: string[][], after: string[][]): ComparedTable {
  const pairs = pairColumns(before[0] ?? [], after[0] ?? [])
  const shared = pairs.filter(([a, b]) => a >= 0 && b >= 0)
  const columns = pairs.map(([a, b]): ComparedColumn => ({
    state: a < 0 ? 'added' : b < 0 ? 'removed' : 'same',
    before: before[0]?.[a] ?? '',
    after: after[0]?.[b] ?? '',
  }))

  const rowsA = before.slice(1)
  const rowsB = after.slice(1)
  const rows: ComparedRow[] = []
  const push = (a: number, b: number) => {
    const rowA = rowsA[a]
    const rowB = rowsB[b]
    const cells = pairs.map(([columnA, columnB]): ComparedCell => {
      const old = rowA?.[columnA] ?? ''
      const now = rowB?.[columnB] ?? ''
      const isShared = columnA >= 0 && columnB >= 0
      return { before: old, after: now, isEdited: !!rowA && !!rowB && isShared && old !== now }
    })
    rows.push({
      state: !rowA
        ? 'added'
        : !rowB
          ? 'removed'
          : cells.some((cell) => cell.isEdited)
            ? 'edited'
            : 'same',
      number: (rowB ? b : a) + 1,
      cells,
    })
  }

  // Without the columns that exist on one side only, or every row would differ.
  const keyOf = (row: string[], side: 0 | 1) =>
    JSON.stringify(shared.map((pair) => row[pair[side]] ?? ''))
  const hunks = alignLines(
    rowsA.map((row) => keyOf(row, 0)),
    rowsB.map((row) => keyOf(row, 1)),
  )
  let a = 0
  let b = 0
  for (const hunk of hunks) {
    while (a < hunk.fromA) push(a++, b++)
    const matches = pairRows(
      rowsA.slice(hunk.fromA, hunk.toA),
      rowsB.slice(hunk.fromB, hunk.toB),
      shared,
    )
    for (const [i, j] of matches) {
      while (a < hunk.fromA + i) push(a++, -1)
      while (b < hunk.fromB + j) push(-1, b++)
      push(a++, b++)
    }
    while (a < hunk.toA) push(a++, -1)
    while (b < hunk.toB) push(-1, b++)
  }
  while (a < rowsA.length) push(a++, b++)
  return { columns, rows }
}
