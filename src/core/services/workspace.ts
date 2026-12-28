import { Service, type Context, type Disposable, type Fiber } from 'cordis'
import type { FsChangedPayload } from '../ipc/fs'
import {
  canonicalizeRoot,
  createWindow,
  listenFsChanged,
  registerMediaRoot,
  setWatcherIgnorePatterns,
  unregisterMediaRoot,
  unwatchProject,
  watchProject,
} from '../ipc/fs'
import { basename, stripTrailingSep } from '../../lib/path'
import { SnapshotNotifier } from '../store'
import { resolveActiveIgnorePatterns, type WatcherSettings } from './settings'
import {
  listenWorkspacesChanged,
  sessionGetWorkspace,
  sessionListWorkspaces,
  sessionOpenWorkspaceInNewWindow,
  sessionRemoveWorkspace,
  sessionRenameWorkspace,
  sessionUpdateWindow,
  type SavedWorkspace,
  type WindowSession,
} from '../ipc/session'

export type { SavedWorkspace } from '../ipc/session'

export interface RecentProject {
  root: string
  name: string
  lastOpenedAt: number
}

export interface OpenProject {
  root: string
  name: string
  openedAt: number
}

export interface WorkspaceSnapshot {
  openProjects: OpenProject[]
  activeRoot: string | null
  expandedRoots: string[]
  activeWorkspaceId: string | null
  recent: RecentProject[]
  watcherErrors: Record<string, string>
  workspaces: SavedWorkspace[]
  workspaceNotice: string | null
  switcherOpen: boolean
}

const RECENT_KEY = 'farledge.recentProjects.v1'
const SESSION_KEY = 'farledge.session.v1'
const MAX_RECENT = 12

export interface WorkspaceSession {
  roots: string[]
  activeRoot: string | null
}

export function parseWorkspaceSession(raw: string | null): WorkspaceSession {
  const empty: WorkspaceSession = { roots: [], activeRoot: null }
  if (!raw) return empty
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty
    const data = parsed as { roots?: unknown; activeRoot?: unknown }
    const roots: string[] = []
    const seen = new Set<string>()
    if (Array.isArray(data.roots)) {
      for (const item of data.roots) {
        if (typeof item !== 'string' || item.length === 0) continue
        if (seen.has(item)) continue
        seen.add(item)
        roots.push(item)
      }
    }
    const activeRoot =
      typeof data.activeRoot === 'string' && roots.includes(data.activeRoot)
        ? data.activeRoot
        : (roots[0] ?? null)
    return { roots, activeRoot }
  } catch {
    return empty
  }
}

export function loadSession(): WorkspaceSession {
  try {
    return parseWorkspaceSession(globalThis.localStorage?.getItem(SESSION_KEY) ?? null)
  } catch {
    return { roots: [], activeRoot: null }
  }
}

export function persistSession(session: WorkspaceSession): void {
  try {
    globalThis.localStorage?.setItem(SESSION_KEY, JSON.stringify(session))
  } catch {
    // Storage may be unavailable (private mode); session persistence is best-effort.
  }
}

function displayName(root: string): string {
  return basename(root) || stripTrailingSep(root) || root
}

interface SessionWritePayload {
  roots: string[]
  activeRoot: string | null
  expandedRoots: string[]
  workspaceId: string | null
  key: string
}

function missingFoldersNotice(scope: string, total: number, missingCount: number): string {
  if (missingCount >= total) {
    return `None of the folders ${scope} could be opened. They may have been moved or deleted.`
  }
  return `${missingCount} of ${total} folders ${scope} could not be opened. They may have been moved or deleted.`
}

function rootSetKey(roots: readonly string[]): string {
  return [...new Set(roots.filter(Boolean))].sort().join('\0')
}

function loadRecent(): RecentProject[] {
  try {
    const raw = globalThis.localStorage?.getItem(RECENT_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (item): item is RecentProject =>
          !!item &&
          typeof item === 'object' &&
          typeof (item as RecentProject).root === 'string' &&
          typeof (item as RecentProject).name === 'string',
      )
      .map((item) => ({
        root: item.root,
        name: item.name,
        lastOpenedAt: typeof item.lastOpenedAt === 'number' ? item.lastOpenedAt : 0,
      }))
      .slice(0, MAX_RECENT)
  } catch {
    return []
  }
}

