import type { Context } from 'cordis'
import type { FileHandler } from '../../core/services/fileHandlers'

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs',
  'json', 'jsonc', 'json5', 'jsonl', 'ndjson',
  'yaml', 'yml', 'toml',
  'rs', 'py', 'go', 'java', 'kt', 'kts', 'swift', 'rb', 'php', 'lua', 'zig', 'cs',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'm', 'mm',
  'css', 'scss', 'sass', 'less', 'html', 'htm', 'xml', 'sql', 'graphql', 'gql',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat',
  'txt', 'csv', 'tsv', 'ini', 'conf', 'cfg', 'properties', 'log', 'env',
  // Templates / frontend frameworks
  'vue', 'svelte', 'astro', 'ejs', 'hbs', 'pug', 'twig', 'njk',
  // Additional languages
  'dart', 'scala', 'sc', 'r', 'jl', 'ex', 'exs', 'erl', 'hrl',
  'clj', 'cljs', 'cljc', 'edn', 'hs', 'lhs', 'ml', 'mli',
  'fs', 'fsx', 'fsi', 'vb', 'groovy', 'gradle', 'pl', 'pm',
  'nim', 'v', 'sol', 'proto', 'thrift', 'nix', 'wat',
  'glsl', 'wgsl', 'hlsl', 'vert', 'frag',
  // Data / config / project files
  'lock', 'hcl', 'tf', 'tfvars', 'prisma', 'cmake', 'bazel', 'bzl',
  'plist', 'csproj', 'fsproj', 'vcxproj', 'xaml', 'podspec',
  'mod', 'sum', 'dotenv', 'webmanifest', 'map',
  // Docs / subtitles / patches
  'rst', 'adoc', 'asciidoc', 'tex', 'bib', 'org', 'srt', 'vtt', 'diff', 'patch',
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
  // Common dotfiles
  '.babelrc',
  '.browserslistrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.tool-versions',
  '.python-version',
  '.node-version',
  '.ruby-version',
  '.clang-format',
  '.clang-tidy',
  '.flake8',
  '.pylintrc',
  '.stylelintrc',
  '.commitlintrc',
  '.mailmap',
  '.hgignore',
  '.terraformrc',
  // Project / build descriptors
  'caddyfile',
  'vagrantfile',
  'podfile',
  'meson.build',
  'meson_options.txt',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'go.mod',
  'go.sum',
  'cargo.lock',
  'uv.lock',
  'flake.lock',
  'py.typed',
  'jenkinsfile',
  'fastfile',
  'appfile',
  'tiltfile',
  'authors',
  'changelog',
  'contributing',
  'codeowners',
  'security',
  'notice',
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
