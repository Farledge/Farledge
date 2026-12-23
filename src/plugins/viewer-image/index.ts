import type { Context } from 'cordis'
import type { FileHandler } from '../../core/services/fileHandlers'

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'ico',
  'avif',
])

const imageHandler: FileHandler = {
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

const svgHandler: FileHandler = {
  id: 'svg',
  label: 'SVG',
  priority: 45,
  canEdit: true,
  match(entry) {
    return !!entry.extension && entry.extension.toLowerCase() === 'svg'
  },
  loadViewer() {
    return import('./SvgViewer').then((module) => ({ default: module.SvgViewer }))
  },
}

export const imagePlugin = {
  name: 'farledge/viewer-image',
  inject: ['fileHandlers'],
  apply(ctx: Context) {
    ctx.fileHandlers.register(imageHandler)
  },
}

export const svgPlugin = {
  name: 'farledge/viewer-svg',
  inject: ['fileHandlers'],
  apply(ctx: Context) {
    ctx.fileHandlers.register(svgHandler)
  },
}
