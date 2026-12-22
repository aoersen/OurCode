import { useEffect, useId, useRef } from 'react'
import ModalPortal from './ModalPortal'
import Button from './Button'
import { useI18n } from '@/i18n/useI18n'
import type { ConfirmVariant } from './confirmDialogRequest'

export interface ConfirmDialogProps {
  title?: string
  message: string
  confirmText?: string
  cancelText?: string
  variant?: ConfirmVariant
  onConfirm: () => void
  onCancel: () => void
}

/**
 * In-app confirmation dialog, driven by `askConfirm()` through
 * ConfirmDialogHost. Portaled to <body> so a backdrop-filter ancestor (glass
 * panels) can't clip it or re-anchor its fixed overlay.
 */
export default function ConfirmDialog({
  title,
  message,
  confirmText,
  cancelText,
  variant = 'danger',
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const confirmRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const messageId = useId()
  const t = useI18n()

  useEffect(() => {
    confirmRef.current?.focus()
  }, [])

  return (
    <ModalPortal>
      <div
        className="fixed inset-0 z-[300] flex items-center justify-center bg-black/50 backdrop-blur-sm"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onCancel()
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={title ? titleId : undefined}
          aria-label={title ? undefined : t('common.confirm')}
          aria-describedby={messageId}
          data-testid="confirm-dialog"
          className="glass-modal rounded-xl shadow-2xl w-full max-w-md mx-4 animate-fade-in flex max-h-[80vh] flex-col"
        >
          <div className="px-5 pt-5 pb-4 overflow-y-auto">
            {title && (
              <h3 id={titleId} className="text-base font-semibold text-nova-text-primary mb-2">
                {title}
              </h3>
            )}
            <p
              id={messageId}
              className={`text-sm whitespace-pre-line break-words leading-relaxed ${
                title ? 'text-nova-text-secondary' : 'text-nova-text-primary'
              }`}
            >
              {message}
            </p>
          </div>
          <div className="flex justify-end gap-2 px-5 py-4 shrink-0">
            <Button variant="secondary" onClick={onCancel} data-testid="confirm-dialog-cancel">
              {cancelText ?? t('common.cancel')}
            </Button>
            <Button
              ref={confirmRef}
              variant={variant === 'danger' ? 'danger' : 'primary'}
              onClick={onConfirm}
              data-testid="confirm-dialog-confirm"
            >
              {confirmText ?? t('common.confirm')}
            </Button>
          </div>
        </div>
      </div>
    </ModalPortal>
  )
}
