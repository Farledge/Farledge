import type { Context } from 'cordis'
import type { FileHandler } from '../../core/services/fileHandlers'

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs',
  'json', 'jsonc', 'yaml', 'yml', 'toml',
  'rs', 'py', 'go', 'java', 'kt', 'kts', 'swift', 'rb', 'php', 'lua', 'zig', 'cs',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'm', 'mm',
  'css', 'scss', 'sass', 'less', 'html', 'htm', 'xml', 'sql', 'graphql', 'gql',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat',
  'txt', 'csv', 'tsv', 'ini', 'conf', 'cfg', 'properties', 'log', 'env',
])

const CODE_NAMES = new Set([
  'dockerfile',
  'makefile',
  'gnumakefile',
  'cmakelists.txt',
  'procfile',
  'gemfile',
  'rakefile',
  'justfile',
  'brewfile',
  '.gitignore',
  '.gitattributes',
  '.gitmodules',
  '.editorconfig',
  '.npmrc',
  '.nvmrc',
  '.prettierrc',
  '.prettierignore',
  '.eslintrc',
  '.eslintignore',
  '.dockerignore',
  '.env',
  'license',
  'licence',
])

const handler: FileHandler = {
  id: 'code',
  label: 'Text / Code',
  priority: 20,
  canEdit: true,
  match(entry) {
    if (entry.isDir) return false
    const name = entry.name.toLowerCase()
    if (CODE_NAMES.has(name)) return true
    if (name.startsWith('.env.') || name.startsWith('dockerfile.')) return true
    if (entry.extension && CODE_EXTENSIONS.has(entry.extension.toLowerCase())) return true
    // Extensionless files (README, CHANGELOG, …) are tried as text when small;
    // the viewer still detects binary content gracefully.
    if (!entry.extension && entry.size <= 512 * 1024) return true
    return false
  },
  loadViewer() {
    return import('./CodeViewer').then((module) => ({ default: module.CodeViewer }))
  },
}

export const codePlugin = {
  name: 'farledge/viewer-code',
  inject: ['fileHandlers'],
  apply(ctx: Context) {
    ctx.fileHandlers.register(handler)
  },
}
