import { describe, expect, it } from 'vitest'
import {
  Database,
  File,
  FileAudio,
  FileCode,
  FileJson,
  FileSpreadsheet,
  FileText,
  FileType,
  FileVideo,
  Folder,
  FolderOpen,
  Image,
  Settings,
  Terminal,
  type LucideIcon,
} from 'lucide-react'
import { fileIconSpec } from './FileIcon'

const DEFAULT_SPEC = { Icon: File, className: 'text-zinc-500' }

describe('fileIconSpec', () => {
  it('uses closed and open folder icons for directories', () => {
    expect(fileIconSpec('src', null, true)).toEqual({
      Icon: Folder,
      className: 'text-sky-300/80',
    })
    expect(fileIconSpec('src', null, true, true)).toEqual({
      Icon: FolderOpen,
      className: 'text-sky-300/90',
    })
    expect(fileIconSpec('.hidden', null, true, false)).toEqual({
      Icon: Folder,
      className: 'text-sky-300/80',
    })
  })

  it.each<[string, LucideIcon, string]>([
    ['pdf', FileText, 'text-rose-300'],
    ['mp3', FileAudio, 'text-rose-300'],
    ['wav', FileAudio, 'text-rose-300'],
    ['flac', FileAudio, 'text-rose-300'],
    ['ogg', FileAudio, 'text-rose-300'],
    ['m4a', FileAudio, 'text-rose-300'],
    ['aac', FileAudio, 'text-rose-300'],
    ['opus', FileAudio, 'text-rose-300'],
    ['mp4', FileVideo, 'text-pink-300'],
    ['webm', FileVideo, 'text-pink-300'],
    ['mov', FileVideo, 'text-pink-300'],
    ['mkv', FileVideo, 'text-pink-300'],
    ['avi', FileVideo, 'text-pink-300'],
    ['m4v', FileVideo, 'text-pink-300'],
    ['tsv', FileSpreadsheet, 'text-emerald-300'],
    ['jsonl', FileJson, 'text-yellow-300'],
    ['ndjson', FileJson, 'text-yellow-300'],
    ['vue', FileCode, 'text-emerald-300'],
    ['svelte', FileCode, 'text-amber-300'],
    ['astro', FileCode, 'text-amber-300'],
    ['kt', FileCode, 'text-violet-300'],
    ['swift', FileCode, 'text-amber-300'],
    ['rb', FileCode, 'text-rose-300'],
    ['php', FileCode, 'text-violet-300'],
    ['lua', FileCode, 'text-sky-400'],
    ['zig', FileCode, 'text-amber-300'],
    ['cs', FileCode, 'text-emerald-300'],
    ['dart', FileCode, 'text-sky-400'],
    ['scala', FileCode, 'text-rose-300'],
    ['r', FileCode, 'text-sky-400'],
    ['graphql', Database, 'text-pink-300'],
    ['ps1', Terminal, 'text-blue-300'],
    ['bat', Terminal, 'text-emerald-300'],
    ['rst', FileText, 'text-zinc-300'],
    ['tex', FileText, 'text-zinc-300'],
    ['diff', FileCode, 'text-amber-300'],
    ['patch', FileCode, 'text-amber-300'],
    ['tf', FileCode, 'text-violet-300'],
    ['hcl', FileCode, 'text-violet-300'],
    ['prisma', Database, 'text-indigo-300'],
    ['proto', FileCode, 'text-sky-400'],
    ['nix', FileCode, 'text-sky-400'],
    ['srt', FileText, 'text-zinc-300'],
    ['vtt', FileText, 'text-zinc-300'],
    ['otf', FileType, 'text-zinc-400'],
  ])('maps newly added extension %s', (extension, Icon, className) => {
    expect(fileIconSpec(`file.${extension}`, extension, false)).toEqual({ Icon, className })
  })

  it('matches extensions case-insensitively', () => {
    expect(fileIconSpec('PHOTO.PNG', 'PNG', false)).toEqual({
      Icon: Image,
      className: 'text-violet-300',
    })
    expect(fileIconSpec('REPORT.PDF', 'PDF', false)).toEqual({
      Icon: FileText,
      className: 'text-rose-300',
    })
    expect(fileIconSpec('CLIP.MP4', 'MP4', false)).toEqual({
      Icon: FileVideo,
      className: 'text-pink-300',
    })
  })

  it('maps special filenames and dotfiles', () => {
    expect(fileIconSpec('Dockerfile', null, false)).toEqual({
      Icon: Terminal,
      className: 'text-sky-300',
    })
    expect(fileIconSpec('dockerfile', null, false)).toEqual({
      Icon: Terminal,
      className: 'text-sky-300',
    })
    expect(fileIconSpec('Dockerfile.dev', 'dev', false)).toEqual(DEFAULT_SPEC)
    expect(fileIconSpec('CMakeLists.txt', 'txt', false)).toEqual({
      Icon: FileText,
      className: 'text-zinc-400',
    })
    expect(fileIconSpec('.env', null, false)).toEqual({
      Icon: Settings,
      className: 'text-amber-300',
    })
    expect(fileIconSpec('.env.local', 'local', false)).toEqual({
      Icon: Settings,
      className: 'text-amber-300',
    })
    expect(fileIconSpec('README.md', 'md', false)).toEqual({
      Icon: FileText,
      className: 'text-sky-200',
    })
  })

  it('falls back to the generic file icon for unknown types', () => {
    expect(fileIconSpec('mystery', null, false)).toEqual(DEFAULT_SPEC)
    expect(fileIconSpec('archive.xyz', 'xyz', false)).toEqual(DEFAULT_SPEC)
    expect(fileIconSpec('Mystery.XYZ', 'XYZ', false)).toEqual(DEFAULT_SPEC)
  })
})
