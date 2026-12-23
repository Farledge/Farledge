export interface TableSort {
  col: number
  dir: 'asc' | 'desc'
}

export function parseNumericCell(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const numeric = Number(trimmed)
  return Number.isFinite(numeric) ? numeric : null
}

export function computeColumnCount(rows: readonly string[][]): number {
  return rows.reduce((max, row) => Math.max(max, row.length), 0)
}

export function buildColumnLabels(
  rows: readonly string[][],
  headerRow: boolean,
  columnCount = computeColumnCount(rows),
): string[] {
  const header = rows[0]
  return Array.from({ length: columnCount }, (_, columnIndex) => {
    const label = headerRow ? (header?.[columnIndex] ?? '') : ''
    return label || `Column ${columnIndex + 1}`
  })
}

export function filterRows(rows: string[][], query: string): string[][] {
  const needle = query.trim().toLowerCase()
  if (!needle) return rows
  return rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(needle)))
}

export function sortRows(rows: string[][], sort: TableSort | null): string[][] {
  if (!sort) return rows
  const column = sort.col
  const direction = sort.dir === 'asc' ? 1 : -1
  return [...rows].sort((left, right) => {
    const a = left[column] ?? ''
    const b = right[column] ?? ''
    const aNumber = parseNumericCell(a)
    const bNumber = parseNumericCell(b)
    const comparison =
      aNumber !== null && bNumber !== null ? aNumber - bNumber : a.localeCompare(b)
    return comparison * direction
  })
}
