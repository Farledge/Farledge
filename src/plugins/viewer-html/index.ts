import type { Context } from 'cordis'
import type { FileHandler } from '../../core/services/fileHandlers'

const HTML_EXTENSIONS = new Set(['html', 'htm'])

const handler: FileHandler = {
  id: 'html',
  label: 'HTML',
  priority: 30,
  canEdit: true,
  match(entry) {
    return !!entry.extension && HTML_EXTENSIONS.has(entry.extension.toLowerCase())
  },
  loadViewer() {
    return import('./HtmlViewer').then((module) => ({ default: module.HtmlViewer }))
  },
}

export const htmlPlugin = {
  name: 'farledge/viewer-html',
  inject: ['fileHandlers'],
  apply(ctx: Context) {
    ctx.fileHandlers.register(handler)
  },
}
