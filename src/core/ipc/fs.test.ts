import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }))

import { buildMediaUrl } from './fs'

function setUserAgent(userAgent: string): void {
  vi.stubGlobal('navigator', { userAgent })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('buildMediaUrl', () => {
  it('uses the custom scheme on macOS and Linux', () => {
    setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15')
    expect(buildMediaUrl('/projects/demo', '/projects/demo/a.mp4')).toBe(
      'farledge-media://localhost/stream?root=%2Fprojects%2Fdemo&path=%2Fprojects%2Fdemo%2Fa.mp4',
    )

    setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36')
    expect(buildMediaUrl('/projects/demo', '/projects/demo/b.pdf')).toBe(
      'farledge-media://localhost/stream?root=%2Fprojects%2Fdemo&path=%2Fprojects%2Fdemo%2Fb.pdf',
    )
  })

  it('uses the localhost http origin on Windows', () => {
    setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36')
    expect(buildMediaUrl('/projects/demo', '/projects/demo/a.mp4')).toBe(
      'http://farledge-media.localhost/stream?root=%2Fprojects%2Fdemo&path=%2Fprojects%2Fdemo%2Fa.mp4',
    )
  })

  it('falls back to the custom scheme when navigator is unavailable', () => {
    vi.stubGlobal('navigator', undefined)
    expect(buildMediaUrl('/p', '/p/a.mp3')).toBe(
      'farledge-media://localhost/stream?root=%2Fp&path=%2Fp%2Fa.mp3',
    )
  })

  it('percent-encodes spaces, unicode, plus, ampersand, hash and question mark', () => {
    setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')
    const root = '/Users/me/My Project #1 & 项目?+'
    const path = '/Users/me/My Project #1 & 项目?+/clip + 1.mp4'
    const url = buildMediaUrl(root, path)
    expect(url).toBe(
      `farledge-media://localhost/stream?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`,
    )

    const query = url.slice(url.indexOf('?') + 1)
    expect(query).not.toContain('+')
    expect(query).not.toContain('#')
    expect(query.split('&')).toHaveLength(2)
    expect(query).toContain('%20')
    expect(query).toContain('%2B')
    expect(query).toContain('%26')
    expect(query).toContain('%23')
    expect(query).toContain('%3F')
    expect(query).toContain('%E9%A1%B9%E7%9B%AE')

    const params = new URLSearchParams(query)
    expect(params.get('root')).toBe(root)
    expect(params.get('path')).toBe(path)
  })

  it('adds rev only when provided, including rev=0', () => {
    setUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)')
    const base = buildMediaUrl('/root', '/root/file.mp4')
    expect(base).not.toContain('rev=')

    expect(buildMediaUrl('/root', '/root/file.mp4', 0)).toBe(`${base}&rev=0`)
    expect(buildMediaUrl('/root', '/root/file.mp4', 42)).toBe(`${base}&rev=42`)
  })
})
