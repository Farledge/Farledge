export interface TreeSelection {
  projectRoot: string | null
  paths: readonly string[]
  anchor: string | null
}

export const EMPTY_SELECTION: TreeSelection = {
  projectRoot: null,
  paths: [],
  anchor: null,
}

export function hasSelectedPath(
  selection: TreeSelection,
  projectRoot: string,
  path: string,
): boolean {
  return selection.projectRoot === projectRoot && selection.paths.includes(path)
}

export function selectSingle(projectRoot: string, path: string): TreeSelection {
  return { projectRoot, paths: [path], anchor: path }
}

export function toggleSelection(
  selection: TreeSelection,
  projectRoot: string,
  path: string,
): TreeSelection {
  if (selection.projectRoot !== projectRoot) return selectSingle(projectRoot, path)
  if (selection.paths.includes(path)) {
    const remaining = selection.paths.filter((item) => item !== path)
    if (remaining.length === 0) return EMPTY_SELECTION
    return { projectRoot, paths: remaining, anchor: path }
  }
  return {
    projectRoot,
    paths: [...selection.paths, path],
    anchor: path,
  }
}

export function selectRange(
  selection: TreeSelection,
  projectRoot: string,
  targetPath: string,
  visiblePaths: readonly string[],
): TreeSelection {
  if (selection.projectRoot !== projectRoot || !selection.anchor) {
    return selectSingle(projectRoot, targetPath)
  }
  const anchorIndex = visiblePaths.indexOf(selection.anchor)
  const targetIndex = visiblePaths.indexOf(targetPath)
  if (anchorIndex === -1 || targetIndex === -1) {
    return selectSingle(projectRoot, targetPath)
  }
  const start = Math.min(anchorIndex, targetIndex)
  const end = Math.max(anchorIndex, targetIndex)
  return {
    projectRoot,
    paths: visiblePaths.slice(start, end + 1),
    anchor: selection.anchor,
  }
}

export function pruneSelectionUnder(
  selection: TreeSelection,
  projectRoot: string,
  removedPath: string,
  isWithin: (path: string, root: string) => boolean,
): TreeSelection {
  if (selection.projectRoot !== projectRoot) return selection
  const remaining = selection.paths.filter((path) => !isWithin(path, removedPath))
  if (remaining.length === 0) return EMPTY_SELECTION
  const anchor =
    selection.anchor && !remaining.includes(selection.anchor)
      ? (remaining[0] ?? null)
      : selection.anchor
  return { projectRoot, paths: remaining, anchor }
}

export function getOrderedSelectedPaths(
  selection: TreeSelection,
  projectRoot: string,
  visiblePaths: readonly string[],
): string[] {
  if (selection.projectRoot !== projectRoot) return []
  const selected = new Set(selection.paths)
  const ordered: string[] = []
  for (const path of visiblePaths) {
    if (!selected.has(path)) continue
    ordered.push(path)
    selected.delete(path)
  }
  for (const path of selection.paths) {
    if (!selected.has(path)) continue
    ordered.push(path)
    selected.delete(path)
  }
  return ordered
}