function persistRecent(recent: RecentProject[]): void {
  try {
    globalThis.localStorage?.setItem(RECENT_KEY, JSON.stringify(recent))
  } catch {
    // Storage may be unavailable (private mode); recent projects are best-effort.
  }
}

interface ProjectScopeConfig {
  root: string
  onFileChange: (payload: FsChangedPayload) => void
  onWatcherError: (message: string) => void
  waitForIgnoreSync: () => Promise<void>
}

/**
 * Pending watcher releases by root. Rust commands run concurrently, so reopening
 * a project must wait for the previous scope's unwatch; otherwise that late
 * unwatch would detach the new scope's watcher.
 */
const watchReleases = new Map<string, Promise<void>>()

/**
 * Pending media-root releases by root, so reopening a project waits for the
 * previous scope's unregister before registering the root again.
 */
const mediaRootReleases = new Map<string, Promise<void>>()

/**
 * Disposable per-project Cordis scope. Everything it starts (the Rust watcher
 * and the Tauri event subscription) is owned by `ctx.effect` and torn down
 * automatically when its fiber is disposed (project close or window unload).
 */
const projectScope = {
  name: 'farledge/project-scope',
  apply(ctx: Context, config: ProjectScopeConfig) {
    const { root, onFileChange, onWatcherError, waitForIgnoreSync } = config
    ctx.effect(() => {
      let disposed = false
      let unlisten: (() => void) | undefined
      let watching = false

      const start = async () => {
        await watchReleases.get(root)
        if (disposed) return
        await waitForIgnoreSync()
        if (disposed) return
        try {
          await watchProject(root)
          watching = true
        } catch (error) {
          if (!disposed) onWatcherError(`File watcher unavailable: ${String(error)}`)
        }
        if (disposed) return
        try {
          const off = await listenFsChanged((payload) => {
            if (payload.root === root) onFileChange(payload)
          })
          if (disposed) off()
          else unlisten = off
        } catch (error) {
          console.error('[farledge] failed to subscribe to fs-changed', error)
        }
      }

      const started = start()

      return async () => {
        disposed = true
        unlisten?.()
        unlisten = undefined
        const release = started.then(async () => {
          if (!watching) return
          watching = false
          try {
            await unwatchProject(root)
          } catch (error) {
            console.error('[farledge] failed to stop watcher', error)
          }
        })
        watchReleases.set(root, release)
        await release
        if (watchReleases.get(root) === release) watchReleases.delete(root)
      }
    }, `project-watch(${root})`)

    // Media streaming is independent of the watcher: register the canonical
    // root even if watching the project fails, and remove it on project close.
    ctx.effect(() => {
      let disposed = false
      const registration = (async () => {
        await mediaRootReleases.get(root)
        if (disposed) return null
        try {
          return await registerMediaRoot(root)
        } catch (error) {
          if (!disposed) console.error('[farledge] failed to register media root', error)
          return null
        }
      })()

      return async () => {
        disposed = true
        const release = registration.then(async (canonical) => {
          if (canonical === null) return
          try {
            await unregisterMediaRoot(canonical)
          } catch (error) {
            console.error('[farledge] failed to unregister media root', error)
          }
        })
        mediaRootReleases.set(root, release)
        await release
        if (mediaRootReleases.get(root) === release) mediaRootReleases.delete(root)
      }
    }, `project-media-root(${root})`)
  },
}

export class WorkspaceService extends Service {
  private readonly host: Context
  private openProjects: OpenProject[] = []
  private activeRoot: string | null = null
  private expandedRoots = new Set<string>()
  private activeWorkspaceId: string | null = null
  private batchOpening = false
  private recent: RecentProject[]
  private watcherErrors: Record<string, string> = {}
  private readonly projectFibers = new Map<string, Fiber>()
  private readonly openingInputs = new Map<string, Promise<void>>()
  private snapshot: WorkspaceSnapshot
  private watcherIgnoreKey: string | null = null
  private watcherIgnoreSync: Promise<void> = Promise.resolve()
  private persistSessionEnabled = false
  private lastPersistedKey: string | null = null
  private sessionWriteInFlight: Promise<void> | null = null
  private sessionWriteInFlightKey: string | null = null
  private queuedSessionWrite: SessionWritePayload | null = null
  private workspaces: SavedWorkspace[] = []
  private workspaceNotice: string | null = null
  private switcherOpen = false

