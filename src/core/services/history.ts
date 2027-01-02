import { Service, type Context } from 'cordis'
import {
  asHistoryFailure,
  cancelHistoryOperation,
  deleteHistory,
  historyOverview,
  listenHistoryChanged,
  loadHistorySettings,
  previewHistory,
  removeOldVersions,
  saveHistorySettings,
  saveVersion,
  setHistoryOn,
  type HistoryOverview,
  type HistoryProgress,
  type HistorySettings,
  type NotIncludedList,
  type OperationHandle,
} from '../ipc/history'
import { confirmAction } from '../dialog'
import { ProjectBuckets, SnapshotNotifier } from '../store'
import { countOf } from '../../lib/checkpointText'
import { formatBytes } from '../../lib/format'
import { countOld, keptSince, type OldVersions } from '../../lib/historyText'

export type HistoryOperationKind = 'turningOn' | 'saving' | 'previewing' | 'deleting'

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
}

export interface HistorySnapshot extends ProjectHistory {
  root: string | null
  settings: HistorySettings | null
  settingsError: string | null
}

interface Bucket extends ProjectHistory {
  overviewSeq: number
  /** From a save that needed no new version, so newer than the saved list. */
  checked: { version: string; list: NotIncludedList } | null
}

const EMPTY: ProjectHistory = {
  overview: null,
  loadError: null,
  actionError: null,
  operation: null,
  notIncluded: null,
  isChoosingOld: false,
}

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
  }))
  private activeRoot: string | null = null
  private settings: HistorySettings | null = null
  private settingsError: string | null = null
  private snapshot: HistorySnapshot = {
    ...EMPTY,
    root: null,
    settings: null,
    settingsError: null,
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
        if (operation) void cancelHistoryOperation(operation.id).catch(() => undefined)
        this.buckets.delete(root)
        if (this.activeRoot === root) this.activeRoot = null
        this.publish()
      })
      const unlisten = listenHistoryChanged((root) => {
        if (root === null) void this.loadSettings()
        else if (this.buckets.get(root)?.overview) void this.refresh(root)
      }).catch(() => () => undefined)
      void this.loadSettings()
      return () => {
        offActive()
        offClose()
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
    const { overview, loadError, actionError, operation, notIncluded, isChoosingOld } =
      bucket ?? EMPTY
    this.snapshot = {
      root: this.activeRoot,
      settings: this.settings,
      settingsError: this.settingsError,
      overview,
      loadError,
      actionError,
      operation,
      notIncluded,
      isChoosingOld,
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
    } catch (reason) {
      if (seq === bucket.overviewSeq) {
        this.patch(root, bucket, { loadError: asHistoryFailure(reason).message })
      }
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
}
