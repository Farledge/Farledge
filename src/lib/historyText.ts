import type {
  DataFolder,
  DataFolderCandidate,
  ExcludedReason,
  HistoryBlockedReason,
  HistoryStep,
  HistoryVersion,
  NotIncludedList,
  PlanTarget,
} from '../core/ipc/history'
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

export function blockedReason(
  reason: HistoryBlockedReason,
  maxFile: number | undefined,
): string {
  switch (reason) {
    case 'replaced':
      return 'A file is where a folder was, or the other way round'
    case 'unsupported':
      return 'Links can’t be recreated on this system'
    case 'unreadable':
      return 'The file can’t be read'
    default:
      return `Not in the history. ${excludedReason(reason, maxFile)}`
  }
}

/** What the user agrees to before files are put back. */
export function restoreQuestion(
  target: PlanTarget,
  steps: readonly HistoryStep[],
  hasTrash: boolean,
): string {
  const added = steps.filter((step) => step.change === 'added')
  const others = steps.filter((step) => step.change !== 'added')
  const how = target.type === 'undo' ? 'the way they were before' : 'the way they were then'
  const howOne = target.type === 'undo' ? 'the way it was before' : 'the way it was then'
  const lines: string[] = []
  if (others.length === 1) lines.push(`Put “${others[0].path}” back ${howOne}?`)
  else if (others.length > 1) lines.push(`Put ${countOf(others.length, 'file')} back ${how}?`)
  if (added.length > 0) {
    const what = added.length === 1 ? `“${added[0].path}”` : countOf(added.length, 'added file')
    if (!hasTrash) {
      const verb = added.length === 1 ? 'stays' : 'stay'
      lines.push(`${what} ${verb} in the folder, because Farledge can’t use the trash here yet.`)
    } else {
      lines.push(others.length === 0 ? `Move ${what} to the Trash?` : `${what} will move to the Trash.`)
    }
  }
  if (lines.length === 0) lines.push('Nothing needs to change. Mark this as done?')
  const later = steps.filter((step) => step.changedLater && (hasTrash || step.change !== 'added'))
  if (later.length === 1) {
    lines.push(`“${later[0].path}” changed again after that. Those changes are undone too.`)
  } else if (later.length > 1) {
    lines.push(
      `${countOf(later.length, 'file')} changed again after that. Those changes are undone too.`,
    )
  }
  lines.push('The current state is saved as a version first, so you can go back.')
  return lines.join('\n\n')
}

/** What the user agrees to before the data folder changes, and how it changes. */
export function dataFolderQuestion(
  current: DataFolder,
  to: DataFolderCandidate,
): { how: 'move' | 'leave'; message: string; okLabel: string } {
  const lines: string[] = []
  const how = to.hasData || current.isMissing ? 'leave' : 'move'
  if (how === 'move') {
    lines.push(
      `Move Farledge’s data to “${to.path}”?`,
      'The histories of all projects are copied and checked first. Then they are deleted from the current folder.',
    )
  } else {
    lines.push(
      to.hasData
        ? `“${to.path}” already has histories from Farledge. Use them?`
        : `Start with empty histories in “${to.path}”?`,
      `The histories in “${current.path}” stay there and are not shown until you choose that folder again. They are not merged.`,
    )
  }
  if (to.warning === 'network') {
    lines.push(
      'This may be a network drive. If two computers use it at the same time, the histories can be damaged.',
    )
  } else if (to.warning === 'synced') {
    lines.push(
      'This folder seems to be synced with other computers. If two of them use it at the same time, the histories can be damaged.',
    )
  }
  const okLabel = how === 'move' ? 'Move' : to.hasData ? 'Use Them' : 'Start Empty'
  return { how, message: lines.join('\n\n'), okLabel }
}
