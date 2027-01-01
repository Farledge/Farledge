import { Service, type Context } from 'cordis'
import {
  asCheckpointFailure,
  cancelCheckpointOperation,
  checkpointChanges,
  checkpointOverview,
  checkpointRecovery,
  clearCheckpoints,
  createCheckpoint,
  dismissInterruptedRestore,
  listenCheckpointsChanged,
  loadCheckpointSettings,
  restoreCheckpoint,
  saveCheckpointSettings,
  setProjectCheckpointsEnabled,
  skipCheckpointFolder,
  unskipCheckpointFolder,
  type CheckpointChanges,
  type CheckpointFailure,
  type CheckpointOverview,
  type CheckpointProgress,
  type CheckpointSettings,
  type OperationHandle,
  type RestoreResult,
} from '../ipc/checkpoints'
import { confirmAction } from '../dialog'
import { pickFolder } from '../ipc/fs'
import { ProjectBuckets, SnapshotNotifier } from '../store'
import { isPathWithin, joinPath } from '../../lib/path'
import {
  countOf,
  overwriteQuestion,
  restoreQuestion,
  stepsIncluded,
} from '../../lib/checkpointText'

export type OperationKind = 'saving' | 'comparing' | 'restoring'

/** What the changes list is about: a checkpoint, or an interrupted restore. */
export type ChangesTarget =
  | { type: 'checkpoint'; id: string }
  | { type: 'recovery'; choice: 'finish' | 'undo' }

export interface RunningOperation {
  id: string
  kind: OperationKind
  progress: CheckpointProgress | null
  cancelling: boolean
}

export interface ProjectCheckpoints {
  overview: CheckpointOverview | null
  /** Why the overview could not be loaded. */
  loadError: string | null
  /** Why the last action failed. */
  actionError: string | null
  operation: RunningOperation | null
  target: ChangesTarget | null
  changes: CheckpointChanges | null
  /** Files changed after `changes` was made. */
  isOutdated: boolean
  result: RestoreResult | null
}

export interface CheckpointsSnapshot extends ProjectCheckpoints {
  root: string | null
  settings: CheckpointSettings | null
  settingsError: string | null
}

interface Bucket extends ProjectCheckpoints {
  overviewSeq: number
  /** File events until then come from our own restore. */
  ignoreChangesUntil: number
}

const EMPTY: ProjectCheckpoints = {
  overview: null,
  loadError: null,
  actionError: null,
  operation: null,
  target: null,
  changes: null,
  isOutdated: false,
  result: null,
}

/** The watcher reports our own writes a moment after they happen. */
const OWN_CHANGES_MS = 1500

let operationCount = 0

function nextOperationId(): string {
  operationCount += 1
  return `${Date.now()}-${operationCount}-${Math.random().toString(36).slice(2)}`
}

export class CheckpointService extends Service {
  static inject = ['workspace', 'tabs']

  private readonly host: Context
  private readonly buckets = new ProjectBuckets<Bucket>(() => ({
    ...EMPTY,
    overviewSeq: 0,
    ignoreChangesUntil: 0,
  }))
  private activeRoot: string | null = null
  private settings: CheckpointSettings | null = null
  private settingsError: string | null = null
  private snapshot: CheckpointsSnapshot = {
    ...EMPTY,
    root: null,
    settings: null,
    settingsError: null,
  }
  private readonly notifier = new SnapshotNotifier('checkpoints')

  constructor(ctx: Context) {
    super(ctx, 'checkpoints')
    this.host = ctx
    this.host.effect(() => {
      const offActive = this.host.workspace.onActiveChange((root) => {
        this.activeRoot = root
        // Loaded right away, because a restore may have been interrupted.
        if (root && !this.buckets.ensure(root).overview) void this.refresh(root)
        this.publish()
      })
      const offClose = this.host.workspace.onProjectClose((root) => {
        const operation = this.buckets.get(root)?.operation
        // A restore is better finished than left halfway.
        if (operation && operation.kind !== 'restoring') {
          void cancelCheckpointOperation(operation.id).catch(() => undefined)
        }
        this.buckets.delete(root)
        if (this.activeRoot === root) this.activeRoot = null
        this.publish()
      })
      const offFiles = this.host.workspace.onChange(({ root, paths }) => {
        this.handleFileChanges(root, paths)
      })
      const unlisten = listenCheckpointsChanged((root) => {
        if (root === null) void this.loadSettings()
        else if (this.buckets.has(root)) void this.refresh(root)
      }).catch(() => () => undefined)
      void this.loadSettings()
      return () => {
        offActive()
        offClose()
        offFiles()
        void unlisten.then((stop) => stop())
        this.buckets.clear()
        this.activeRoot = null
      }
    }, 'checkpoints:follow-workspace')
  }

