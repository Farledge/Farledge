import type { ComponentType } from 'react'
import type { Context } from 'cordis'
import { GitCompare } from 'lucide-react'
import type { FileHandler, HandlerIconProps } from '../../core/services/fileHandlers'
import type { Tab, TabBadgeTone } from '../../core/services/tabs'
import type { GitDiffSection } from '../../core/ipc/git'
import { joinPath } from '../../lib/path'

export interface DiffTabMeta {
  repoPath: string
  relativePath: string | null
  section: GitDiffSection
}

export function diffSectionLabel(section: GitDiffSection): string {
  switch (section) {
    case 'staged':
      return 'Staged'
    case 'unstaged':
      return 'Unstaged'
    case 'untracked':
      return 'Untracked'
  }
}

function diffBadge(section: GitDiffSection): { label: string; tone: TabBadgeTone } {
  switch (section) {
    case 'staged':
      return { label: 'Staged', tone: 'accent' }
    case 'unstaged':
      return { label: 'WT', tone: 'warning' }
    case 'untracked':
      return { label: 'New', tone: 'info' }
  }
}

/** Open or activate a diff tab scoped to `root` so ids never collide across projects. */
export function openDiffTab(
  ctx: Context,
  root: string,
  item: { repoPath: string; relativePath: string | null; name: string },
  section: GitDiffSection,
): string {
  const meta: DiffTabMeta = {
    repoPath: item.repoPath,
    relativePath: item.relativePath,
    section,
  }
  const id = `diff:${root}:${section}:${item.repoPath}`
  const displayPath = item.relativePath ?? item.repoPath
  const absolutePath = joinPath(root, displayPath)
  const dot = item.name.lastIndexOf('.')
  const extension = dot > 0 ? item.name.slice(dot + 1).toLowerCase() : null
  const badge = diffBadge(section)

  return ctx.tabs.openCustom({
    id,
    root,
    handlerId: 'diff',
    path: absolutePath,
    relativePath: displayPath,
    name: item.name,
    extension,
    kind: 'diff',
    meta,
    badge: badge.label,
    badgeTone: badge.tone,
    tooltip: `${displayPath} · ${diffSectionLabel(section)} diff`,
  })
}

const handler: FileHandler = {
  id: 'diff',
  label: 'Diff',
  priority: 0,
  canEdit: false,
  isFile: false,
  icon: GitCompare as ComponentType<HandlerIconProps>,
  iconClassName: 'text-accent',
  statusLabel(tab: Tab) {
    const meta = tab.meta as DiffTabMeta | undefined
    return meta ? `${diffSectionLabel(meta.section)} diff` : 'Diff'
  },
  match() {
    return false
  },
  loadViewer() {
    return import('./DiffViewer').then((module) => ({ default: module.DiffViewer }))
  },
}

export const diffPlugin = {
  name: 'farledge/diff',
  inject: ['fileHandlers'],
  apply(ctx: Context) {
    ctx.fileHandlers.register(handler)
  },
}
