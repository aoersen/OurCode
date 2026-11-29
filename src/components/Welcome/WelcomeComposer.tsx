/**
 * The welcome composer.
 *
 * Deliberately narrower than the chat panel's composer: it only carries what
 * matters before a session exists — the goal itself, which model will answer,
 * the project the conversation lands in, and the two input tokens (@ / /).
 * Attachments are the one exception: a screenshot or a file dragged out of
 * the tree is often the whole request, and this page is where that request
 * starts. Paste / drop / file-pick stage images as multimodal content and
 * file-tree drops become path chips, both sent with the first message.
 * Mode switching and queueing still live in the real composer once the
 * conversation starts.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { MessageAttachment } from '@/types'
import { useI18n } from '@/i18n/useI18n'
import { useUIStore } from '@/stores/uiStore'
import { isComposingEvent } from '@/utils/composition'
import { imageAttachmentDataUrl, isImageFile } from '@/utils/imageAttach'
import { basename } from '@/utils/fileRefs'
import { dragHasFiles, extractDroppedPaths, hasTreeFileDrag } from '@/utils/fileDrop'
import FileChip from '../ChatPanel/FileChip'
import { ArrowUpIcon, ChevronDownIcon, FolderIcon, InfoIcon } from './WelcomeIcons'

interface WelcomeComposerProps {
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
  /** Model label ("72中转 · deepseek-flash") or '' when nothing is configured. */
  modelLabel: string
  modelConfigured: boolean
  /** Opens the in-place model picker — never Settings (the picker links there). */
  onToggleModelPicker: () => void
  modelPickerOpen: boolean
  /** The chip the model picker hangs off. */
  modelChipRef?: React.RefObject<HTMLButtonElement>
  /** Project the first message will be created in ('' = nothing selected). */
  projectName?: string
  onOpenProjectSwitcher?: () => void
  /** Images staged for the first message (multimodal content, not paths). */
  images: MessageAttachment[]
  onAddImages: (files: File[]) => void
  onRemoveImage: (id: string) => void
  /** Files staged for the first message (path references, not content). */
  contextFiles: string[]
  /** Project root — chips/links render relative to it when the file is inside. */
  rootPath: string
  /** `trusted` marks a path dragged out of the app's own file tree: it is
   *  already visible to the user, so no native read-permission dialog. */
  onAddContextFiles: (paths: string[], opts?: { trusted?: boolean }) => void
  onRemoveContextFile: (path: string) => void
  autoFocus?: boolean
}

const MAX_HEIGHT = 160

