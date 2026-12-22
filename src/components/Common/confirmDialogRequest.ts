/**
 * Renderer-wide request channel for the in-app confirmation dialog.
 *
 * Electron's `window.confirm` opens the OS-native message box, which on
 * Windows ignores the app theme and can render the buttons without labels
 * under CJK locales (the Cancel button comes up blank), so every confirmation
 * goes through ConfirmDialogHost instead. This module stays free of React /
 * DOM imports so stores and services running under the Node test environment
 * can request a confirmation without pulling in the UI layer.
 */

export type ConfirmVariant = 'danger' | 'warning' | 'info'

export interface ConfirmOptions {
  /** Optional heading. When omitted the message is shown as the dialog body. */
  title?: string
  message: string
  confirmText?: string
  cancelText?: string
  variant?: ConfirmVariant
}

export interface ConfirmRequest {
  options: ConfirmOptions
  resolve: (confirmed: boolean) => void
}

type RequestHandler = (request: ConfirmRequest) => void

let handler: RequestHandler | null = null

/** Called by ConfirmDialogHost on mount/unmount. */
export function setConfirmRequestHandler(next: RequestHandler | null): void {
  handler = next
}

/**
 * Ask the user to confirm an action. Resolves `false` when the user cancels,
 * and also when no host is mounted (e.g. a non-UI test), so callers never
 * proceed unasked.
 */
export function askConfirm(options: ConfirmOptions | string): Promise<boolean> {
  const normalized = typeof options === 'string' ? { message: options } : options
  return new Promise((resolve) => {
    if (!handler) {
      resolve(false)
      return
    }
    handler({ options: normalized, resolve })
  })
}
