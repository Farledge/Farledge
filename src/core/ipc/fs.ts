import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'

export interface DirEntry {
  name: string
  path: string
  relativePath: string
  isDir: boolean
  size: number
  modifiedMs: number | null
  extension: string | null
}

export interface FileReadResult {
  content: string
  size: number
  modifiedMs: number | null
  binary: boolean
  tooLarge: boolean
  /** Fingerprint of the file on disk, to pass to `writeTextFile`. */
  version: string
}

export interface WriteResult {
  /** The file no longer matches the expected version; nothing was written. */
  conflict: boolean
  /** Version now on disk (after the write, or the conflicting one). */
  version: string
  size: number
}

export interface BinaryReadResult {
  dataBase64: string
  mime: string
  size: number
}

export interface FsChangedPayload {
  root: string
  paths: string[]
}

export const FS_CHANGED_EVENT = 'farledge://fs-changed'

// ---------------------------------------------------------------------------
// Typed wrappers around the Rust commands
// ---------------------------------------------------------------------------

export function listDir(root: string, dir: string, showHidden: boolean): Promise<DirEntry[]> {
  return invoke<DirEntry[]>('list_dir', { root, dir, showHidden })
}

export function readTextFile(root: string, path: string): Promise<FileReadResult> {
  return invoke<FileReadResult>('read_text_file', { root, path })
}

export function readBinaryBase64(root: string, path: string): Promise<BinaryReadResult> {
  return invoke<BinaryReadResult>('read_binary_base64', { root, path })
}

/** Save text; with `expectedVersion`, refuses to replace a file that changed since. */
export function writeTextFile(
  root: string,
  path: string,
  content: string,
  expectedVersion: string | null,
): Promise<WriteResult> {
  return invoke<WriteResult>('write_text_file', { root, path, content, expectedVersion })
}

export function createEntry(
  root: string,
  parentDir: string,
  name: string,
  isDir: boolean,
): Promise<DirEntry> {
  return invoke<DirEntry>('create_entry', { root, parentDir, name, isDir })
}

export function copyEntry(
  sourceRoot: string,
  sourcePath: string,
  destRoot: string,
  destDir: string,
): Promise<DirEntry> {
  return invoke<DirEntry>('copy_entry', { sourceRoot, sourcePath, destRoot, destDir })
}

export function importEntries(
  sourcePaths: string[],
  destRoot: string,
  destDir: string,
): Promise<DirEntry[]> {
  return invoke<DirEntry[]>('import_entries', { sourcePaths, destRoot, destDir })
}

export function writeClipboardFiles(root: string, paths: string[]): Promise<void> {
  return invoke<void>('write_clipboard_files', { root, paths })
}

export function readClipboardFiles(): Promise<string[]> {
  return invoke<string[]>('read_clipboard_files')
}

export function renameEntry(root: string, oldPath: string, newName: string): Promise<DirEntry> {
  return invoke<DirEntry>('rename_entry', { root, oldPath, newName })
}

export function deleteEntry(root: string, path: string): Promise<void> {
  return invoke<void>('delete_entry', { root, path })
}

export function trashEntry(root: string, path: string): Promise<void> {
  return invoke<void>('trash_entry', { root, path })
}

export function watchProject(root: string): Promise<string> {
  return invoke<string>('watch_project', { root })
}

export function unwatchProject(root: string): Promise<void> {
  return invoke<void>('unwatch_project', { root })
}

export function setWatcherIgnorePatterns(patterns: string[]): Promise<void> {
  return invoke<void>('set_watcher_ignore_patterns', { patterns })
}

export function listenFsChanged(
  handler: (payload: FsChangedPayload) => void,
): Promise<UnlistenFn> {
  return listen<FsChangedPayload>(FS_CHANGED_EVENT, (event) => handler(event.payload))
}

export function canonicalizeRoot(path: string): Promise<string> {
  return invoke<string>('canonicalize_root', { path })
}

export function openExternal(root: string, path: string): Promise<void> {
  return invoke<void>('open_external', { root, path })
}

export function revealInFolder(root: string, path: string): Promise<void> {
  return invoke<void>('reveal_in_folder', { root, path })
}

export function openExternalUrl(url: string): Promise<void> {
  return invoke<void>('open_external_url', { url })
}

/** Allow `farledge-media://` to stream files inside a canonical project root. */
export function registerMediaRoot(root: string): Promise<string> {
  return invoke<string>('register_media_root', { root })
}

export function unregisterMediaRoot(root: string): Promise<void> {
  return invoke<void>('unregister_media_root', { root })
}

/**
 * Build a streaming URL served by the Rust `farledge-media` URI scheme.
 * `rev` busts media caches when the file changes on disk.
 */
export function buildMediaUrl(root: string, path: string, rev?: number): string {
  const isWindows = typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent)
  const base = isWindows
    ? 'http://farledge-media.localhost/stream'
    : 'farledge-media://localhost/stream'
  const query = `root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`
  return rev === undefined ? `${base}?${query}` : `${base}?${query}&rev=${rev}`
}

export function createWindow(initialRoot: string | null): Promise<string> {
  return invoke<string>('create_window', { initialRoot })
}

/** Native folder picker (tauri-plugin-dialog). Returns null when cancelled. */
export async function pickFolder(title = 'Open Project Folder'): Promise<string | null> {
  const selected = await open({
    directory: true,
    multiple: false,
    title,
  })
  return typeof selected === 'string' ? selected : null
}
