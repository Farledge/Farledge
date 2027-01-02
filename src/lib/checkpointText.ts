import type {
  BlockedReason,
  ChangeStep,
  CheckpointProgress,
  RestoreResult,
  SkipReason,
} from '../core/ipc/checkpoints'
import { formatBytes } from './format'

export const BLOCKED_REASONS: Record<BlockedReason, string> = {
  tooLarge: 'Larger than the size limit',
  projectLimit: 'The space for this project was full',
  noSpace: 'The disk was almost full',
  unreadable: 'It could not be read',
  wasUnreadable: 'It could not be read at the time',
  onlineOnly: 'Stored online only, not on this computer',
  keptChanging: 'It kept changing while being saved',
  specialFile: 'Not a regular file',
  replaced: 'Something of a different kind is in its place',
  unsupported: 'Links cannot be recreated on this system',
}

export const SKIP_REASONS: Record<SkipReason, string> = {
  versionControl: 'Git data',
  dependencies: 'Installed packages',
  cache: 'Cache',
  checkpoints: 'Farledge’s own data',
  userChoice: 'Skipped in settings',
}

export function countOf(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`
}

/** True when `path` is `folder` or inside it. Both relative, with `/`. */
function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`)
}

/** The steps that run when the ones at `chosen` are restored: folders include their contents. */
export function stepsIncluded(steps: readonly ChangeStep[], chosen: number[] | null): ChangeStep[] {
  if (!chosen) return [...steps]
  const folders = chosen.map((index) => steps[index]?.path).filter((path) => path !== undefined)
  return steps.filter((step) => folders.some((folder) => isInside(step.path, folder)))
}

export interface ChangeRow extends ChangeStep {
  key: string
  /** Position in the original list. */
  index: number
}

/** A deleted folder is only worth a row when nothing inside it has one. */
export function changeRows(steps: readonly ChangeStep[]): ChangeRow[] {
  const withContents = new Set<string>()
  for (const step of steps) {
    let end = step.path.lastIndexOf('/')
    while (end > 0) {
      const folder = step.path.slice(0, end)
      if (withContents.has(folder)) break
      withContents.add(folder)
      end = folder.lastIndexOf('/')
    }
  }
  return steps
    .map((step, index) => ({ ...step, index, key: String(index) }))
    .filter(
      (row) => !(row.isDirectory && row.change === 'deleted' && withContents.has(row.path)),
    )
}

function listed(paths: readonly string[], limit = 6): string {
  const shown = paths.slice(0, limit).map((path) => `• ${path}`)
  if (paths.length > limit) shown.push(`…and ${(paths.length - limit).toLocaleString()} more`)
  return shown.join('\n')
}

/** What the user agrees to before a restore. */
export function restoreQuestion(steps: readonly ChangeStep[], hasTrash: boolean): string {
  const rows = changeRows(steps)
  const added = rows.filter((row) => row.change === 'added')
  const others = rows.length - added.length
  const lines: string[] = []
  if (others === 1) {
    const only = rows.find((row) => row.change !== 'added')
    lines.push(`Put “${only?.path}” back the way it was in this checkpoint?`)
  } else if (others > 1) {
    lines.push(`Put ${others.toLocaleString()} items back the way they were in this checkpoint?`)
  }
  if (added.length > 0) {
    const what = added.length === 1 ? `“${added[0].path}”` : countOf(added.length, 'added item')
    if (!hasTrash) {
      const verb = added.length === 1 ? 'stays' : 'stay'
      lines.push(`${what} ${verb} in the folder, because Farledge cannot use the trash here yet.`)
    } else if (others === 0) {
      lines.push(`Move ${what} to the Trash?`)
    } else {
      lines.push(`${what}, not in this checkpoint, will move to the Trash.`)
    }
  }
  if (lines.length === 0) lines.push('Nothing needs to change. Mark this restore as done?')
  lines.push('The current state is saved first, so you can undo this.')
  return lines.join('\n\n')
}

export function overwriteQuestion(paths: readonly string[]): string {
  const these = paths.length === 1 ? 'this file' : `these ${paths.length.toLocaleString()} files`
  return `Farledge cannot save the current version of ${these} first:\n\n${listed(paths)}\n\nIf you continue, the current version is lost for good.`
}

export function restoreSummary(result: RestoreResult): string {
  return result.done === 0 ? 'Nothing was restored' : `Restored ${countOf(result.done, 'item')}`
}

const PHASES: Record<CheckpointProgress['phase'], string> = {
  scanning: 'Looking through the folder',
  saving: 'Saving files',
  comparing: 'Comparing',
  restoring: 'Restoring',
  copying: 'Copying',
}

export function progressText(progress: CheckpointProgress | null): string {
  if (!progress) return 'Starting'
  const { phase, items, totalItems, bytes, totalBytes } = progress
  const phaseText = PHASES[phase]
  if (totalItems === null) {
    return items > 0 ? `${phaseText} · ${items.toLocaleString()} found` : phaseText
  }
  const count = `${items.toLocaleString()} of ${totalItems.toLocaleString()}`
  const size = totalBytes > 0 ? ` · ${formatBytes(bytes)} of ${formatBytes(totalBytes)}` : ''
  return `${phaseText} · ${count}${size}`
}

/** From 0 to 1, or `null` while the total is unknown. */
export function progressFraction(progress: CheckpointProgress | null): number | null {
  if (!progress || progress.totalItems === null) return null
  // One large file matters more than many small ones.
  if (progress.totalBytes > 0) return Math.min(1, progress.bytes / progress.totalBytes)
  return progress.totalItems > 0 ? Math.min(1, progress.items / progress.totalItems) : 1
}
