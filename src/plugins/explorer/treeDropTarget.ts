import type { DirEntry } from '../../core/ipc/fs'

export interface DropTarget {
  projectRoot: string
  dir: string
}

export function physicalToCssPoint(
  position: { x: number; y: number },
  devicePixelRatio: number,
): { x: number; y: number } {
  const ratio =
    Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1
  return { x: position.x / ratio, y: position.y / ratio }
}

/**
 * macOS wry drag events report positions in logical points (CSS pixels), while
 * other platforms report physical pixels. Avoid dividing macOS coordinates by
 * the Retina devicePixelRatio or drops land far above the intended row.
 */
export function dragDropPositionToCssPoint(
  position: { x: number; y: number },
  devicePixelRatio: number,
  isMac: boolean,
): { x: number; y: number } {
  if (isMac) return { x: position.x, y: position.y }
  return physicalToCssPoint(position, devicePixelRatio)
}

export function formatImportNotice(
  verb: 'Pasted' | 'Imported',
  entries: readonly Pick<DirEntry, 'name'>[],
): string {
  if (entries.length === 1) {
    return `${verb} "${entries[0]?.name ?? ''}"`
  }
  return `${verb} ${entries.length} items`
}

export function resolveDropTargetFromElement(
  element: Element | null,
  scroller: HTMLElement | null,
  activeRoot: string | null,
): DropTarget | null {
  const hit = element?.closest<HTMLElement>('[data-drop-dir][data-drop-project]')
  if (hit) {
    const projectRoot = hit.dataset.dropProject
    const dir = hit.dataset.dropDir
    if (projectRoot && dir) return { projectRoot, dir }
  }
  if (element && scroller && scroller.contains(element) && activeRoot) {
    return { projectRoot: activeRoot, dir: activeRoot }
  }
  return null
}

export function isSameDropTarget(a: DropTarget | null, b: DropTarget | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.projectRoot === b.projectRoot && a.dir === b.dir
}
