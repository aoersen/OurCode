import { useCallback, useEffect, useRef, useState } from 'react'
import ConfirmDialog from './ConfirmDialog'
import { setConfirmRequestHandler, type ConfirmRequest } from './confirmDialogRequest'

/**
 * Renders the in-app confirmation dialog requested through `askConfirm()`.
 * Mounted once at the app root next to PromptDialogHost. A new request
 * supersedes an unanswered one (resolved `false`, i.e. cancelled).
 */
export default function ConfirmDialogHost() {
  const [request, setRequest] = useState<ConfirmRequest | null>(null)
  const currentRef = useRef<ConfirmRequest | null>(null)

  useEffect(() => {
    setConfirmRequestHandler((next) => {
      currentRef.current?.resolve(false)
      currentRef.current = next
      setRequest(next)
    })
    return () => {
      setConfirmRequestHandler(null)
      currentRef.current?.resolve(false)
      currentRef.current = null
    }
  }, [])

  const settle = useCallback((confirmed: boolean) => {
    const pending = currentRef.current
    currentRef.current = null
    setRequest(null)
    pending?.resolve(confirmed)
  }, [])

  useEffect(() => {
    if (!request) return
    // Capture phase so nested modals listening on document (e.g. the settings
    // dialog) don't also close on the same Escape press.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopImmediatePropagation()
      settle(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [request, settle])

  if (!request) return null

  return (
    <ConfirmDialog
      title={request.options.title}
      message={request.options.message}
      confirmText={request.options.confirmText}
      cancelText={request.options.cancelText}
      variant={request.options.variant}
      onConfirm={() => settle(true)}
      onCancel={() => settle(false)}
    />
  )
}
