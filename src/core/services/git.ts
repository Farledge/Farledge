import { Service, type Context } from 'cordis'
import {
  gitCommit,
  gitDiscard,
  gitLog,
  gitStage,
  gitStatus,
  gitUnstage,
  type GitCommitSummary,
  type GitStatus,
  type GitStatusEntry,
} from '../ipc/git'

import { ProjectBuckets, SnapshotNotifier } from '../store'

export interface GitFileBadge {
  code: string
  label: string
  staged: boolean
  unstaged: boolean
  untracked: boolean
  conflicted: boolean
}

export interface GitSnapshot {
  status: GitStatus | null
  log: GitCommitSummary[]
  loading: boolean
  logLoading: boolean
  error: string | null
  actionError: string | null
  lastUpdatedAt: number | null
  /** Map from project-root-relative path to its status badge (O(1) lookup). */
  badges: ReadonlyMap<string, GitFileBadge>
  /** Total Git change count per already-loaded project root (for Explorer root rows). */
  changeCounts: ReadonlyMap<string, number>
}

interface ProjectGitBucket {
  root: string
  status: GitStatus | null
  log: GitCommitSummary[]
  loading: boolean
  logLoading: boolean
  error: string | null
  actionError: string | null
  lastUpdatedAt: number | null
  badges: ReadonlyMap<string, GitFileBadge>
  logHeadKey: string | null
  changeTimer: number | undefined
  stale: boolean
  /** Latest time a pending change-driven refresh may still be postponed to. */
  changeDeadline: number | null
  /** The `git status` currently running; never more than one per project. */
  refreshing: Promise<unknown> | null
  /** The single follow-up run shared by everyone who asked while one was running. */
  queued: Promise<void> | null
  queuedLog: boolean
  logSeq: number
}

const EMPTY_BADGES: ReadonlyMap<string, GitFileBadge> = new Map()
const EMPTY_COUNTS: ReadonlyMap<string, number> = new Map()
const CHANGE_DEBOUNCE_MS = 220
/** Keep refreshing during long builds instead of waiting for them to go quiet. */
const CHANGE_MAX_WAIT_MS = 1000

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

function statusWord(code: string): string {
  switch (code) {
    case 'M':
      return 'Modified'
    case 'A':
      return 'Added'
    case 'D':
      return 'Deleted'
    case 'R':
      return 'Renamed'
    case 'C':
      return 'Copied'
    case 'T':
      return 'Type changed'
    default:
      return 'Changed'
  }
}

export function describeGitEntry(entry: GitStatusEntry): string {
  if (entry.conflicted) return 'Conflicted'
  if (entry.untracked) return 'Untracked'
  if (entry.staged && entry.unstaged) {
    return `${statusWord(entry.indexStatus)} staged, ${statusWord(entry.worktreeStatus)} unstaged`
  }
  if (entry.staged) return `${statusWord(entry.indexStatus)} (staged)`
  if (entry.unstaged) return statusWord(entry.worktreeStatus)
  return 'Changed'
}

function buildBadges(status: GitStatus | null): ReadonlyMap<string, GitFileBadge> {
  if (!status?.isRepo) return EMPTY_BADGES
  const badges = new Map<string, GitFileBadge>()
  for (const entry of status.entries) {
    if (!entry.relativePath) continue
    badges.set(entry.relativePath, {
      code: entry.statusLabel,
      label: describeGitEntry(entry),
      staged: entry.staged,
      unstaged: entry.unstaged,
      untracked: entry.untracked,
      conflicted: entry.conflicted,
    })
  }
  return badges
}

function headKeyOf(status: GitStatus | null): string {
  if (!status) return 'none'
  if (!status.isRepo) return 'no-repo'
  return `${status.branch ?? ''}|${status.headOid ?? ''}|${status.upstream ?? ''}`
}

function createBucket(root: string): ProjectGitBucket {
  return {
    root,
    status: null,
    log: [],
    loading: false,
    logLoading: false,
    error: null,
    actionError: null,
    lastUpdatedAt: null,
    badges: EMPTY_BADGES,
    logHeadKey: null,
    changeTimer: undefined,
    stale: false,
    changeDeadline: null,
    refreshing: null,
    queued: null,
    queuedLog: false,
    logSeq: 0,
  }
}

export class GitService extends Service {
  static inject = ['workspace']

  private readonly host: Context
  private readonly buckets = new ProjectBuckets<ProjectGitBucket>((root) => createBucket(root))
  private activeRoot: string | null = null

  private snapshot: GitSnapshot = {
    status: null,
    log: [],
    loading: false,
    logLoading: false,
    error: null,
    actionError: null,
    lastUpdatedAt: null,
    badges: EMPTY_BADGES,
    changeCounts: EMPTY_COUNTS,
  }
  private readonly notifier = new SnapshotNotifier('git')

