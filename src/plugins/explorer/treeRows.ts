import type { DirEntry } from '../../core/ipc/fs'
import { EMPTY_DIR, type ProjectTreeCache } from './treeCache'

export interface CreateTarget {
  projectRoot: string
  parentDir: string
  isDir: boolean
}

export interface RenameTarget {
  projectRoot: string
  path: string
}

/** One line of the tree. Every kind is drawn at the same height (see VirtualRows). */
export type TreeRow = { key: string; depth: number } & (
  | { kind: 'entry'; entry: DirEntry; open: boolean }
  | { kind: 'create'; isDir: boolean }
  | { kind: 'rename'; entry: DirEntry }
  | { kind: 'loading' }
  | { kind: 'empty'; isRoot: boolean }
  | { kind: 'error'; dir: string; isRoot: boolean; message: string }
  | { kind: 'refreshFailed'; message: string }
)

/** Flatten the expanded part of a project's tree into display order. */
export function buildTreeRows(
  cache: ProjectTreeCache,
  projectRoot: string,
  creating: CreateTarget | null,
  renaming: RenameTarget | null,
): TreeRow[] {
  const rows: TreeRow[] = []
  const createIn = creating?.projectRoot === projectRoot ? creating : null
  const renamePath = renaming?.projectRoot === projectRoot ? renaming.path : null

  const visit = (dir: string, depth: number) => {
    const state = cache.dirs[dir] ?? EMPTY_DIR
    const isRoot = dir === projectRoot
    const creatingHere = createIn?.parentDir === dir

    if (createIn && creatingHere) {
      const { isDir } = createIn
      rows.push({ kind: 'create', key: `create:${dir}:${isDir ? 'dir' : 'file'}`, depth, isDir })
    }
    if (state.error && state.entries.length === 0) {
      rows.push({ kind: 'error', key: `error:${dir}`, depth, dir, isRoot, message: state.error })
    }
    if (!state.loaded && state.loading) {
      rows.push({ kind: 'loading', key: `loading:${dir}`, depth })
    } else if (state.loaded && !state.loading && state.entries.length === 0 && !creatingHere) {
      rows.push({ kind: 'empty', key: `empty:${dir}`, depth, isRoot })
    }

    for (const entry of state.entries) {
      if (entry.path === renamePath) {
        rows.push({ kind: 'rename', key: `rename:${entry.path}`, depth, entry })
        continue
      }
      const open = entry.isDir && cache.expanded.has(entry.path)
      rows.push({ kind: 'entry', key: entry.path, depth, entry, open })
      if (open) visit(entry.path, depth + 1)
    }

    if (state.error && state.entries.length > 0) {
      rows.push({ kind: 'refreshFailed', key: `stale-error:${dir}`, depth, message: state.error })
    }
  }

  visit(projectRoot, 1)
  return rows
}
