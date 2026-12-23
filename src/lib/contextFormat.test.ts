import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  copyToClipboard,
  fenceLanguage,
  formatFileRef,
  formatSelectionSnippet,
  normalizeRefPath,
} from './contextFormat'
import type { TabSelection } from '../core/services/tabs'

function selectionOf(text: string, overrides: Partial<TabSelection> = {}): TabSelection {
  return {
    startLine: 1,
    endLine: 1,
    column: 1,
    hasSelection: text.length > 0,
    getText: () => text,
    ...overrides,
  }
}

describe('normalizeRefPath', () => {
  it('converts backslashes to forward slashes', () => {
    expect(normalizeRefPath('src\\core\\tabs.ts')).toBe('src/core/tabs.ts')
  })

  it('strips leading ./ and / prefixes repeatedly', () => {
    expect(normalizeRefPath('./src/index.ts')).toBe('src/index.ts')
    expect(normalizeRefPath('/src/index.ts')).toBe('src/index.ts')
    expect(normalizeRefPath('././src/index.ts')).toBe('src/index.ts')
    expect(normalizeRefPath('//src/index.ts')).toBe('src/index.ts')
    expect(normalizeRefPath('./\\src\\index.ts')).toBe('src/index.ts')
  })

  it('leaves clean relative paths unchanged', () => {
    expect(normalizeRefPath('src/index.ts')).toBe('src/index.ts')
    expect(normalizeRefPath('')).toBe('')
  })
})

describe('formatFileRef', () => {
  it('renders a bare reference without selection', () => {
    expect(formatFileRef('src\\app.ts', null)).toBe('@src/app.ts')
    expect(formatFileRef('./src/app.ts')).toBe('@src/app.ts')
    expect(formatFileRef('src/app.ts', undefined)).toBe('@src/app.ts')
  })

  it('renders a single-line reference', () => {
    expect(formatFileRef('src/app.ts', selectionOf('x', { startLine: 12, endLine: 12 }))).toBe(
      '@src/app.ts:L12',
    )
  })

  it('renders a multi-line reference', () => {
    expect(formatFileRef('src/app.ts', selectionOf('x', { startLine: 12, endLine: 38 }))).toBe(
      '@src/app.ts:L12-L38',
    )
  })
})

describe('fenceLanguage', () => {
  it('maps known extensions', () => {
    expect(fenceLanguage('ts', 'file.ts')).toBe('ts')
    expect(fenceLanguage('tsx', 'App.tsx')).toBe('tsx')
    expect(fenceLanguage('js', 'index.js')).toBe('js')
    expect(fenceLanguage('rs', 'main.rs')).toBe('rust')
    expect(fenceLanguage('py', 'script.py')).toBe('python')
    expect(fenceLanguage('md', 'README.md')).toBe('markdown')
    expect(fenceLanguage('yml', 'config.yml')).toBe('yaml')
    expect(fenceLanguage('html', 'index.html')).toBe('html')
    expect(fenceLanguage('sh', 'run.sh')).toBe('bash')
  })

  it('handles uppercase extensions and leading dots', () => {
    expect(fenceLanguage('TS', 'FILE.TS')).toBe('ts')
    expect(fenceLanguage('.ts', 'file.ts')).toBe('ts')
    expect(fenceLanguage('.PY', 'SCRIPT.PY')).toBe('python')
  })

  it('recognizes special filenames', () => {
    expect(fenceLanguage(null, 'Dockerfile')).toBe('dockerfile')
    expect(fenceLanguage(null, 'dockerfile.prod')).toBe('dockerfile')
    expect(fenceLanguage('', 'Makefile')).toBe('makefile')
    expect(fenceLanguage(null, 'GNUmakefile')).toBe('makefile')
    expect(fenceLanguage(null, 'CMakeLists.txt')).toBe('cmake')
    expect(fenceLanguage(null, 'Gemfile')).toBe('ruby')
    expect(fenceLanguage(null, 'Rakefile')).toBe('ruby')
    expect(fenceLanguage(null, 'justfile')).toBe('just')
  })

  it('recognizes .env files', () => {
    expect(fenceLanguage(null, '.env')).toBe('bash')
    expect(fenceLanguage(null, '.env.local')).toBe('bash')
    expect(fenceLanguage(null, '.ENV.production')).toBe('bash')
    expect(fenceLanguage('env', 'vars.env')).toBe('bash')
  })

  it('returns an empty string for unknown extensions and names', () => {
    expect(fenceLanguage('xyz', 'file.xyz')).toBe('')
    expect(fenceLanguage(null, 'file.unknown')).toBe('')
    expect(fenceLanguage('', '')).toBe('')
  })
})

describe('formatSelectionSnippet', () => {
  it('formats a selection with a markdown fence', () => {
    const snippet = formatSelectionSnippet(
      'src\\app.ts',
      'ts',
      'app.ts',
      selectionOf('const a = 1', { startLine: 3, endLine: 3 }),
    )
    expect(snippet).toBe('@src/app.ts:L3\n```ts\nconst a = 1\n```')
  })

  it('uses a longer fence when the text contains triple backticks', () => {
    const text = 'const fence = "```"'
    const snippet = formatSelectionSnippet(
      'README.md',
      'md',
      'README.md',
      selectionOf(text, { startLine: 1, endLine: 4 }),
    )
    expect(snippet).toBe(`@README.md:L1-L4\n\`\`\`\`markdown\n${text}\n\`\`\`\``)
  })

  it('uses a longer fence when the text contains four backticks', () => {
    const text = 'code with ```` inside'
    const snippet = formatSelectionSnippet(
      'notes.txt',
      'txt',
      'notes.txt',
      selectionOf(text),
    )
    expect(snippet).toBe(`@notes.txt:L1\n\`\`\`\`\`text\n${text}\n\`\`\`\`\``)
  })

  it('omits the language token for unknown file types', () => {
    const snippet = formatSelectionSnippet(
      'data.unknown',
      'unknown',
      'data.unknown',
      selectionOf('raw'),
    )
    expect(snippet).toBe('@data.unknown:L1\n```\nraw\n```')
  })
})

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

afterEach(() => {
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
  else delete (globalThis as Record<string, unknown>).navigator
  vi.restoreAllMocks()
})

describe('copyToClipboard', () => {
  it('writes through the async Clipboard API when available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true,
      writable: true,
    })
    await expect(copyToClipboard('hello')).resolves.toBe(true)
    expect(writeText).toHaveBeenCalledWith('hello')
  })

  it('falls back and returns false when clipboard access fails without a document', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'))
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true,
      writable: true,
    })
    await expect(copyToClipboard('hello')).resolves.toBe(false)
  })

  it('returns false when no clipboard API exists', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {},
      configurable: true,
      writable: true,
    })
    await expect(copyToClipboard('hello')).resolves.toBe(false)
  })
})
