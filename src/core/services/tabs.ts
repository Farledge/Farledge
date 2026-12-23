import { Service, type Context } from 'cordis'
import type { DirEntry, FileReadResult, WriteResult } from '../ipc/fs'
import { readTextFile, writeTextFile } from '../ipc/fs'
import { confirmAction } from '../dialog'
import { isPathWithin } from '../../lib/path'
import { ProjectBuckets, SnapshotNotifier } from '../store'

export type TabMode = 'view' | 'edit'
export type TabBadgeTone = 'accent' | 'warning' | 'info' | 'danger' | 'neutral'

export interface Tab {
  id: string
  root: string
  path: string
  relativePath: string
  name: string
  extension: string | null
  handlerId: string
  mode: TabMode
  dirty: boolean
  size: number
  /** Last content loaded from / written to disk (for plain-text file tabs). */
  content?: string
  /** Disk version `content` came from; saves refuse to overwrite any other version. */
  version?: string
  /** Generic tab kind (`'file'` by default; plugins may open custom kinds like `'diff'`). */
  kind: string
  /** Optional plugin-owned payload; core never interprets this directly. */
  meta?: unknown
  /** Optional short badge shown on the tab (e.g. `WT`, `Staged`, `New`). */
  badge?: string
  /** Optional visual tone for `badge`. */
  badgeTone?: TabBadgeTone
  /** Optional tooltip override for TabBar. */
  tooltip?: string
  /** True when the underlying file changed on disk while this tab had unsaved edits. */
  externalChange?: boolean
  /** Monotonic revision incremented when a viewer should re-read from disk. */
  externalRevision?: number
}

export interface OpenCustomTabOptions {
  id: string
  root: string
  handlerId: string
  path: string
  relativePath: string
  name: string
  extension?: string | null
  kind: string
  meta?: unknown
  badge?: string
  badgeTone?: TabBadgeTone
  tooltip?: string
  size?: number
  mode?: TabMode
}

export interface TabSelection {
  /** 1-based inclusive start line */
  startLine: number
  /** 1-based inclusive end line */
  endLine: number
  /** 1-based column of the selection head (optional) */
  column?: number
  /** True when the selection range is non-empty */
  hasSelection: boolean
  /** Reads the currently selected text on demand */
  getText: () => string
}

export type SelectionProvider = () => TabSelection | null

/** A line/range reveal queued until the tab's editor mounts. */
export interface PendingReveal {
  startLine: number
  endLine?: number
}

export type RevealHandler = (startLine: number, endLine?: number) => void

export interface TabsSnapshot {
  root: string | null
  tabs: Tab[]
  activeTabId: string | null
  saveError: string | null
  lastSavedAt: number | null
  /** Transient status-bar notice (e.g. keyboard-shortcut confirmation). */
  notice: string | null
  /** Unsaved tab count per open project root (for project pills). */
  dirtyCounts: ReadonlyMap<string, number>
}

interface ProjectTabBucket {
  tabs: Tab[]
  activeTabId: string | null
  /** Latest unsaved editor text per tab id. Deliberately outside reactive snapshots. */
  drafts: Map<string, string>
  /** On-demand selection readers per tab id. Deliberately outside reactive snapshots. */
  selectionProviders: Map<string, SelectionProvider>
  /** Pending line/range reveals for editors that have not mounted yet. */
  pendingReveals: Map<string, PendingReveal>
  /** Live line/range reveal handlers registered by mounted editors. */
  revealHandlers: Map<string, RevealHandler>
  /** Timestamps of recent in-app writes, whose watcher echoes need a content check. */
  selfWrites: Map<string, number>
  saveError: string | null
  lastSavedAt: number | null
}

const SELF_WRITE_WINDOW_MS = 1500
const EMPTY_DIRTY_COUNTS: ReadonlyMap<string, number> = new Map()

const EMPTY_SNAPSHOT: TabsSnapshot = {
  root: null,
  tabs: [],
  activeTabId: null,
  saveError: null,
  lastSavedAt: null,
  notice: null,
  dirtyCounts: EMPTY_DIRTY_COUNTS,
}

function saveKey(root: string, id: string): string {
  return `${root}\0${id}`
}

function createBucket(): ProjectTabBucket {
  return {
    tabs: [],
    activeTabId: null,
    drafts: new Map(),
    selectionProviders: new Map(),
    pendingReveals: new Map(),
    revealHandlers: new Map(),
    selfWrites: new Map(),
    saveError: null,
    lastSavedAt: null,
  }
}

