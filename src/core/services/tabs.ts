import { Service, type Context } from 'cordis'
import type { DirEntry, FileReadResult, WriteResult } from '../ipc/fs'
import { readTextFile, writeTextFile } from '../ipc/fs'
import { confirmAction } from '../dialog'
import { isPathWithin } from '../../lib/path'
import { ProjectBuckets, SnapshotNotifier } from '../store'
import {
  collectPaneIds,
  createSingleLayout,
  findAdjacentPane,
  removeLeaf,
  splitLeaf,
  updateSplitRatio,
  type LayoutNode,
  type SplitDirection,
  type SplitSide,
} from './paneLayout'

export type { LayoutNode, SplitDirection, SplitSide } from './paneLayout'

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
  paneId?: string
}

export interface PaneSnapshot {
  id: string
  tabs: Tab[]
  activeTabId: string | null
}

export interface SplitPaneOptions {
  paneId?: string
  tabId?: string
  root?: string
  side?: SplitSide
  mode?: 'duplicate' | 'move' | 'empty'
}

export interface MoveTabOptions {
  sourcePaneId?: string
  targetIndex?: number
  splitDirection?: SplitDirection
  splitSide?: SplitSide
  root?: string
}

export interface DraftChangePayload {
  root: string
  tabId: string
  text: string
  sourcePaneId?: string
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
  panes: PaneSnapshot[]
  activePaneId: string
  layout: LayoutNode
  saveError: string | null
  lastSavedAt: number | null
  /** Transient status-bar notice (e.g. keyboard-shortcut confirmation). */
  notice: string | null
  /** Unsaved tab count per open project root (for project pills). */
  dirtyCounts: ReadonlyMap<string, number>
}

interface TabPaneState {
  id: string
  tabIds: string[]
  activeTabId: string | null
  /** Per-pane Read/Edit mode overrides so split views of one file stay independent. */
  modes: Map<string, TabMode>
}

interface ProjectTabBucket {
  tabs: Tab[]
  activeTabId: string | null
  panes: Map<string, TabPaneState>
  layout: LayoutNode
  activePaneId: string
  nextPaneSeq: number
  nextSplitSeq: number
  /** Latest unsaved editor text per tab id. Deliberately outside reactive snapshots. */
  drafts: Map<string, string>
  /** On-demand selection readers keyed by `${paneId}\0${tabId}`. */
  selectionProviders: Map<string, SelectionProvider>
  /** Pending line/range reveals for editors that have not mounted yet. */
  pendingReveals: Map<string, PendingReveal>
  /** Live line/range reveal handlers keyed by `${paneId}\0${tabId}`. */
  revealHandlers: Map<string, RevealHandler>
  /** Timestamps of recent in-app writes, whose watcher echoes need a content check. */
  selfWrites: Map<string, number>
  saveError: string | null
  lastSavedAt: number | null
}

const DEFAULT_PANE_ID = 'pane-1'
const DEFAULT_LAYOUT: LayoutNode = createSingleLayout(DEFAULT_PANE_ID)
const SELF_WRITE_WINDOW_MS = 1500
const EMPTY_DIRTY_COUNTS: ReadonlyMap<string, number> = new Map()
const EMPTY_PANES: PaneSnapshot[] = [{ id: DEFAULT_PANE_ID, tabs: [], activeTabId: null }]

const EMPTY_SNAPSHOT: TabsSnapshot = {
  root: null,
  tabs: [],
  activeTabId: null,
  panes: EMPTY_PANES,
  activePaneId: DEFAULT_PANE_ID,
  layout: DEFAULT_LAYOUT,
  saveError: null,
  lastSavedAt: null,
  notice: null,
  dirtyCounts: EMPTY_DIRTY_COUNTS,
}

function saveKey(root: string, id: string): string {
  return `${root}\0${id}`
}

function paneTabKey(paneId: string, tabId: string): string {
  return `${paneId}\0${tabId}`
}

function insertTabIdAt(
  tabIds: readonly string[],
  tabId: string,
  targetIndex: number | undefined,
): string[] {
  const existingIndex = tabIds.indexOf(tabId)
  const without = tabIds.filter((item) => item !== tabId)
  let insertAt: number
  if (targetIndex !== undefined) {
    const adjusted =
      existingIndex >= 0 && targetIndex > existingIndex ? targetIndex - 1 : targetIndex
    insertAt = Math.max(0, Math.min(without.length, adjusted))
  } else {
    insertAt = existingIndex >= 0 ? existingIndex : without.length
  }
  without.splice(insertAt, 0, tabId)
  return without
}

function createPaneState(id: string): TabPaneState {
  return {
    id,
    tabIds: [],
    activeTabId: null,
    modes: new Map(),
  }
}

