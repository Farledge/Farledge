import { describe, expect, it } from 'vitest'
import { Context } from 'cordis'
import { FileHandlerService, type MatchInput } from './fileHandlers'
import { markdownPlugin } from '../../plugins/viewer-markdown'
import { imagePlugin, svgPlugin } from '../../plugins/viewer-image'
import { pdfPlugin } from '../../plugins/viewer-pdf'
import { mediaPlugin } from '../../plugins/viewer-media'
import { tablePlugin } from '../../plugins/viewer-table'
import { htmlPlugin } from '../../plugins/viewer-html'
import { codePlugin } from '../../plugins/viewer-code'
import { fallbackPlugin } from '../../plugins/viewer-fallback'

function makeEntry(relativePath: string, size = 128): MatchInput {
  const name = relativePath.split('/').pop() ?? relativePath
  const dot = name.lastIndexOf('.')
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : null
  return {
    name,
    path: `/project/${relativePath}`,
    relativePath,
    extension,
    isDir: false,
    size,
  }
}

async function buildHandlers(): Promise<FileHandlerService> {
  const ctx = new Context()
  await ctx.plugin(FileHandlerService)
  await ctx.plugin(markdownPlugin)
  await ctx.plugin(imagePlugin)
  await ctx.plugin(svgPlugin)
  await ctx.plugin(pdfPlugin)
  await ctx.plugin(mediaPlugin)
  await ctx.plugin(tablePlugin)
  await ctx.plugin(htmlPlugin)
  await ctx.plugin(codePlugin)
  await ctx.plugin(fallbackPlugin)
  return ctx.fileHandlers
}

describe('registered file handlers', () => {
  it('resolves file types to the correct viewer in priority order', async () => {
    const handlers = await buildHandlers()

    expect(handlers.resolve(makeEntry('README.md'))?.id).toBe('markdown')
    expect(handlers.resolve(makeEntry('icon.svg'))?.id).toBe('svg')
    expect(handlers.resolve(makeEntry('manual.pdf'))?.id).toBe('pdf')
    expect(handlers.resolve(makeEntry('clip.mp4'))?.id).toBe('media')
    expect(handlers.resolve(makeEntry('song.mp3'))?.id).toBe('media')
    expect(handlers.resolve(makeEntry('song.flac'))?.id).toBe('media')
    expect(handlers.resolve(makeEntry('video.mkv'))?.id).toBe('media')
    expect(handlers.resolve(makeEntry('photo.png'))?.id).toBe('image')
    expect(handlers.resolve(makeEntry('data.csv'))?.id).toBe('table')
    expect(handlers.resolve(makeEntry('data.tsv'))?.id).toBe('table')
    expect(handlers.resolve(makeEntry('index.html'))?.id).toBe('html')
    expect(handlers.resolve(makeEntry('old.htm'))?.id).toBe('html')
    expect(handlers.resolve(makeEntry('src/app.ts'))?.id).toBe('code')
    expect(handlers.resolve(makeEntry('Dockerfile.dev'))?.id).toBe('code')
    expect(handlers.resolve(makeEntry('README'))?.id).toBe('code')
    expect(handlers.resolve(makeEntry('bundle.weird'))?.id).toBe('fallback')
  })

  it('exposes editability on the handlers that support mode toggling', async () => {
    const handlers = await buildHandlers()
    expect(handlers.get('svg')).toMatchObject({ priority: 45, canEdit: true })
    expect(handlers.get('table')).toMatchObject({ priority: 35, canEdit: true })
    expect(handlers.get('html')).toMatchObject({ priority: 30, canEdit: true })
    expect(handlers.get('code')).toMatchObject({ priority: 20, canEdit: true })
    expect(handlers.get('pdf')).toMatchObject({ priority: 45, canEdit: false })
    expect(handlers.get('media')).toMatchObject({ priority: 45, canEdit: false })
    expect(handlers.get('image')).toMatchObject({ priority: 40, canEdit: false })
  })

  it('lists handlers sorted from highest to lowest priority', async () => {
    const handlers = await buildHandlers()
    const ids = handlers.getSnapshot().map((handler) => handler.id)
    expect(ids).toEqual([
      'markdown',
      'svg',
      'pdf',
      'media',
      'image',
      'table',
      'html',
      'code',
      'fallback',
    ])
    const priorities = handlers.getSnapshot().map((handler) => handler.priority)
    expect([...priorities].sort((a, b) => b - a)).toEqual(priorities)
  })
})
