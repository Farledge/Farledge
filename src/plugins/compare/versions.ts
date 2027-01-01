import type { Comparison, FileVersion } from '../../core/ipc/checkpoints'
import { BLOCKED_REASONS } from '../../lib/checkpointText'
import { formatBytes } from '../../lib/format'

export type CompareView = 'reading' | 'table' | 'image' | 'text'

/** Rendering longer documents twice takes too long. */
const MAX_READING_LENGTH = 500_000
const MAX_TABLE_LENGTH = 2_000_000

/** Ways to show both versions, best one first. Empty if there is none. */
export function compareViews(
  { before, after }: Comparison,
  extension: string | null,
): CompareView[] {
  const sides = [before, after].filter((side) => side.type !== 'missing')
  if (sides.length === 0) return []
  if (sides.every((side) => side.type === 'image')) return ['image']
  if (!sides.every((side) => side.type === 'text')) return []
  const length = Math.max(...sides.map((side) => (side.type === 'text' ? side.content.length : 0)))
  const views: CompareView[] = []
  switch (extension?.toLowerCase()) {
    case 'md':
    case 'mdx':
    case 'markdown':
      if (length <= MAX_READING_LENGTH) views.push('reading')
      break
    case 'csv':
    case 'tsv':
      if (length <= MAX_TABLE_LENGTH) views.push('table')
      break
    case 'svg':
      views.push('image')
      break
  }
  return [...views, 'text']
}

/** Without carriage returns, so that line endings alone do not count as changes. */
export function textOf(version: FileVersion): string {
  return version.type === 'text' ? version.content.replace(/\r\n?/g, '\n') : ''
}

export function onlyLineEndingsDiffer({ before, after }: Comparison): boolean {
  return (
    before.type === 'text' &&
    after.type === 'text' &&
    before.content !== after.content &&
    textOf(before) === textOf(after)
  )
}

/** What to say where a version cannot be shown. */
export function describeVersion(version: FileVersion, side: 'before' | 'after'): string {
  switch (version.type) {
    case 'missing':
      return side === 'before' ? 'Did not exist yet' : 'Deleted'
    case 'notSaved':
      return `Not protected. ${BLOCKED_REASONS[version.reason]}.`
    case 'folder':
      return 'A folder'
    case 'link':
      return `A link to ${version.target}`
    case 'tooLarge':
      return `Too large to show here (${formatBytes(version.size)})`
    case 'binary':
      return `Cannot be shown here (${formatBytes(version.size)})`
    case 'text':
    case 'image':
      return formatBytes(version.size)
  }
}
