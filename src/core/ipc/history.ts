import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import {
  operationArgs,
  type ChangeStep,
  type Comparison,
  type OperationHandle,
  type RestoreResult,
} from './checkpoints'

// Failures and cancelling work the same as for checkpoints.
export {
  asCheckpointFailure as asHistoryFailure,
  cancelCheckpointOperation as cancelHistoryOperation,
  type CheckpointProgress as HistoryProgress,
  type OperationHandle,
  type RestoreResult,
} from './checkpoints'

export interface HistorySettings {
  /** Bytes. */
  maxFile: number
}

/** Where the histories are. */
export interface DataFolder {
  path: string
  isDefault: boolean
  /** Its drive may not be connected. */
  isMissing: boolean
  /** A folder used before, which could not be deleted yet. */
  leftover: string | null
}

export interface DataFolderCandidate {
  /** May be a new folder inside the chosen one. */
  path: string
  /** It has histories already. They are never merged. */
  hasData: boolean
  warning: 'network' | 'synced' | null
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
  /** Farledge stopped while putting files back. */
  restoreInterrupted: boolean
  hasTrash: boolean
}

export interface HistoryStep extends ChangeStep {
  /** Changed again after the version that is undone. */
  changedLater: boolean
}

export type HistoryBlockedReason = ExcludedReason | 'replaced' | 'unsupported'

export interface HistoryBlocked {
  path: string
  reason: HistoryBlockedReason
}

/** What a version changed, compared with the one before. */
export interface VersionChanges {
  /** `null` for the oldest version, which has nothing to compare with. */
  previous: string | null
  steps: HistoryStep[]
  /** Changed too, but not in the history. */
  blocked: HistoryBlocked[]
  fileCount: number
}

/** What would be put back. */
export interface HistoryPlan {
  /** Refers to this exact list when carrying it out. */
  token: number
  /** Where the files are taken from. */
  version: string
  isRecovery: boolean
  steps: HistoryStep[]
  blocked: HistoryBlocked[]
}

export type PlanTarget =
  /** Everything as it was in a version. */
  | { type: 'return'; id: string }
  /** Without what a version changed. */
  | { type: 'undo'; id: string }
  | { type: 'recovery'; choice: 'finish' | 'undo' }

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

export function loadDataFolder(): Promise<DataFolder> {
  return invoke('history_data_folder')
}

/** `null` is the default folder. */
export function checkDataFolder(path: string | null): Promise<DataFolderCandidate> {
  return invoke('history_check_folder', { path })
}

/** `leave` keeps the current data where it is, and uses what is in the new folder. */
export function changeDataFolder(
  path: string | null,
  how: 'move' | 'leave',
  handle: OperationHandle,
): Promise<void> {
  return invoke('history_change_folder', { path, how, ...operationArgs(handle) })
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

export function versionChanges(root: string, id: string): Promise<VersionChanges> {
  return invoke('history_version', { root, id })
}

export function planRestore(
  root: string,
  target: PlanTarget,
  handle: OperationHandle,
): Promise<HistoryPlan> {
  return invoke('history_plan', { root, target, ...operationArgs(handle) })
}

/** `steps` are positions in the list with this token; `null` means all of it. */
export function restoreFiles(
  root: string,
  token: number,
  steps: number[] | null,
  handle: OperationHandle,
): Promise<RestoreResult> {
  return invoke('history_restore', { root, token, steps, ...operationArgs(handle) })
}

export function dismissHistoryRestore(root: string): Promise<void> {
  return invoke('history_dismiss_restore', { root })
}

/** A listed file in two versions. `after` is `null` for the current file. */
export function compareVersions(
  root: string,
  before: string,
  after: string | null,
  path: string,
): Promise<Comparison> {
  return invoke('history_compare', { root, before, after, path })
}

/** Open a file from a version with its default app, as a read-only copy. */
export function openHistoryVersion(
  root: string,
  id: string,
  path: string,
  label: string,
): Promise<void> {
  return invoke('history_open_version', { root, id, path, label })
}

/** Another window changed something; `null` means it concerns every project. */
export function listenHistoryChanged(
  handler: (root: string | null) => void,
): Promise<UnlistenFn> {
  return listen<string | null>('farledge://history-changed', (event) => handler(event.payload))
}
