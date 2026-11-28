/**
 * Model picker for the welcome hub.
 *
 * The chip used to jump straight to Settings, which is a detour: the question
 * before a conversation starts is "which model answers this first message",
 * not "edit my API configuration". This popover answers it in place —
 * provider first, then model, with search, favourites and keyboard navigation.
 * Settings stays one click away in the footer for real configuration work
 * (keys, base URLs, custom specs).
 *
 * Geometry: the panel is portalled to <body> and positioned fixed from the
 * trigger's rect. The hub is a scroll container inside `glass-chrome`, whose
 * backdrop-filter both clips and re-anchors fixed descendants — an in-tree
 * absolute panel would be cut off at small window heights. It flips above the
 * trigger when the bottom has no room, and never exceeds the viewport.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useI18n } from '@/i18n/useI18n'
import { getKnownContextWindow } from '@/services/llm/modelDefaults'
import { isCurrentModelUnlisted, withCurrentModel } from '@/services/llm/modelList'
import type { ApiConfigGroup, ModelInfo } from '@/types'
import ModalPortal from '@/components/Common/ModalPortal'
import {
  CheckIcon,
  RefreshIcon,
  SearchIcon,
  SlidersIcon,
  StarIcon,
  WarningIcon,
} from './WelcomeIcons'

interface WelcomeModelPickerProps {
  /** The chip this panel hangs off — used for positioning and click-outside. */
  anchorRef: React.RefObject<HTMLElement>
  groups: ApiConfigGroup[]
  group: ApiConfigGroup | null
  currentModelId: string
  models: ModelInfo[]
  isLoading: boolean
  error: string | null
  onSelectGroup: (groupId: string) => void
  onSelectModel: (modelId: string) => void
  onToggleFavorite: (modelId: string) => void
  onRefresh: () => void
  onOpenSettings: () => void
  onClose: () => void
}

const LISTBOX_ID = 'welcome-model-listbox'
const optionId = (index: number) => `welcome-model-option-${index}`

const PANEL_WIDTH = 420
const VIEWPORT_PAD = 8
const PANEL_MAX_HEIGHT = 440
/** Absolute floor: below this the panel would be a single unusable row. */
const PANEL_MIN_HEIGHT = 140
/** Below this the panel prefers opening upward instead of squeezing. */
const COMFORT_HEIGHT = 320

interface PanelBox {
  left: number
  width: number
  maxHeight: number
  top?: number
  bottom?: number
}

/** 1,048,576 → "1M", 128000 → "128K" — same scale the chat selector uses. */
function formatContext(tokens: number): string {
  return tokens >= 1_048_576 ? `${Math.round(tokens / 1_048_576)}M` : `${Math.round(tokens / 1000)}K`
}

