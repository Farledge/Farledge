import { confirm } from '@tauri-apps/plugin-dialog'

export interface ConfirmOptions {
  title?: string
  okLabel?: string
  cancelLabel?: string
  danger?: boolean
}

/**
 * Native confirmation dialog via tauri-plugin-dialog. WKWebView does not
 * implement window.confirm() without a UI delegate, so every destructive or
 * discard prompt goes through this helper instead.
 */
export async function confirmAction(message: string, options: ConfirmOptions = {}): Promise<boolean> {
  try {
    return await confirm(message, {
      title: options.title ?? 'Farledge',
      kind: options.danger ? 'warning' : 'info',
      okLabel: options.okLabel ?? (options.danger ? 'Delete' : 'Continue'),
      cancelLabel: options.cancelLabel ?? 'Cancel',
    })
  } catch (error) {
    console.error('[farledge] confirmation dialog failed', error)
    return false
  }
}
