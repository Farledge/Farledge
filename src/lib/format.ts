export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2
  return `${value.toFixed(digits).replace(/\.0+$/, '')} ${units[unit]}`
}

export function formatDate(ms: number | null | undefined): string {
  if (!ms) return '—'
  try {
    return new Date(ms).toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return '—'
  }
}

export function formatRelativeTime(ms: number): string {
  if (!ms) return ''
  const diff = Date.now() - ms
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < minute) return 'just now'
  if (diff < hour) return `${Math.floor(diff / minute)}m ago`
  if (diff < day) return `${Math.floor(diff / hour)}h ago`
  if (diff < 7 * day) return `${Math.floor(diff / day)}d ago`
  try {
    return new Date(ms).toLocaleDateString()
  } catch {
    return ''
  }
}

export { basename, dirname } from './path'

/** Shortcut label formatted for the current platform (e.g. ⌘S vs Ctrl+S). */
export function shortcutLabel(shortcut: string): string {
  const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.userAgent)
  const keyMap: Record<string, string> = {
    mod: isMac ? '⌘' : 'Ctrl',
    shift: isMac ? '⇧' : 'Shift',
    alt: isMac ? '⌥' : 'Alt',
  }
  return shortcut
    .split('+')
    .map((part) => {
      const lower = part.toLowerCase()
      return keyMap[lower] ?? part.toUpperCase()
    })
    .join(isMac ? '' : '+')
}

const LANGUAGE_LABELS: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TypeScript JSX',
  mts: 'TypeScript',
  cts: 'TypeScript',
  js: 'JavaScript',
  jsx: 'JavaScript JSX',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  json: 'JSON',
  jsonc: 'JSON',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  rs: 'Rust',
  py: 'Python',
  go: 'Go',
  java: 'Java',
  c: 'C',
  h: 'C Header',
  cpp: 'C++',
  hpp: 'C++ Header',
  css: 'CSS',
  scss: 'SCSS',
  less: 'Less',
  html: 'HTML',
  htm: 'HTML',
  xml: 'XML',
  svg: 'SVG',
  sql: 'SQL',
  sh: 'Shell',
  zsh: 'Zsh',
  bash: 'Bash',
  md: 'Markdown',
  mdx: 'MDX',
  markdown: 'Markdown',
  txt: 'Plain Text',
  csv: 'CSV',
  ini: 'INI',
  conf: 'Config',
  log: 'Log',
  env: 'Environment',
}

export function languageLabel(extension: string | null, name: string): string {
  const lowerName = name.toLowerCase()
  if (lowerName === 'dockerfile') return 'Dockerfile'
  if (lowerName === 'makefile') return 'Makefile'
  if (lowerName === '.gitignore' || lowerName === '.gitattributes') return 'Git Config'
  if (lowerName === '.env' || lowerName.startsWith('.env.')) return 'Environment'
  if (!extension) return 'Plain Text'
  return LANGUAGE_LABELS[extension] ?? extension.toUpperCase()
}