export class TabService extends Service {
  static inject = ['workspace', 'fileHandlers']

  private readonly host: Context
  private readonly buckets = new ProjectBuckets<ProjectTabBucket>(() => createBucket())
  private activeRoot: string | null = null
  private snapshot: TabsSnapshot = EMPTY_SNAPSHOT
  private readonly notifier = new SnapshotNotifier('tabs')
  /** Last save per project + tab; writes run concurrently in Rust, so chain them here. */
  private readonly pendingSaves = new Map<string, Promise<boolean>>()
  /** Transient status-bar notice; deliberately global and cleared by a timer. */
  private notice: string | null = null
  private noticeTimer: ReturnType<typeof setTimeout> | null = null

  constructor(ctx: Context) {
    super(ctx, 'tabs')
    this.host = ctx
    this.host.effect(() => {
      const offActive = this.host.workspace.onActiveChange((root) => {
        this.handleActiveChange(root)
      })
      const offClose = this.host.workspace.onProjectClose((root) => {
        this.handleProjectClose(root)
      })
      const offChange = this.host.workspace.onChange((payload) => {
        this.handleExternalChanges(payload.root, payload.paths)
      })
      return () => {
        offActive()
        offClose()
        offChange()
      }
    }, 'tabs:follow-workspace')
    this.host.effect(() => {
      return () => {
        if (this.noticeTimer !== null) {
          clearTimeout(this.noticeTimer)
          this.noticeTimer = null
        }
      }
    }, 'tabs:notice-timer')
  }

  // ---- reactive state -----------------------------------------------------

  subscribe = (listener: () => void): (() => void) => this.notifier.subscribe(listener)

  getSnapshot = (): TabsSnapshot => this.snapshot

  private commit(): void {
    const active = this.activeRoot ? this.buckets.get(this.activeRoot) : undefined
    const dirtyCounts = new Map<string, number>()
    for (const [root, bucket] of this.buckets.entries()) {
      dirtyCounts.set(
        root,
        bucket.tabs.reduce((count, tab) => (tab.dirty ? count + 1 : count), 0),
      )
    }
    this.snapshot = {
      root: this.activeRoot,
      tabs: active?.tabs ?? [],
      activeTabId: active?.activeTabId ?? null,
      saveError: active?.saveError ?? null,
      lastSavedAt: active?.lastSavedAt ?? null,
      notice: this.notice,
      dirtyCounts,
    }
    this.notifier.emit()
  }

