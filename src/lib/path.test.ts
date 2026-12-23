import { describe, expect, it } from 'vitest'
import { basename, dirname, isPathWithin, joinPath, stripTrailingSep } from './path'

describe('stripTrailingSep', () => {
  it('removes trailing POSIX separators', () => {
    expect(stripTrailingSep('/app/foo/')).toBe('/app/foo')
    expect(stripTrailingSep('/app/foo///')).toBe('/app/foo')
  })

  it('removes trailing Windows separators', () => {
    expect(stripTrailingSep('C:\\app\\foo\\')).toBe('C:\\app\\foo')
    expect(stripTrailingSep('C:\\app\\foo\\\\')).toBe('C:\\app\\foo')
  })

  it('keeps root paths intact', () => {
    expect(stripTrailingSep('/')).toBe('/')
    expect(stripTrailingSep('\\')).toBe('\\')
  })

  it('returns unchanged paths without trailing separators', () => {
    expect(stripTrailingSep('/app/foo')).toBe('/app/foo')
    expect(stripTrailingSep('foo')).toBe('foo')
    expect(stripTrailingSep('')).toBe('')
  })
})

describe('basename', () => {
  it('returns the final POSIX segment', () => {
    expect(basename('/app/foo/bar.ts')).toBe('bar.ts')
    expect(basename('/app/foo/bar/')).toBe('bar')
  })

  it('returns the final Windows segment', () => {
    expect(basename('C:\\app\\foo\\bar.ts')).toBe('bar.ts')
    expect(basename('C:\\app\\foo\\bar\\')).toBe('bar')
  })

  it('handles relative paths and roots', () => {
    expect(basename('bar.ts')).toBe('bar.ts')
    expect(basename('/')).toBe('')
    expect(basename('\\')).toBe('')
    expect(basename('/foo')).toBe('foo')
  })
})

describe('dirname', () => {
  it('returns parent directories for POSIX paths', () => {
    expect(dirname('/app/foo/bar.ts')).toBe('/app/foo')
    expect(dirname('/app/foo/bar/')).toBe('/app/foo')
    expect(dirname('/foo')).toBe('/')
  })

  it('returns parent directories for Windows paths', () => {
    expect(dirname('C:\\app\\foo\\bar.ts')).toBe('C:\\app\\foo')
    expect(dirname('C:\\foo')).toBe('C:')
  })

  it('handles paths without a separator and root paths', () => {
    expect(dirname('bar.ts')).toBe('')
    expect(dirname('/')).toBe('/')
    expect(dirname('\\')).toBe('\\')
  })
})

describe('joinPath', () => {
  it('joins POSIX base and relative paths', () => {
    expect(joinPath('/app', 'src/index.ts')).toBe('/app/src/index.ts')
    expect(joinPath('/app/', 'src/index.ts')).toBe('/app/src/index.ts')
    expect(joinPath('/', 'src/index.ts')).toBe('/src/index.ts')
  })

  it('joins Windows base and relative paths using backslashes', () => {
    expect(joinPath('C:\\app', 'src/index.ts')).toBe('C:\\app\\src\\index.ts')
    expect(joinPath('C:\\app\\', 'src\\index.ts')).toBe('C:\\app\\src\\index.ts')
    expect(joinPath('\\', 'src\\index.ts')).toBe('\\src\\index.ts')
  })

  it('strips leading separators from relative paths', () => {
    expect(joinPath('/app', '/src/index.ts')).toBe('/app/src/index.ts')
    expect(joinPath('/app', './src/index.ts')).toBe('/app/./src/index.ts')
    expect(joinPath('C:\\app', '\\src/index.ts')).toBe('C:\\app\\src\\index.ts')
  })

  it('returns base for empty relative paths and normalizes separators', () => {
    expect(joinPath('/app', '')).toBe('/app')
    expect(joinPath('/app/', '')).toBe('/app/')
    expect(joinPath('/app', '///')).toBe('/app')
    expect(joinPath('/app', 'src\\nested/file.ts')).toBe('/app/src/nested/file.ts')
  })
})

describe('isPathWithin', () => {
  it('accepts exact matches with and without trailing separators', () => {
    expect(isPathWithin('/app/foo', '/app/foo')).toBe(true)
    expect(isPathWithin('/app/foo/', '/app/foo')).toBe(true)
    expect(isPathWithin('/app/foo', '/app/foo/')).toBe(true)
  })

  it('accepts strict children', () => {
    expect(isPathWithin('/app/foo/bar', '/app/foo')).toBe(true)
    expect(isPathWithin('/app/foo/bar.ts', '/app/foo/')).toBe(true)
    expect(isPathWithin('C:\\app\\foo\\bar.ts', 'C:\\app\\foo')).toBe(true)
  })

  it('rejects prefix collisions', () => {
    expect(isPathWithin('/app/foo2', '/app/foo')).toBe(false)
    expect(isPathWithin('/app/foo2/bar', '/app/foo')).toBe(false)
    expect(isPathWithin('C:\\app\\foo2', 'C:\\app\\foo')).toBe(false)
  })

  it('rejects unrelated and parent paths', () => {
    expect(isPathWithin('/other/foo', '/app/foo')).toBe(false)
    expect(isPathWithin('/app', '/app/foo')).toBe(false)
  })

  it('handles root directory semantics', () => {
    expect(isPathWithin('/anything', '/')).toBe(true)
    expect(isPathWithin('\\anything', '\\')).toBe(true)
    expect(isPathWithin('/app', '/')).toBe(true)
    expect(isPathWithin('C:\\app', '\\')).toBe(false)
  })
})