export default function WelcomeModelPicker({
  anchorRef,
  groups,
  group,
  currentModelId,
  models,
  isLoading,
  error,
  onSelectGroup,
  onSelectModel,
  onToggleFavorite,
  onRefresh,
  onOpenSettings,
  onClose,
}: WelcomeModelPickerProps) {
  const t = useI18n()
  const panelRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const lastAnchorRect = useRef<string>('')

  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(0)
  const [box, setBox] = useState<PanelBox | null>(null)

  // A hand-configured id (default model / relay alias) may not be in the
  // provider's /models response. Keep it visible as a real row so the current
  // choice never looks lost.
  const currentUnlisted = useMemo(
    () => isCurrentModelUnlisted(models, currentModelId),
    [models, currentModelId],
  )
  const sourceModels = useMemo(
    () => withCurrentModel(models, currentModelId),
    [models, currentModelId],
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = q
      ? sourceModels.filter(
          (m) => m.id.toLowerCase().includes(q) || (m.alias ?? '').toLowerCase().includes(q),
        )
      : sourceModels
    return [...list].sort((a, b) => {
      // The not-listed current model stays on top — it is what the user came
      // here to check, and alphabetical order would bury it.
      if (currentUnlisted) {
        if (a.id === currentModelId) return -1
        if (b.id === currentModelId) return 1
      }
      if (a.isFavorite !== b.isFavorite) return a.isFavorite ? -1 : 1
      return (a.alias || a.id).localeCompare(b.alias || b.id)
    })
  }, [sourceModels, query, currentUnlisted, currentModelId])

  // Anchor geometry — re-measured on resize and on any scroll (the hub scrolls
  // in an inner container, hence the capture phase).
  useLayoutEffect(() => {
    const measure = () => {
      const anchor = anchorRef.current
      if (!anchor) return
      const rect = anchor.getBoundingClientRect()
      // Scrolling the model list also fires scroll (capture) — skip when the
      // trigger itself has not moved, otherwise every wheel tick re-renders.
      const signature = `${rect.left}:${rect.top}:${rect.bottom}`
      if (signature === lastAnchorRect.current) return
      lastAnchorRect.current = signature

      const width = Math.min(PANEL_WIDTH, window.innerWidth - VIEWPORT_PAD * 2)
      const left = Math.min(
        Math.max(VIEWPORT_PAD, rect.left),
        Math.max(VIEWPORT_PAD, window.innerWidth - width - VIEWPORT_PAD),
      )
      const roomBelow = window.innerHeight - rect.bottom - VIEWPORT_PAD * 2
      const roomAbove = rect.top - VIEWPORT_PAD * 2
      // Reading top-down is the default; flip only when the bottom is clearly
      // tighter than the top.
      const openUp = roomBelow < COMFORT_HEIGHT && roomAbove > roomBelow
      const room = openUp ? roomAbove : roomBelow
      const maxHeight = Math.max(PANEL_MIN_HEIGHT, Math.min(PANEL_MAX_HEIGHT, room))
      setBox({
        left,
        width,
        maxHeight,
        ...(openUp
          ? { bottom: window.innerHeight - rect.top + VIEWPORT_PAD }
          : { top: rect.bottom + VIEWPORT_PAD }),
      })
    }

    measure()
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    return () => {
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
    }
  }, [anchorRef])

  // Focus the search field so typing filters immediately (the panel itself is
  // not a tab stop). Gated on `box` because the input only exists once the
  // anchor has been measured.
  const focusedOnce = useRef(false)
  useEffect(() => {
    if (!box || focusedOnce.current) return
    focusedOnce.current = true
    searchRef.current?.focus()
  }, [box])

  // Start on the model that will actually answer, not on the first row.
  useEffect(() => {
    const index = filtered.findIndex((m) => m.id === currentModelId)
    setHighlight(index >= 0 ? index : 0)
  }, [filtered, currentModelId])

  // Clicking outside closes. The trigger is excluded — it owns the toggle, and
  // closing here too would make it close-then-reopen.
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (panelRef.current?.contains(target)) return
      if (anchorRef.current?.contains(target)) return
      onClose()
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [anchorRef, onClose])

  // Keyboard highlight must stay visible inside the scrolling list.
  useEffect(() => {
    const list = listRef.current
    const row = list?.querySelector<HTMLElement>(`[data-option-index="${highlight}"]`)
    if (!list || !row) return
    const listRect = list.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    if (rowRect.top < listRect.top) list.scrollTop -= listRect.top - rowRect.top
    else if (rowRect.bottom > listRect.bottom) list.scrollTop += rowRect.bottom - listRect.bottom
  }, [highlight])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
        return
      }
      if (filtered.length === 0) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const dir = e.key === 'ArrowDown' ? 1 : -1
        setHighlight((current) => (current + dir + filtered.length) % filtered.length)
        return
      }
      if (e.key === 'Home') {
        e.preventDefault()
        setHighlight(0)
        return
      }
      if (e.key === 'End') {
        e.preventDefault()
        setHighlight(filtered.length - 1)
        return
      }
      if (e.key === 'Enter') {
        e.preventDefault()
        const target = filtered[highlight]
        if (target) onSelectModel(target.id)
      }
    },
    [filtered, highlight, onClose, onSelectModel],
  )

  if (!box) return null

  const showSearch = groups.length > 0
  const showProviderRow = groups.length > 1
  const highlighted = filtered[highlight] ?? null

  return (
    <ModalPortal>
      <div
        ref={panelRef}
        role="dialog"
        aria-label={t('chat.selectModel')}
        onKeyDown={handleKeyDown}
        className="fixed z-[90] flex flex-col overflow-hidden rounded-xl border border-nova-border bg-[var(--surface-popover)] shadow-xl"
        style={{ ...box, animation: 'fadeIn 0.12s ease-out' }}
      >
        {showSearch && (
          <div className="shrink-0 border-b border-nova-border bg-[var(--surface-sunken)] p-2.5">
            <div className="relative">
              <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 w-3.5 h-3.5 -translate-y-1/2 text-nova-text-muted" />
              <input
                ref={searchRef}
                type="text"
                role="combobox"
                aria-label={t('welcome.model.search')}
                aria-expanded
                aria-controls={LISTBOX_ID}
                aria-activedescendant={highlighted ? optionId(highlight) : undefined}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('welcome.model.search')}
                className="h-8 w-full rounded-lg border border-nova-border bg-[var(--surface)] pl-8 pr-12 text-[12.5px] text-nova-text-primary outline-none transition-colors placeholder:text-nova-text-muted focus:border-accent-60"
              />
              <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-nova-border px-1 py-px font-mono text-[9.5px] leading-tight text-nova-text-muted">
                ESC
              </span>
            </div>
          </div>
        )}

        {showProviderRow && (
          <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-nova-border px-2.5 py-2">
            <span className="shrink-0 pr-0.5 text-[10.5px] font-medium text-nova-text-muted">
              {t('welcome.model.provider')}
            </span>
            {groups.map((g) => {
              const active = g.id === group?.id
              return (
                <button
                  key={g.id}
                  type="button"
                  onClick={() => onSelectGroup(g.id)}
                  aria-pressed={active}
                  title={g.baseUrl}
                  className={`flex h-6 shrink-0 items-center gap-1.5 rounded-full border px-2 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nova-accent/40 ${
                    active
                      ? 'border-nova-accent/60 bg-nova-accent/10 text-nova-text-primary'
                      : 'border-nova-border text-nova-text-muted hover:border-nova-accent/40 hover:text-nova-text-secondary'
                  }`}
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ background: g.color || 'var(--accent)' }}
                    aria-hidden
                  />
                  <span className="max-w-[120px] truncate">{g.name}</span>
                </button>
              )
            })}
          </div>
        )}

        {group && (
          <div className="flex shrink-0 items-center justify-between px-3 pb-1 pt-2 text-[10.5px] font-medium text-nova-text-muted">
            <span className="min-w-0 truncate">
              {group.name}
              {models.length > 0 && (
                <span className="font-normal"> · {t('statusBar.modelsCount', { count: models.length })}</span>
              )}
            </span>
            <button
              type="button"
              onClick={onRefresh}
              disabled={isLoading}
              title={t('statusBar.refetchModels')}
              aria-label={t('statusBar.refetchModels')}
              className="flex h-5 shrink-0 items-center gap-1 rounded px-1 text-[10.5px] text-nova-text-muted transition-colors hover:text-nova-text-primary disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nova-accent/40"
            >
              <RefreshIcon className={`h-3 w-3 ${isLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        )}

        <div
          ref={listRef}
          id={LISTBOX_ID}
          role="listbox"
          aria-label={t('welcome.env.model')}
          className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5"
        >
          {groups.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-4 py-6 text-center">
              <span className="text-[12.5px] font-medium text-nova-text-primary">
                {t('welcome.model.noProvider')}
              </span>
              <span className="text-[11px] leading-relaxed text-nova-text-muted">
                {t('welcome.model.noProviderHint')}
              </span>
              <button
                type="button"
                onClick={onOpenSettings}
                className="mt-1 h-7 rounded-md bg-nova-accent px-3 text-[11.5px] font-medium text-white transition-all hover:brightness-110"
              >
                {t('welcome.notice.configure')}
              </button>
            </div>
          ) : (
            <>
              {isLoading && (
                <div className="flex items-center gap-2 px-2.5 py-3 text-[11.5px] text-nova-text-secondary">
                  <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-nova-accent/30 border-t-nova-accent" />
                  {t('statusBar.fetchingModels')}
                </div>
              )}

              {!isLoading && error && (
                <div className="mx-1 mt-1 flex items-start gap-2 rounded-lg bg-red-500/10 px-2.5 py-2 text-[11px] text-red-400">
                  <WarningIcon className="mt-px h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 break-words">
                    {t('models.listFailed')} {error}
                  </span>
                  <button
                    type="button"
                    onClick={onRefresh}
                    className="shrink-0 rounded px-1.5 py-0.5 text-red-300 transition-colors hover:bg-red-500/20"
                  >
                    {t('statusBar.retry')}
                  </button>
                </div>
              )}

              {!isLoading && !error && filtered.length === 0 && (
                <div className="flex flex-col items-center gap-2 px-4 py-6 text-center">
                  <span className="text-[12px] font-medium text-nova-text-primary">
                    {models.length === 0 ? t('welcome.model.empty') : t('welcome.model.noMatch')}
                  </span>
                  {models.length === 0 && (
                    <>
                      <span className="text-[11px] leading-relaxed text-nova-text-muted">
                        {t('welcome.model.emptyHint')}
                      </span>
                      <button
                        type="button"
                        onClick={onRefresh}
                        className="mt-1 h-7 rounded-md border border-nova-border px-3 text-[11.5px] text-nova-text-secondary transition-colors hover:border-nova-accent/50 hover:text-nova-text-primary"
                      >
                        {t('statusBar.refetchModels')}
                      </button>
                    </>
                  )}
                </div>
              )}

              {filtered.map((model, index) => {
                const selected = model.id === currentModelId
                const isHighlighted = index === highlight
                const contextWindow = model.contextWindow ?? getKnownContextWindow(model.id)
                return (
                  <div
                    key={model.id}
                    id={optionId(index)}
                    data-option-index={index}
                    role="option"
                    aria-selected={selected}
                    tabIndex={-1}
                    onClick={() => onSelectModel(model.id)}
                    onMouseEnter={() => setHighlight(index)}
                    className={`flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 transition-colors ${
                      isHighlighted ? 'bg-nova-hover' : ''
                    } ${selected ? 'bg-nova-accent/[0.07]' : ''}`}
                  >
                    <button
                      type="button"
                      tabIndex={-1}
                      onClick={(e) => {
                        e.stopPropagation()
                        onToggleFavorite(model.id)
                      }}
                      aria-label={model.isFavorite ? t('models.unfavorite') : t('models.favorite')}
                      title={model.isFavorite ? t('models.unfavorite') : t('models.favorite')}
                      className={`grid h-5 w-5 shrink-0 place-items-center rounded transition-colors ${
                        model.isFavorite
                          ? 'text-amber-500'
                          : 'text-nova-text-muted/60 hover:text-amber-500'
                      }`}
                    >
                      <StarIcon className="h-3.5 w-3.5" filled={model.isFavorite} />
                    </button>

                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="truncate text-[12.5px] font-medium text-nova-text-primary">
                        {model.alias || model.id}
                      </span>
                      {model.id === currentModelId && currentUnlisted && (
                        <span
                          title={t('models.notListedHint')}
                          className="shrink-0 rounded bg-amber-500/15 px-1 py-px text-[9.5px] leading-tight text-amber-500"
                        >
                          {t('models.configuredTag')}
                        </span>
                      )}
                      {model.vision && (
                        <span
                          title={t('models.visionSupportTitle')}
                          className="shrink-0 rounded bg-nova-accent/10 px-1 py-px text-[9.5px] leading-tight text-nova-accent"
                        >
                          {t('welcome.model.vision')}
                        </span>
                      )}
                      {model.functionCall && (
                        <span
                          title={t('models.functionCallingTitle')}
                          className="shrink-0 rounded bg-nova-accent/10 px-1 py-px text-[9.5px] leading-tight text-nova-accent"
                        >
                          {t('welcome.model.tools')}
                        </span>
                      )}
                      {model.isFree && (
                        <span className="shrink-0 rounded bg-green-500/15 px-1 py-px text-[9.5px] leading-tight text-green-500">
                          {t('models.free')}
                        </span>
                      )}
                    </span>

                    {contextWindow ? (
                      <span className="shrink-0 rounded-full bg-nova-hover px-1.5 py-0.5 text-[10px] tabular-nums text-nova-text-muted">
                        {formatContext(contextWindow)}
                      </span>
                    ) : null}

                    {selected && (
                      <span className="grid h-4 w-4 shrink-0 place-items-center rounded-full bg-nova-accent text-white">
                        <CheckIcon className="h-2.5 w-2.5" />
                      </span>
                    )}
                  </div>
                )
              })}
            </>
          )}
        </div>

        <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-t border-nova-border px-3">
          <button
            type="button"
            onClick={onOpenSettings}
            className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-nova-accent transition-colors hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nova-accent/40"
          >
            <SlidersIcon className="h-3.5 w-3.5" />
            <span className="truncate">{t('welcome.model.manage')}</span>
          </button>
          <span className="shrink-0 font-mono text-[9.5px] text-nova-text-muted">
            {t('welcome.model.hint')}
          </span>
        </div>
      </div>
    </ModalPortal>
  )
}
