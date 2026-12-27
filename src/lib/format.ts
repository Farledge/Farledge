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

/** True when running on macOS (checks both userAgent and platform). */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  return /mac/i.test(navigator.userAgent) || /mac/i.test(navigator.platform ?? '')
}

/** Shortcut label formatted for the current platform (e.g. ⌘S vs Ctrl+S). */
export function shortcutLabel(shortcut: string): string {
  const isMac = isMacPlatform()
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
  json5: 'JSON5',
  jsonl: 'JSON Lines',
  ndjson: 'NDJSON',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  rs: 'Rust',
  py: 'Python',
  go: 'Go',
  java: 'Java',
  kt: 'Kotlin',
  kts: 'Kotlin',
  swift: 'Swift',
  rb: 'Ruby',
  php: 'PHP',
  lua: 'Lua',
  zig: 'Zig',
  cs: 'C#',
  dart: 'Dart',
  scala: 'Scala',
  sc: 'Scala',
  r: 'R',
  jl: 'Julia',
  ex: 'Elixir',
  exs: 'Elixir',
  erl: 'Erlang',
  hrl: 'Erlang',
  clj: 'Clojure',
  cljs: 'Clojure',
  cljc: 'Clojure',
  edn: 'EDN',
  hs: 'Haskell',
  lhs: 'Haskell',
  ml: 'OCaml',
  mli: 'OCaml',
  fs: 'F#',
  fsx: 'F#',
  fsi: 'F#',
  vb: 'Visual Basic',
  groovy: 'Groovy',
  gradle: 'Gradle',
  pl: 'Perl',
  pm: 'Perl',
  nim: 'Nim',
  v: 'V',
  sol: 'Solidity',
  proto: 'Protocol Buffers',
  thrift: 'Thrift',
  nix: 'Nix',
  wat: 'WebAssembly',
  glsl: 'GLSL',
  wgsl: 'WGSL',
  hlsl: 'HLSL',
  vert: 'GLSL',
  frag: 'GLSL',
  vue: 'Vue',
  svelte: 'Svelte',
  astro: 'Astro',
  ejs: 'EJS',
  hbs: 'Handlebars',
  pug: 'Pug',
  twig: 'Twig',
  njk: 'Nunjucks',
  c: 'C',
  h: 'C Header',
  cpp: 'C++',
  hpp: 'C++ Header',
  cc: 'C++',
  cxx: 'C++',
  hh: 'C++ Header',
  m: 'Objective-C',
  mm: 'Objective-C++',
  css: 'CSS',
  scss: 'SCSS',
  sass: 'Sass',
  less: 'Less',
  html: 'HTML',
  htm: 'HTML',
  xml: 'XML',
  svg: 'SVG',
  plist: 'Property List',
  csproj: 'MSBuild',
  fsproj: 'MSBuild',
  vcxproj: 'MSBuild',
  xaml: 'XAML',
  sql: 'SQL',
  graphql: 'GraphQL',
  gql: 'GraphQL',
  sh: 'Shell',
  zsh: 'Zsh',
  bash: 'Bash',
  fish: 'Fish',
  ps1: 'PowerShell',
  bat: 'Batch',
  cmd: 'Batch',
  md: 'Markdown',
  mdx: 'MDX',
  markdown: 'Markdown',
  txt: 'Plain Text',
  log: 'Log',
  csv: 'CSV',
  tsv: 'TSV',
  rst: 'reStructuredText',
  adoc: 'AsciiDoc',
  asciidoc: 'AsciiDoc',
  tex: 'LaTeX',
  bib: 'BibTeX',
  org: 'Org',
  srt: 'SubRip',
  vtt: 'WebVTT',
  diff: 'Diff',
  patch: 'Patch',
  hcl: 'HCL',
  tf: 'Terraform',
  tfvars: 'Terraform Vars',
  prisma: 'Prisma',
  cmake: 'CMake',
  bazel: 'Bazel',
  bzl: 'Bazel',
  lock: 'Lockfile',
  mod: 'Module',
  sum: 'Checksums',
  dotenv: 'Environment',
  webmanifest: 'Web Manifest',
  map: 'Source Map',
  ini: 'INI',
  conf: 'Config',
  cfg: 'Config',
  properties: 'Properties',
  env: 'Environment',
}

export function languageLabel(extension: string | null, name: string): string {
  const lowerName = name.toLowerCase()
  const ext = (extension ?? '').toLowerCase()
  if (lowerName === 'dockerfile' || lowerName.startsWith('dockerfile.')) return 'Dockerfile'
  if (lowerName === 'makefile' || lowerName === 'gnumakefile') return 'Makefile'
  if (lowerName === 'cmakelists.txt') return 'CMake'
  if (lowerName === 'gemfile' || lowerName === 'rakefile' || lowerName === 'podfile') return 'Ruby'
  if (lowerName === 'build.gradle' || lowerName === 'settings.gradle') return 'Gradle'
  if (lowerName === 'build.gradle.kts' || lowerName === 'settings.gradle.kts') return 'Kotlin'
  if (lowerName === 'go.mod' || lowerName === 'go.sum') return 'Go Module'
  if (lowerName === 'cargo.lock') return 'Cargo Lock'
  if (lowerName === 'jenkinsfile') return 'Groovy'
  if (lowerName === '.gitignore' || lowerName === '.gitattributes' || lowerName === '.gitmodules') {
    return 'Git Config'
  }
  if (lowerName === '.env' || lowerName.startsWith('.env.')) return 'Environment'
  if (lowerName === '.editorconfig') return 'EditorConfig'
  if (lowerName === '.clang-format' || lowerName === '.clang-tidy') return 'YAML'
  if (!extension) return 'Plain Text'
  return LANGUAGE_LABELS[ext] ?? ext.toUpperCase()
}