export default function WelcomeComposer({
  value,
  onChange,
  onSubmit,
  modelLabel,
  modelConfigured,
  onToggleModelPicker,
  modelPickerOpen,
  modelChipRef,
  projectName = '',
  onOpenProjectSwitcher,
  images,
  onAddImages,
  onRemoveImage,
  contextFiles,
  rootPath,
  onAddContextFiles,
  onRemoveContextFile,
  autoFocus = false,
}: WelcomeComposerProps) {
  const t = useI18n()
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const [isDragOver, setIsDragOver] = useState(false)

  /** Split one drop into the two attachment kinds this composer understands.
   *  Used by the box's own handler and the window-level net so a drop behaves
   *  identically wherever it lands. */
  const absorbDrop = useCallback((dt: DataTransfer | null) => {
    if (!dt) return
    const files = Array.from(dt.files || [])
    const imageFiles = files.filter(isImageFile)
    if (imageFiles.length > 0) onAddImages(imageFiles)

    // Images travel as content, not as path references — their file paths must
    // not also become chips.
    const imageNames = new Set(imageFiles.map((f) => f.name))
    const paths = extractDroppedPaths(dt).filter((p) => !imageNames.has(basename(p)))
    // A node dragged out of the app's own file tree carries only the custom
    // MIME type — it never appears in dataTransfer.files.
    const treePath = dt.getData('application/x-ourcode-path')
    if (treePath) {
      void onAddContextFiles([treePath], { trusted: true })
    } else if (paths.length > 0) {
      void onAddContextFiles([...new Set(paths)])
    } else if (imageFiles.length === 0 && dragHasFiles(dt)) {
      // Files arrived but none resolved to a path — say so instead of making
      // the drop look ignored.
      useUIStore.getState().showNotification(t('chat.dropPathUnavailable'), 'warning')
    }
  }, [onAddImages, onAddContextFiles, t])

  // Grow with content, then scroll. Runs on every value change so a sent
  // message collapses the box back to one line.
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`
  }, [value])

  useEffect(() => {
    if (autoFocus) textareaRef.current?.focus()
  }, [autoFocus])

  // Window-level safety net. A real drag is only delivered as a `drop` when
  // some dragover handler calls preventDefault(); without this, releasing an
  // attachment anywhere outside the composer (the file tree, the greeting, the
  // starter rail) silently does nothing — the exact "I dragged it over and
  // nothing happened" case. Drops inside the box are left to the handlers
  // below so an attachment is never added twice.
  useEffect(() => {
    const onDragOver = (e: DragEvent) => {
      const internal = hasTreeFileDrag(e.dataTransfer)
      if (!dragHasFiles(e.dataTransfer) && !internal) return
      e.preventDefault()
      if (e.dataTransfer) {
        // File-tree drags use effectAllowed 'move'; forcing 'copy' there makes
        // Chromium reject the drop (dragend without drop).
        e.dataTransfer.dropEffect = internal || e.dataTransfer.effectAllowed === 'move' ? 'move' : 'copy'
      }
    }
    const onDrop = (e: DragEvent) => {
      if ((e.target as HTMLElement)?.closest?.('[data-welcome-drop]')) return
      // A tree node dropped BACK onto the tree is a move, not an attachment.
      if ((e.target as HTMLElement)?.closest?.('#file-tree-root')) return
      const dt = e.dataTransfer
      if (!dt) return
      if (!dragHasFiles(dt) && !hasTreeFileDrag(dt)) return
      e.preventDefault()
      absorbDrop(dt)
    }
    document.addEventListener('dragover', onDragOver, true)
    document.addEventListener('drop', onDrop, true)
    return () => {
      document.removeEventListener('dragover', onDragOver, true)
      document.removeEventListener('drop', onDrop, true)
    }
  }, [absorbDrop])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // IME composition (pinyin candidates) must never be treated as "send".
    if (isComposingEvent(e)) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      onSubmit()
    }
  }

  /** Ctrl/Cmd+V with a screenshot on the clipboard attaches it as an image. */
  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData?.files || []).filter(isImageFile)
    if (files.length === 0) return
    e.preventDefault()
    onAddImages(files)
  }

  const handleDragOver = (e: React.DragEvent) => {
    const internal = hasTreeFileDrag(e.dataTransfer)
    if (!dragHasFiles(e.dataTransfer) && !internal) return
    e.preventDefault()
    // Match the source's effectAllowed or Chromium rejects the drop.
    e.dataTransfer.dropEffect = internal || e.dataTransfer.effectAllowed === 'move' ? 'move' : 'copy'
    setIsDragOver(true)
  }

  const handleDragLeave = (e: React.DragEvent) => {
    // Children bubble dragleave; only the container actually losing the drag
    // should clear the hint.
    if (e.currentTarget.contains(e.relatedTarget as Node)) return
    setIsDragOver(false)
  }

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setIsDragOver(false)
    absorbDrop(e.dataTransfer)
  }

  const insertToken = (token: string) => {
    onChange(value ? `${value}${value.endsWith(' ') ? '' : ' '}${token}` : token)
    textareaRef.current?.focus()
  }

  const canSend =
    (value.trim().length > 0 || images.length > 0 || contextFiles.length > 0) && modelConfigured

  return (
    <div
      className={`chat-input-box rounded-2xl relative ${isDragOver ? 'ring-2 ring-nova-accent/70' : ''}`}
      data-welcome-drop
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Drag-over hint: the whole box is a drop target, so the hint has to sit
          above every row (thumbnail strip, textarea, action row). */}
      {isDragOver && (
        <div
          className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none rounded-2xl"
          style={{ background: 'color-mix(in srgb, var(--accent) 16%, transparent)', border: '1.5px dashed var(--accent)' }}
        >
          <div
            className="px-3 py-1.5 rounded-full text-xs font-medium text-white shadow-sm"
            style={{ background: 'var(--accent)' }}
          >
            {t('welcome.composer.dropHint')}
          </div>
        </div>
      )}

      {/* 归属提示：敲下第一句之前就要知道这次会话落在哪个项目（设计 v3 ③）。 */}
      <div className="flex items-center gap-1.5 px-4 pt-3 text-[11px] text-nova-text-muted">
        <InfoIcon className="h-3.5 w-3.5 shrink-0 opacity-70" />
        <span className="min-w-0 truncate">
          {projectName
            ? t('welcome.composer.projectCaption', { project: projectName })
            : t('welcome.composer.projectCaptionNone')}
        </span>
      </div>

      {/* Staged file paths — same chips as the chat composer. */}
      {contextFiles.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 px-3 pt-2">
          {contextFiles.map((file) => (
            <FileChip
              key={file}
              path={file}
              rootPath={rootPath}
              removable
              onRemove={onRemoveContextFile}
              removeLabel={t('chat.removeFile')}
            />
          ))}
        </div>
      )}

      {/* Staged images — thumbnails exactly like the chat composer so the first
          message and later turns look the same. */}
      {images.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 px-3 pt-2">
          {images.map((img) => (
            <div key={img.id} className="relative group">
              <img
                src={imageAttachmentDataUrl(img)}
                alt={img.name}
                title={img.name}
                className="h-12 w-12 object-cover rounded-md border border-nova-border"
              />
              <button
                type="button"
                onClick={() => onRemoveImage(img.id)}
                title={t('chat.removeImage')}
                className="absolute -top-1.5 -right-1.5 hidden group-hover:flex w-4 h-4 items-center justify-center rounded-full bg-nova-surface border border-nova-border text-nova-text-muted hover:text-nova-text-primary text-[11px] leading-none"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      <textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        rows={2}
        data-ai-input
        placeholder={t('welcome.composer.placeholder')}
        aria-label={t('welcome.composer.placeholder')}
        className="w-full resize-none bg-transparent px-4 pt-2 pb-2 text-[13.5px] leading-relaxed text-nova-text-primary placeholder:text-nova-text-muted outline-none"
        style={{ maxHeight: MAX_HEIGHT }}
      />

      {/* Wraps before it overflows: the chat column can be as narrow as 480px
          (model chip + project chip + token buttons + send do not fit on one
          line there), and a clipped send button is worse than a second row. */}
      <div className="flex items-end gap-2 px-3 pb-2.5 pt-1">
        <div className="flex flex-1 min-w-0 flex-wrap items-center gap-2">
          <button
            ref={modelChipRef}
            type="button"
            onClick={onToggleModelPicker}
            aria-haspopup="dialog"
            aria-expanded={modelPickerOpen}
            title={t('chat.selectModel')}
            className={`flex items-center gap-1.5 h-7 px-2.5 rounded-md border text-[11.5px] transition-colors ${
              modelConfigured
                ? 'border-nova-border text-nova-text-secondary hover:border-nova-accent/50 hover:text-nova-text-primary'
                : 'border-orange-500/40 text-orange-500 hover:border-orange-500/70'
            }`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${modelConfigured ? 'bg-emerald-500' : 'bg-orange-500'}`}
              aria-hidden
            />
            <span className="max-w-[140px] truncate">
              {modelConfigured ? modelLabel : t('welcome.env.modelMissing')}
            </span>
            <ChevronDownIcon
              className={`w-3 h-3 opacity-60 transition-transform ${modelPickerOpen ? 'rotate-180' : ''}`}
            />
          </button>

          <button
            type="button"
            onClick={onOpenProjectSwitcher}
            disabled={!onOpenProjectSwitcher}
            title={t('welcome.project.switch')}
            className="flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-nova-border text-[11.5px] text-nova-text-secondary transition-colors hover:border-nova-accent/50 hover:text-nova-text-primary disabled:cursor-default"
          >
            <FolderIcon className="h-3.5 w-3.5 text-nova-accent" />
            <span className="max-w-[120px] truncate">
              {projectName || t('welcome.project.none')}
            </span>
          </button>

          <button
            type="button"
            onClick={() => imageInputRef.current?.click()}
            aria-label={t('chat.attachImage')}
            title={t('chat.attachImage')}
            className="h-7 w-7 rounded-md border border-nova-border text-nova-text-muted hover:text-nova-text-primary hover:border-nova-accent/50 transition-colors grid place-items-center"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
              <circle cx="8.5" cy="8.5" r="1.5" />
              <polyline points="21 15 16 10 5 21" />
            </svg>
          </button>
          {/* Image picking goes through FileReader in the renderer — the fs IPC
              text-decodes and would corrupt binary. */}
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = Array.from(e.target.files || [])
              if (files.length > 0) onAddImages(files)
              e.target.value = ''
            }}
          />

          <button
            type="button"
            onClick={() => insertToken('@')}
            className="h-7 w-7 rounded-md border border-nova-border text-[11.5px] font-mono text-nova-text-muted hover:text-nova-text-primary hover:border-nova-accent/50 transition-colors"
            title={t('welcome.composer.atHint')}
          >
            @
          </button>
          <button
            type="button"
            onClick={() => insertToken('/')}
            className="h-7 w-7 rounded-md border border-nova-border text-[11.5px] font-mono text-nova-text-muted hover:text-nova-text-primary hover:border-nova-accent/50 transition-colors"
            title={t('welcome.composer.slashHint')}
          >
            /
          </button>
        </div>

        <button
          type="button"
          onClick={onSubmit}
          disabled={!canSend}
          aria-label={t('welcome.composer.send')}
          className="w-8 h-8 shrink-0 rounded-full grid place-items-center text-white transition-all bg-nova-accent hover:brightness-110 disabled:bg-nova-hover disabled:text-nova-text-muted disabled:cursor-not-allowed"
        >
          <ArrowUpIcon />
        </button>
      </div>
    </div>
  )
}
