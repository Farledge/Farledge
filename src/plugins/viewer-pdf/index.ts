import type { Context } from 'cordis'
import type { FileHandler } from '../../core/services/fileHandlers'

const handler: FileHandler = {
  id: 'pdf',
  label: 'PDF',
  priority: 45,
  canEdit: false,
  match(entry) {
    return !!entry.extension && entry.extension.toLowerCase() === 'pdf'
  },
  loadViewer() {
    return import('./PdfViewer').then((module) => ({ default: module.PdfViewer }))
  },
}

export const pdfPlugin = {
  name: 'farledge/viewer-pdf',
  inject: ['fileHandlers'],
  apply(ctx: Context) {
    ctx.fileHandlers.register(handler)
  },
}
