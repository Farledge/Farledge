import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

export interface WindowSession {
  roots: string[]
  activeRoot: string | null
  expandedRoots?: string[] | null
  workspaceId?: string | null
}

export interface SavedWorkspace {
  id: string
  name: string
  roots: string[]
  activeRoot: string | null
  expandedRoots?: string[] | null
  lastOpenedAt: number
  pinned: boolean
}

export interface BootstrapResult {
  session: WindowSession | null
  needsLegacyMigration: boolean
}

export const WORKSPACES_CHANGED_EVENT = 'farledge://workspaces-changed'

function inTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

export async function sessionBootstrap(): Promise<BootstrapResult> {
  if (!inTauri()) return { session: null, needsLegacyMigration: false }
  return invoke<BootstrapResult>('session_bootstrap')
}

export async function sessionTakeWindowRestore(token: string): Promise<WindowSession | null> {
  if (!inTauri()) return null
  return invoke<WindowSession | null>('session_take_window_restore', { token })
}

export async function sessionUpdateWindow(
  roots: string[],
  activeRoot: string | null,
  expandedRoots?: string[] | null,
  workspaceId?: string | null,
): Promise<void> {
  if (!inTauri()) return
  await invoke<void>('session_update_window', {
    roots,
    activeRoot,
    expandedRoots: expandedRoots ?? null,
    workspaceId: workspaceId ?? null,
  })
}

export async function sessionListWorkspaces(): Promise<SavedWorkspace[]> {
  if (!inTauri()) return []
  return invoke<SavedWorkspace[]>('session_list_workspaces')
}

export async function sessionGetWorkspace(id: string): Promise<SavedWorkspace | null> {
  if (!inTauri()) return null
  return invoke<SavedWorkspace | null>('session_get_workspace', { id })
}

export async function sessionRenameWorkspace(
  id: string,
  name: string,
): Promise<SavedWorkspace[]> {
  if (!inTauri()) return []
  return invoke<SavedWorkspace[]>('session_rename_workspace', { id, name })
}

export async function sessionRemoveWorkspace(id: string): Promise<SavedWorkspace[]> {
  if (!inTauri()) return []
  return invoke<SavedWorkspace[]>('session_remove_workspace', { id })
}

export async function sessionOpenWorkspaceInNewWindow(id: string): Promise<string> {
  if (!inTauri()) return ''
  return invoke<string>('session_open_workspace_in_new_window', { id })
}

export function listenWorkspacesChanged(handler: () => void): Promise<UnlistenFn> {
  if (!inTauri()) return Promise.resolve(() => undefined)
  return listen(WORKSPACES_CHANGED_EVENT, () => handler())
}
