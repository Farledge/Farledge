import type { Context } from 'cordis'
import type { FileHandler } from '../../core/services/fileHandlers'

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'bmp',
  'ico',
  'avif',
])

const handler: FileHandler = {
  id: 'image',
  label: 'Image',
  priority: 40,
  canEdit: false,
  match(entry) {
    return !!entry.extension && IMAGE_EXTENSIONS.has(entry.extension.toLowerCase())
  },
  loadViewer() {
    return import('./ImageViewer').then((module) => ({ default: module.ImageViewer }))
  },
}

export const imagePlugin = {
  name: 'farledge/viewer-image',
  inject: ['fileHandlers'],
  apply(ctx: Context) {
    ctx.fileHandlers.register(handler)
  },
}
