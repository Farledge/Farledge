import { MessageSquareText } from 'lucide-react'
import type { Context } from 'cordis'
import type { AnnotationSide } from '../../core/services/annotations'
import type { Tab } from '../../core/services/tabs'
import { confirmAction } from '../../core/dialog'
import { copyToClipboard } from '../../lib/contextFormat'
import {
  formatAnnotationsJson,
  formatAnnotationsMarkdown,
  trimExcerpt,
} from '../../lib/annotationsFormat'
import { ReviewView } from './ReviewView'
import { ReviewStatusItem } from './ReviewStatusItem'

function projectNameFor(ctx: Context, root: string): string {
  const project = ctx.workspace
    .getSnapshot()
    .openProjects.find((item) => item.root === root)
  return project?.name ?? root.split('/').filter(Boolean).pop() ?? root
}

function resolveDiffSide(tab: Tab): AnnotationSide {
  const meta = tab.meta as
    | { side?: unknown; annotationSide?: unknown }
    | undefined
  if (
    meta?.side === 'original' ||
    meta?.side === 'diff-original' ||
    meta?.annotationSide === 'diff-original'
  ) {
    return 'diff-original'
  }
  // Side-by-side / unified diff tabs capture against the working-tree side by default.
  return 'diff-modified'
}

function resolveSide(tab: Tab): AnnotationSide {
  if (
    tab.kind === 'diff' ||
    tab.kind === 'conflict-diff' ||
    tab.handlerId === 'diff' ||
    tab.handlerId === 'conflict-diff'
  ) {
    return resolveDiffSide(tab)
  }
  if (tab.handlerId === 'markdown' && tab.mode === 'view') return 'markdown'
  return 'file'
}

function noteCountLabel(count: number): string {
  return `${count} review note${count === 1 ? '' : 's'}`
}

export const reviewPlugin = {
  name: 'farledge/review',
  inject: ['uiSlots', 'commands', 'annotations', 'tabs', 'workspace'],
  apply(ctx: Context) {
    ctx.uiSlots.registerSidebarView({
      id: 'review',
      title: 'Review',
      icon: MessageSquareText,
      order: 30,
      component: ReviewView,
    })

    ctx.uiSlots.registerStatusItem({
      id: 'review-count',
      align: 'right',
      order: 20,
      component: ReviewStatusItem,
    })

    ctx.commands.register({
      id: 'review.addAnnotation',
      title: 'Add Review Note',
      shortcut: 'Mod+Shift+M',
      run: () => {
        const tab = ctx.tabs.getActiveTab()
        if (!tab) {
          ctx.tabs.showNotice('Open a file to add a review note')
          return
        }
        const selection = ctx.tabs.getSelection(tab.id, tab.root)
        const startLine = Math.max(1, Math.floor(selection?.startLine ?? 1))
        const endLine = Math.max(startLine, Math.floor(selection?.endLine ?? startLine))
        const side = resolveSide(tab)
        const excerpt =
          selection?.hasSelection === true ? trimExcerpt(selection.getText()) : ''
        ctx.annotations.openComposer({
          root: tab.root,
          path: tab.path,
          relativePath: tab.relativePath,
          name: tab.name,
          extension: tab.extension,
          startLine,
          endLine,
          side,
          ...(excerpt ? { excerpt } : {}),
        })
      },
    })

    ctx.commands.register({
      id: 'review.copyMarkdown',
      title: 'Copy Review Feedback (Markdown)',
      run: async () => {
        const root = ctx.workspace.getSnapshot().activeRoot
        if (!root) return
        const items = ctx.annotations.getForProject(root)
        if (items.length === 0) {
          ctx.tabs.showNotice('No review notes to copy')
          return
        }
        const projectName = projectNameFor(ctx, root)
        const text = formatAnnotationsMarkdown(projectName, items)
        const ok = await copyToClipboard(text)
        ctx.tabs.showNotice(
          ok ? `Copied ${noteCountLabel(items.length)} as Markdown` : 'Could not copy to clipboard',
        )
      },
    })

    ctx.commands.register({
      id: 'review.copyJson',
      title: 'Copy Review Feedback (JSON)',
      run: async () => {
        const root = ctx.workspace.getSnapshot().activeRoot
        if (!root) return
        const items = ctx.annotations.getForProject(root)
        if (items.length === 0) {
          ctx.tabs.showNotice('No review notes to copy')
          return
        }
        const projectName = projectNameFor(ctx, root)
        const text = formatAnnotationsJson(projectName, root, items)
        const ok = await copyToClipboard(text)
        ctx.tabs.showNotice(
          ok ? `Copied ${noteCountLabel(items.length)} as JSON` : 'Could not copy to clipboard',
        )
      },
    })

    ctx.commands.register({
      id: 'review.clearAll',
      title: 'Clear Review Notes',
      run: async () => {
        const root = ctx.workspace.getSnapshot().activeRoot
        if (!root) return
        const items = ctx.annotations.getForProject(root)
        if (items.length === 0) {
          ctx.tabs.showNotice('No review notes to clear')
          return
        }
        const projectName = projectNameFor(ctx, root)
        const ok = await confirmAction(
          `Clear all ${noteCountLabel(items.length)} in "${projectName}"?`,
          { title: 'Clear Review Notes', okLabel: 'Clear', danger: true },
        )
        if (!ok) return
        ctx.annotations.clear(root)
        ctx.tabs.showNotice(`Cleared ${noteCountLabel(items.length)}`)
      },
    })
  },
}
