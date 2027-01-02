import type { ComponentType } from 'react'
import type { Context } from 'cordis'
import { GitCompareArrows } from 'lucide-react'
import type { FileHandler, HandlerIconProps } from '../../core/services/fileHandlers'
import { basename, formatDate } from '../../lib/format'
import { joinPath } from '../../lib/path'

export interface CompareTabMeta {
  /** ID of the checkpoint, or of the version in the history. */
  checkpoint: string
  createdMs: number | null
  /** As listed by the checkpoint or version. */
  path: string
  /** Set for the history. */
  history?: {
    /** The version to compare with, or `null` for the current file. */
    after: string | null
    afterMs: number | null
  }
}

/** Compare an earlier version of a file with the current or a later one. */
export function openCompareTab(ctx: Context, root: string, meta: CompareTabMeta): string {
  const name = basename(meta.path)
  const dot = name.lastIndexOf('.')
  return ctx.tabs.openCustom({
    id: `compare:${root}:${meta.checkpoint}:${meta.history?.after ?? ''}:${meta.path}`,
    root,
    handlerId: 'compare',
    path: joinPath(root, meta.path),
    relativePath: meta.path,
    name,
    extension: dot > 0 ? name.slice(dot + 1).toLowerCase() : null,
    kind: 'compare',
    meta,
    badge: 'Compare',
    badgeTone: 'info',
    tooltip: `${meta.path} · compared with ${formatDate(meta.createdMs)}`,
  })
}

const handler: FileHandler = {
  id: 'compare',
  label: 'Compare',
  priority: 0,
  canEdit: false,
  isFile: false,
  icon: GitCompareArrows as ComponentType<HandlerIconProps>,
  iconClassName: 'text-accent',
  statusLabel() {
    return 'Comparing'
  },
  match() {
    return false
  },
  loadViewer() {
    return import('./CompareViewer').then((module) => ({ default: module.CompareViewer }))
  },
}

export const comparePlugin = {
  name: 'farledge/compare',
  inject: ['fileHandlers', 'tabs'],
  apply(ctx: Context) {
    ctx.fileHandlers.register(handler)
  },
}
