import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { operationArgs, type OperationHandle } from './checkpoints'

// Failures and cancelling work the same as for checkpoints.
export {
  asCheckpointFailure as asHistoryFailure,
  cancelCheckpointOperation as cancelHistoryOperation,
  type CheckpointProgress as HistoryProgress,
  type OperationHandle,
} from './checkpoints'

export interface HistorySettings {
  /** Bytes. */
  maxFile: number
}

export interface HistoryVersion {
  id: string
  savedMs: number
  reason: 'task' | 'manual' | 'undo'
  /** May be empty. */
  name: string
}

export type ExcludedReason =
  | 'tooLarge'
  | 'ignored'
  | 'unreadable'
  | 'onlineOnly'
  | 'keptChanging'
  | 'specialFile'
  | 'usesGit'
  | 'ownData'

export interface NotIncludedItem {
  path: string
  reason: ExcludedReason
  isFolder: boolean
  size: number | null
}

export interface NotIncludedList {
  total: number
  /** In the order of `items`. */
  counts: { reason: ExcludedReason; count: number }[]
  /** Sorted by reason. Cut off if there are many. */
  items: NotIncludedItem[]
}

export interface HistoryOverview {
  isOn: boolean
  /** Then no versions are saved, even if it is on. */
  usesGit: boolean
  hasIgnoreFile: boolean
  /** Newest first. */
  versions: HistoryVersion[]
  usedBytes: number
  /** For the latest version. */
  notIncluded: NotIncludedList | null
  /** Why the versions cannot be read. */
  problem: string | null
}

export interface SaveResult {
  version: HistoryVersion
  isNew: boolean
  notIncluded: NotIncludedList
}

export function loadHistorySettings(): Promise<HistorySettings> {
  return invoke('history_settings')
}

export function saveHistorySettings(settings: HistorySettings): Promise<HistorySettings> {
  return invoke('history_save_settings', { settings })
}

export function historyOverview(root: string): Promise<HistoryOverview> {
  return invoke('history_overview', { root })
}

/** Turning it on adds a `.gitignore` to a project without one. */
export function setHistoryOn(root: string, on: boolean): Promise<void> {
  return invoke('history_set_on', { root, on })
}

/** What would not be included if the history was turned on. */
export function previewHistory(root: string, handle: OperationHandle): Promise<NotIncludedList> {
  return invoke('history_preview', { root, ...operationArgs(handle) })
}

export function saveVersion(
  root: string,
  name: string,
  handle: OperationHandle,
): Promise<SaveResult> {
  return invoke('history_save', { root, name, ...operationArgs(handle) })
}

/** Delete versions from before `sinceMs`, or with `null` all but the latest one. */
export function removeOldVersions(
  root: string,
  sinceMs: number | null,
): Promise<{ versions: number; bytes: number }> {
  return invoke('history_remove', { root, sinceMs })
}

export function deleteHistory(root: string): Promise<void> {
  return invoke('history_delete', { root })
}

/** Another window changed something; `null` means it concerns every project. */
export function listenHistoryChanged(
  handler: (root: string | null) => void,
): Promise<UnlistenFn> {
  return listen<string | null>('farledge://history-changed', (event) => handler(event.payload))
}
