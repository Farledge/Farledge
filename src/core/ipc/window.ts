import { getCurrentWindow } from '@tauri-apps/api/window'

/**
 * Update the native window title. Safe in browser/mock environments where the
 * Tauri window plugin is not present.
 */
export async function setWindowTitle(title: string): Promise<void> {
  if (typeof window === 'undefined') return
  if (!('__TAURI_INTERNALS__' in window)) return
  try {
    await getCurrentWindow().setTitle(title)
  } catch {
    // Ignore in mocks / non-Tauri environments.
  }
}
