/**
 * Image attachments for a composer.
 *
 * Reading a File into a downscaled base64 attachment needs FileReader/canvas,
 * so it must stay in the renderer — the fs IPC text-decodes through iconv and
 * would corrupt binary. Both composers (welcome page and running conversation)
 * share this hook so they agree on the downscale, the per-message cap, and the
 * "an image alone is enough to send" contract.
 */
import { useCallback, useState } from 'react'
import { v4 as uuidv4 } from 'uuid'
import { MessageAttachment } from '@/types'
import { useI18n } from '@/i18n/useI18n'
import { useUIStore } from '@/stores/uiStore'
import { fileToImageAttachment, isImageFile, MAX_IMAGES_PER_MESSAGE } from '@/utils/imageAttach'

export interface ImageAttachments {
  /** Staged images, in the order they were added. */
  images: MessageAttachment[]
  /** Read image files into state. Non-images are ignored, unreadable files are
   *  reported instead of silently vanishing, and the cap holds across adds. */
  addImageFiles: (files: Iterable<File>) => Promise<MessageAttachment[]>
  removeImage: (id: string) => void
  clearImages: () => void
}

export function useImageAttachments(): ImageAttachments {
  const t = useI18n()
  const [images, setImages] = useState<MessageAttachment[]>([])

  const addImageFiles = useCallback(async (files: Iterable<File>): Promise<MessageAttachment[]> => {
    const picked = Array.from(files).filter(isImageFile)
    if (picked.length === 0) return []

    const attached: MessageAttachment[] = []
    for (const file of picked) {
      try {
        attached.push(await fileToImageAttachment(file, uuidv4()))
      } catch {
        useUIStore.getState().showNotification(t('chat.imageReadFailed', { name: file.name || 'image' }), 'error')
      }
    }
    if (attached.length === 0) return []

    setImages((prev) => {
      const next = [...prev, ...attached]
      if (next.length > MAX_IMAGES_PER_MESSAGE) {
        useUIStore.getState().showNotification(t('chat.imageTooMany', { max: MAX_IMAGES_PER_MESSAGE }), 'warning')
        return next.slice(0, MAX_IMAGES_PER_MESSAGE)
      }
      return next
    })
    return attached
  }, [t])

  const removeImage = useCallback((id: string) => {
    setImages((prev) => prev.filter((img) => img.id !== id))
  }, [])

  const clearImages = useCallback(() => setImages([]), [])

  return { images, addImageFiles, removeImage, clearImages }
}

export default useImageAttachments
