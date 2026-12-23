import type { Context } from 'cordis'
import type { FileHandler } from '../../core/services/fileHandlers'
import { AUDIO_EXTENSIONS, VIDEO_EXTENSIONS } from './extensions'

const handler: FileHandler = {
  id: 'media',
  label: 'Media',
  priority: 45,
  canEdit: false,
  match(entry) {
    if (!entry.extension) return false
    const extension = entry.extension.toLowerCase()
    return AUDIO_EXTENSIONS.has(extension) || VIDEO_EXTENSIONS.has(extension)
  },
  loadViewer() {
    return import('./MediaViewer').then((module) => ({ default: module.MediaViewer }))
  },
}

export const mediaPlugin = {
  name: 'farledge/viewer-media',
  inject: ['fileHandlers'],
  apply(ctx: Context) {
    ctx.fileHandlers.register(handler)
  },
}
