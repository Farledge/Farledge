import { describe, expect, it } from 'vitest'
import { getHtmlIframeKey, getHtmlSandbox } from './htmlPreview'

const FORBIDDEN_TOKENS = [
  'allow-same-origin',
  'allow-top-navigation',
  'allow-top-navigation-by-user-activation',
  'allow-popups-to-escape-sandbox',
  'allow-modals',
]

describe('getHtmlSandbox', () => {
  it('returns allow-scripts only when scripts are enabled', () => {
    expect(getHtmlSandbox(true)).toBe('allow-scripts')
    expect(getHtmlSandbox(false)).toBe('')
  })

  it.each([true, false])(
    'never includes dangerous sandbox tokens (allowScripts=%s)',
    (allowScripts) => {
      const sandbox = getHtmlSandbox(allowScripts)
      for (const token of FORBIDDEN_TOKENS) {
        expect(sandbox).not.toContain(token)
      }
      expect(sandbox).not.toContain('allow-popups')
      expect(sandbox).not.toContain('allow-forms')
      expect(sandbox).not.toContain('allow-downloads')
      expect(['', 'allow-scripts']).toContain(sandbox)
    },
  )
})

describe('getHtmlIframeKey', () => {
  it('changes when allowScripts toggles so the iframe remounts', () => {
    const scriptsKey = getHtmlIframeKey('tab-1', true, 0)
    const staticKey = getHtmlIframeKey('tab-1', false, 0)
    expect(scriptsKey).not.toBe(staticKey)
    expect(scriptsKey).toBe('tab-1:scripts:0')
    expect(staticKey).toBe('tab-1:static:0')
  })

  it('changes with reloadKey and tabId', () => {
    expect(getHtmlIframeKey('tab-1', true, 0)).not.toBe(getHtmlIframeKey('tab-1', true, 1))
    expect(getHtmlIframeKey('tab-1', false, 2)).not.toBe(getHtmlIframeKey('tab-2', false, 2))
    expect(getHtmlIframeKey('tab-1', false, 2)).toBe('tab-1:static:2')
  })

  it('is deterministic for identical inputs', () => {
    expect(getHtmlIframeKey('tab-1', true, 3)).toBe(getHtmlIframeKey('tab-1', true, 3))
  })

  it('round-trips toggling allowScripts back to the original key', () => {
    const initial = getHtmlIframeKey('tab-1', true, 0)
    const toggled = getHtmlIframeKey('tab-1', false, 0)
    expect(getHtmlIframeKey('tab-1', true, 0)).toBe(initial)
    expect(toggled).not.toBe(initial)
  })
})
