import type { Context } from 'cordis'
import type { FileHandler } from '../../core/services/fileHandlers'

const MARKDOWN_EXTENSIONS = new Set(['md', 'mdx', 'markdown'])

const handler: FileHandler = {
  id: 'markdown',
  label: 'Markdown',
  priority: 50,
  canEdit: true,
  match(entry) {
    return !!entry.extension && MARKDOWN_EXTENSIONS.has(entry.extension.toLowerCase())
  },
  loadViewer() {
    return import('./MarkdownViewer').then((module) => ({ default: module.MarkdownViewer }))
  },
}

export const markdownPlugin = {
  name: 'farledge/viewer-markdown',
  inject: ['fileHandlers'],
  apply(ctx: Context) {
    ctx.fileHandlers.register(handler)
  },
}
