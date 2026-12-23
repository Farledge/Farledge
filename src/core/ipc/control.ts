import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type { GitDiffSection } from './git'
import type { ReviewAnnotation } from '../services/annotations'

/** Event emitted by Rust when a local CLI command targets this window. */
export const CONTROL_COMMAND_EVENT = 'farledge://control-command'

export type ControlMethod = 'ping' | 'context' | 'open' | 'diff' | 'reveal'

export interface ControlOpenParams {
  /** Canonical absolute path validated by Rust. */
  path: string
  /** Canonical project root validated/inferred by Rust. */
  project: string
  /** Project-root-relative path (forward slashes). */
  relativePath?: string
  line?: number | null
  endLine?: number | null
}

export interface ControlDiffParams {
  path: string
  project: string
  relativePath?: string
  section?: GitDiffSection
}

export interface ControlRevealParams {
  path: string
  project: string
  relativePath?: string
  /** True when Rust already revealed the item in the OS file manager. */
  os?: boolean
}

export interface ControlContextParams {
  withText?: boolean
  /** Include the active project's review annotations in the snapshot. */
  withAnnotations?: boolean
}

export type ControlCommandPayload =
  | { id: string; method: 'ping'; params: Record<string, unknown> }
  | { id: string; method: 'context'; params: ControlContextParams }
  | { id: string; method: 'open'; params: ControlOpenParams }
  | { id: string; method: 'diff'; params: ControlDiffParams }
  | { id: string; method: 'reveal'; params: ControlRevealParams }

export interface ControlContextSelection {
  startLine: number
  endLine: number
  column: number | null
  hasSelection: boolean
  text?: string
}

export interface ControlContextTab {
  id: string
  root: string
  path: string
  relativePath: string
  name: string
  extension: string | null
  handlerId: string
  kind: string
  mode: 'view' | 'edit'
  dirty: boolean
  active: boolean
}

export interface ControlActiveTab extends ControlContextTab {
  selection: ControlContextSelection | null
}

export interface ControlContextSnapshot {
  activeRoot: string | null
  openProjects: Array<{ root: string; name: string }>
  activeTab: ControlActiveTab | null
  openTabs: ControlContextTab[]
  /** Count of pending review annotations in the active project (0 when none). */
  annotationCount: number
  /** Present only when `withAnnotations` is requested. */
  annotations?: readonly ReviewAnnotation[]
}

/** Subscribe to control commands forwarded by the Rust control server. */
export function listenControlCommand(
  handler: (payload: ControlCommandPayload) => void,
): Promise<UnlistenFn> {
  return listen<ControlCommandPayload>(CONTROL_COMMAND_EVENT, (event) => handler(event.payload))
}

/** Send the result for a control command back to the waiting CLI request. */
export function sendControlReply(
  requestId: string,
  ok: boolean,
  result?: unknown,
  error?: string,
): Promise<void> {
  return invoke<void>('control_reply', {
    requestId,
    ok,
    result: result === undefined ? null : result,
    error: error ?? null,
  })
}
