import type { TabSelection } from '../core/services/tabs'

/** Normalize a project-relative path for an `@path` reference. */
export function normalizeRefPath(relativePath: string): string {
  return relativePath.replace(/\\/g, '/').replace(/^(?:\/|\.\/)+/, '')
}

/** `@path`, `@path:L12`, or `@path:L12-L38`. */
export function formatFileRef(
  relativePath: string,
  selection?: Pick<TabSelection, 'startLine' | 'endLine'> | null,
): string {
  const path = normalizeRefPath(relativePath)
  if (!selection) return `@${path}`
  if (selection.startLine === selection.endLine) {
    return `@${path}:L${selection.startLine}`
  }
  return `@${path}:L${selection.startLine}-L${selection.endLine}`
}

const EXTENSION_FENCE_LANGUAGES: Record<string, string> = {
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'tsx',
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'jsx',
  rs: 'rust',
  py: 'python',
  go: 'go',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  rb: 'ruby',
  php: 'php',
  lua: 'lua',
  zig: 'zig',
  cs: 'csharp',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  m: 'objective-c',
  mm: 'objective-cpp',
  json: 'json',
  jsonc: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  md: 'markdown',
  mdx: 'markdown',
  markdown: 'markdown',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'less',
  html: 'html',
  htm: 'html',
  xml: 'xml',
  svg: 'xml',
  sql: 'sql',
  graphql: 'graphql',
  gql: 'graphql',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  fish: 'fish',
  ps1: 'powershell',
  bat: 'bat',
  mk: 'makefile',
  txt: 'text',
  csv: 'csv',
  tsv: 'tsv',
  ini: 'ini',
  conf: 'ini',
  cfg: 'ini',
  env: 'bash',
  diff: 'diff',
  patch: 'diff',
  vue: 'vue',
  svelte: 'svelte',
}

/** Best-known Markdown fence language token for a file, or `''` when unknown. */
export function fenceLanguage(extension: string | null, name: string): string {
  const lowerName = name.toLowerCase()
  if (lowerName === 'dockerfile' || lowerName.startsWith('dockerfile.')) return 'dockerfile'
  if (lowerName === 'makefile' || lowerName === 'gnumakefile') return 'makefile'
  if (lowerName === 'cmakelists.txt') return 'cmake'
  if (lowerName === 'gemfile' || lowerName === 'rakefile') return 'ruby'
  if (lowerName === 'justfile') return 'just'
  if (lowerName === '.env' || lowerName.startsWith('.env.')) return 'bash'
  const ext = (extension ?? '').toLowerCase().replace(/^\./, '')
  return EXTENSION_FENCE_LANGUAGES[ext] ?? ''
}

/** A Markdown snippet with a leading `@path:L…` reference and safe code fence. */
export function formatSelectionSnippet(
  relativePath: string,
  extension: string | null,
  name: string,
  selection: TabSelection,
): string {
  const ref = formatFileRef(relativePath, selection)
  const language = fenceLanguage(extension, name)
  const text = selection.getText()
  const backtickRuns = text.match(/`+/g) ?? []
  const longestRun = backtickRuns.reduce((longest, run) => Math.max(longest, run.length), 0)
  const fence = '`'.repeat(Math.max(3, longestRun + 1))
  return `${ref}\n${fence}${language}\n${text}\n${fence}`
}

/** Copy via the async Clipboard API, falling back to a hidden textarea. */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // WebViews without clipboard permission fall through to execCommand.
    }
  }
  if (typeof document === 'undefined') return false
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '0'
  textarea.style.left = '0'
  textarea.style.opacity = '0'
  textarea.style.pointerEvents = 'none'
  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null
  document.body.appendChild(textarea)
  try {
    textarea.focus()
    textarea.select()
    textarea.setSelectionRange(0, text.length)
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    document.body.removeChild(textarea)
    previousFocus?.focus()
  }
}
