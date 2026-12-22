import type { Context } from 'cordis'
import type { DirEntry, FsChangedPayload } from '../../core/ipc/fs'
import { SnapshotNotifier } from '../../core/store'
import { dirname } from '../../lib/format'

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

export function ensureTreeCache(root: string): ProjectTreeCache {
  let cache = projectTrees.get(root)
  if (!cache) {
    cache = {
      expanded: new Set([root]),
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
    const offChange = ctx.workspace.onChange(markChanged)
    const offClose = ctx.workspace.onProjectClose((root) => {
      projectTrees.delete(root)
    })
    return () => {
      offChange()
      offClose()
      projectTrees.clear()
    }
  }, 'explorer:follow-workspace')
}