  // ---- reactive state -----------------------------------------------------

  subscribe = (listener: () => void): (() => void) => this.notifier.subscribe(listener)

  getSnapshot = (): CheckpointsSnapshot => this.snapshot

  private publish(): void {
    const bucket = this.activeRoot ? this.buckets.get(this.activeRoot) : undefined
    const { overview, loadError, actionError, operation, target, changes, isOutdated, result } =
      bucket ?? EMPTY
    this.snapshot = {
      root: this.activeRoot,
      settings: this.settings,
      settingsError: this.settingsError,
      overview,
      loadError,
      actionError,
      operation,
      target,
      changes,
      isOutdated,
      result,
    }
    this.notifier.emit()
  }

  private patch(root: string, bucket: Bucket, patch: Partial<Bucket>): void {
    // The project may have been closed, or closed and opened again.
    if (this.buckets.get(root) !== bucket) return
    Object.assign(bucket, patch)
    if (this.activeRoot === root) this.publish()
  }

  private handleFileChanges(root: string, paths: string[]): void {
    const bucket = this.buckets.get(root)
    if (!bucket?.changes || bucket.isOutdated) return
    if (bucket.operation?.kind === 'restoring' || Date.now() < bucket.ignoreChangesUntil) return
    const skipped = bucket.changes.skipped.map((item) => joinPath(root, item.path))
    const isRelevant = paths.some((path) => !skipped.some((folder) => isPathWithin(path, folder)))
    if (isRelevant) this.patch(root, bucket, { isOutdated: true })
  }

  // ---- loading ------------------------------------------------------------

  async refresh(root = this.activeRoot): Promise<void> {
    const bucket = root ? this.buckets.get(root) : undefined
    if (!root || !bucket) return
    const seq = ++bucket.overviewSeq
    try {
      const overview = await checkpointOverview(root)
      if (seq === bucket.overviewSeq) this.patch(root, bucket, { overview, loadError: null })
    } catch (reason) {
      if (seq === bucket.overviewSeq) {
        this.patch(root, bucket, { loadError: asCheckpointFailure(reason).message })
      }
    }
  }

  private async loadSettings(): Promise<void> {
    try {
      this.settings = await loadCheckpointSettings()
      this.settingsError = null
    } catch (reason) {
      this.settingsError = asCheckpointFailure(reason).message
    }
    this.publish()
  }

  // ---- operations ---------------------------------------------------------

  /** Runs one operation per project at a time. Returns `null` if it failed. */
  private async run<T>(
    root: string,
    bucket: Bucket,
    kind: OperationKind,
    task: (handle: OperationHandle) => Promise<T>,
    onFailure?: (failure: CheckpointFailure) => void,
  ): Promise<T | null> {
    if (bucket.operation) return null
    const id = nextOperationId()
    this.patch(root, bucket, {
      operation: { id, kind, progress: null, cancelling: false },
      actionError: null,
    })
    const onProgress = (progress: CheckpointProgress) => {
      if (bucket.operation?.id !== id) return
      this.patch(root, bucket, { operation: { ...bucket.operation, progress } })
    }
    try {
      const value = await task({ id, onProgress })
      this.patch(root, bucket, { operation: null })
      return value
    } catch (reason) {
      const failure = asCheckpointFailure(reason)
      this.patch(root, bucket, {
        operation: null,
        actionError: failure.code === 'cancelled' ? null : failure.message,
      })
      onFailure?.(failure)
      return null
    }
  }

  private active(): { root: string; bucket: Bucket } | null {
    const root = this.activeRoot
    const bucket = root ? this.buckets.get(root) : undefined
    return root && bucket ? { root, bucket } : null
  }

