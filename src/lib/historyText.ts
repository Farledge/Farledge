import type { ExcludedReason, HistoryVersion, NotIncludedList } from '../core/ipc/history'
import { countOf } from './checkpointText'
import { formatBytes } from './format'

const DAY = 24 * 60 * 60 * 1000

/** Which old versions to delete. */
export type OldVersions = '30' | '90' | '365' | 'allButLatest'

export const OLD_VERSIONS: readonly { value: OldVersions; label: string }[] = [
  { value: '30', label: 'older than 30 days' },
  { value: '90', label: 'older than 90 days' },
  { value: '365', label: 'older than 1 year' },
  { value: 'allButLatest', label: 'all except the latest' },
]

/** Versions from then on are kept. `null` means only the latest one is. */
export function keptSince(choice: OldVersions, now: number): number | null {
  return choice === 'allButLatest' ? null : now - Number(choice) * DAY
}

/** How many versions go. `versions` are newest first, and the latest one stays. */
export function countOld(versions: readonly HistoryVersion[], since: number | null): number {
  if (versions.length === 0) return 0
  // The same rule as in the backend, also if the clock was changed in between.
  let kept = versions.length
  while (kept > 1 && (since === null || versions[kept - 1].savedMs < since)) kept -= 1
  return versions.length - kept
}

export function excludedReason(reason: ExcludedReason, maxFile: number | undefined): string {
  switch (reason) {
    case 'tooLarge':
      return maxFile ? `Over ${formatBytes(maxFile)}` : 'Too large'
    case 'ignored':
      return 'Listed in .gitignore'
    case 'unreadable':
      return 'Can’t be read'
    case 'onlineOnly':
      return 'Online only, not on this computer'
    case 'keptChanging':
      return 'Kept changing while being saved'
    case 'specialFile':
      return 'Not a regular file'
    case 'usesGit':
      return 'Uses Git by itself'
    case 'ownData':
      return 'Farledge’s own data'
  }
}

export function notIncludedText(list: NotIncludedList): string {
  return list.total === 0
    ? 'All files are included.'
    : `Not all files are included. ${countOf(list.total, 'item')} can’t be restored.`
}

const REASONS: Record<HistoryVersion['reason'], string> = {
  task: 'Agent task',
  manual: 'Saved by you',
  undo: 'Before an undo',
}

export function versionReason(version: HistoryVersion): string {
  return REASONS[version.reason]
}
