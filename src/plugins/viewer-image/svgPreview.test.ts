import { describe, expect, it } from 'vitest'
import { buildSvgDataUrl } from './svgPreview'

describe('buildSvgDataUrl', () => {
  it('uses the UTF-8 SVG data URL prefix', () => {
    const url = buildSvgDataUrl('<svg/>')
    expect(url.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
    expect(buildSvgDataUrl('')).toBe('data:image/svg+xml;charset=utf-8,')
  })

  it('encodes markup, quotes, fragment hashes and unicode', () => {
    const source = '<svg id="icon" data-note="a #1"># 你好</svg>'
    const url = buildSvgDataUrl(source)
    const payload = url.slice('data:image/svg+xml;charset=utf-8,'.length)
    expect(payload).toBe(encodeURIComponent(source))
    expect(payload).toContain('%3Csvg')
    expect(payload).toContain('%3E')
    expect(payload).toContain('%22icon%22')
    expect(payload).toContain('%23')
    expect(payload).toContain('%E4%BD%A0%E5%A5%BD')
    expect(payload).not.toContain('<')
    expect(payload).not.toContain('>')
    expect(payload).not.toContain('"')
    expect(payload).not.toContain('#')
    expect(payload).not.toContain(' ')
  })

  it('encodes percent signs and ampersands so the payload survives decoding', () => {
    const source = '<svg><text>100% &amp; more</text></svg>'
    const payload = buildSvgDataUrl(source).slice('data:image/svg+xml;charset=utf-8,'.length)
    expect(payload).toContain('%25')
    expect(payload).toContain('%26')
    expect(decodeURIComponent(payload)).toBe(source)
  })
})