  cancel(): void {
    const active = this.active()
    const operation = active?.bucket.operation
    if (!active || !operation || operation.cancelling) return
    this.patch(active.root, active.bucket, { operation: { ...operation, cancelling: true } })
    void cancelCheckpointOperation(operation.id).catch(() => undefined)
  }

  async save(): Promise<boolean> {
    const active = this.active()
    if (!active) return false
    const { root, bucket } = active
    const saved = await this.run(root, bucket, 'saving', (handle) => createCheckpoint(root, handle))
    // Also after a failure: making room may have removed old checkpoints.
    await this.refresh(root)
    if (!saved) return false
    this.host.tabs.showNotice(
      saved.notProtected > 0
        ? `Checkpoint saved, ${countOf(saved.notProtected, 'item')} not protected`
        : 'Checkpoint saved',
    )
    return true
  }

  /** Show what is different from a checkpoint, or what a recovery would do. */
  async open(target: ChangesTarget): Promise<void> {
    const active = this.active()
    if (!active || active.bucket.operation) return
    const { root, bucket } = active
    this.patch(root, bucket, { target, changes: null, isOutdated: false })
    await this.loadChanges(root, bucket, target)
  }

  private async loadChanges(root: string, bucket: Bucket, target: ChangesTarget): Promise<void> {
    this.patch(root, bucket, { isOutdated: false })
    const changes = await this.run(root, bucket, 'comparing', (handle) =>
      target.type === 'checkpoint'
        ? checkpointChanges(root, target.id, handle)
        : checkpointRecovery(root, target.choice, handle),
    )
    if (bucket.target !== target) return
    if (changes) this.patch(root, bucket, { changes })
    // Nothing to show after cancelling the first look.
    else if (!bucket.changes && !bucket.actionError) this.patch(root, bucket, { target: null })
  }

  async reloadChanges(): Promise<void> {
    const active = this.active()
    if (!active?.bucket.target || active.bucket.operation) return
    await this.loadChanges(active.root, active.bucket, active.bucket.target)
  }

  close(): void {
    const active = this.active()
    if (!active) return
    if (active.bucket.operation?.kind === 'restoring') return
    if (active.bucket.operation?.kind === 'comparing') this.cancel()
    this.patch(active.root, active.bucket, {
      target: null,
      changes: null,
      isOutdated: false,
      actionError: null,
    })
  }

  /** Restore some steps of the shown list, or all of it. Asks first. */
  async restore(chosen: number[] | null): Promise<boolean> {
    const active = this.active()
    const changes = active?.bucket.changes
    if (!active || !changes || active.bucket.operation) return false
    const { root, bucket } = active
    const steps = stepsIncluded(changes.steps, chosen)

    const unsaved = this.withUnsavedEdits(root, steps)
    if (unsaved.length > 0) {
      const more = unsaved.length > 1 ? ` and ${countOf(unsaved.length - 1, 'other file')}` : ''
      this.patch(root, bucket, {
        actionError: `“${unsaved[0]}”${more} has unsaved edits. Save or discard them first.`,
      })
      return false
    }
    const agreed = await confirmAction(
      restoreQuestion(steps, bucket.overview?.hasTrash ?? false),
      { title: 'Restore', okLabel: 'Restore' },
    )
    if (!agreed || bucket.changes !== changes) return false

    this.patch(root, bucket, { result: null })
    let result = await this.runRestore(root, bucket, changes.token, chosen, false)
    if (result && 'code' in result && result.code === 'cannotUndo') {
      const overwrite = await confirmAction(overwriteQuestion(result.paths), {
        title: 'Overwrite Without Undo',
        okLabel: 'Overwrite',
        danger: true,
      })
      this.patch(root, bucket, { actionError: null })
      if (!overwrite || bucket.changes !== changes) return false
      result = await this.runRestore(root, bucket, changes.token, chosen, true)
    }

    await this.refresh(root)
    if (!result || 'code' in result) {
      const isStale = result?.code === 'changed' || result?.code === 'outdated'
      // Cancelling halfway leaves an interrupted restore behind, which the
      // refreshed overview offers to settle.
      this.patch(root, bucket, { isOutdated: isStale || bucket.isOutdated })
      return false
    }
    this.patch(root, bucket, { result })
    if (changes.isRecovery) this.patch(root, bucket, { target: null, changes: null })
    else if (bucket.target) await this.loadChanges(root, bucket, bucket.target)
    return true
  }