  constructor(ctx: Context) {
    super(ctx, 'git')
    this.host = ctx
    this.host.effect(() => {
      const offOpen = this.host.workspace.onProjectOpen((root) => {
        this.buckets.ensure(root)
        // Load immediately if active; otherwise defer until the user switches to it.
        if (this.activeRoot === root) {
          void this.refreshBucket(root, true)
        } else {
          const bucket = this.buckets.get(root)
          if (bucket) bucket.stale = true
        }
      })
      const offActive = this.host.workspace.onActiveChange((root) => {
        this.activeRoot = root
        if (root) {
          const bucket = this.buckets.ensure(root)
          if (!bucket.status || bucket.stale) {
            bucket.stale = false
            void this.refreshBucket(root, !bucket.status)
          }
        }
        this.publish()
      })
      const offClose = this.host.workspace.onProjectClose((root) => {
        const bucket = this.buckets.get(root)
        if (bucket) {
          this.clearBucketTimer(bucket)
          bucket.logSeq += 1
        }
        this.buckets.delete(root)
        if (this.activeRoot === root) this.activeRoot = null
        this.publish()
      })
      const offFiles = this.host.workspace.onChange((payload) => {
        this.scheduleRefresh(payload.root)
      })
      return () => {
        offOpen()
        offActive()
        offClose()
        offFiles()
        for (const bucket of this.buckets.values()) {
          this.clearBucketTimer(bucket)
          bucket.logSeq += 1
        }
        this.buckets.clear()
        this.activeRoot = null
      }
    }, 'git:follow-workspace')
  }

  // ---- reactive store -----------------------------------------------------

  subscribe = (listener: () => void): (() => void) => this.notifier.subscribe(listener)

  getSnapshot = (): GitSnapshot => this.snapshot

  private publish(): void {
    const bucket = this.activeRoot ? this.buckets.get(this.activeRoot) : undefined
    const changeCounts = new Map<string, number>()
    for (const [root, entry] of this.buckets.entries()) {
      if (entry.status?.isRepo) changeCounts.set(root, entry.status.entries.length)
    }
    this.snapshot = {
      status: bucket?.status ?? null,
      log: bucket?.log ?? [],
      loading: bucket?.loading ?? false,
      logLoading: bucket?.logLoading ?? false,
      error: bucket?.error ?? null,
      actionError: bucket?.actionError ?? null,
      lastUpdatedAt: bucket?.lastUpdatedAt ?? null,
      badges: bucket?.badges ?? EMPTY_BADGES,
      changeCounts,
    }
    this.notifier.emit()
  }

  private publishIfActive(root: string): void {
    if (this.activeRoot === root) this.publish()
  }

  private clearBucketTimer(bucket: ProjectGitBucket): void {
    bucket.changeDeadline = null
    if (bucket.changeTimer !== undefined) {
      window.clearTimeout(bucket.changeTimer)
      bucket.changeTimer = undefined
    }
  }

  private scheduleRefresh(root: string): void {
    const bucket = this.buckets.get(root)
    if (!bucket) return
    // Background projects stay lazy: mark dirty and refresh when activated.
    if (this.activeRoot !== root) {
      bucket.stale = true
      this.clearBucketTimer(bucket)
      return
    }
    const now = Date.now()
    const deadline = bucket.changeDeadline ?? now + CHANGE_MAX_WAIT_MS
    this.clearBucketTimer(bucket)
    bucket.changeDeadline = deadline
    bucket.changeTimer = window.setTimeout(() => {
      this.clearBucketTimer(bucket)
      if (this.buckets.get(root) !== bucket) return
      if (this.activeRoot !== root) {
        bucket.stale = true
        return
      }
      void this.refreshBucket(root)
    }, Math.max(0, Math.min(CHANGE_DEBOUNCE_MS, deadline - now)))
  }

  // ---- refresh ------------------------------------------------------------

  /**
   * Resolves once a status read that started after this call is in. Calls made
   * while one is running share a single follow-up run.
   */
  private refreshBucket(root: string, includeLog = false): Promise<void> {
    const bucket = this.buckets.get(root)
    if (!bucket) return Promise.resolve()
    if (!bucket.refreshing) return this.runRefresh(root, bucket, includeLog)
    bucket.queuedLog ||= includeLog
    bucket.queued ??= bucket.refreshing.then(() => {
      const withLog = bucket.queuedLog
      bucket.queued = null
      bucket.queuedLog = false
      return this.runRefresh(root, bucket, withLog)
    })
    return bucket.queued
  }

  private async runRefresh(
    root: string,
    bucket: ProjectGitBucket,
    includeLog: boolean,
  ): Promise<void> {
    if (this.buckets.get(root) !== bucket) return
    const run = this.refreshStatus(root, bucket, includeLog).catch((reason) => {
      console.error('[farledge] git refresh failed', reason)
      return false
    })
    bucket.refreshing = run
    const shouldLoadLog = await run
    // A queued run takes over the slot itself; clearing it would let another start.
    if (bucket.refreshing === run && !bucket.queued) bucket.refreshing = null
    if (shouldLoadLog) {
      await this.refreshLogBucket(
        root,
        bucket.log.length > 0 ? Math.max(40, bucket.log.length) : 40,
      )
    }
  }