function createBucket(): ProjectTabBucket {
  const pane = createPaneState(DEFAULT_PANE_ID)
  return {
    tabs: [],
    activeTabId: null,
    panes: new Map([[DEFAULT_PANE_ID, pane]]),
    layout: createSingleLayout(DEFAULT_PANE_ID),
    activePaneId: DEFAULT_PANE_ID,
    nextPaneSeq: 2,
    nextSplitSeq: 1,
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
  /** Non-reactive live-draft subscribers so split views of one file stay in sync. */
  private readonly draftListeners = new Set<(payload: DraftChangePayload) => void>()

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

  private getActivePane(bucket: ProjectTabBucket): TabPaneState {
    let pane = bucket.panes.get(bucket.activePaneId)
    if (!pane) {
      const first = bucket.panes.values().next().value
      if (first) {
        bucket.activePaneId = first.id
        return first
      }
      pane = createPaneState(DEFAULT_PANE_ID)
      bucket.panes.set(DEFAULT_PANE_ID, pane)
      bucket.layout = createSingleLayout(DEFAULT_PANE_ID)
      bucket.activePaneId = DEFAULT_PANE_ID
    }
    return pane
  }

  private effectiveTab(pane: TabPaneState, tab: Tab): Tab {
    const mode = pane.modes.get(tab.id) ?? tab.mode
    return mode === tab.mode ? tab : { ...tab, mode }
  }

  private syncActiveTabId(bucket: ProjectTabBucket): void {
    bucket.activeTabId = this.getActivePane(bucket).activeTabId
  }

  private isTabInOtherPane(bucket: ProjectTabBucket, tabId: string, excludePaneId: string): boolean {
    for (const pane of bucket.panes.values()) {
      if (pane.id !== excludePaneId && pane.tabIds.includes(tabId)) return true
    }
    return false
  }

  private deletePaneHandlersForTab(bucket: ProjectTabBucket, paneId: string, tabId: string): void {
    const key = paneTabKey(paneId, tabId)
    bucket.selectionProviders.delete(key)
    bucket.revealHandlers.delete(key)
  }

  private deleteAllHandlersForTab(bucket: ProjectTabBucket, tabId: string): void {
    for (const paneId of bucket.panes.keys()) {
      this.deletePaneHandlersForTab(bucket, paneId, tabId)
      bucket.pendingReveals.delete(paneTabKey(paneId, tabId))
    }
    bucket.selectionProviders.delete(tabId)
    bucket.revealHandlers.delete(tabId)
    bucket.pendingReveals.delete(tabId)
  }

  private removeTabCompletely(bucket: ProjectTabBucket, tabId: string): void {
    bucket.tabs = bucket.tabs.filter((item) => item.id !== tabId)
    bucket.drafts.delete(tabId)
    this.deleteAllHandlersForTab(bucket, tabId)
  }

  private removePaneAndFocusFallback(bucket: ProjectTabBucket, paneId: string): boolean {
    if (bucket.panes.size <= 1) return false
    const nextLayout = removeLeaf(bucket.layout, paneId)
    if (!nextLayout) return false
    const fallbackPaneId = findAdjacentPane(bucket.layout, paneId)
    bucket.panes.delete(paneId)
    bucket.layout = nextLayout
    if (bucket.activePaneId === paneId && fallbackPaneId && bucket.panes.has(fallbackPaneId)) {
      bucket.activePaneId = fallbackPaneId
    } else {
      this.getActivePane(bucket)
    }
    return true
  }

  private collapsePaneIfEmpty(bucket: ProjectTabBucket, paneId: string): void {
    if (bucket.panes.size <= 1) return
    const pane = bucket.panes.get(paneId)
    if (!pane || pane.tabIds.length > 0) return
    this.removePaneAndFocusFallback(bucket, paneId)
  }

  private syncBaseTabModeIfSingle(bucket: ProjectTabBucket, tabId: string): void {
    const holders: TabPaneState[] = []
    for (const pane of bucket.panes.values()) {
      if (pane.tabIds.includes(tabId)) holders.push(pane)
    }
    if (holders.length !== 1) return
    const effective = holders[0].modes.get(tabId)
    if (effective !== undefined) this.updateTab(bucket, tabId, { mode: effective })
  }

  private attachAndActivateTab(
    bucket: ProjectTabBucket,
    targetPane: TabPaneState,
    tabId: string,
  ): boolean {
    let changed = bucket.activePaneId !== targetPane.id
    bucket.activePaneId = targetPane.id
    if (!targetPane.tabIds.includes(tabId)) {
      targetPane.tabIds = [...targetPane.tabIds, tabId]
      changed = true
    }
    if (targetPane.activeTabId !== tabId) {
      targetPane.activeTabId = tabId
      changed = true
    }
    return changed
  }

  private removeTabFromPane(bucket: ProjectTabBucket, pane: TabPaneState, tabId: string): boolean {
    const index = pane.tabIds.indexOf(tabId)
    if (index < 0) return false
    pane.tabIds = pane.tabIds.filter((item) => item !== tabId)
    pane.modes.delete(tabId)
    this.deletePaneHandlersForTab(bucket, pane.id, tabId)
    bucket.pendingReveals.delete(paneTabKey(pane.id, tabId))
    if (pane.activeTabId === tabId) {
      pane.activeTabId = pane.tabIds[Math.min(index, pane.tabIds.length - 1)] ?? null
    }
    this.syncBaseTabModeIfSingle(bucket, tabId)
    return true
  }

  private findPaneHoldingTab(
    bucket: ProjectTabBucket,
    tabId: string,
    preferredPaneId?: string,
  ): TabPaneState | undefined {
    if (preferredPaneId) {
      const preferred = bucket.panes.get(preferredPaneId)
      if (preferred?.tabIds.includes(tabId)) return preferred
    }
    const active = this.getActivePane(bucket)
    if (active.tabIds.includes(tabId)) return active
    for (const pane of bucket.panes.values()) {
      if (pane.tabIds.includes(tabId)) return pane
    }
    return undefined
  }

  private commit(): void {
    const active = this.activeRoot ? this.buckets.get(this.activeRoot) : undefined
    const dirtyCounts = new Map<string, number>()
    for (const [root, bucket] of this.buckets.entries()) {
      dirtyCounts.set(
        root,
        bucket.tabs.reduce((count, tab) => (tab.dirty ? count + 1 : count), 0),
      )
    }
    if (active) this.syncActiveTabId(active)
    const tabById = new Map<string, Tab>()
    for (const tab of active?.tabs ?? []) tabById.set(tab.id, tab)
    const panes: PaneSnapshot[] = active
      ? [...active.panes.values()].map((pane) => ({
          id: pane.id,
          tabs: pane.tabIds
            .map((id) => tabById.get(id))
            .filter((tab): tab is Tab => Boolean(tab))
            .map((tab) => this.effectiveTab(pane, tab)),
          activeTabId: pane.activeTabId,
        }))
      : EMPTY_PANES
    this.snapshot = {
      root: this.activeRoot,
      tabs: active?.tabs ?? [],
      activeTabId: active?.activeTabId ?? null,
      panes,
      activePaneId: active?.activePaneId ?? DEFAULT_PANE_ID,
      layout: active?.layout ?? DEFAULT_LAYOUT,
      saveError: active?.saveError ?? null,
      lastSavedAt: active?.lastSavedAt ?? null,
      notice: this.notice,
      dirtyCounts,
    }
    this.notifier.emit()
  }

  /** Subscribe to live unsaved text updates without triggering React renders. */
  onDraftChange(listener: (payload: DraftChangePayload) => void): () => void {
    this.draftListeners.add(listener)
    return () => {
      this.draftListeners.delete(listener)
    }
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
    if (!bucket) return undefined
    const pane = this.getActivePane(bucket)
    if (!pane.activeTabId) return undefined
    const tab = bucket.tabs.find((item) => item.id === pane.activeTabId)
    return tab ? this.effectiveTab(pane, tab) : undefined
  }

  getDraft(id: string, root?: string): string | undefined {
    return this.locateTab(id, root)?.bucket.drafts.get(id)
  }

  private lookupPaneHandler<T>(
    map: Map<string, T>,
    bucket: ProjectTabBucket,
    tabId: string,
    paneId?: string,
  ): T | undefined {
    if (paneId) {
      return map.get(paneTabKey(paneId, tabId))
    }
    const activePane = bucket.panes.get(bucket.activePaneId)
    const preferredPane = activePane?.tabIds.includes(tabId)
      ? activePane
      : this.findPaneHoldingTab(bucket, tabId)
    if (preferredPane) {
      const scopedMatch = map.get(paneTabKey(preferredPane.id, tabId))
      if (scopedMatch) return scopedMatch
      const hasOtherScoped = [...bucket.panes.keys()].some(
        (id) => id !== preferredPane.id && map.has(paneTabKey(id, tabId)),
      )
      return hasOtherScoped ? undefined : map.get(tabId)
    }
    return map.get(tabId)
  }

  /**
   * Register (or clear) the on-demand selection reader for a tab. Kept outside
   * reactive snapshots so cursor movement never triggers React renders.
   */
  setSelectionProvider(
    id: string,
    provider: SelectionProvider | null,
    root?: string,
    paneId?: string,
  ): void {
    const located = this.locateTab(id, root)
    if (!located) return
    const key = paneId ? paneTabKey(paneId, id) : id
    if (provider) located.bucket.selectionProviders.set(key, provider)
    else located.bucket.selectionProviders.delete(key)
  }

  /** Read the live selection for a tab (defaults to the active tab). */
  getSelection(id?: string, root?: string, paneId?: string): TabSelection | null {
    const targetId = id ?? this.getActiveTab()?.id
    if (!targetId) return null
    const located = this.locateTab(targetId, root)
    if (!located) return null
    const provider = this.lookupPaneHandler(
      located.bucket.selectionProviders,
      located.bucket,
      targetId,
      paneId,
    )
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
  setRevealHandler(
    id: string,
    handler: RevealHandler | null,
    root?: string,
    paneId?: string,
  ): void {
    const located = this.locateTab(id, root)
    if (!located) return
    const key = paneId ? paneTabKey(paneId, id) : id
    if (handler) located.bucket.revealHandlers.set(key, handler)
    else located.bucket.revealHandlers.delete(key)
  }

  /**
   * Reveal a line/range in a tab. Calls the mounted editor immediately when
   * available, otherwise queues it so it runs once the editor mounts.
   */
  revealLine(
    id: string,
    startLine: number,
    endLine?: number,
    root?: string,
    paneId?: string,
  ): void {
    const located = this.locateTab(id, root)
    if (!located) return
    const { bucket } = located
    const handler = this.lookupPaneHandler(bucket.revealHandlers, bucket, id, paneId)
    const targetPaneId = paneId ?? this.findPaneHoldingTab(bucket, id)?.id ?? bucket.activePaneId
    if (handler) {
      bucket.pendingReveals.delete(paneTabKey(targetPaneId, id))
      bucket.pendingReveals.delete(id)
      try {
        handler(startLine, endLine)
      } catch (error) {
        console.error('[farledge] reveal handler failed', error)
      }
    } else {
      const key = paneId ? paneTabKey(paneId, id) : id
      bucket.pendingReveals.set(key, { startLine, endLine })
    }
  }

  /** Take (and clear) a pending reveal for a tab that just mounted its editor. */
  consumePendingReveal(id: string, root?: string, paneId?: string): PendingReveal | null {
    const located = this.locateTab(id, root)
    if (!located) return null
    const { bucket } = located
    if (paneId) {
      const scopedKey = paneTabKey(paneId, id)
      const scoped = bucket.pendingReveals.get(scopedKey)
      if (scoped) {
        bucket.pendingReveals.delete(scopedKey)
        return scoped
      }
      // Fall back to an unscoped reveal only when this is the active pane (or sole holder).
      if (bucket.activePaneId !== paneId && this.isTabInOtherPane(bucket, id, paneId)) {
        return null
      }
    }
    const pending = bucket.pendingReveals.get(id)
    if (!pending) return null
    bucket.pendingReveals.delete(id)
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

  openFile(root: string, entry: DirEntry, paneId?: string): string | null {
    if (entry.isDir) return null
    const bucket = this.buckets.ensure(root)
    const targetPane =
      (paneId && bucket.panes.get(paneId)) || this.getActivePane(bucket)
    const existing = bucket.tabs.find(
      (tab) => tab.kind === 'file' && tab.path === entry.path,
    )
    if (existing) {
      if (this.attachAndActivateTab(bucket, targetPane, existing.id)) this.commit()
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
    this.attachAndActivateTab(bucket, targetPane, tab.id)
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
    const targetPane =
      (options.paneId && bucket.panes.get(options.paneId)) || this.getActivePane(bucket)
    const existing = bucket.tabs.find((tab) => tab.id === options.id)
    if (existing) {
      if (this.attachAndActivateTab(bucket, targetPane, existing.id)) this.commit()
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
    this.attachAndActivateTab(bucket, targetPane, tab.id)
    bucket.saveError = null
    this.commit()
    return tab.id
  }

  // ---- pane lifecycle -----------------------------------------------------

  focusPane(paneId: string, root?: string): void {
    const targetRoot = root ?? this.activeRoot
    const bucket = targetRoot ? this.buckets.get(targetRoot) : undefined
    if (!bucket || !bucket.panes.has(paneId)) return
    if (bucket.activePaneId === paneId) return
    bucket.activePaneId = paneId
    this.commit()
  }

  focusAdjacentPane(offset: 1 | -1 = 1, root?: string): void {
    const targetRoot = root ?? this.activeRoot
    const bucket = targetRoot ? this.buckets.get(targetRoot) : undefined
    if (!bucket || bucket.panes.size <= 1) return
    const ordered = collectPaneIds(bucket.layout)
    if (ordered.length <= 1) return
    const index = ordered.indexOf(bucket.activePaneId)
    const nextIndex = ((index < 0 ? 0 : index) + offset + ordered.length) % ordered.length
    const nextPaneId = ordered[nextIndex]
    if (nextPaneId && nextPaneId !== bucket.activePaneId) {
      bucket.activePaneId = nextPaneId
      this.commit()
    }
  }

  setSplitRatio(splitId: string, ratio: number, root?: string): void {
    const targetRoot = root ?? this.activeRoot
    const bucket = targetRoot ? this.buckets.get(targetRoot) : undefined
    if (!bucket) return
    const nextLayout = updateSplitRatio(bucket.layout, splitId, ratio)
    if (nextLayout === bucket.layout) return
    bucket.layout = nextLayout
    this.commit()
  }

  splitPane(direction: SplitDirection, options: SplitPaneOptions = {}): string | null {
    const targetRoot = options.root ?? this.activeRoot
    const bucket = targetRoot ? this.buckets.get(targetRoot) : undefined
    if (!bucket) return null
    const sourcePane =
      (options.paneId && bucket.panes.get(options.paneId)) || this.getActivePane(bucket)
    const mode = options.mode ?? 'duplicate'
    const tabId = mode === 'empty' ? null : (options.tabId ?? sourcePane.activeTabId)
    const tab = tabId ? bucket.tabs.find((item) => item.id === tabId) : undefined

    const newPaneId = `pane-${bucket.nextPaneSeq++}`
    const splitId = `split-${bucket.nextSplitSeq++}`
    const newPane = createPaneState(newPaneId)

    if (tab) {
      const inheritedMode = sourcePane.modes.get(tab.id) ?? tab.mode
      // Pin both panes' modes explicitly when duplicating so toggling either stays isolated.
      if (!sourcePane.modes.has(tab.id)) sourcePane.modes.set(tab.id, inheritedMode)
      newPane.tabIds = [tab.id]
      newPane.activeTabId = tab.id
      newPane.modes.set(tab.id, inheritedMode)
      if (mode === 'move') {
        this.removeTabFromPane(bucket, sourcePane, tab.id)
      }
    }

    bucket.panes.set(newPaneId, newPane)
    bucket.layout = splitLeaf(
      bucket.layout,
      sourcePane.id,
      newPaneId,
      direction,
      splitId,
      options.side ?? 'second',
    )
    bucket.activePaneId = newPaneId
    this.commit()
    return newPaneId
  }

  async closePane(paneId: string, root?: string): Promise<boolean> {
    const targetRoot = root ?? this.activeRoot
    const bucket = targetRoot ? this.buckets.get(targetRoot) : undefined
    if (!bucket || bucket.panes.size <= 1) return false
    const pane = bucket.panes.get(paneId)
    if (!pane) return false

    const uniqueIds = pane.tabIds.filter(
      (id) => !this.isTabInOtherPane(bucket, id, paneId),
    )
    const uniqueDirty = bucket.tabs.filter(
      (tab) => tab.dirty && uniqueIds.includes(tab.id),
    )
    if (uniqueDirty.length > 0) {
      const ok = await confirmAction(
        uniqueDirty.length === 1
          ? `Close "${uniqueDirty[0].name}" without saving?`
          : `Close ${uniqueDirty.length} tabs with unsaved changes?`,
        {
          title: 'Unsaved Changes',
          okLabel: 'Close Without Saving',
          cancelLabel: 'Keep Open',
        },
      )
      if (!ok) return false
    }

    // Re-check after async dialog.
    const latestBucket = this.buckets.get(targetRoot!)
    if (!latestBucket || latestBucket.panes.size <= 1) return false
    const latestPane = latestBucket.panes.get(paneId)
    if (!latestPane) return false

    const tabsToCheck = [...latestPane.tabIds]
    latestPane.tabIds = []
    for (const tabId of tabsToCheck) {
      this.deletePaneHandlersForTab(latestBucket, paneId, tabId)
      latestBucket.pendingReveals.delete(paneTabKey(paneId, tabId))
      if (!this.isTabInOtherPane(latestBucket, tabId, paneId)) {
        this.removeTabCompletely(latestBucket, tabId)
      } else {
        this.syncBaseTabModeIfSingle(latestBucket, tabId)
      }
    }

    if (!this.removePaneAndFocusFallback(latestBucket, paneId)) return false
    this.commit()
    return true
  }

  moveTabToPane(tabId: string, targetPaneId: string, options: MoveTabOptions = {}): void {
    const targetRoot = options.root ?? this.activeRoot
    const bucket = targetRoot ? this.buckets.get(targetRoot) : undefined
    if (!bucket) return
    const tab = bucket.tabs.find((item) => item.id === tabId)
    if (!tab) return
    const targetPane = bucket.panes.get(targetPaneId)
    if (!targetPane) return
    const requestedSource = options.sourcePaneId ? bucket.panes.get(options.sourcePaneId) : undefined
    const sourcePane =
      requestedSource?.tabIds.includes(tabId)
        ? requestedSource
        : this.findPaneHoldingTab(bucket, tabId)
    if (!sourcePane) return

    const inheritedMode = sourcePane.modes.get(tabId) ?? tab.mode

    if (options.splitDirection) {
      // Avoid splitting the sole tab of a pane off onto itself.
      if (sourcePane.id === targetPane.id && sourcePane.tabIds.length <= 1) return
      const newPaneId = `pane-${bucket.nextPaneSeq++}`
      const splitId = `split-${bucket.nextSplitSeq++}`
      const newPane = createPaneState(newPaneId)
      newPane.tabIds = [tabId]
      newPane.activeTabId = tabId
      newPane.modes.set(tabId, inheritedMode)

      // Register the new pane before removing from source so syncBaseTabModeIfSingle
      // sees the true holder count and never flips the base tab mode prematurely.
      bucket.panes.set(newPaneId, newPane)
      this.removeTabFromPane(bucket, sourcePane, tabId)
      bucket.layout = splitLeaf(
        bucket.layout,
        targetPane.id,
        newPaneId,
        options.splitDirection,
        splitId,
        options.splitSide ?? 'second',
      )
      this.collapsePaneIfEmpty(bucket, sourcePane.id)
      bucket.activePaneId = newPaneId
      this.commit()
      return
    }

    if (sourcePane.id === targetPane.id) {
      if (options.targetIndex === undefined) {
        if (targetPane.activeTabId === tabId && bucket.activePaneId === targetPane.id) return
        targetPane.activeTabId = tabId
        bucket.activePaneId = targetPane.id
        this.commit()
        return
      }
      if (!targetPane.tabIds.includes(tabId)) return
      targetPane.tabIds = insertTabIdAt(targetPane.tabIds, tabId, options.targetIndex)
      targetPane.activeTabId = tabId
      bucket.activePaneId = targetPane.id
      this.commit()
      return
    }

    const targetAlreadyHadTab = targetPane.tabIds.includes(tabId)
    const targetMode = targetAlreadyHadTab
      ? (targetPane.modes.get(tabId) ?? tab.mode)
      : inheritedMode
    // Attach to target with an explicit mode override before removing from source
    // so syncBaseTabModeIfSingle sees the true holders and never drops target's mode.
    targetPane.tabIds = insertTabIdAt(targetPane.tabIds, tabId, options.targetIndex)
    targetPane.activeTabId = tabId
    targetPane.modes.set(tabId, targetMode)

    this.removeTabFromPane(bucket, sourcePane, tabId)
    this.collapsePaneIfEmpty(bucket, sourcePane.id)
    bucket.activePaneId = targetPane.id
    this.commit()
  }

  async closeTab(id: string, force = false, root?: string, paneId?: string): Promise<boolean> {
    const located = this.locateTab(id, root)
    if (!located) return false

    if (paneId) {
      const pane = located.bucket.panes.get(paneId)
      if (!pane || !pane.tabIds.includes(id)) return false
      if (this.isTabInOtherPane(located.bucket, id, paneId)) {
        this.removeTabFromPane(located.bucket, pane, id)
        this.collapsePaneIfEmpty(located.bucket, paneId)
        this.commit()
        return true
      }
    }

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

    if (paneId) {
      const currentPane = bucket.panes.get(paneId)
      if (!currentPane || !currentPane.tabIds.includes(id)) return false
      if (this.isTabInOtherPane(bucket, id, paneId)) {
        this.removeTabFromPane(bucket, currentPane, id)
        this.collapsePaneIfEmpty(bucket, paneId)
        this.commit()
        return true
      }
    }

    const currentIndex = bucket.tabs.findIndex((item) => item.id === id)
    if (currentIndex < 0) return false
    this.removeTabCompletely(bucket, id)

    for (const pane of [...bucket.panes.values()]) {
      if (this.removeTabFromPane(bucket, pane, id)) {
        this.collapsePaneIfEmpty(bucket, pane.id)
      }
    }
    this.commit()
    return true
  }

  async closeActive(): Promise<void> {
    const bucket = this.activeRoot ? this.buckets.get(this.activeRoot) : undefined
    if (!bucket) return
    const activePane = this.getActivePane(bucket)
    if (activePane.activeTabId) {
      await this.closeTab(
        activePane.activeTabId,
        false,
        this.activeRoot ?? undefined,
        activePane.id,
      )
    } else if (bucket.panes.size > 1) {
      await this.closePane(activePane.id, this.activeRoot ?? undefined)
    }
  }

  private async closeTabIdsInPane(
    root: string,
    paneId: string,
    resolveIds: (pane: TabPaneState) => string[],
    options: {
      confirmMessage: string
      okLabel: string
      anchorTabId?: string
      keepTabId?: string
      collapseIfEmpty?: boolean
    },
  ): Promise<void> {
    const initialBucket = this.buckets.get(root)
    const initialPane = initialBucket?.panes.get(paneId)
    if (!initialBucket || !initialPane) return
    const targetIds = resolveIds(initialPane)
    if (targetIds.length === 0) return

    const approvedIds = new Set(targetIds)
    const approvedDirtyIds = new Set<string>()
    for (const tab of initialBucket.tabs) {
      if (
        tab.dirty &&
        approvedIds.has(tab.id) &&
        !this.isTabInOtherPane(initialBucket, tab.id, paneId)
      ) {
        approvedDirtyIds.add(tab.id)
      }
    }
    const hadPrompt = approvedDirtyIds.size > 0
    if (hadPrompt) {
      const ok = await confirmAction(options.confirmMessage, {
        title: 'Unsaved Changes',
        okLabel: options.okLabel,
      })
      if (!ok) return
    }

    // Re-validate state after async dialog; never close tabs added or dirtied mid-prompt.
    const latestBucket = this.buckets.get(root)
    const latestPane = latestBucket?.panes.get(paneId)
    if (!latestBucket || !latestPane) return
    if (options.anchorTabId && !latestPane.tabIds.includes(options.anchorTabId)) return
    const latestIds = resolveIds(latestPane).filter((targetId) => {
      if (!approvedIds.has(targetId)) return false
      if (!hadPrompt) return true
      if (this.isTabInOtherPane(latestBucket, targetId, paneId)) return true
      const tab = latestBucket.tabs.find((item) => item.id === targetId)
      return !tab?.dirty || approvedDirtyIds.has(targetId)
    })
    if (latestIds.length === 0) return

    for (const targetId of latestIds) {
      this.removeTabFromPane(latestBucket, latestPane, targetId)
      if (!this.isTabInOtherPane(latestBucket, targetId, latestPane.id)) {
        this.removeTabCompletely(latestBucket, targetId)
      }
    }
    if (options.keepTabId && latestPane.tabIds.includes(options.keepTabId)) {
      latestPane.activeTabId = options.keepTabId
      latestBucket.activePaneId = latestPane.id
    }
    if (options.collapseIfEmpty) {
      this.collapsePaneIfEmpty(latestBucket, latestPane.id)
    }
    this.commit()
  }

  private async closeTabIdsInBucket(
    root: string,
    resolveIds: (bucket: ProjectTabBucket) => string[],
    options: {
      confirmMessage: string
      okLabel: string
      keepTabId?: string
    },
  ): Promise<void> {
    const initialBucket = this.buckets.get(root)
    if (!initialBucket) return
    const targetIds = resolveIds(initialBucket)
    if (targetIds.length === 0) return

    const approvedIds = new Set(targetIds)
    const approvedDirtyIds = new Set<string>()
    for (const tab of initialBucket.tabs) {
      if (tab.dirty && approvedIds.has(tab.id)) {
        approvedDirtyIds.add(tab.id)
      }
    }
    const hadPrompt = approvedDirtyIds.size > 0
    if (hadPrompt) {
      const ok = await confirmAction(options.confirmMessage, {
        title: 'Unsaved Changes',
        okLabel: options.okLabel,
      })
      if (!ok) return
    }

    // Re-validate state after async dialog; never close tabs added or dirtied mid-prompt.
    const latestBucket = this.buckets.get(root)
    if (!latestBucket) return
    if (options.keepTabId && !latestBucket.tabs.some((tab) => tab.id === options.keepTabId)) {
      return
    }
    const latestIds = resolveIds(latestBucket).filter((targetId) => {
      if (!approvedIds.has(targetId)) return false
      if (!hadPrompt) return true
      const tab = latestBucket.tabs.find((item) => item.id === targetId)
      return !tab?.dirty || approvedDirtyIds.has(targetId)
    })
    if (latestIds.length === 0) return

    for (const targetId of latestIds) {
      this.removeTabCompletely(latestBucket, targetId)
    }
    for (const pane of [...latestBucket.panes.values()]) {
      for (const targetId of latestIds) {
        this.removeTabFromPane(latestBucket, pane, targetId)
      }
      this.collapsePaneIfEmpty(latestBucket, pane.id)
    }
    if (options.keepTabId) {
      const holder = this.findPaneHoldingTab(latestBucket, options.keepTabId)
      if (holder) {
        holder.activeTabId = options.keepTabId
        latestBucket.activePaneId = holder.id
      }
    }
    this.commit()
  }

  private resolveExplicitPane(
    bucket: ProjectTabBucket,
    id: string,
    paneId?: string,
  ): TabPaneState | undefined {
    if (paneId !== undefined) {
      const explicit = bucket.panes.get(paneId)
      return explicit?.tabIds.includes(id) ? explicit : undefined
    }
    return this.findPaneHoldingTab(bucket, id)
  }

  async closeOthers(id: string, root?: string, paneId?: string): Promise<void> {
    const located = this.locateTab(id, root)
    if (!located) return
    const { bucket } = located

    if (paneId !== undefined) {
      const targetPane = this.resolveExplicitPane(bucket, id, paneId)
      if (!targetPane) return
      await this.closeTabIdsInPane(
        located.root,
        targetPane.id,
        (pane) => (pane.tabIds.includes(id) ? pane.tabIds.filter((item) => item !== id) : []),
        {
          confirmMessage: 'Close other tabs and discard unsaved changes?',
          okLabel: 'Close Others',
          anchorTabId: id,
          keepTabId: id,
        },
      )
      return
    }

    await this.closeTabIdsInBucket(
      located.root,
      (latestBucket) =>
        latestBucket.tabs.filter((tab) => tab.id !== id).map((tab) => tab.id),
      {
        confirmMessage: 'Close other tabs and discard unsaved changes?',
        okLabel: 'Close Others',
        keepTabId: id,
      },
    )
  }

  async closeLeft(id: string, root?: string, paneId?: string): Promise<void> {
    const located = this.locateTab(id, root)
    if (!located) return
    const targetPane = this.resolveExplicitPane(located.bucket, id, paneId)
    if (!targetPane) return
    await this.closeTabIdsInPane(
      located.root,
      targetPane.id,
      (pane) => {
        const index = pane.tabIds.indexOf(id)
        return index > 0 ? pane.tabIds.slice(0, index) : []
      },
      {
        confirmMessage: 'Close tabs to the left and discard unsaved changes?',
        okLabel: 'Close to the Left',
        anchorTabId: id,
      },
    )
  }

  async closeRight(id: string, root?: string, paneId?: string): Promise<void> {
    const located = this.locateTab(id, root)
    if (!located) return
    const targetPane = this.resolveExplicitPane(located.bucket, id, paneId)
    if (!targetPane) return
    await this.closeTabIdsInPane(
      located.root,
      targetPane.id,
      (pane) => {
        const index = pane.tabIds.indexOf(id)
        return index >= 0 && index < pane.tabIds.length - 1 ? pane.tabIds.slice(index + 1) : []
      },
      {
        confirmMessage: 'Close tabs to the right and discard unsaved changes?',
        okLabel: 'Close to the Right',
        anchorTabId: id,
      },
    )
  }

  async closeAll(root?: string, paneId?: string): Promise<void> {
    const targetRoot = root ?? this.activeRoot
    const bucket = targetRoot ? this.buckets.get(targetRoot) : undefined
    if (!targetRoot || !bucket) return

    if (paneId !== undefined) {
      if (!bucket.panes.has(paneId)) return
      await this.closeTabIdsInPane(
        targetRoot,
        paneId,
        (pane) => [...pane.tabIds],
        {
          confirmMessage: 'Close all tabs and discard unsaved changes?',
          okLabel: 'Close All',
          collapseIfEmpty: true,
        },
      )
      return
    }

    await this.closeTabIdsInBucket(
      targetRoot,
      (latestBucket) => latestBucket.tabs.map((tab) => tab.id),
      {
        confirmMessage: 'Close all tabs and discard unsaved changes?',
        okLabel: 'Close All',
      },
    )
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
    const affectedIds = new Set(affected.map((tab) => tab.id))
    for (const tabId of affectedIds) {
      this.removeTabCompletely(bucket, tabId)
    }
    for (const pane of [...bucket.panes.values()]) {
      for (const tabId of affectedIds) {
        this.removeTabFromPane(bucket, pane, tabId)
      }
      this.collapsePaneIfEmpty(bucket, pane.id)
    }
    this.commit()
    return true
  }

  setActive(id: string, root?: string, paneId?: string): void {
    const located = this.locateTab(id, root ?? this.activeRoot ?? undefined)
    if (!located) return
    const { bucket } = located
    const targetPane = this.findPaneHoldingTab(bucket, id, paneId)
    if (!targetPane) return
    if (bucket.activePaneId === targetPane.id && targetPane.activeTabId === id) return
    targetPane.activeTabId = id
    bucket.activePaneId = targetPane.id
    this.commit()
  }

  setMode(id: string, mode: TabMode, root?: string, paneId?: string): void {
    const located = this.locateTab(id, root)
    if (!located) return
    const { bucket, tab } = located
    const targetPane = this.findPaneHoldingTab(bucket, id, paneId)
    if (mode === 'edit') {
      const handler = this.host.fileHandlers.get(tab.handlerId)
      if (!handler?.canEdit) return
    }
    if (targetPane) {
      const currentMode = targetPane.modes.get(id) ?? tab.mode
      if (currentMode === mode) return
      targetPane.modes.set(id, mode)
      // Only mirror onto the base tab when no other pane shares it; otherwise
      // another pane without an override would inherit this pane's mode.
      if (!this.isTabInOtherPane(bucket, id, targetPane.id)) {
        this.updateTab(bucket, id, { mode })
      }
      this.commit()
      return
    }
    if (tab.mode === mode) return
    this.updateTab(bucket, id, { mode })
    this.commit()
  }

  toggleMode(id: string, root?: string, paneId?: string): void {
    const located = this.locateTab(id, root)
    if (!located) return
    const pane = this.findPaneHoldingTab(located.bucket, id, paneId)
    const currentMode = pane?.modes.get(id) ?? located.tab.mode
    this.setMode(id, currentMode === 'edit' ? 'view' : 'edit', located.root, pane?.id)
  }

  toggleActiveMode(): void {
    const bucket = this.activeRoot ? this.buckets.get(this.activeRoot) : undefined
    if (!bucket) return
    const activePane = this.getActivePane(bucket)
    if (activePane.activeTabId) {
      this.toggleMode(activePane.activeTabId, this.activeRoot ?? undefined, activePane.id)
    }
  }

  // ---- content / dirty / external sync ------------------------------------

  /** Store keystrokes without notifying subscribers (high-frequency path). */
  setDraft(id: string, text: string, root?: string, sourcePaneId?: string): void {
    const located = this.locateTab(id, root)
    if (!located) return
    located.bucket.drafts.set(id, text)
    if (this.draftListeners.size > 0) {
      const payload: DraftChangePayload = {
        root: located.root,
        tabId: id,
        text,
        sourcePaneId,
      }
      for (const listener of [...this.draftListeners]) {
        try {
          listener(payload)
        } catch (error) {
          console.error('[farledge] draft listener failed', error)
        }
      }
    }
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
