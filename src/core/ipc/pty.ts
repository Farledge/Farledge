import { Channel, invoke } from '@tauri-apps/api/core'

export interface PtyOutputEvent {
  type: 'output'
  dataBase64: string
}

export interface PtyExitEvent {
  type: 'exit'
  code: number | null
}

export type PtyEvent = PtyOutputEvent | PtyExitEvent

export interface PtySpawnResult {
  id: string
  shell: string
  cwd: string
}

/** Decode a base64 chunk from the Rust PTY reader into raw bytes for xterm. */
export function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

/** Create a Tauri IPC channel wired to the given PTY event callback. */
export function createPtyChannel(onEvent: (event: PtyEvent) => void): Channel<PtyEvent> {
  return new Channel<PtyEvent>(onEvent)
}

export function ptySpawn(
  cwd: string,
  cols: number,
  rows: number,
  onEvent: (event: PtyEvent) => void,
): Promise<PtySpawnResult> {
  const onEventChannel = createPtyChannel(onEvent)
  return invoke<PtySpawnResult>('pty_spawn', {
    cwd,
    cols,
    rows,
    onEvent: onEventChannel,
  })
}

export function ptyWrite(id: string, data: string): Promise<void> {
  return invoke<void>('pty_write', { id, data })
}

/** Report output bytes as processed; the backend pauses while too many are not. */
export function ptyAck(id: string, bytes: number): Promise<void> {
  return invoke<void>('pty_ack', { id, bytes })
}

export function ptyResize(id: string, cols: number, rows: number): Promise<void> {
  return invoke<void>('pty_resize', { id, cols, rows })
}

export function ptyKill(id: string): Promise<void> {
  return invoke<void>('pty_kill', { id })
}

export function ptyKillForCwd(cwd: string): Promise<void> {
  return invoke<void>('pty_kill_for_cwd', { cwd })
}
