import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from 'cordis'
import {
  DEFAULT_SETTINGS,
  DEFAULT_WATCHER_IGNORE_PATTERNS,
  WATCHER_IGNORE_PRESETS,
  SettingsService,
  normalizeIgnorePattern,
  normalizeIgnorePatternList,
  resolveActiveIgnorePatterns,
  type FarledgeSettings,
  type WatcherIgnorePresetId,
} from './settings'

const STORAGE_KEY = 'farledge.settings.v1'
const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

class MemoryStorage {
  private readonly map = new Map<string, string>()

  get length(): number {
    return this.map.size
  }

  clear(): void {
    this.map.clear()
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null
  }

  removeItem(key: string): void {
    this.map.delete(key)
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value))
  }
}

let storage: MemoryStorage

function stubStorage(): void {
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  })
}

function makeService(): SettingsService {
  return new SettingsService(new Context())
}

function storedSettings(): FarledgeSettings {
  const raw = storage.getItem(STORAGE_KEY)
  if (!raw) throw new Error('settings were not persisted')
  return JSON.parse(raw) as FarledgeSettings
}

beforeEach(() => {
  storage = new MemoryStorage()
  stubStorage()
})

afterEach(() => {
  if (originalLocalStorage) {
    Object.defineProperty(globalThis, 'localStorage', originalLocalStorage)
  } else {
    delete (globalThis as Record<string, unknown>).localStorage
  }
  vi.restoreAllMocks()
})

describe('normalizeIgnorePattern', () => {
  it('trims, normalizes slashes, and strips relative prefixes and outer slashes', () => {
    expect(normalizeIgnorePattern('  ./logs\\archive/  ')).toBe('logs/archive')
    expect(normalizeIgnorePattern('/target/')).toBe('target')
    expect(normalizeIgnorePattern('.//a///b//')).toBe('a/b')
    expect(normalizeIgnorePattern('  ')).toBe('')
    expect(normalizeIgnorePattern('/')).toBe('')
    expect(normalizeIgnorePattern('./')).toBe('')
  })

  it('preserves pattern casing and glob characters', () => {
    expect(normalizeIgnorePattern('.DS_Store')).toBe('.DS_Store')
    expect(normalizeIgnorePattern('cmake-build-*')).toBe('cmake-build-*')
    expect(normalizeIgnorePattern('*.pyc')).toBe('*.pyc')
  })
})

describe('normalizeIgnorePatternList', () => {
  it('falls back when input is not an array', () => {
    const fallback = ['node_modules', 'dist']
    const result = normalizeIgnorePatternList(undefined, fallback)
    expect(result).toEqual(fallback)
    expect(result).not.toBe(fallback)
    expect(normalizeIgnorePatternList('node_modules', fallback)).toEqual(fallback)
  })

  it('normalizes, drops empties, and deduplicates case-insensitively keeping first casing', () => {
    const result = normalizeIgnorePatternList(
      [
        '  ./Node_Modules/  ',
        '',
        '   ',
        'node_modules',
        'NODE_MODULES',
        'A\\\\B',
        'a/b',
        '/dist/',
        42,
        null,
      ],
      [],
    )
    expect(result).toEqual(['Node_Modules', 'A/B', 'dist'])
  })

  it('caps pattern length and list size', () => {
    const long = 'x'.repeat(300)
    expect(normalizeIgnorePatternList([long], [])).toEqual(['x'.repeat(200)])
    const many = Array.from({ length: 250 }, (_, index) => `pattern-${index}`)
    expect(normalizeIgnorePatternList(many, [])).toHaveLength(200)
  })
})

describe('resolveActiveIgnorePatterns', () => {
  it('combines enabled presets and custom patterns, deduplicated case-insensitively', () => {
    const watcher = {
      presets: {
        ...DEFAULT_SETTINGS.watcher.presets,
        rust: { enabled: false, patterns: ['target'] },
        javascript: {
          enabled: true,
          patterns: ['node_modules', 'dist', 'NODE_MODULES'],
        },
      },
      customPatterns: ['logs/archive', '*.log', 'DIST'],
    }
    const active = resolveActiveIgnorePatterns(watcher)
    expect(active).not.toContain('target')
    expect(active).toContain('logs/archive')
    expect(active).toContain('*.log')
    expect(active).toContain('dist')
    expect(active.filter((pattern) => pattern.toLowerCase() === 'dist')).toHaveLength(1)
    expect(new Set(active.map((pattern) => pattern.toLowerCase())).size).toBe(active.length)
  })

  it('matches the exported defaults and accounts for default-disabled presets', () => {
    expect(DEFAULT_WATCHER_IGNORE_PATTERNS).toEqual(
      resolveActiveIgnorePatterns(DEFAULT_SETTINGS.watcher),
    )
    expect(DEFAULT_WATCHER_IGNORE_PATTERNS).toContain('node_modules')
    expect(DEFAULT_WATCHER_IGNORE_PATTERNS).toContain('.git/objects')
    expect(DEFAULT_WATCHER_IGNORE_PATTERNS).not.toContain('bin')
    expect(DEFAULT_WATCHER_IGNORE_PATTERNS).not.toContain('vendor')

    const enabled = {
      ...DEFAULT_SETTINGS.watcher,
      presets: {
        ...DEFAULT_SETTINGS.watcher.presets,
        dotnet_go: { enabled: true, patterns: ['bin', 'obj', 'vendor'] },
      },
    }
    expect(resolveActiveIgnorePatterns(enabled)).toContain('bin')
  })

  it('defines the expected preset metadata', () => {
    expect(WATCHER_IGNORE_PRESETS.map((preset) => preset.id)).toEqual([
      'general',
      'javascript',
      'rust',
      'python',
      'jvm',
      'swift_cpp',
      'dotnet_go',
    ])
    expect(WATCHER_IGNORE_PRESETS.find((preset) => preset.id === 'dotnet_go')?.defaultEnabled).toBe(
      false,
    )
  })
})