  private readonly notifier = new SnapshotNotifier('workspace')
  private readonly activeListeners = new Set<(root: string | null) => void>()
  private readonly openListeners = new Set<(root: string) => void>()
  private readonly closeListeners = new Set<(root: string) => void>()
  private readonly changeListeners = new Set<(payload: FsChangedPayload) => void>()

  constructor(ctx: Context) {
    super(ctx, 'workspace')
    this.host = ctx
    this.recent = loadRecent()
    this.snapshot = {
      openProjects: [],
      activeRoot: null,
      expandedRoots: [],
      activeWorkspaceId: null,
      recent: this.recent,
      watcherErrors: {},
      workspaces: [],
      workspaceNotice: null,
      switcherOpen: false,
    }

    this.host.effect(
      () => () => {
        const fibers = [...this.projectFibers.values()]
        this.projectFibers.clear()
        for (const fiber of fibers) {
          void fiber.dispose().catch(() => undefined)
        }
      },
      'workspace:teardown-projects',
    )

    // Keep recent projects reasonably in sync between multiple windows.
    this.host.effect(() => {
      if (typeof window === 'undefined') return () => undefined
      const onStorage = (event: StorageEvent) => {
        if (event.key !== RECENT_KEY) return
        const next = loadRecent()
        if (JSON.stringify(next) === JSON.stringify(this.recent)) return
        this.recent = next
        this.commit()
      }
      window.addEventListener('storage', onStorage)
      return () => window.removeEventListener('storage', onStorage)
    }, 'workspace:recent-storage-sync')

    // Saved workspaces live in the Rust session store; stay live with other
    // windows (e.g. the startup EmptyState updates as soon as a window opens
    // or closes a multi-project workspace).
    this.host.effect(() => {
      let disposed = false
      let unlisten: (() => void) | undefined
      void listenWorkspacesChanged(() => {
        void this.refreshWorkspaces()
      })
        .then((off) => {
          if (disposed) off()
          else unlisten = off
        })
        .catch((error) => {
          console.error('[farledge] failed to subscribe to workspace changes', error)
        })
      return () => {
        disposed = true
        unlisten?.()
      }
    }, 'workspace:workspaces-sync')

    // Keep the Rust watcher's ignore matcher in sync with settings, including
    // changes arriving from another window through SettingsService.
    const settings = this.host.get('settings')
    if (settings) {
      this.syncWatcherIgnores(settings.getSnapshot().settings.watcher)
      this.host.effect(
        () =>
          settings.subscribe(() => {
            this.syncWatcherIgnores(settings.getSnapshot().settings.watcher)
          }),
        'workspace:watcher-ignore-sync',
      )
    }
  }

  private async waitForWatcherIgnoreSync(): Promise<void> {
    let pending = this.watcherIgnoreSync
    await pending
    while (pending !== this.watcherIgnoreSync) {
      pending = this.watcherIgnoreSync
      await pending
    }
  }

  private syncWatcherIgnores(watcher: WatcherSettings): void {
    const patterns = resolveActiveIgnorePatterns(watcher)
    const key = JSON.stringify(patterns)
    if (key === this.watcherIgnoreKey) return
    this.watcherIgnoreKey = key
    this.watcherIgnoreSync = this.watcherIgnoreSync
      .then(() => setWatcherIgnorePatterns(patterns))
      .catch((error) => {
        console.error('[farledge] failed to sync watcher ignore patterns', error)
      })
  }

  // ---- reactive state -----------------------------------------------------

  subscribe = (listener: () => void): (() => void) => this.notifier.subscribe(listener)

  getSnapshot = (): WorkspaceSnapshot => this.snapshot

