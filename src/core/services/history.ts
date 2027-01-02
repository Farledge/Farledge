import { Service, type Context } from 'cordis'
import {
  asHistoryFailure,
  cancelHistoryOperation,
  changeDataFolder,
  checkDataFolder,
  deleteHistory,
  dismissHistoryRestore,
  historyOverview,
  listenHistoryChanged,
  loadDataFolder,
  loadHistorySettings,
  planRestore,
  previewHistory,
  removeOldVersions,
  restoreFiles,
  saveHistorySettings,
  saveVersion,
  setHistoryOn,
  versionChanges,
  type DataFolder,
  type HistoryOverview,
  type HistoryPlan,
  type HistoryProgress,
  type HistorySettings,
  type NotIncludedList,
  type OperationHandle,
  type PlanTarget,
  type RestoreResult,
  type VersionChanges,
} from '../ipc/history'
import { confirmAction } from '../dialog'
import { pickFolder } from '../ipc/fs'
import { ProjectBuckets, SnapshotNotifier } from '../store'
import { countOf } from '../../lib/checkpointText'
import { formatBytes } from '../../lib/format'
import {
  countOld,
  dataFolderQuestion,
  keptSince,
  restoreQuestion,
  type OldVersions,
} from '../../lib/historyText'
import { isPathWithin, joinPath } from '../../lib/path'

export type HistoryOperationKind =
  | 'turningOn'
  | 'saving'
  | 'previewing'
  | 'deleting'
  | 'comparing'
  | 'restoring'

export interface HistoryOperation {
  id: string
  kind: HistoryOperationKind
  progress: HistoryProgress | null
  cancelling: boolean
}

export interface ProjectHistory {
  overview: HistoryOverview | null
  /** Why the overview could not be loaded. */
  loadError: string | null
  /** Why the last action failed. */
  actionError: string | null
  operation: HistoryOperation | null
  /** The latest known list: for the latest version, or a preview without one. */
  notIncluded: NotIncludedList | null
  /** The choice of old versions to delete is open. */
  isChoosingOld: boolean
  /** The opened version. */
  opened: string | null
  changes: VersionChanges | null
  /** What the list of files to put back is about, shown above the version. */
  target: PlanTarget | null
  plan: HistoryPlan | null
  /** Files changed after `plan` was made. */
  isOutdated: boolean
  result: RestoreResult | null
}

export interface HistorySnapshot extends ProjectHistory {
  root: string | null
  settings: HistorySettings | null
  settingsError: string | null
  dataFolder: DataFolder | null
  /** Running while the data folder is changed. */
  move: Pick<HistoryOperation, 'id' | 'progress' | 'cancelling'> | null
  moveError: string | null
}

interface Bucket extends ProjectHistory {
  overviewSeq: number
  /** From a save that needed no new version, so newer than the saved list. */
  checked: { version: string; list: NotIncludedList } | null
  /** File events until then come from putting files back. */
  ignoreChangesUntil: number
}

const EMPTY: ProjectHistory = {
  overview: null,
  loadError: null,
  actionError: null,
  operation: null,
  notIncluded: null,
  isChoosingOld: false,
  opened: null,
  changes: null,
  target: null,
  plan: null,
  isOutdated: false,
  result: null,
}

/** The watcher reports our own writes a moment after they happen. */
const OWN_CHANGES_MS = 1500

let operationCount = 0

function nextOperationId(): string {
  operationCount += 1
  return `history-${Date.now()}-${operationCount}-${Math.random().toString(36).slice(2)}`
}

/**
 * The history of projects that do not use Git. Overviews are loaded by the
 * views that show them, so projects without a history cost nothing.
 */
export class HistoryService extends Service {
  static inject = ['workspace', 'tabs']

  private readonly host: Context
  private readonly buckets = new ProjectBuckets<Bucket>(() => ({
    ...EMPTY,
    overviewSeq: 0,
    checked: null,
    ignoreChangesUntil: 0,
  }))
  private activeRoot: string | null = null
  private settings: HistorySettings | null = null
  private settingsError: string | null = null
  private dataFolder: DataFolder | null = null
  private move: HistorySnapshot['move'] = null
  private moveError: string | null = null
  private snapshot: HistorySnapshot = {
    ...EMPTY,
    root: null,
    settings: null,
    settingsError: null,
    dataFolder: null,
    move: null,
    moveError: null,
  }
  private readonly notifier = new SnapshotNotifier('history')