describe('SettingsService watcher settings', () => {
  it('fills watcher defaults when loading legacy settings without losing other values', () => {
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ui: { fontFamily: 'Inter', fontSize: 15 },
        mono: { fontFamily: 'JetBrains Mono', fontSize: 13, lineHeight: 1.75 },
        markdown: { fontFamily: 'Georgia, serif', fontSize: 16, lineHeight: 1.8, maxWidth: 'full' },
        editor: { wordWrap: true },
        diff: { defaultMode: 'unified', collapseUnchanged: false },
        terminal: { cursorStyle: 'block', cursorBlink: false, scrollback: 9000 },
        explorer: { showHiddenFiles: true },
      }),
    )

    const settings = makeService().getSnapshot().settings
    expect(settings.ui).toEqual({ fontFamily: 'Inter', fontSize: 15 })
    expect(settings.editor.wordWrap).toBe(true)
    expect(settings.terminal.scrollback).toBe(9000)
    expect(settings.explorer.showHiddenFiles).toBe(true)
    expect(settings.watcher).toEqual(DEFAULT_SETTINGS.watcher)
    expect(settings.watcher.customPatterns).toEqual([])
    for (const preset of WATCHER_IGNORE_PRESETS) {
      expect(settings.watcher.presets[preset.id]).toEqual({
        enabled: preset.defaultEnabled,
        patterns: [...preset.defaultPatterns],
      })
    }
  })

  it('normalizes partial saved watcher data and keeps sibling presets intact', () => {
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        watcher: {
          presets: {
            rust: { enabled: false, patterns: [' ./target/ ', 'TARGET', ''] },
          },
          customPatterns: ['logs/archive', 'LOGS/ARCHIVE', ''],
        },
      }),
    )
    const settings = makeService().getSnapshot().settings
    expect(settings.watcher.presets.rust).toEqual({ enabled: false, patterns: ['target'] })
    expect(settings.watcher.presets.javascript).toEqual(
      DEFAULT_SETTINGS.watcher.presets.javascript,
    )
    expect(settings.watcher.customPatterns).toEqual(['logs/archive'])
  })

  it('updates a single preset and custom patterns while preserving siblings and persisting', () => {
    const service = makeService()
    const listener = vi.fn()
    service.subscribe(listener)

    service.update({
      watcher: {
        presets: {
          javascript: { enabled: false },
          python: { patterns: ['./.venv/', '*.pyc', 'build-output'] },
        },
      },
    })

    let settings = service.getSnapshot().settings
    expect(settings.watcher.presets.javascript).toEqual({
      enabled: false,
      patterns: [...DEFAULT_SETTINGS.watcher.presets.javascript.patterns],
    })
    expect(settings.watcher.presets.python).toEqual({
      enabled: true,
      patterns: ['.venv', '*.pyc', 'build-output'],
    })
    expect(settings.watcher.presets.rust).toEqual(DEFAULT_SETTINGS.watcher.presets.rust)
    expect(settings.watcher.presets.dotnet_go).toEqual(
      DEFAULT_SETTINGS.watcher.presets.dotnet_go,
    )
    expect(storedSettings().watcher).toEqual(settings.watcher)

    service.update({ watcher: { customPatterns: ['logs/archive', '*.log'] } })
    settings = service.getSnapshot().settings
    expect(settings.watcher.customPatterns).toEqual(['logs/archive', '*.log'])
    expect(settings.watcher.presets.python).toEqual({
      enabled: true,
      patterns: ['.venv', '*.pyc', 'build-output'],
    })
    expect(storedSettings().watcher.customPatterns).toEqual(['logs/archive', '*.log'])
    expect(listener).toHaveBeenCalledTimes(2)

    service.update({ editor: { wordWrap: true } })
    settings = service.getSnapshot().settings
    expect(settings.editor.wordWrap).toBe(true)
    expect(settings.watcher.customPatterns).toEqual(['logs/archive', '*.log'])
    expect(settings.watcher.presets.javascript.enabled).toBe(false)
  })

  it('reset restores watcher defaults and clears custom rules', () => {
    const service = makeService()
    service.update({
      watcher: {
        presets: {
          javascript: { enabled: false, patterns: ['only-this'] },
          dotnet_go: { enabled: true },
        },
        customPatterns: ['logs/archive'],
      },
    })

    service.reset()
    const settings = service.getSnapshot().settings
    expect(settings.watcher).toEqual(DEFAULT_SETTINGS.watcher)
    expect(storedSettings().watcher).toEqual(DEFAULT_SETTINGS.watcher)

    // The reset result must not share mutable arrays with the default template.
    settings.watcher.presets.javascript.patterns.push('mutated')
    expect(DEFAULT_SETTINGS.watcher.presets.javascript.patterns).not.toContain('mutated')
    const fresh = makeService().getSnapshot().settings
    expect(fresh.watcher.presets.javascript.patterns).not.toContain('mutated')
    for (const id of Object.keys(DEFAULT_SETTINGS.watcher.presets) as WatcherIgnorePresetId[]) {
      expect(fresh.watcher.presets[id].patterns).toEqual(
        DEFAULT_SETTINGS.watcher.presets[id].patterns,
      )
    }
  })
})