  private commit(): void {
    this.snapshot = {
      openProjects: this.openProjects,
      activeRoot: this.activeRoot,
      expandedRoots: [...this.expandedRoots],
      activeWorkspaceId: this.activeWorkspaceId,
      recent: this.recent,
      watcherErrors: this.watcherErrors,
      workspaces: this.workspaces,
      workspaceNotice: this.workspaceNotice,
      switcherOpen: this.switcherOpen,
    }
    this.notifier.emit()
  }

  // ---- project lifecycle --------------------------------------------------

  async openProject(rootInput: string): Promise<void> {
    const key = stripTrailingSep(rootInput)
    const inflight = this.openingInputs.get(key)
    if (inflight) {
      await inflight
      return
    }
    const task = this.openProjectInternal(rootInput)
    this.openingInputs.set(key, task)
    try {
      await task
    } finally {
      if (this.openingInputs.get(key) === task) this.openingInputs.delete(key)
    }
  }

  private async openProjectInternal(rootInput: string): Promise<void> {
    let root = rootInput
    try {
      root = await canonicalizeRoot(rootInput)
    } catch {
      root = stripTrailingSep(rootInput)
    }

    const existing = this.openProjects.find((project) => project.root === root)
    if (existing) {
      this.rememberRecent(root)
      if (this.activeRoot !== root) {
        this.activeRoot = root
        this.commit()
        this.emitActiveChange(root)
        this.saveSession()
      } else {
        this.commit()
      }
      return
    }

    const opening: OpenProject = {
      root,
      name: displayName(root),
      openedAt: Date.now(),
    }
    this.openProjects = [...this.openProjects, opening]
    this.activeRoot = root
    if (!this.batchOpening) this.expandedRoots.add(root)
    this.rememberRecent(root)

    const fiber = this.host.plugin(projectScope, {
      root,
      onFileChange: (payload) => this.notifyChange(payload),
      onWatcherError: (message) => this.setWatcherError(root, message),
      waitForIgnoreSync: () => this.waitForWatcherIgnoreSync(),
    })
    this.projectFibers.set(root, fiber)
    void fiber.settle().then((settled) => {
      if (settled.state === 'FAILED') {
        console.error('[farledge] project scope failed', root, settled.reason)
      }
    })

    this.commit()
    this.emitProjectOpen(root)
    this.emitActiveChange(root)
    this.saveSession()
  }

  /** Activate an already-open project instantly. No other project is touched. */
  switchProject(root: string): void {
    if (this.activeRoot === root) return
    if (!this.openProjects.some((project) => project.root === root)) return
    this.activeRoot = root
    this.commit()
    this.emitActiveChange(root)
    this.saveSession()
  }

  /** Expand or collapse a single open project root in the Explorer. */
  setProjectExpanded(root: string, expanded: boolean): void {
    if (!this.openProjects.some((project) => project.root === root)) return
    const has = this.expandedRoots.has(root)
    if (has === expanded) return
    if (expanded) this.expandedRoots.add(root)
    else this.expandedRoots.delete(root)
    this.commit()
    this.saveSession()
  }

  /** Toggle the expanded state of a single open project root. */
  toggleProjectExpanded(root: string): void {
    this.setProjectExpanded(root, !this.expandedRoots.has(root))
  }

  /** Expand or collapse every open project root at once. */
  setAllProjectsExpanded(expanded: boolean): void {
    const next = expanded
      ? new Set(this.openProjects.map((project) => project.root))
      : new Set<string>()
    if (
      next.size === this.expandedRoots.size &&
      [...next].every((root) => this.expandedRoots.has(root))
    ) {
      return
    }
    this.expandedRoots = next
    this.commit()
    this.saveSession()
  }

  /** Opt in to persisting this window's open-project session. */
  enableSessionPersistence(): void {
    if (this.persistSessionEnabled) return
    this.persistSessionEnabled = true
    if (this.openProjects.length > 0) this.pushSession()
  }