  /** Show a brief status-bar confirmation; the next notice or timer replaces it. */
  showNotice(message: string, durationMs = 2400): void {
    if (this.noticeTimer !== null) {
      clearTimeout(this.noticeTimer)
      this.noticeTimer = null
    }
    this.notice = message
    this.commit()
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null
      if (this.notice !== message) return
      this.notice = null
      this.commit()
    }, durationMs)
  }

  private handleActiveChange(root: string | null): void {
    this.activeRoot = root
    if (root) this.buckets.ensure(root)
    this.commit()
  }

  private handleProjectClose(root: string): void {
    const bucket = this.buckets.delete(root)
    if (bucket) {
      bucket.selectionProviders.clear()
      bucket.pendingReveals.clear()
      bucket.revealHandlers.clear()
    }
    if (this.activeRoot === root) this.activeRoot = null
    this.commit()
  }

  private isFileTab(tab: Tab): boolean {
    if (tab.kind !== 'file') return false
    const handler = this.host.fileHandlers.get(tab.handlerId)
    return handler?.isFile !== false
  }

  /**
   * Handle filesystem change events for open file tabs in that project.
   * Clean tabs bump `externalRevision` so their viewer reloads from disk;
   * dirty tabs raise `externalChange` without discarding unsaved edits.
   */
  private handleExternalChanges(root: string, changedPaths: string[]): void {
    const bucket = this.buckets.get(root)
    if (!bucket || bucket.tabs.length === 0 || changedPaths.length === 0) return
    const changedSet = new Set(changedPaths)
    const now = Date.now()

    // Prune expired self-write timestamps.
    for (const [path, at] of bucket.selfWrites) {
      if (now - at > SELF_WRITE_WINDOW_MS) bucket.selfWrites.delete(path)
    }

    let changed = false
    bucket.tabs = bucket.tabs.map((tab) => {
      if (!this.isFileTab(tab)) return tab
      if (!changedSet.has(tab.path)) return tab
      const selfWritten = bucket.selfWrites.has(tab.path)
      // Our own save, or a tab with edits at stake: look at the contents first
      // instead of guessing from the event.
      if (tab.version !== undefined && (selfWritten || tab.dirty)) {
        void this.compareWithDisk(root, tab.id)
        return tab
      }
      if (selfWritten) return tab
      changed = true
      return this.markChangedOnDisk(tab)
    })
    if (changed) this.commit()
  }

  private markChangedOnDisk(tab: Tab): Tab {
    if (tab.dirty) return { ...tab, externalChange: true }
    return {
      ...tab,
      externalChange: false,
      externalRevision: (tab.externalRevision ?? 0) + 1,
    }
  }

  /** React to a disk change only if the contents differ from what the tab is based on. */
  private async compareWithDisk(root: string, id: string): Promise<void> {
    await this.pendingSaves.get(saveKey(root, id))?.catch(() => false)
    const before = this.locateTab(id, root)
    if (!before) return
    // An unreadable or deleted file counts as different.
    const version = await readTextFile(root, before.tab.path).then(
      (result) => result.version,
      () => null,
    )
    const current = this.locateTab(id, root)
    // Saved or reloaded meanwhile: that brought its own up-to-date version.
    if (!current || current.tab.version !== before.tab.version) return
    if (version === current.tab.version) {
      if (!current.tab.externalChange) return
      this.updateTab(current.bucket, id, { externalChange: false })
    } else {
      this.updateTab(current.bucket, id, this.markChangedOnDisk(current.tab))
    }
    this.commit()
  }

  private locateTab(
    id: string,
    expectedRoot?: string,
  ): { root: string; bucket: ProjectTabBucket; tab: Tab } | null {
    if (expectedRoot) {
      const bucket = this.buckets.get(expectedRoot)
      const tab = bucket?.tabs.find((item) => item.id === id)
      return bucket && tab ? { root: expectedRoot, bucket, tab } : null
    }
    if (this.activeRoot) {
      const bucket = this.buckets.get(this.activeRoot)
      const tab = bucket?.tabs.find((item) => item.id === id)
      if (bucket && tab) return { root: this.activeRoot, bucket, tab }
    }
    for (const [root, bucket] of this.buckets.entries()) {
      const tab = bucket.tabs.find((item) => item.id === id)
      if (tab) return { root, bucket, tab }
    }
    return null
  }

  private updateTab(bucket: ProjectTabBucket, id: string, patch: Partial<Tab>): boolean {
    let changed = false
    bucket.tabs = bucket.tabs.map((tab) => {
      if (tab.id !== id) return tab
      changed = true
      return { ...tab, ...patch }
    })
    return changed
  }

  // ---- queries ------------------------------------------------------------

  getTab(id: string | null | undefined, root?: string): Tab | undefined {
    if (!id) return undefined
    return this.locateTab(id, root)?.tab
  }

  getActiveTab(): Tab | undefined {
    const bucket = this.activeRoot ? this.buckets.get(this.activeRoot) : undefined
    if (!bucket?.activeTabId) return undefined
    return bucket.tabs.find((tab) => tab.id === bucket.activeTabId)
  }

  getDraft(id: string, root?: string): string | undefined {
    return this.locateTab(id, root)?.bucket.drafts.get(id)
  }

  /**
   * Register (or clear) the on-demand selection reader for a tab. Kept outside
   * reactive snapshots so cursor movement never triggers React renders.
   */
  setSelectionProvider(
    id: string,
    provider: SelectionProvider | null,
    root?: string,
  ): void {
    const located = this.locateTab(id, root)
    if (!located) return
    if (provider) located.bucket.selectionProviders.set(id, provider)
    else located.bucket.selectionProviders.delete(id)
  }

  /** Read the live selection for a tab (defaults to the active tab). */
  getSelection(id?: string, root?: string): TabSelection | null {
    const targetId = id ?? this.getActiveTab()?.id
    if (!targetId) return null
    const located = this.locateTab(targetId, root)
    if (!located) return null
    const provider = located.bucket.selectionProviders.get(targetId)
    if (!provider) return null
    try {
      return provider()
    } catch {
      return null
    }
  }

  /**
   * Register (or clear) the line/range reveal handler for a mounted editor.
   * Kept outside reactive snapshots so scrolling/selection never triggers React.
   */
  setRevealHandler(id: string, handler: RevealHandler | null, root?: string): void {
    const located = this.locateTab(id, root)
    if (!located) return
    if (handler) located.bucket.revealHandlers.set(id, handler)
    else located.bucket.revealHandlers.delete(id)
  }

  /**
   * Reveal a line/range in a tab. Calls the mounted editor immediately when
   * available, otherwise queues it so it runs once the editor mounts.
   */
  revealLine(id: string, startLine: number, endLine?: number, root?: string): void {
    const located = this.locateTab(id, root)
    if (!located) return
    const { bucket } = located
    const handler = bucket.revealHandlers.get(id)
    if (handler) {
      bucket.pendingReveals.delete(id)
      try {
        handler(startLine, endLine)
      } catch (error) {
        console.error('[farledge] reveal handler failed', error)
      }
    } else {
      bucket.pendingReveals.set(id, { startLine, endLine })
    }
  }

  /** Take (and clear) a pending reveal for a tab that just mounted its editor. */
  consumePendingReveal(id: string, root?: string): PendingReveal | null {
    const located = this.locateTab(id, root)
    if (!located) return null
    const pending = located.bucket.pendingReveals.get(id)
    if (!pending) return null
    located.bucket.pendingReveals.delete(id)
    return pending
  }

  hasDirtyTabs(root?: string): boolean {
    const target = root ?? this.activeRoot
    const bucket = target ? this.buckets.get(target) : undefined
    return bucket?.tabs.some((tab) => tab.dirty) ?? false
  }

  /** Unsaved tabs at or below `pathPrefix`, in any open project (not just the active one). */
  hasDirtyTabsUnder(pathPrefix: string, root: string): boolean {
    const bucket = this.buckets.get(root)
    return bucket?.tabs.some((tab) => tab.dirty && isPathWithin(tab.path, pathPrefix)) ?? false
  }

  getDirtyCount(root?: string): number {
    const target = root ?? this.activeRoot
    const bucket = target ? this.buckets.get(target) : undefined
    return bucket?.tabs.reduce((count, tab) => (tab.dirty ? count + 1 : count), 0) ?? 0
  }

  getDirtyCountsByProject(): ReadonlyMap<string, number> {
    const counts = new Map<string, number>()
    for (const [root, bucket] of this.buckets.entries()) {
      counts.set(
        root,
        bucket.tabs.reduce((count, tab) => (tab.dirty ? count + 1 : count), 0),
      )
    }
    return counts
  }

  // ---- tab lifecycle ------------------------------------------------------

  openFile(root: string, entry: DirEntry): string | null {
    if (entry.isDir) return null
    const bucket = this.buckets.ensure(root)
    const existing = bucket.tabs.find(
      (tab) => tab.kind === 'file' && tab.path === entry.path,
    )
    if (existing) {
      if (bucket.activeTabId !== existing.id) {
        bucket.activeTabId = existing.id
        this.commit()
      }
      return existing.id
    }
    const handler = this.host.fileHandlers.resolve(entry)
    if (!handler) return null
    const tab: Tab = {
      id: entry.path,
      root,
      path: entry.path,
      relativePath: entry.relativePath,
      name: entry.name,
      extension: entry.extension,
      handlerId: handler.id,
      mode: 'view',
      dirty: false,
      size: entry.size,
      kind: 'file',
      externalChange: false,
      externalRevision: 0,
    }
    bucket.tabs = [...bucket.tabs, tab]
    bucket.activeTabId = tab.id
    bucket.saveError = null
    this.commit()
    return tab.id
  }

  /**
   * Open (or activate) a plugin-defined custom tab. Caller provides a unique
   * `id` (recommended to include `root` so ids never collide across projects).
   */
  openCustom(options: OpenCustomTabOptions): string {
    const bucket = this.buckets.ensure(options.root)
    const existing = bucket.tabs.find((tab) => tab.id === options.id)
    if (existing) {
      if (bucket.activeTabId !== existing.id) {
        bucket.activeTabId = existing.id
        this.commit()
      }
      return existing.id
    }
    const tab: Tab = {
      id: options.id,
      root: options.root,
      path: options.path,
      relativePath: options.relativePath,
      name: options.name,
      extension: options.extension ?? null,
      handlerId: options.handlerId,
      mode: options.mode ?? 'view',
      dirty: false,
      size: options.size ?? 0,
      kind: options.kind,
      meta: options.meta,
      badge: options.badge,
      badgeTone: options.badgeTone,
      tooltip: options.tooltip,
    }
    bucket.tabs = [...bucket.tabs, tab]
    bucket.activeTabId = tab.id
    bucket.saveError = null
    this.commit()
    return tab.id
  }

  async closeTab(id: string, force = false, root?: string): Promise<boolean> {
    const located = this.locateTab(id, root)
    if (!located) return false
    if (
      !force &&
      located.tab.dirty &&
      !(await confirmAction(`Close "${located.tab.name}" without saving?`, {
        title: 'Unsaved Changes',
        okLabel: 'Close Without Saving',
        cancelLabel: 'Keep Open',
      }))
    ) {
      return false
    }
    // State may have changed while the native dialog was open.
    const current = this.locateTab(id, located.root)
    if (!current) return false
    const { bucket } = current
    const currentIndex = bucket.tabs.findIndex((item) => item.id === id)
    if (currentIndex < 0) return false
    bucket.tabs = bucket.tabs.filter((item) => item.id !== id)
    bucket.drafts.delete(id)
    bucket.selectionProviders.delete(id)
    bucket.pendingReveals.delete(id)
    bucket.revealHandlers.delete(id)
    if (bucket.activeTabId === id) {
      const next = bucket.tabs[Math.min(currentIndex, bucket.tabs.length - 1)]
      bucket.activeTabId = next ? next.id : null
    }
    this.commit()
    return true
  }

  async closeActive(): Promise<void> {
    const bucket = this.activeRoot ? this.buckets.get(this.activeRoot) : undefined
    if (bucket?.activeTabId) await this.closeTab(bucket.activeTabId, false, this.activeRoot ?? undefined)
  }

  async closeOthers(id: string, root?: string): Promise<void> {
    const located = this.locateTab(id, root)
    if (!located) return
    const { bucket } = located
    const others = bucket.tabs.filter((tab) => tab.id !== id)
    if (others.length === 0) return
    if (others.some((tab) => tab.dirty)) {
      const ok = await confirmAction('Close other tabs and discard unsaved changes?', {
        title: 'Unsaved Changes',
        okLabel: 'Close Others',
      })
      if (!ok) return
    }
    for (const tab of others) {
      bucket.drafts.delete(tab.id)
      bucket.selectionProviders.delete(tab.id)
      bucket.pendingReveals.delete(tab.id)
      bucket.revealHandlers.delete(tab.id)
    }
    bucket.tabs = bucket.tabs.filter((tab) => tab.id === id)
    bucket.activeTabId = id
    this.commit()
  }

  /** Close every tab at or below `pathPrefix` in the target project (after delete / rename). */
  async closeTabsUnder(pathPrefix: string, force = false, root?: string): Promise<boolean> {
    const targetRoot = root ?? this.activeRoot
    const bucket = targetRoot ? this.buckets.get(targetRoot) : undefined
    if (!bucket) return true
    const matches = (path: string): boolean => isPathWithin(path, pathPrefix)
    let affected = bucket.tabs.filter((tab) => matches(tab.path))
    if (affected.length === 0) return true
    if (!force && affected.some((tab) => tab.dirty)) {
      const ok = await confirmAction(
        `Close ${affected.length} tab${affected.length === 1 ? '' : 's'} with unsaved changes?`,
        { title: 'Unsaved Changes', okLabel: 'Close Without Saving', cancelLabel: 'Cancel' },
      )
      if (!ok) return false
      affected = bucket.tabs.filter((tab) => matches(tab.path))
      if (affected.length === 0) return true
    }
    const activeIndex = bucket.tabs.findIndex((tab) => tab.id === bucket.activeTabId)
    const remaining = bucket.tabs.filter((tab) => !matches(tab.path))
    for (const tab of affected) {
      bucket.drafts.delete(tab.id)
      bucket.selectionProviders.delete(tab.id)
      bucket.pendingReveals.delete(tab.id)
      bucket.revealHandlers.delete(tab.id)
    }
    bucket.tabs = remaining
    if (bucket.activeTabId && !remaining.some((tab) => tab.id === bucket.activeTabId)) {
      const next =
        remaining[Math.min(Math.max(activeIndex, 0), remaining.length - 1)] ??
        remaining[remaining.length - 1]
      bucket.activeTabId = next ? next.id : null
    }
    this.commit()
    return true
  }

  setActive(id: string, root?: string): void {
    const located = this.locateTab(id, root ?? this.activeRoot ?? undefined)
    if (!located) return
    if (located.bucket.activeTabId === id) return
    located.bucket.activeTabId = id
    this.commit()
  }

  setMode(id: string, mode: TabMode, root?: string): void {
    const located = this.locateTab(id, root)
    if (!located || located.tab.mode === mode) return
    if (mode === 'edit') {
      const handler = this.host.fileHandlers.get(located.tab.handlerId)
      if (!handler?.canEdit) return
    }
    this.updateTab(located.bucket, id, { mode })
    this.commit()
  }

  toggleMode(id: string, root?: string): void {
    const tab = this.getTab(id, root)
    if (!tab) return
    this.setMode(id, tab.mode === 'edit' ? 'view' : 'edit', tab.root)
  }

  toggleActiveMode(): void {
    const bucket = this.activeRoot ? this.buckets.get(this.activeRoot) : undefined
    if (bucket?.activeTabId) this.toggleMode(bucket.activeTabId, this.activeRoot ?? undefined)
  }

  // ---- content / dirty / external sync ------------------------------------

  /** Store keystrokes without notifying subscribers (high-frequency path). */
  setDraft(id: string, text: string, root?: string): void {
    const located = this.locateTab(id, root)
    if (!located) return
    located.bucket.drafts.set(id, text)
  }

  /** Called by viewers after loading the file from disk. */
  setLoadedContent(
    id: string,
    loaded: Pick<FileReadResult, 'content' | 'size' | 'version'>,
    root?: string,
  ): void {
    const located = this.locateTab(id, root)
    if (!located || !this.isFileTab(located.tab)) return
    const { tab } = located
    const { version } = loaded
    if (tab.dirty && tab.version !== undefined && tab.version !== version) {
      // Viewers re-read on every mount. The unsaved edits are still based on the
      // old version; adopting the new one here would hide the conflict from save.
      if (tab.externalChange) return
      this.updateTab(located.bucket, id, { externalChange: true })
    } else {
      if (tab.content === loaded.content && tab.size === loaded.size && tab.version === version) {
        return
      }
      this.updateTab(located.bucket, id, { content: loaded.content, size: loaded.size, version })
    }
    this.commit()
  }

  /** Only notify when the dirty flag actually flips. */
  setDirty(id: string, dirty: boolean, root?: string): void {
    const located = this.locateTab(id, root)
    if (!located) return
    // Back to the baseline: a leftover draft would shadow later disk reloads.
    if (!dirty) located.bucket.drafts.delete(id)
    if (located.tab.dirty === dirty) return
    const handler = this.host.fileHandlers.get(located.tab.handlerId)
    if (!handler?.canEdit) return
    this.updateTab(located.bucket, id, { dirty })
    this.commit()
  }

  /** Discard any unsaved draft and force the viewer to re-read from disk. */
  reloadTab(id: string, root?: string): void {
    const located = this.locateTab(id, root)
    if (!located || !this.isFileTab(located.tab)) return
    located.bucket.drafts.delete(id)
    this.updateTab(located.bucket, id, {
      dirty: false,
      externalChange: false,
      externalRevision: (located.tab.externalRevision ?? 0) + 1,
    })
    this.commit()
  }

  /** Keep the unsaved edits, rebased on what is on disk now so the next save goes through. */
  async dismissExternalChange(id: string, root?: string): Promise<void> {
    const located = this.locateTab(id, root)
    if (!located || !located.tab.externalChange) return
    const disk = await readTextFile(located.root, located.tab.path).catch(() => null)
    const current = this.locateTab(id, located.root)
    if (!current || !current.tab.externalChange) return
    if (!disk || disk.tooLarge || disk.binary) {
      // Nothing to rebase on; saving will still ask before overwriting.
      this.updateTab(current.bucket, id, { externalChange: false })
    } else {
      const dirty = current.tab.dirty && current.bucket.drafts.get(id) !== disk.content
      if (!dirty) current.bucket.drafts.delete(id)
      this.updateTab(current.bucket, id, {
        content: disk.content,
        size: disk.size,
        version: disk.version,
        dirty,
        externalChange: false,
      })
    }
    this.commit()
  }

  /**
   * Persist a tab via its handler's custom `save` hook if provided, otherwise
   * fall back to writing the UTF-8 draft for regular text file tabs.
   */
  async saveTab(id: string, root?: string): Promise<boolean> {
    const located = this.locateTab(id, root)
    if (!located) return false
    const key = saveKey(located.root, id)
    const previous = this.pendingSaves.get(key)
    const save = previous
      ? previous.catch(() => false).then(() => this.performSave(id, located.root))
      : this.performSave(id, located.root)
    this.pendingSaves.set(key, save)
    try {
      return await save
    } finally {
      if (this.pendingSaves.get(key) === save) this.pendingSaves.delete(key)
    }
  }

  /** Clear the saved draft, unless the user kept typing while the write was in flight. */
  private settleDraft(bucket: ProjectTabBucket, id: string, saved: string | undefined): boolean {
    const draft = bucket.drafts.get(id)
    if (draft !== undefined && draft !== saved) return false
    bucket.drafts.delete(id)
    return true
  }

  private async performSave(id: string, root: string): Promise<boolean> {
    const located = this.locateTab(id, root)
    if (!located) return false
    const { bucket, tab } = located
    const handler = this.host.fileHandlers.get(tab.handlerId)
    if (!handler?.canEdit) return false

    if (handler.save) {
      if (!tab.dirty) return false
      const draftAtSave = bucket.drafts.get(id)
      try {
        if (this.isFileTab(tab)) bucket.selfWrites.set(tab.path, Date.now())
        const result = await handler.save(this.host, tab)
        const current = this.locateTab(id, located.root)
        if (!current) return false
        const settled = this.settleDraft(current.bucket, id, draftAtSave)
        this.updateTab(current.bucket, id, {
          dirty: !settled,
          externalChange: false,
          version: result?.version,
          ...(result?.content !== undefined ? { content: result.content } : {}),
          ...(result?.size !== undefined ? { size: result.size } : {}),
        })
        current.bucket.saveError = null
        current.bucket.lastSavedAt = Date.now()
        this.commit()
        return true
      } catch (error) {
        bucket.selfWrites.delete(tab.path)
        bucket.saveError = error instanceof Error ? error.message : String(error)
        this.commit()
        return false
      }
    }

    if (!this.isFileTab(tab)) return false
    if (!tab.dirty && !bucket.drafts.has(id)) return false
    let text = bucket.drafts.get(id) ?? tab.content ?? ''
    let expectedVersion = tab.version ?? null
    let outcome: WriteResult
    for (;;) {
      bucket.selfWrites.set(tab.path, Date.now())
      try {
        outcome = await writeTextFile(tab.root, tab.path, text, expectedVersion)
      } catch (error) {
        bucket.selfWrites.delete(tab.path)
        bucket.saveError = error instanceof Error ? error.message : String(error)
        this.commit()
        return false
      }
      if (!outcome.conflict) break

      bucket.selfWrites.delete(tab.path)
      const overwrite = await confirmAction(
        `"${tab.name}" changed on disk since you opened it. Overwrite those changes with yours?`,
        { title: 'File Changed on Disk', danger: true, okLabel: 'Overwrite' },
      )
      const latest = this.locateTab(id, located.root)
      // Closed, or reloaded from disk, while the dialog was open.
      if (!latest || !latest.tab.dirty) return false
      if (!overwrite) {
        this.updateTab(latest.bucket, id, { externalChange: true })
        this.commit()
        return false
      }
      text = latest.bucket.drafts.get(id) ?? text
      // Only covers the version just confirmed; a newer change asks again.
      expectedVersion = outcome.version
    }
    // The tab (or its project) may have been closed while the write was in flight.
    const current = this.locateTab(id, located.root)
    if (!current) return false
    const settled = this.settleDraft(current.bucket, id, text)
    current.bucket.selfWrites.set(tab.path, Date.now())
    this.updateTab(current.bucket, id, {
      content: text,
      dirty: !settled,
      externalChange: false,
      size: outcome.size,
      version: outcome.version,
    })
    current.bucket.saveError = null
    current.bucket.lastSavedAt = Date.now()
    this.commit()
    return true
  }

  async saveActive(): Promise<boolean> {
    const bucket = this.activeRoot ? this.buckets.get(this.activeRoot) : undefined
    if (!bucket?.activeTabId) return false
    return this.saveTab(bucket.activeTabId, this.activeRoot ?? undefined)
  }

  clearSaveError(): void {
    const bucket = this.activeRoot ? this.buckets.get(this.activeRoot) : undefined
    if (!bucket?.saveError) return
    bucket.saveError = null
    this.commit()
  }
}