  private async runRestore(
    root: string,
    bucket: Bucket,
    token: number,
    chosen: number[] | null,
    overwrite: boolean,
  ): Promise<RestoreResult | CheckpointFailure | null> {
    let failure: CheckpointFailure | null = null
    const result = await this.run(
      root,
      bucket,
      'restoring',
      (handle) => restoreCheckpoint(root, token, chosen, overwrite, handle),
      (reason) => {
        failure = reason
      },
    )
    bucket.ignoreChangesUntil = Date.now() + OWN_CHANGES_MS
    return result ?? failure
  }

  /** The backend cannot see edits that only exist in an open tab. */
  private withUnsavedEdits(
    root: string,
    steps: readonly { path: string; change: string; isDirectory: boolean }[],
  ): string[] {
    if (!this.host.tabs.hasDirtyTabs(root)) return []
    return steps
      .filter((step) => step.change === 'added' || !step.isDirectory)
      .filter((step) => step.change !== 'permissions')
      .filter((step) => this.host.tabs.hasDirtyTabsUnder(joinPath(root, step.path), root))
      .map((step) => step.path)
  }

  /** Keep the project as the interrupted restore left it. */
  async dismissInterrupted(): Promise<void> {
    const agreed = await confirmAction(
      'Keep the files as they are now? Some may be restored and others not. The checkpoint made before the restore stays in the list.',
      { title: 'Interrupted Restore', okLabel: 'Keep as Is' },
    )
    if (agreed) await this.act((root) => dismissInterruptedRestore(root))
  }

  dismissResult(): void {
    const active = this.active()
    if (active) this.patch(active.root, active.bucket, { result: null })
  }

  dismissError(): void {
    const active = this.active()
    if (active) this.patch(active.root, active.bucket, { actionError: null })
  }

  // ---- settings -----------------------------------------------------------

  private async act(task: (root: string) => Promise<unknown>): Promise<boolean> {
    const active = this.active()
    if (!active) return false
    const { root, bucket } = active
    this.patch(root, bucket, { actionError: null })
    let error: string | null = null
    try {
      await task(root)
    } catch (reason) {
      error = asCheckpointFailure(reason).message
    }
    await this.refresh(root)
    if (error) this.patch(root, bucket, { actionError: error })
    return !error
  }

  async updateSettings(patch: Partial<CheckpointSettings>): Promise<void> {
    const current = this.settings
    if (!current) return
    if (patch.keepDays !== undefined && patch.keepDays < current.keepDays) {
      const agreed = await confirmAction(
        `Checkpoints older than ${patch.keepDays} days will be removed, in every project.`,
        { title: 'Keep Checkpoints For Less Time', okLabel: 'Change' },
      )
      if (!agreed) return
    }
    try {
      this.settings = await saveCheckpointSettings({ ...(this.settings ?? current), ...patch })
      this.settingsError = null
    } catch (reason) {
      this.settingsError = asCheckpointFailure(reason).message
    }
    this.publish()
  }

  setProjectEnabled(enabled: boolean): Promise<boolean> {
    return this.act((root) => setProjectCheckpointsEnabled(root, enabled))
  }

  async addSkippedFolder(): Promise<void> {
    let folder: string | null = null
    try {
      folder = await pickFolder('Folder to Leave Out of Checkpoints')
    } catch (error) {
      console.error('[farledge] folder picker failed', error)
    }
    if (!folder) return
    const picked = folder
    await this.act((root) => skipCheckpointFolder(root, picked))
  }

  removeSkippedFolder(folder: string): Promise<boolean> {
    return this.act((root) => unskipCheckpointFolder(root, folder))
  }

  async clear(): Promise<void> {
    const count = this.snapshot.overview?.checkpoints.length ?? 0
    const agreed = await confirmAction(
      `Delete ${count > 0 ? `all ${countOf(count, 'checkpoint')}` : 'all checkpoints'} of this project? Your files are not touched, but earlier versions can no longer be restored. This cannot be undone.`,
      { title: 'Clear Checkpoints', okLabel: 'Delete', danger: true },
    )
    if (!agreed) return
    if (await this.act((root) => clearCheckpoints(root))) {
      this.dismissResult()
      this.close()
    }
  }
}
