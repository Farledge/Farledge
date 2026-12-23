import {
  Database,
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileJson,
  FileSpreadsheet,
  FileText,
  FileType,
  FileVideo,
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

const CODE_SKY: IconSpec = { Icon: FileCode, className: 'text-sky-400' }
const CODE_AMBER: IconSpec = { Icon: FileCode, className: 'text-amber-300' }
const CODE_VIOLET: IconSpec = { Icon: FileCode, className: 'text-violet-300' }
const CODE_EMERALD: IconSpec = { Icon: FileCode, className: 'text-emerald-300' }
const CODE_ROSE: IconSpec = { Icon: FileCode, className: 'text-rose-300' }
const CONFIG: IconSpec = { Icon: Settings, className: 'text-rose-300' }
const TEXT: IconSpec = { Icon: FileText, className: 'text-zinc-300' }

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
  kt: CODE_VIOLET,
  kts: CODE_VIOLET,
  swift: CODE_AMBER,
  rb: CODE_ROSE,
  php: CODE_VIOLET,
  lua: CODE_SKY,
  zig: CODE_AMBER,
  cs: CODE_EMERALD,
  dart: CODE_SKY,
  scala: CODE_ROSE,
  r: CODE_SKY,
  vue: CODE_EMERALD,
  svelte: CODE_AMBER,
  astro: CODE_AMBER,
  ex: CODE_VIOLET,
  exs: CODE_VIOLET,
  erl: CODE_ROSE,
  hrl: CODE_ROSE,
  clj: CODE_EMERALD,
  cljs: CODE_EMERALD,
  cljc: CODE_EMERALD,
  edn: CODE_EMERALD,
  hs: CODE_VIOLET,
  lhs: CODE_VIOLET,
  ml: CODE_AMBER,
  mli: CODE_AMBER,
  fs: CODE_SKY,
  fsx: CODE_SKY,
  fsi: CODE_SKY,
  vb: CODE_VIOLET,
  groovy: CODE_SKY,
  gradle: CODE_SKY,
  pl: CODE_SKY,
  pm: CODE_SKY,
  nim: CODE_AMBER,
  v: CODE_SKY,
  sol: CODE_AMBER,
  thrift: CODE_VIOLET,
  glsl: CODE_VIOLET,
  wgsl: CODE_VIOLET,
  hlsl: CODE_VIOLET,
  vert: CODE_VIOLET,
  frag: CODE_VIOLET,
  // Data & config
  json: { Icon: FileJson, className: 'text-yellow-300' },
  jsonc: { Icon: FileJson, className: 'text-yellow-300' },
  json5: { Icon: FileJson, className: 'text-yellow-300' },
  jsonl: { Icon: FileJson, className: 'text-yellow-300' },
  ndjson: { Icon: FileJson, className: 'text-yellow-300' },
  yaml: { Icon: Settings, className: 'text-rose-300' },
  yml: { Icon: Settings, className: 'text-rose-300' },
  toml: { Icon: Settings, className: 'text-rose-300' },
  ini: { Icon: Settings, className: 'text-zinc-400' },
  conf: { Icon: Settings, className: 'text-zinc-400' },
  cfg: { Icon: Settings, className: 'text-zinc-400' },
  env: { Icon: Settings, className: 'text-amber-300' },
  xml: { Icon: FileCode, className: 'text-orange-300' },
  sql: { Icon: Database, className: 'text-indigo-300' },
  csv: { Icon: FileSpreadsheet, className: 'text-emerald-300' },
  tsv: { Icon: FileSpreadsheet, className: 'text-emerald-300' },
  graphql: { Icon: Database, className: 'text-pink-300' },
  gql: { Icon: Database, className: 'text-pink-300' },
  prisma: { Icon: Database, className: 'text-indigo-300' },
  tf: CODE_VIOLET,
  hcl: CODE_VIOLET,
  nix: CODE_SKY,
  proto: CODE_SKY,
  plist: CONFIG,
  csproj: CODE_VIOLET,
  fsproj: CODE_VIOLET,
  vcxproj: CODE_VIOLET,
  xaml: CODE_VIOLET,
  lock: CONFIG,
  // Web
  html: { Icon: Globe, className: 'text-orange-300' },
  htm: { Icon: Globe, className: 'text-orange-300' },
  css: { Icon: Palette, className: 'text-sky-300' },
  scss: { Icon: Palette, className: 'text-pink-300' },
  sass: { Icon: Palette, className: 'text-pink-300' },
  less: { Icon: Palette, className: 'text-blue-300' },
  // Docs
  md: { Icon: FileText, className: 'text-zinc-300' },
  mdx: { Icon: FileText, className: 'text-zinc-300' },
  markdown: { Icon: FileText, className: 'text-zinc-300' },
  txt: { Icon: FileText, className: 'text-zinc-400' },
  log: { Icon: FileText, className: 'text-zinc-400' },
  rst: TEXT,
  adoc: TEXT,
  asciidoc: TEXT,
  tex: TEXT,
  bib: TEXT,
  org: TEXT,
  srt: TEXT,
  vtt: TEXT,
  diff: { Icon: FileCode, className: 'text-amber-300' },
  patch: { Icon: FileCode, className: 'text-amber-300' },
  pdf: { Icon: FileText, className: 'text-rose-300' },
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
  // Audio
  mp3: { Icon: FileAudio, className: 'text-rose-300' },
  wav: { Icon: FileAudio, className: 'text-rose-300' },
  flac: { Icon: FileAudio, className: 'text-rose-300' },
  ogg: { Icon: FileAudio, className: 'text-rose-300' },
  m4a: { Icon: FileAudio, className: 'text-rose-300' },
  aac: { Icon: FileAudio, className: 'text-rose-300' },
  opus: { Icon: FileAudio, className: 'text-rose-300' },
  // Video
  mp4: { Icon: FileVideo, className: 'text-pink-300' },
  webm: { Icon: FileVideo, className: 'text-pink-300' },
  mov: { Icon: FileVideo, className: 'text-pink-300' },
  mkv: { Icon: FileVideo, className: 'text-pink-300' },
  avi: { Icon: FileVideo, className: 'text-pink-300' },
  m4v: { Icon: FileVideo, className: 'text-pink-300' },
  // Shell / archives / fonts
  sh: { Icon: Terminal, className: 'text-emerald-300' },
  zsh: { Icon: Terminal, className: 'text-emerald-300' },
  bash: { Icon: Terminal, className: 'text-emerald-300' },
  fish: { Icon: Terminal, className: 'text-emerald-300' },
  ps1: { Icon: Terminal, className: 'text-blue-300' },
  bat: { Icon: Terminal, className: 'text-emerald-300' },
  zip: { Icon: FileArchive, className: 'text-amber-300' },
  tar: { Icon: FileArchive, className: 'text-amber-300' },
  gz: { Icon: FileArchive, className: 'text-amber-300' },
  woff: { Icon: FileType, className: 'text-zinc-400' },
  woff2: { Icon: FileType, className: 'text-zinc-400' },
  ttf: { Icon: FileType, className: 'text-zinc-400' },
  otf: { Icon: FileType, className: 'text-zinc-400' },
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
  const lowerExtension = extension?.toLowerCase()
  if (lowerExtension && BY_EXTENSION[lowerExtension]) return BY_EXTENSION[lowerExtension]
  if (lower.startsWith('.env.')) return { Icon: Settings, className: 'text-amber-300' }
  return DEFAULT_FILE
}