  /** Returns whether the log needs reloading as well. */
  private async refreshStatus(
    root: string,
    bucket: ProjectGitBucket,
    includeLog: boolean,
  ): Promise<boolean> {
    const previousHeadKey = headKeyOf(bucket.status)
    bucket.loading = true
    this.publishIfActive(root)
    let status: GitStatus
    try {
      status = await gitStatus(root)
    } catch (reason) {
      if (this.buckets.get(root) !== bucket) return false
      bucket.error = errorText(reason)
      bucket.loading = false
      this.publishIfActive(root)
      return false
    }
    if (this.buckets.get(root) !== bucket) return false

    bucket.status = status
    bucket.error = null
    bucket.lastUpdatedAt = Date.now()
    bucket.badges = buildBadges(status)
    bucket.loading = false

    const shouldLoadLog =
      status.isRepo &&
      (includeLog || bucket.logHeadKey === null || previousHeadKey !== headKeyOf(status))
    if (!status.isRepo) {
      bucket.log = []
      bucket.logHeadKey = null
    }
    this.publishIfActive(root)
    return shouldLoadLog
  }

  private async refreshLogBucket(root: string, limit = 40): Promise<void> {
    const bucket = this.buckets.get(root)
    if (!bucket) return
    if (bucket.status && !bucket.status.isRepo) {
      if (bucket.log.length > 0) {
        bucket.log = []
        this.publishIfActive(root)
      }
      return
    }
    const seq = ++bucket.logSeq
    bucket.logLoading = true
    this.publishIfActive(root)
    try {
      const commits = await gitLog(root, limit)
      if (this.buckets.get(root) !== bucket || seq !== bucket.logSeq) return
      bucket.log = commits
      bucket.logLoading = false
      bucket.logHeadKey = headKeyOf(bucket.status)
      this.publishIfActive(root)
    } catch (reason) {
      if (this.buckets.get(root) !== bucket || seq !== bucket.logSeq) return
      bucket.logLoading = false
      bucket.actionError = errorText(reason)
      this.publishIfActive(root)
    }
  }

  /** Refresh the active project's status (optionally reloading log). */
  async refresh(includeLog = false): Promise<void> {
    const root = this.activeRoot
    if (!root) return
    await this.refreshBucket(root, includeLog)
  }

  async refreshLog(limit = 40): Promise<void> {
    const root = this.activeRoot
    if (!root) return
    await this.refreshLogBucket(root, limit)
  }

  // ---- mutations ----------------------------------------------------------

  private async runAction(root: string, action: () => Promise<unknown>): Promise<boolean> {
    const bucket = this.buckets.get(root)
    if (!bucket) return false
    bucket.actionError = null
    this.publishIfActive(root)
    try {
      await action()
    } catch (reason) {
      if (this.buckets.get(root) === bucket) {
        bucket.actionError = errorText(reason)
        this.publishIfActive(root)
      }
      return false
    }
    return true
  }

  async stage(repoPaths: string[]): Promise<boolean> {
    const root = this.activeRoot
    if (!root || repoPaths.length === 0) return false
    const ok = await this.runAction(root, () => gitStage(root, repoPaths))
    if (ok && this.buckets.has(root)) await this.refreshBucket(root)
    return ok
  }

  async unstage(repoPaths: string[]): Promise<boolean> {
    const root = this.activeRoot
    if (!root || repoPaths.length === 0) return false
    const ok = await this.runAction(root, () => gitUnstage(root, repoPaths))
    if (ok && this.buckets.has(root)) await this.refreshBucket(root)
    return ok
  }

  async discard(trackedPaths: string[], untrackedPaths: string[]): Promise<boolean> {
    const root = this.activeRoot
    if (!root || (trackedPaths.length === 0 && untrackedPaths.length === 0)) return false
    const ok = await this.runAction(root, () => gitDiscard(root, trackedPaths, untrackedPaths))
    if (ok && this.buckets.has(root)) await this.refreshBucket(root)
    return ok
  }

  async commit(message: string): Promise<boolean> {
    const root = this.activeRoot
    if (!root) return false
    const bucket = this.buckets.get(root)
    if (!bucket) return false
    if (!message.trim()) {
      bucket.actionError = 'Commit message cannot be empty'
      this.publishIfActive(root)
      return false
    }
    const ok = await this.runAction(root, () => gitCommit(root, message))
    if (ok && this.buckets.has(root)) {
      await this.refreshBucket(root, true)
    }
    return ok
  }

  clearActionError(): void {
    const root = this.activeRoot
    if (!root) return
    const bucket = this.buckets.get(root)
    if (!bucket?.actionError) return
    bucket.actionError = null
    this.publish()
  }
}
