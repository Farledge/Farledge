import {
  Database,
  File,
  FileArchive,
  FileCode,
  FileJson,
  FileSpreadsheet,
  FileText,
  FileType,
  Folder,
  FolderOpen,
  Globe,
  Image,
  Palette,
  Settings,
  Terminal,
  type LucideIcon,
} from 'lucide-react'

interface IconSpec {
  Icon: LucideIcon
  className: string
}

const DEFAULT_FILE: IconSpec = { Icon: File, className: 'text-zinc-500' }

const BY_EXTENSION: Record<string, IconSpec> = {
  // Code
  ts: { Icon: FileCode, className: 'text-sky-400' },
  tsx: { Icon: FileCode, className: 'text-sky-400' },
  mts: { Icon: FileCode, className: 'text-sky-400' },
  cts: { Icon: FileCode, className: 'text-sky-400' },
  js: { Icon: FileCode, className: 'text-amber-300' },
  jsx: { Icon: FileCode, className: 'text-amber-300' },
  mjs: { Icon: FileCode, className: 'text-amber-300' },
  cjs: { Icon: FileCode, className: 'text-amber-300' },
  rs: { Icon: FileCode, className: 'text-orange-300' },
  py: { Icon: FileCode, className: 'text-emerald-300' },
  go: { Icon: FileCode, className: 'text-cyan-300' },
  java: { Icon: FileCode, className: 'text-red-300' },
  c: { Icon: FileCode, className: 'text-blue-300' },
  h: { Icon: FileCode, className: 'text-blue-300' },
  cpp: { Icon: FileCode, className: 'text-blue-300' },
  hpp: { Icon: FileCode, className: 'text-blue-300' },
  // Data & config
  json: { Icon: FileJson, className: 'text-yellow-300' },
  jsonc: { Icon: FileJson, className: 'text-yellow-300' },
  yaml: { Icon: Settings, className: 'text-rose-300' },
  yml: { Icon: Settings, className: 'text-rose-300' },
  toml: { Icon: Settings, className: 'text-rose-300' },
  ini: { Icon: Settings, className: 'text-zinc-400' },
  conf: { Icon: Settings, className: 'text-zinc-400' },
  env: { Icon: Settings, className: 'text-amber-300' },
  xml: { Icon: FileCode, className: 'text-orange-300' },
  sql: { Icon: Database, className: 'text-indigo-300' },
  csv: { Icon: FileSpreadsheet, className: 'text-emerald-300' },
  // Web
  html: { Icon: Globe, className: 'text-orange-300' },
  htm: { Icon: Globe, className: 'text-orange-300' },
  css: { Icon: Palette, className: 'text-sky-300' },
  scss: { Icon: Palette, className: 'text-pink-300' },
  less: { Icon: Palette, className: 'text-blue-300' },
  // Docs
  md: { Icon: FileText, className: 'text-zinc-300' },
  mdx: { Icon: FileText, className: 'text-zinc-300' },
  markdown: { Icon: FileText, className: 'text-zinc-300' },
  txt: { Icon: FileText, className: 'text-zinc-400' },
  log: { Icon: FileText, className: 'text-zinc-400' },
  // Images
  png: { Icon: Image, className: 'text-violet-300' },
  jpg: { Icon: Image, className: 'text-violet-300' },
  jpeg: { Icon: Image, className: 'text-violet-300' },
  gif: { Icon: Image, className: 'text-violet-300' },
  webp: { Icon: Image, className: 'text-violet-300' },
  svg: { Icon: Image, className: 'text-violet-300' },
  bmp: { Icon: Image, className: 'text-violet-300' },
  ico: { Icon: Image, className: 'text-violet-300' },
  avif: { Icon: Image, className: 'text-violet-300' },
  // Shell / archives / fonts
  sh: { Icon: Terminal, className: 'text-emerald-300' },
  zsh: { Icon: Terminal, className: 'text-emerald-300' },
  bash: { Icon: Terminal, className: 'text-emerald-300' },
  zip: { Icon: FileArchive, className: 'text-amber-300' },
  tar: { Icon: FileArchive, className: 'text-amber-300' },
  gz: { Icon: FileArchive, className: 'text-amber-300' },
  woff: { Icon: FileType, className: 'text-zinc-400' },
  woff2: { Icon: FileType, className: 'text-zinc-400' },
  ttf: { Icon: FileType, className: 'text-zinc-400' },
}

const BY_NAME: Record<string, IconSpec> = {
  dockerfile: { Icon: Terminal, className: 'text-sky-300' },
  makefile: { Icon: Settings, className: 'text-amber-300' },
  '.gitignore': { Icon: Settings, className: 'text-orange-300' },
  '.gitattributes': { Icon: Settings, className: 'text-orange-300' },
  '.env': { Icon: Settings, className: 'text-amber-300' },
  license: { Icon: FileText, className: 'text-zinc-400' },
  'readme.md': { Icon: FileText, className: 'text-sky-200' },
}

export function fileIconSpec(
  name: string,
  extension: string | null,
  isDir: boolean,
  open = false,
): IconSpec {
  if (isDir) {
    return open
      ? { Icon: FolderOpen, className: 'text-sky-300/90' }
      : { Icon: Folder, className: 'text-sky-300/80' }
  }
  const lower = name.toLowerCase()
  const byName = BY_NAME[lower]
  if (byName) return byName
  if (extension && BY_EXTENSION[extension]) return BY_EXTENSION[extension]
  if (lower.startsWith('.env.')) return { Icon: Settings, className: 'text-amber-300' }
  return DEFAULT_FILE
}
