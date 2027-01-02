import { Channel, invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type { ExcludedReason } from './history'

export interface CheckpointSettings {
  /** Off means no new checkpoints; existing ones stay usable. */
  enabled: boolean
  keepDays: number
  /** Bytes. */
  maxProject: number
  /** Bytes. */
  maxFile: number
}

export interface ProjectCheckpointSettings {
  enabled: boolean
  /** Folders left out, relative to the project. */
  skip: string[]
}

export interface CheckpointSummary {
  id: string
  createdMs: number
  origin: 'manual' | 'beforeRestore'
  protected: number
  notProtected: number
  skipped: number
}

export interface CheckpointOverview {
  project: ProjectCheckpointSettings
  /** Newest first. */
  checkpoints: CheckpointSummary[]
  unreadable: number
  usedBytes: number
  restoreInterrupted: boolean
  hasTrash: boolean
}

export type NotProtectedReason =
  | 'tooLarge'
  | 'projectLimit'
  | 'noSpace'
  | 'unreadable'
  | 'onlineOnly'
  | 'keptChanging'
  | 'specialFile'

export type SkipReason =
  | 'versionControl'
  | 'dependencies'
  | 'cache'
  | 'checkpoints'
  | 'userChoice'

export type BlockedReason =
  | NotProtectedReason
  | 'wasUnreadable'
  | 'replaced'
  | 'unsupported'

export interface ChangeStep {
  path: string
  change: 'added' | 'edited' | 'deleted' | 'permissions'
  isDirectory: boolean
}

export interface CheckpointChanges {
  /** Refers to this exact list when restoring. */
  token: number
  checkpoint: string
  /** Settles an interrupted restore, so it can only be carried out as a whole. */
  isRecovery: boolean
  steps: ChangeStep[]
  blocked: { path: string; reason: BlockedReason }[]
  notProtected: { path: string; reason: NotProtectedReason }[]
  skipped: { path: string; reason: SkipReason }[]
}

/** A file at one point in time. */
export type FileVersion =
  | { type: 'missing' }
  | { type: 'notSaved'; reason: NotProtectedReason }
  /** The same, for a version in the history. */
  | { type: 'notIncluded'; reason: ExcludedReason }
  | { type: 'folder' }
  | { type: 'link'; target: string }
  | { type: 'tooLarge'; size: number }
  | { type: 'binary'; size: number }
  | { type: 'text'; size: number; content: string }
  | { type: 'image'; size: number; mime: string; dataBase64: string }

export interface Comparison {
  before: FileVersion
  after: FileVersion
  /** Both are known to have the same contents. */
  isSame: boolean
}

export interface RestoreProblem {
  path: string
  message: string | null
}

export interface RestoreResult {
  /** The checkpoint made right before the restore. */
  undo: string
  done: number
  leftInPlace: RestoreProblem[]
  changed: RestoreProblem[]
  failed: RestoreProblem[]
}

export interface CheckpointProgress {
  phase: 'scanning' | 'saving' | 'comparing' | 'restoring' | 'copying'
  items: number
  totalItems: number | null
  bytes: number
  totalBytes: number
}

export type CheckpointFailureCode =
  | 'busy'
  | 'cancelled'
  | 'notFound'
  | 'restorePending'
  | 'changed'
  | 'cannotUndo'
  | 'noSpace'
  | 'damaged'
  | 'io'
  | 'disabled'
  | 'outside'
  | 'outdated'
  | 'dataFolderMissing'
  | 'unsuitable'

export interface CheckpointFailure {
  code: CheckpointFailureCode
  message: string
  paths: string[]
}

export function asCheckpointFailure(reason: unknown): CheckpointFailure {
  if (typeof reason === 'object' && reason !== null && 'code' in reason && 'message' in reason) {
    return reason as CheckpointFailure
  }
  return {
    code: 'io',
    message: reason instanceof Error ? reason.message : String(reason),
    paths: [],
  }
}

/** Something that can be followed and cancelled while it runs. */
export interface OperationHandle {
  id: string
  onProgress: (progress: CheckpointProgress) => void
}

export function operationArgs(handle: OperationHandle) {
  return {
    operation: handle.id,
    progress: new Channel<CheckpointProgress>(handle.onProgress),
  }
}

export function loadCheckpointSettings(): Promise<CheckpointSettings> {
  return invoke('checkpoint_settings')
}

export function saveCheckpointSettings(settings: CheckpointSettings): Promise<CheckpointSettings> {
  return invoke('checkpoint_save_settings', { settings })
}

export function checkpointOverview(root: string): Promise<CheckpointOverview> {
  return invoke('checkpoint_overview', { root })
}

export function setProjectCheckpointsEnabled(
  root: string,
  enabled: boolean,
): Promise<ProjectCheckpointSettings> {
  return invoke('checkpoint_set_enabled', { root, enabled })
}

/** `folder` is an absolute path. */
export function skipCheckpointFolder(
  root: string,
  folder: string,
): Promise<ProjectCheckpointSettings> {
  return invoke('checkpoint_skip_folder', { root, folder })
}

/** `folder` as listed in the project's settings. */
export function unskipCheckpointFolder(
  root: string,
  folder: string,
): Promise<ProjectCheckpointSettings> {
  return invoke('checkpoint_unskip_folder', { root, folder })
}

export function createCheckpoint(
  root: string,
  handle: OperationHandle,
): Promise<CheckpointSummary> {
  return invoke('checkpoint_create', { root, ...operationArgs(handle) })
}

export function cancelCheckpointOperation(operation: string): Promise<void> {
  return invoke('checkpoint_cancel', { operation })
}

export function checkpointChanges(
  root: string,
  id: string,
  handle: OperationHandle,
): Promise<CheckpointChanges> {
  return invoke('checkpoint_changes', { root, id, ...operationArgs(handle) })
}

export function checkpointRecovery(
  root: string,
  choice: 'finish' | 'undo',
  handle: OperationHandle,
): Promise<CheckpointChanges> {
  return invoke('checkpoint_recovery', { root, choice, ...operationArgs(handle) })
}

/** A listed file as it was in the checkpoint, and as it is now. */
export function compareWithCheckpoint(
  root: string,
  id: string,
  path: string,
): Promise<Comparison> {
  return invoke('checkpoint_compare', { root, id, path })
}

/** Open the saved version with its default app, as a read-only copy. */
export function openCheckpointVersion(
  root: string,
  id: string,
  path: string,
  label: string,
): Promise<void> {
  return invoke('checkpoint_open_version', { root, id, path, label })
}

/** `steps` are positions in the list with this token; `null` means all of it. */
export function restoreCheckpoint(
  root: string,
  token: number,
  steps: number[] | null,
  overwrite: boolean,
  handle: OperationHandle,
): Promise<RestoreResult> {
  return invoke('checkpoint_restore', { root, token, steps, overwrite, ...operationArgs(handle) })
}

export function dismissInterruptedRestore(root: string): Promise<void> {
  return invoke('checkpoint_dismiss_restore', { root })
}

export function clearCheckpoints(root: string): Promise<void> {
  return invoke('checkpoint_clear', { root })
}

/** Another window changed something; `null` means it concerns every project. */
export function listenCheckpointsChanged(
  handler: (root: string | null) => void,
): Promise<UnlistenFn> {
  return listen<string | null>('farledge://checkpoints-changed', (event) => handler(event.payload))
}