  private flushSessionWrite(payload: SessionWritePayload): void {
    this.sessionWriteInFlightKey = payload.key
    const promise = sessionUpdateWindow(
      payload.roots,
      payload.activeRoot,
      payload.expandedRoots,
      payload.workspaceId,
    )
      .catch((error) => {
        if (this.lastPersistedKey === payload.key) this.lastPersistedKey = null
        console.error('[farledge] failed to persist window session', error)
      })
      .finally(() => {
        if (this.sessionWriteInFlight !== promise) return
        this.sessionWriteInFlight = null
        this.sessionWriteInFlightKey = null
        const next = this.queuedSessionWrite
        this.queuedSessionWrite = null
        if (next) this.flushSessionWrite(next)
      })
    this.sessionWriteInFlight = promise
  }

  private pushSession(): void {
    const roots = this.openProjects.map((project) => project.root)
    const activeRoot = this.activeRoot
    const expandedRoots = roots.filter((root) => this.expandedRoots.has(root))
    const workspaceId = this.activeWorkspaceId
    const key = JSON.stringify([roots, activeRoot, expandedRoots, workspaceId])
    if (key === this.lastPersistedKey) return
    this.lastPersistedKey = key
    if (this.sessionWriteInFlight && key === this.sessionWriteInFlightKey) {
      this.queuedSessionWrite = null
      return
    }
    const payload: SessionWritePayload = { roots, activeRoot, expandedRoots, workspaceId, key }
    if (this.sessionWriteInFlight) {
      this.queuedSessionWrite = payload
    } else {
      this.flushSessionWrite(payload)
    }
  }

  private saveSession(): void {
    if (!this.persistSessionEnabled) return
    this.pushSession()
  }

  private async activateRoot(preferred: string): Promise<void> {
    let match = this.openProjects.find((project) => project.root === preferred)
    if (!match) {
      try {
        const canonicalActive = await canonicalizeRoot(preferred)
        match = this.openProjects.find((project) => project.root === canonicalActive)
      } catch {
        // The saved active root is no longer accessible; keep the last opened project active.
      }
    }
    if (match) this.switchProject(match.root)
  }

  private async applyExpandedRoots(
    preferred: string[] | null | undefined,
  ): Promise<void> {
    if (!Array.isArray(preferred)) {
      this.expandedRoots = this.activeRoot ? new Set([this.activeRoot]) : new Set()
      this.commit()
      return
    }
    const openSet = new Set(this.openProjects.map((project) => project.root))
    const next = new Set<string>()
    for (const root of preferred) {
      if (!root) continue
      if (openSet.has(root)) {
        next.add(root)
        continue
      }
      try {
        const canonical = await canonicalizeRoot(root)
        if (openSet.has(canonical)) next.add(canonical)
      } catch {
        // Skip roots that are no longer accessible.
      }
    }
    this.expandedRoots = next
    this.commit()
  }

  private async withBatchSession(task: () => Promise<void>): Promise<void> {
    const wasEnabled = this.persistSessionEnabled
    const wasBatchOpening = this.batchOpening
    this.persistSessionEnabled = false
    this.batchOpening = true
    try {
      await task()
    } finally {
      this.batchOpening = wasBatchOpening
      this.persistSessionEnabled = wasEnabled
    }
  }

  /**
   * Open a batch of roots with intermediate persistence suppressed, then
   * activate the saved root and restore expansion state (defaulting to only
   * the active project expanded when no saved expansion state exists).
   */
  private async openRootsBatch(
    roots: string[],
    activeRoot: string | null,
    options?: {
      expandedRoots?: string[] | null
      workspaceId?: string | null
    },
  ): Promise<{ opened: number; missing: string[]; total: number }> {
    let opened = 0
    const missing: string[] = []
    const validRoots = roots.filter(Boolean)
    await this.withBatchSession(async () => {
      for (const root of validRoots) {
        let canonical: string
        try {
          canonical = await canonicalizeRoot(root)
        } catch {
          missing.push(root)
          continue
        }
        try {
          await this.openProject(canonical)
          opened += 1
        } catch (error) {
          console.error('[farledge] failed to restore project', root, error)
          missing.push(root)
        }
      }
      if (activeRoot) await this.activateRoot(activeRoot)
      await this.applyExpandedRoots(options?.expandedRoots)
      if (options && 'workspaceId' in options) {
        this.activeWorkspaceId = missing.length > 0 ? null : (options.workspaceId ?? null)
        this.commit()
      }
    })
    return { opened, missing, total: validRoots.length }
  }

