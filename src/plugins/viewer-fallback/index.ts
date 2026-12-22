import type { Context } from 'cordis'
import type { FileHandler } from '../../core/services/fileHandlers'

const handler: FileHandler = {
  id: 'fallback',
  label: 'File Info',
  priority: -100,
  canEdit: false,
  match(entry) {
    return !entry.isDir
  },
  loadViewer() {
    return import('./FallbackViewer').then((module) => ({ default: module.FallbackViewer }))
  },
}

export const fallbackPlugin = {
  name: 'farledge/viewer-fallback',
  inject: ['fileHandlers'],
  apply(ctx: Context) {
    ctx.fileHandlers.register(handler)
  },
}