  constructor(ctx: Context) {
    super(ctx, 'history')
    this.host = ctx
    this.host.effect(() => {
      const offActive = this.host.workspace.onActiveChange((root) => {
        this.activeRoot = root
        if (root) this.buckets.ensure(root)
        this.publish()
      })
      const offClose = this.host.workspace.onProjectClose((root) => {
        const operation = this.buckets.get(root)?.operation
        // Putting files back is better finished than left halfway.
        if (operation && operation.kind !== 'restoring') void cancelHistoryOperation(operation.id).catch(() => undefined)
        this.buckets.delete(root)
        if (this.activeRoot === root) this.activeRoot = null
        this.publish()
      })
      const offFiles = this.host.workspace.onChange(({ root, paths }) => {
        this.handleFileChanges(root, paths)
      })
      const unlisten = listenHistoryChanged((root) => {
        if (root === null) void this.reloadAll()
        else if (this.buckets.get(root)?.overview) void this.refresh(root)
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
    }, 'history:follow-workspace')
  }

  // ---- reactive state -----------------------------------------------------

  subscribe = (listener: () => void): (() => void) => this.notifier.subscribe(listener)

  getSnapshot = (): HistorySnapshot => this.snapshot

  private publish(): void {
    const bucket = this.activeRoot ? this.buckets.get(this.activeRoot) : undefined
    const project = bucket ?? EMPTY
    this.snapshot = {
      root: this.activeRoot,
      settings: this.settings,
      settingsError: this.settingsError,
      dataFolder: this.dataFolder,
      move: this.move,
      moveError: this.moveError,
      overview: project.overview,
      loadError: project.loadError,
      actionError: project.actionError,
      operation: project.operation,
      notIncluded: project.notIncluded,
      isChoosingOld: project.isChoosingOld,
      opened: project.opened,
      changes: project.changes,
      target: project.target,
      plan: project.plan,
      isOutdated: project.isOutdated,
      result: project.result,
    }
    this.notifier.emit()
  }

  private patch(root: string, bucket: Bucket, patch: Partial<Bucket>): void {
    // The project may have been closed, or closed and opened again.
    if (this.buckets.get(root) !== bucket) return
    Object.assign(bucket, patch)
    if (this.activeRoot === root) this.publish()
  }

  private active(): { root: string; bucket: Bucket } | null {
    const root = this.activeRoot
    const bucket = root ? this.buckets.get(root) : undefined
    return root && bucket ? { root, bucket } : null
  }

  private handleFileChanges(root: string, paths: string[]): void {
    const bucket = this.buckets.get(root)
    if (!bucket?.plan || bucket.isOutdated) return
    if (bucket.operation?.kind === 'restoring' || Date.now() < bucket.ignoreChangesUntil) return
    const leftOut = (bucket.notIncluded?.items ?? [])
      .filter((item) => item.isFolder)
      .map((item) => joinPath(root, item.path))
    const isRelevant = paths.some((path) => !leftOut.some((folder) => isPathWithin(path, folder)))
    if (isRelevant) this.patch(root, bucket, { isOutdated: true })
  }

  // ---- loading ------------------------------------------------------------

  async refresh(root = this.activeRoot): Promise<void> {
    const bucket = root ? this.buckets.get(root) : undefined
    if (!root || !bucket) return
    const seq = ++bucket.overviewSeq
    try {
      const overview = await historyOverview(root)
      if (seq !== bucket.overviewSeq) return
      const latest = overview.versions[0]?.id
      const checked = bucket.checked?.version === latest ? bucket.checked?.list : undefined
      // Without a version, a preview stays until something else is known.
      const preview = latest ? null : bucket.notIncluded
      this.patch(root, bucket, {
        overview,
        loadError: null,
        notIncluded: checked ?? overview.notIncluded ?? preview,
      })
      // It was deleted, maybe in another window.
      const { opened } = bucket
      if (opened && !overview.versions.some((item) => item.id === opened)) {
        this.patch(root, bucket, { opened: null, changes: null, target: null, plan: null })
      }
    } catch (reason) {
      if (seq === bucket.overviewSeq) {
        this.patch(root, bucket, { loadError: asHistoryFailure(reason).message })
      }
    }
  }

  /** After something changed that concerns every project. */
  private async reloadAll(): Promise<void> {
    await this.loadSettings()
    if (this.dataFolder) await this.refreshDataFolder()
    for (const [root, bucket] of [...this.buckets.entries()]) {
      if (bucket.overview || bucket.loadError) void this.refresh(root)
    }
  }

  private async loadSettings(): Promise<void> {
    try {
      this.applySettings(await loadHistorySettings())
    } catch (reason) {
      this.settingsError = asHistoryFailure(reason).message
    }
    this.publish()
  }

  private applySettings(settings: HistorySettings): void {
    this.settings = settings
    this.settingsError = null
    // Another size limit makes previews wrong.
    for (const bucket of this.buckets.values()) {
      if (bucket.overview?.versions.length === 0) bucket.notIncluded = null
    }
  }

  // ---- operations ---------------------------------------------------------

  /** Runs one operation per project at a time. Returns `null` if it failed. */
  private async run<T>(
    root: string,
    bucket: Bucket,
    kind: HistoryOperationKind,
    task: (handle: OperationHandle) => Promise<T>,
  ): Promise<T | null> {
    if (bucket.operation) return null
    const id = nextOperationId()
    this.patch(root, bucket, {
      operation: { id, kind, progress: null, cancelling: false },
      actionError: null,
    })
    const onProgress = (progress: HistoryProgress) => {
      if (bucket.operation?.id !== id) return
      this.patch(root, bucket, { operation: { ...bucket.operation, progress } })
    }
    try {
      const value = await task({ id, onProgress })
      this.patch(root, bucket, { operation: null })
      return value
    } catch (reason) {
      const failure = asHistoryFailure(reason)
      this.patch(root, bucket, {
        operation: null,
        actionError: failure.code === 'cancelled' ? null : failure.message,
      })
      return null
    }
  }

  cancel(): void {
    const active = this.active()
    const operation = active?.bucket.operation
    if (!active || !operation || operation.cancelling) return
    this.patch(active.root, active.bucket, { operation: { ...operation, cancelling: true } })
    void cancelHistoryOperation(operation.id).catch(() => undefined)
  }

  /** Show what would be left out, before the user chooses. */
  async preview(): Promise<void> {
    const active = this.active()
    if (!active) return
    const { root, bucket } = active
    const list = await this.run(root, bucket, 'previewing', (handle) =>
      previewHistory(root, handle),
    )
    if (list) this.patch(root, bucket, { notIncluded: list })
  }

  /** Turn the history on, and save a first version so it is useful at once. */
  async turnOn(): Promise<void> {
    const active = this.active()
    if (!active) return
    const { root, bucket } = active
    const isOn = await this.run(root, bucket, 'turningOn', async () => {
      await setHistoryOn(root, true)
      return true
    })
    await this.refresh(root)
    if (isOn && bucket.overview?.versions.length === 0) await this.saveIn(root, bucket, 'First version')
  }

  /** Saved versions stay. */
  async turnOff(): Promise<void> {
    const active = this.active()
    if (!active || active.bucket.operation) return
    const { root, bucket } = active
    this.patch(root, bucket, { actionError: null })
    let error: string | null = null
    try {
      await setHistoryOn(root, false)
    } catch (reason) {
      error = asHistoryFailure(reason).message
    }
    await this.refresh(root)
    if (error) this.patch(root, bucket, { actionError: error })
  }

  /** Returns false if it failed. */
  async save(name = ''): Promise<boolean> {
    const active = this.active()
    return active ? this.saveIn(active.root, active.bucket, name) : false
  }

  private async saveIn(root: string, bucket: Bucket, name: string): Promise<boolean> {
    const saved = await this.run(root, bucket, 'saving', (handle) =>
      saveVersion(root, name, handle),
    )
    if (saved) {
      bucket.checked = { version: saved.version.id, list: saved.notIncluded }
      this.host.tabs.showNotice(
        saved.isNew ? 'Version saved' : 'Nothing changed since the latest version',
      )
    }
    await this.refresh(root)
    return saved !== null
  }

  chooseOld(isChoosingOld: boolean): void {
    const active = this.active()
    if (active) this.patch(active.root, active.bucket, { isChoosingOld })
  }

  /** Asks first. */
  async removeOld(choice: OldVersions): Promise<void> {
    const active = this.active()
    const versions = active?.bucket.overview?.versions
    if (!active || !versions || active.bucket.operation) return
    const { root, bucket } = active
    const since = keptSince(choice, Date.now())
    const count = countOld(versions, since)
    if (count === 0) return
    const agreed = await confirmAction(
      `Delete ${countOf(count, 'old version')}? Your files are not touched, but you can no longer go back to ${count === 1 ? 'it' : 'them'}. This cannot be undone.`,
      { title: 'Delete Old Versions', okLabel: 'Delete', danger: true },
    )
    if (!agreed) return
    const removed = await this.run(root, bucket, 'deleting', () => removeOldVersions(root, since))
    if (removed) {
      this.patch(root, bucket, { isChoosingOld: false })
      this.host.tabs.showNotice(
        `Deleted ${countOf(removed.versions, 'version')}, freed ${formatBytes(removed.bytes)}`,
      )
    }
    await this.refresh(root)
  }

  /** Delete everything saved for this project. Asks first. */
  async deleteAll(): Promise<void> {
    const active = this.active()
    const overview = active?.bucket.overview
    if (!active || !overview || active.bucket.operation) return
    const { root, bucket } = active
    const count = overview.versions.length
    const what = count > 0 ? `all ${countOf(count, 'version')}` : 'the history'
    const later =
      overview.isOn && !overview.usesGit ? ' History stays on, and new versions can be saved.' : ''
    const agreed = await confirmAction(
      `Delete ${what} of this project? Your files are not touched, but you can no longer go back. This cannot be undone.${later}`,
      { title: 'Delete History', okLabel: 'Delete', danger: true },
    )
    if (!agreed) return
    const deleted = await this.run(root, bucket, 'deleting', async () => {
      await deleteHistory(root)
      return true
    })
    if (deleted) this.patch(root, bucket, { notIncluded: null, checked: null, isChoosingOld: false })
    await this.refresh(root)
  }

  // ---- versions -----------------------------------------------------------

  /** Show what a version changed. */
  async open(id: string): Promise<void> {
    const active = this.active()
    if (!active || active.bucket.operation) return
    const { root, bucket } = active
    this.patch(root, bucket, {
      opened: id,
      changes: null,
      target: null,
      plan: null,
      actionError: null,
    })
    try {
      const changes = await versionChanges(root, id)
      if (bucket.opened === id) this.patch(root, bucket, { changes })
    } catch (reason) {
      if (bucket.opened === id) {
        this.patch(root, bucket, { opened: null, actionError: asHistoryFailure(reason).message })
      }
    }
  }

  /** List what would be put back. */
  async openPlan(target: PlanTarget): Promise<void> {
    const active = this.active()
    if (!active || active.bucket.operation) return
    this.patch(active.root, active.bucket, { target, plan: null })
    await this.loadPlan(active.root, active.bucket, target)
  }

  private async loadPlan(root: string, bucket: Bucket, target: PlanTarget): Promise<void> {
    this.patch(root, bucket, { isOutdated: false })
    const plan = await this.run(root, bucket, 'comparing', (handle) =>
      planRestore(root, target, handle),
    )
    if (bucket.target !== target) return
    if (plan) this.patch(root, bucket, { plan })
    // Nothing to show after a failure or cancelling the first look.
    else if (!bucket.plan) this.patch(root, bucket, { target: null })
  }

  async reloadPlan(): Promise<void> {
    const active = this.active()
    if (!active?.bucket.target || active.bucket.operation) return
    await this.loadPlan(active.root, active.bucket, active.bucket.target)
  }

  /** Back from a list to the version, and from there to all versions. */
  back(): void {
    const active = this.active()
    if (!active || active.bucket.operation?.kind === 'restoring') return
    const { root, bucket } = active
    if (bucket.operation?.kind === 'comparing') this.cancel()
    this.patch(
      root,
      bucket,
      bucket.target
        ? { target: null, plan: null, isOutdated: false, actionError: null }
        : { opened: null, changes: null, actionError: null },
    )
  }

  /** Put some files of the shown list back, or all of them. Asks first. */
  async restore(chosen: number[] | null): Promise<boolean> {
    const active = this.active()
    if (!active || active.bucket.operation) return false
    const { root, bucket } = active
    const { plan, target } = bucket
    if (!plan || !target) return false
    const steps = chosen ? plan.steps.filter((_, index) => chosen.includes(index)) : plan.steps

    // The backend cannot see edits that only exist in an open tab.
    const unsaved = steps
      .filter((step) => step.change !== 'permissions')
      .filter((step) => this.host.tabs.hasDirtyTabsUnder(joinPath(root, step.path), root))
    if (unsaved.length > 0) {
      const more = unsaved.length > 1 ? ` and ${countOf(unsaved.length - 1, 'other file')}` : ''
      this.patch(root, bucket, {
        actionError: `“${unsaved[0].path}”${more} has unsaved edits. Save or discard them first.`,
      })
      return false
    }
    const agreed = await confirmAction(
      restoreQuestion(target, steps, bucket.overview?.hasTrash ?? false),
      { title: 'Put Files Back', okLabel: 'Put Back' },
    )
    if (!agreed || bucket.plan !== plan) return false

    this.patch(root, bucket, { result: null })
    const result = await this.run(root, bucket, 'restoring', (handle) =>
      restoreFiles(root, plan.token, chosen, handle),
    )
    bucket.ignoreChangesUntil = Date.now() + OWN_CHANGES_MS
    await this.refresh(root)
    if (!result) {
      // Stopping halfway leaves an interrupted one, which the overview offers
      // to settle.
      this.patch(root, bucket, { isOutdated: true })
      return false
    }
    this.patch(root, bucket, { result })
    if (plan.isRecovery) this.patch(root, bucket, { target: null, plan: null })
    else if (bucket.target) await this.loadPlan(root, bucket, bucket.target)
    return true
  }

  /** Show how to go back to right before the last restore. */
  async openUndo(): Promise<void> {
    const active = this.active()
    const undo = active?.bucket.result?.undo
    if (!active || !undo || active.bucket.operation) return
    this.patch(active.root, active.bucket, { result: null })
    await this.open(undo)
    await this.openPlan({ type: 'return', id: undo })
  }

  /** Keep the files as the interrupted restore left them. */
  async dismissInterrupted(): Promise<void> {
    const active = this.active()
    if (!active || active.bucket.operation) return
    const { root, bucket } = active
    const agreed = await confirmAction(
      'Keep the files as they are now? Some may be put back and others not. The version saved before stays in the history.',
      { title: 'Interrupted', okLabel: 'Keep as Is' },
    )
    if (!agreed) return
    let error: string | null = null
    try {
      await dismissHistoryRestore(root)
    } catch (reason) {
      error = asHistoryFailure(reason).message
    }
    await this.refresh(root)
    this.patch(root, bucket, { actionError: error })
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

  async updateSettings(patch: Partial<HistorySettings>): Promise<void> {
    if (!this.settings) return
    try {
      this.applySettings(await saveHistorySettings({ ...this.settings, ...patch }))
    } catch (reason) {
      this.settingsError = asHistoryFailure(reason).message
    }
    this.publish()
  }

  // ---- data folder --------------------------------------------------------

  async refreshDataFolder(): Promise<void> {
    try {
      const before = this.dataFolder
      this.dataFolder = await loadDataFolder()
      this.moveError = null
      // Its drive was connected again.
      if (before?.isMissing && !this.dataFolder.isMissing) void this.refresh()
    } catch (reason) {
      this.moveError = asHistoryFailure(reason).message
    }
    this.publish()
  }

  async chooseDataFolder(): Promise<void> {
    if (this.move) return
    let folder: string | null = null
    try {
      folder = await pickFolder('Folder for Farledge’s Data')
    } catch (error) {
      console.error('[farledge] folder picker failed', error)
    }
    if (folder) await this.changeDataFolder(folder)
  }

  resetDataFolder(): Promise<void> {
    return this.changeDataFolder(null)
  }

  cancelMove(): void {
    if (!this.move || this.move.cancelling) return
    this.move = { ...this.move, cancelling: true }
    this.publish()
    void cancelHistoryOperation(this.move.id).catch(() => undefined)
  }

  /** `null` is the default folder. Asks first. */
  private async changeDataFolder(path: string | null): Promise<void> {
    const current = this.dataFolder
    if (!current || this.move) return
    const id = nextOperationId()
    this.move = { id, progress: null, cancelling: false }
    this.moveError = null
    this.publish()
    try {
      const candidate = await checkDataFolder(path)
      const { how, message, okLabel } = dataFolderQuestion(current, candidate)
      if (await confirmAction(message, { title: 'Change Data Folder', okLabel })) {
        await changeDataFolder(path, how, {
          id,
          onProgress: (progress) => {
            if (this.move?.id !== id) return
            this.move = { ...this.move, progress }
            this.publish()
          },
        })
      }
    } catch (reason) {
      const failure = asHistoryFailure(reason)
      if (failure.code !== 'cancelled') this.moveError = failure.message
    }
    this.move = null
    const error = this.moveError
    await this.reloadAll()
    // Not replaced by loading the folder successfully.
    this.moveError = error ?? this.moveError
    this.publish()
  }
}