  /**
   * Restore the legacy localStorage session. Inaccessible roots are skipped so
   * deleted or moved folders never enter the open project list.
   */
  async restoreSession(): Promise<number> {
    const session = loadSession()
    if (session.roots.length === 0) return 0
    await this.openRootsBatch(session.roots, session.activeRoot)
    this.saveSession()
    return this.openProjects.length
  }

  /** Restore a window session supplied by the Rust session store. */
  async restoreWindowSession(session: WindowSession): Promise<number> {
    const { opened, missing, total } = await this.openRootsBatch(
      session.roots,
      session.activeRoot,
      {
        expandedRoots: session.expandedRoots,
        workspaceId: session.workspaceId ?? null,
      },
    )
    if (missing.length > 0) {
      this.workspaceNotice = missingFoldersNotice(
        'from the previous session',
        total,
        missing.length,
      )
      this.activeWorkspaceId = null
      this.commit()
    }
    // Keep the saved session on disk if every folder is temporarily unavailable.
    if (!(missing.length > 0 && opened === 0)) {
      this.pushSession()
    }
    return opened
  }

  /** Migrate the legacy localStorage session once into the Rust session store. */
  async migrateLegacySession(): Promise<number> {
    const session = loadSession()
    if (session.roots.length === 0) return 0
    const { opened } = await this.openRootsBatch(session.roots, session.activeRoot)
    this.saveSession()
    return opened
  }

  // ---- saved multi-project workspaces -------------------------------------

  private applyWorkspaces(next: SavedWorkspace[]): void {
    if (JSON.stringify(next) === JSON.stringify(this.workspaces)) return
    this.workspaces = next
    this.commit()
  }

  async refreshWorkspaces(): Promise<void> {
    try {
      this.applyWorkspaces(await sessionListWorkspaces())
    } catch (error) {
      console.error('[farledge] failed to load workspaces', error)
    }
  }

  /**
   * Open every accessible folder of a saved workspace in this window. Missing
   * folders produce a notice; the saved workspace itself is never deleted.
   */
  async openWorkspace(id: string): Promise<number> {
    let workspace: SavedWorkspace | null = null
    try {
      workspace = await sessionGetWorkspace(id)
    } catch (error) {
      console.error('[farledge] failed to load workspace', error)
    }
    if (!workspace) {
      this.workspaceNotice = 'That workspace could not be found.'
      this.commit()
      return 0
    }

    const { opened, missing, total } = await this.openRootsBatch(
      workspace.roots,
      workspace.activeRoot,
      {
        expandedRoots: workspace.expandedRoots,
        workspaceId: workspace.id,
      },
    )
    this.workspaceNotice =
      missing.length > 0
        ? missingFoldersNotice(`in "${workspace.name}"`, total, missing.length)
        : null
    this.commit()
    this.pushSession()
    return opened
  }

  /**
   * Switch this window to a saved workspace: canonicalize all target roots
   * before closing anything, keep shared projects open, close non-target
   * projects, open the remaining targets, and persist the final state once.
   */
  async switchToWorkspace(id: string): Promise<number> {
    let workspace: SavedWorkspace | null = null
    try {
      workspace = await sessionGetWorkspace(id)
    } catch (error) {
      console.error('[farledge] failed to load workspace', error)
    }
    if (!workspace) {
      this.workspaceNotice = 'That workspace could not be found.'
      this.commit()
      return 0
    }

    const accessible: string[] = []
    const missing: string[] = []
    const seen = new Set<string>()
    for (const root of workspace.roots) {
      if (!root) continue
      try {
        const canonical = await canonicalizeRoot(root)
        if (seen.has(canonical)) continue
        seen.add(canonical)
        accessible.push(canonical)
      } catch {
        missing.push(root)
      }
    }

    if (accessible.length === 0) {
      this.workspaceNotice = `None of the folders in "${workspace.name}" could be opened. They may have been moved or deleted.`
      this.commit()
      return 0
    }

    const validRoots = workspace.roots.filter(Boolean)
    const accessibleSet = new Set(accessible)
    let opened = 0
    await this.withBatchSession(async () => {
      const toClose = this.openProjects
        .map((project) => project.root)
        .filter((root) => !accessibleSet.has(root))
      for (const root of toClose) {
        await this.closeProject(root)
      }
      for (const root of accessible) {
        try {
          await this.openProject(root)
          opened += 1
        } catch (error) {
          console.error('[farledge] failed to open workspace project', root, error)
        }
      }
      if (workspace.activeRoot) await this.activateRoot(workspace.activeRoot)
      await this.applyExpandedRoots(workspace.expandedRoots)
      this.activeWorkspaceId = missing.length > 0 ? null : workspace.id
    })

    this.workspaceNotice =
      missing.length > 0
        ? missingFoldersNotice(`in "${workspace.name}"`, validRoots.length, missing.length)
        : null
    this.commit()
    this.pushSession()
    return opened
  }

