import type { Context } from 'cordis'
import type { DirEntry, FsChangedPayload } from '../../core/ipc/fs'
import { SnapshotNotifier } from '../../core/store'
import { dirname } from '../../lib/format'
import { joinPath } from '../../lib/path'

export interface DirState {
  entries: DirEntry[]
  loading: boolean
  error: string | null
  loaded: boolean
}

export const EMPTY_DIR: DirState = { entries: [], loading: false, error: null, loaded: false }

/** Per-project tree cache kept alive while a project remains open in this window. */
export interface ProjectTreeCache {
  expanded: Set<string>
  dirs: Record<string, DirState>
  selectedDir: string | null
  tokens: Map<string, number>
  /** Cached directories whose listing is out of date; reloaded once they are visible. */
  staleDirs: Set<string>
}

export const projectTrees = new Map<string, ProjectTreeCache>()

/** Emits when directories went stale or finished loading. */
export const treeNotifier = new SnapshotNotifier('explorer-tree')

const revealRootListeners = new Set<(root: string) => void>()

export function ensureTreeCache(root: string): ProjectTreeCache {
  let cache = projectTrees.get(root)
  if (!cache) {
    cache = {
      expanded: new Set(),
      dirs: {},
      selectedDir: root,
      tokens: new Map(),
      staleDirs: new Set(),
    }
    projectTrees.set(root, cache)
  }
  return cache
}

export function markAllStale(cache: ProjectTreeCache): void {
  for (const dir of Object.keys(cache.dirs)) cache.staleDirs.add(dir)
}

/**
 * Take the stale directories that should be reloaded now. Collapsed ones stay
 * marked until they are expanded; ones already loading stay marked so they are
 * read once more afterwards, instead of piling up overlapping requests.
 */
export function takeReloadable(root: string): string[] {
  const cache = projectTrees.get(root)
  if (!cache || !cache.expanded.has(root)) return []
  const ready = [...cache.staleDirs].filter(
    (dir) => cache.expanded.has(dir) && !cache.dirs[dir]?.loading,
  )
  for (const dir of ready) cache.staleDirs.delete(dir)
  return ready
}

/**
 * Expand every ancestor directory of `relativePath` in a project's tree cache,
 * mark those directories stale so the Explorer reloads them, and select the
 * item's parent directory. Safe to call while the Explorer is unmounted: the
 * stale markers are flushed when it mounts.
 */
export function revealExplorerPath(
  root: string,
  relativePath: string,
): { selectedDir: string } {
  const cache = ensureTreeCache(root)
  const cleanRelative = relativePath.replace(/\\/g, '/').replace(/^\/+/, '')
  const parts = cleanRelative.split('/').filter(Boolean)
  let current = root
  cache.expanded.add(current)
  cache.staleDirs.add(current)
  for (const part of parts.slice(0, Math.max(0, parts.length - 1))) {
    current = joinPath(current, part)
    cache.expanded.add(current)
    cache.staleDirs.add(current)
  }
  const absolutePath = joinPath(root, cleanRelative)
  const selectedDir = parts.length === 0 ? root : dirname(absolutePath)
  cache.selectedDir = selectedDir
  for (const listener of revealRootListeners) listener(root)
  treeNotifier.emit()
  return { selectedDir }
}

function markChanged({ root, paths }: FsChangedPayload): void {
  const cache = projectTrees.get(root)
  if (!cache) return
  let marked = false
  for (const path of paths) {
    for (const dir of [path, dirname(path)]) {
      if (!cache.dirs[dir]) continue
      cache.staleDirs.add(dir)
      marked = true
    }
  }
  if (marked) treeNotifier.emit()
}

/**
 * Track changes for the lifetime of the plugin. The view is unmounted whenever
 * another sidebar is selected, so it cannot be the one listening.
 */
export function followWorkspace(ctx: Context): void {
  ctx.effect(() => {
    const onRevealRoot = (root: string) => {
      ctx.workspace.setProjectExpanded(root, true)
    }
    revealRootListeners.add(onRevealRoot)
    const offChange = ctx.workspace.onChange(markChanged)
    const offClose = ctx.workspace.onProjectClose((root) => {
      projectTrees.delete(root)
    })
    return () => {
      revealRootListeners.delete(onRevealRoot)
      offChange()
      offClose()
      projectTrees.clear()
    }
  }, 'explorer:follow-workspace')
}
