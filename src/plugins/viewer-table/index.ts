import type { Context } from 'cordis'
import type { FileHandler } from '../../core/services/fileHandlers'

const TABLE_EXTENSIONS = new Set(['csv', 'tsv'])

const handler: FileHandler = {
  id: 'table',
  label: 'Table',
  priority: 35,
  canEdit: true,
  match(entry) {
    return !!entry.extension && TABLE_EXTENSIONS.has(entry.extension.toLowerCase())
  },
  loadViewer() {
    return import('./TableViewer').then((module) => ({ default: module.TableViewer }))
  },
}

export const tablePlugin = {
  name: 'farledge/viewer-table',
  inject: ['fileHandlers'],
  apply(ctx: Context) {
    ctx.fileHandlers.register(handler)
  },
}