  // ---- workspaces switcher modal ------------------------------------------

  openSwitcher(): void {
    if (this.switcherOpen) return
    this.switcherOpen = true
    this.commit()
  }

  closeSwitcher(): void {
    if (!this.switcherOpen) return
    this.switcherOpen = false
    this.commit()
  }

  toggleSwitcher(): void {
    this.switcherOpen = !this.switcherOpen
    this.commit()
  }

  async openWorkspaceInNewWindow(id: string): Promise<string> {
    return sessionOpenWorkspaceInNewWindow(id)
  }

  async renameWorkspace(id: string, name: string): Promise<void> {
    const trimmed = name.trim()
    if (!trimmed) return
    try {
      const next = await sessionRenameWorkspace(id, trimmed)
      this.applyWorkspaces(next)
      const renamed = next.find((workspace) => workspace.id === id)
      const activeIsOtherPinned =
        this.activeWorkspaceId !== null &&
        this.activeWorkspaceId !== id &&
        next.some((workspace) => workspace.id === this.activeWorkspaceId && workspace.pinned)
      if (
        renamed &&
        !activeIsOtherPinned &&
        this.openProjects.length >= 2 &&
        rootSetKey(renamed.roots) ===
          rootSetKey(this.openProjects.map((project) => project.root))
      ) {
        this.activeWorkspaceId = id
        this.commit()
        this.saveSession()
      }
    } catch (error) {
      console.error('[farledge] failed to rename workspace', error)
      void this.refreshWorkspaces()
    }
  }

  async removeWorkspace(id: string): Promise<void> {
    try {
      this.applyWorkspaces(await sessionRemoveWorkspace(id))
      if (this.activeWorkspaceId === id) {
        this.activeWorkspaceId = null
        this.commit()
        this.saveSession()
      }
    } catch (error) {
      console.error('[farledge] failed to remove workspace', error)
      void this.refreshWorkspaces()
    }
  }

  clearWorkspaceNotice(): void {
    if (this.workspaceNotice === null) return
    this.workspaceNotice = null
    this.commit()
  }

  async closeProject(root?: string): Promise<void> {
    const target = root ?? this.activeRoot
    if (!target) return
    const index = this.openProjects.findIndex((project) => project.root === target)
    if (index < 0) {
      if (this.activeRoot === target) {
        this.activeRoot = null
        this.commit()
        this.emitActiveChange(null)
      }
      return
    }

    const wasActive = this.activeRoot === target
    this.openProjects = this.openProjects.filter((project) => project.root !== target)
    this.expandedRoots.delete(target)
    if (this.openProjects.length < 2) this.activeWorkspaceId = null
    if (this.watcherErrors[target] !== undefined) {
      const nextErrors = { ...this.watcherErrors }
      delete nextErrors[target]
      this.watcherErrors = nextErrors
    }
    if (wasActive) {
      const next =
        this.openProjects[Math.min(index, this.openProjects.length - 1)] ??
        this.openProjects[this.openProjects.length - 1] ??
        null
      this.activeRoot = next ? next.root : null
    }

    const fiber = this.projectFibers.get(target)
    this.projectFibers.delete(target)

    this.commit()
    this.emitProjectClose(target)
    if (wasActive) this.emitActiveChange(this.activeRoot)
    this.saveSession()

    if (fiber) {
      try {
        await fiber.dispose()
      } catch (error) {
        console.error('[farledge] failed to dispose project scope', target, error)
      }
    }
  }

  /** Dispose every open project (used for best-effort cleanup on window unload). */
  async closeAllProjects(): Promise<void> {
    const roots = this.openProjects.map((project) => project.root)
    if (roots.length === 0 && this.projectFibers.size === 0) return
    const fibers = [...this.projectFibers.values()]
    this.projectFibers.clear()
    this.openProjects = []
    this.activeRoot = null
    this.expandedRoots.clear()
    this.activeWorkspaceId = null
    this.watcherErrors = {}
    this.commit()
    for (const root of roots) this.emitProjectClose(root)
    this.emitActiveChange(null)
    await Promise.all(
      fibers.map(async (fiber) => {
        try {
          await fiber.dispose()
        } catch (error) {
          console.error('[farledge] failed to dispose project scope', error)
        }
      }),
    )
  }

  /** Open a brand-new native window (optionally seeded with a project). */
  openInNewWindow(root?: string): Promise<string> {
    return createWindow(root ?? null)
  }

  private rememberRecent(root: string): void {
    const entry: RecentProject = {
      root,
      name: displayName(root),
      lastOpenedAt: Date.now(),
    }
    this.recent = [entry, ...this.recent.filter((item) => item.root !== root)].slice(
      0,
      MAX_RECENT,
    )
    persistRecent(this.recent)
  }

  /** Re-read recent projects from storage (called when the empty state appears). */
  refreshRecent(): void {
    const next = loadRecent()
    if (JSON.stringify(next) === JSON.stringify(this.recent)) return
    this.recent = next
    this.commit()
  }

  removeRecent(root: string): void {
    const next = this.recent.filter((item) => item.root !== root)
    if (next.length === this.recent.length) return
    this.recent = next
    persistRecent(this.recent)
    this.commit()
  }

  // ---- lightweight subscriptions for plugins ------------------------------

  /** Active project changed (open / switch / close). */
  onActiveChange(listener: (root: string | null) => void): Disposable {
    this.activeListeners.add(listener)
    return () => {
      this.activeListeners.delete(listener)
    }
  }

  /** A new project scope was opened in this window. */
  onProjectOpen(listener: (root: string) => void): Disposable {
    this.openListeners.add(listener)
    return () => {
      this.openListeners.delete(listener)
    }
  }

  /** A project was closed: services clean up ONLY this project's state. */
  onProjectClose(listener: (root: string) => void): Disposable {
    this.closeListeners.add(listener)
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  /** Debounced filesystem change batches; payload.root identifies the project. */
  onChange(listener: (payload: FsChangedPayload) => void): Disposable {
    this.changeListeners.add(listener)
    return () => {
      this.changeListeners.delete(listener)
    }
  }

  /** Called from a project scope when the Rust watcher reports changes. */
  notifyChange(payload: FsChangedPayload): void {
    for (const listener of [...this.changeListeners]) {
      try {
        listener(payload)
      } catch (error) {
        console.error('[farledge] change listener failed', error)
      }
    }
  }

  private emitActiveChange(root: string | null): void {
    for (const listener of [...this.activeListeners]) {
      try {
        listener(root)
      } catch (error) {
        console.error('[farledge] active listener failed', error)
      }
    }
  }

  private emitProjectOpen(root: string): void {
    for (const listener of [...this.openListeners]) {
      try {
        listener(root)
      } catch (error) {
        console.error('[farledge] project open listener failed', error)
      }
    }
  }

  private emitProjectClose(root: string): void {
    for (const listener of [...this.closeListeners]) {
      try {
        listener(root)
      } catch (error) {
        console.error('[farledge] project close listener failed', error)
      }
    }
  }

  private setWatcherError(root: string, message: string): void {
    if (!this.openProjects.some((project) => project.root === root)) return
    this.watcherErrors = { ...this.watcherErrors, [root]: message }
    this.commit()
  }
}
