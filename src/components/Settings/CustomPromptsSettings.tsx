/**
 * 设置 → 自定义提示词。
 *
 * Lists every catalogued, user-editable built-in prompt (system stack, mode
 * instructions, compaction, subagents/workers, context blocks, auxiliary LLM
 * requests, slash/editor command templates, runtime reminders). Each entry can
 * be edited for the active prompt language and reset independently; changes
 * persist to `UserPreferences.customPrompts` and apply on the next turn.
 *
 * Tool definitions and parameter schemas are intentionally absent — they are
 * the model's tool protocol contract and stay fixed in code.
 */
import { useEffect, useMemo, useRef, useState } from 'react'

import type { CustomPromptOverride, CustomPromptOverrides } from '@shared/types'
import { useI18n } from '@/i18n/useI18n'
import { PROMPT_BY_ID, PROMPT_CATALOG, PROMPT_CATEGORIES, type PromptCatalogEntry } from '@/services/promptCatalog'
import { setCustomPrompts, type PromptLang } from '@/services/prompts'
import { useEditorStore } from '@/stores/editorStore'
import {
  T_LABEL,
  T_META,
  SettingsBadge,
  SettingsButton,
  SettingsEmpty,
  SettingsInput,
  SettingsTextarea,
} from './settings-ui'

function cloneOverrides(src?: CustomPromptOverrides): CustomPromptOverrides {
  const out: CustomPromptOverrides = {}
  if (!src) return out
  for (const [id, entry] of Object.entries(src)) {
    if (!entry || typeof entry !== 'object') continue
    const clean: CustomPromptOverride = {}
    if (typeof entry.zh === 'string' && entry.zh.trim() !== '') clean.zh = entry.zh
    if (typeof entry.en === 'string' && entry.en.trim() !== '') clean.en = entry.en
    if (clean.zh !== undefined || clean.en !== undefined) out[id] = clean
  }
  return out
}

/** Apply one edited value to the override map: empty/default text clears the override. */
function withDraft(
  overrides: CustomPromptOverrides,
  lang: PromptLang,
  entry: PromptCatalogEntry,
  value: string,
): CustomPromptOverrides {
  const next = cloneOverrides(overrides)
  const cur: CustomPromptOverride = { ...(next[entry.id] ?? {}) }
  if (value.trim() === '' || value === entry[lang]) {
    delete cur[lang]
  } else {
    cur[lang] = value
  }
  if (cur.zh !== undefined || cur.en !== undefined) next[entry.id] = cur
  else delete next[entry.id]
  return next
}

const draftKey = (lang: PromptLang, id: string) => `${lang}::${id}`

function splitDraftKey(key: string): { lang: PromptLang; id: string } | null {
  const idx = key.indexOf('::')
  if (idx <= 0) return null
  const lang = key.slice(0, idx)
  if (lang !== 'zh' && lang !== 'en') return null
  return { lang, id: key.slice(idx + 2) }
}

export default function CustomPromptsSettings() {
  const t = useI18n()
  const preferences = useEditorStore((s) => s.preferences)
  const savePreferences = useEditorStore((s) => s.savePreferences)
  const lang: PromptLang = (preferences.promptLanguage ?? 'zh-CN') === 'en-US' ? 'en' : 'zh'

  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [overrides, setOverrides] = useState<CustomPromptOverrides>(() =>
    cloneOverrides(useEditorStore.getState().preferences.customPrompts),
  )
  const overridesRef = useRef(overrides)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const draftsRef = useRef<Record<string, string>>({})
  const dirtyRef = useRef<Set<string>>(new Set())

  const persist = (next: CustomPromptOverrides) => {
    overridesRef.current = next
    setOverrides(next)
    // Apply immediately in runtime memory, then persist to preferences.
    setCustomPrompts(next)
    void savePreferences({ customPrompts: next })
  }

  // Flush any focused-draft edits if the tab is closed without blurring the textarea.
  useEffect(() => {
    const dirty = dirtyRef.current
    return () => {
      if (dirty.size === 0) return
      let next = cloneOverrides(overridesRef.current)
      for (const key of Array.from(dirty)) {
        const parsed = splitDraftKey(key)
        const value = draftsRef.current[key]
        if (!parsed || value === undefined) continue
        const entry = PROMPT_BY_ID[parsed.id]
        if (!entry) continue
        next = withDraft(next, parsed.lang, entry, value)
      }
      overridesRef.current = next
      setCustomPrompts(next)
      void useEditorStore.getState().savePreferences({ customPrompts: next })
    }
  }, [])

  const commitDraft = (entry: PromptCatalogEntry) => {
    const key = draftKey(lang, entry.id)
    if (!dirtyRef.current.has(key)) return
    const value = draftsRef.current[key]
    dirtyRef.current.delete(key)
    const nextDrafts = { ...draftsRef.current }
    delete nextDrafts[key]
    draftsRef.current = nextDrafts
    setDrafts(nextDrafts)
    if (value === undefined) return
    const next = withDraft(overridesRef.current, lang, entry, value)
    if (JSON.stringify(next) !== JSON.stringify(overridesRef.current)) persist(next)
  }

  const resetEntry = (entry: PromptCatalogEntry) => {
    const key = draftKey(lang, entry.id)
    dirtyRef.current.delete(key)
    if (key in draftsRef.current) {
      const nextDrafts = { ...draftsRef.current }
      delete nextDrafts[key]
      draftsRef.current = nextDrafts
      setDrafts(nextDrafts)
    }
    const next = cloneOverrides(overridesRef.current)
    const cur = next[entry.id]
    if (!cur) return
    delete cur[lang]
    if (cur.zh === undefined && cur.en === undefined) delete next[entry.id]
    persist(next)
  }

  const q = query.trim().toLowerCase()
  const visibleEntries = useMemo(() => {
    if (!q) return PROMPT_CATALOG
    return PROMPT_CATALOG.filter((entry) => {
      const haystack = `${entry.title}\n${entry.description}\n${entry[lang]}\n${overrides[entry.id]?.[lang] ?? ''}`.toLowerCase()
      return haystack.includes(q)
    })
  }, [q, lang, overrides])

  const groups = useMemo(
    () =>
      PROMPT_CATEGORIES.map((category) => ({
        category,
        entries: visibleEntries.filter((entry) => entry.category === category.id),
      })).filter((group) => group.entries.length > 0),
    [visibleEntries],
  )

  const customizedCount = PROMPT_CATALOG.filter((entry) => !!overrides[entry.id]?.[lang]).length
  const languageLabel = lang === 'zh' ? '简体中文' : 'English'

  return (
    <>
      <section className="flex flex-col gap-3 rounded-xl border border-nova-border bg-nova-card px-5 py-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <p className="text-[13px] leading-[18px] text-nova-text-secondary">{t('prompts.intro')}</p>
            <p className={T_META}>{t('prompts.languageHint', { lang: languageLabel })}</p>
          </div>
          <SettingsBadge tone={customizedCount > 0 ? 'accent' : 'neutral'}>
            {t('prompts.customizedCount', { count: String(customizedCount) })}
          </SettingsBadge>
        </div>
        <div className="flex items-center gap-2">
          <SettingsInput
            label={t('prompts.searchLabel')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('prompts.searchPlaceholder')}
            className="min-w-0 flex-1"
            spellCheck={false}
          />
          {query && (
            <SettingsButton variant="ghost" onClick={() => setQuery('')} aria-label={t('prompts.clearSearch')}>
              ×
            </SettingsButton>
          )}
        </div>
      </section>

      <section className="flex flex-col gap-2 rounded-xl border border-nova-border bg-nova-card px-5 py-4">
        <h3 className={T_LABEL}>{t('prompts.fixedTitle')}</h3>
        <p className={T_META}>{t('prompts.fixedDesc')}</p>
      </section>

      {groups.length === 0 ? (
        <SettingsEmpty title={t('prompts.emptyTitle')} desc={t('prompts.emptyDesc')} />
      ) : (
        groups.map(({ category, entries }) => (
          <section
            key={category.id}
            aria-labelledby={`prompt-category-${category.id}`}
            className="flex flex-col rounded-xl border border-nova-border bg-nova-card px-5 py-4"
          >
            <header className="flex flex-col gap-1 pb-2">
              <h3 id={`prompt-category-${category.id}`} className="text-[14px] leading-[20px] font-semibold text-nova-text-primary">
                {category.title}
                <span className="ml-1.5 text-[12px] font-normal text-nova-text-muted">({entries.length})</span>
              </h3>
              <p className={T_META}>{category.description}</p>
            </header>

            {entries.map((entry) => {
              const key = draftKey(lang, entry.id)
              const overridden = !!overrides[entry.id]?.[lang]
              const draftValue = drafts[key]
              const draftChanged = draftValue !== undefined && draftValue.trim() !== '' && draftValue !== entry[lang]
              const canReset = overridden || draftChanged
              const value = draftValue !== undefined ? draftValue : overrides[entry.id]?.[lang] ?? entry[lang]
              const isOpen = !!q || !!expanded[entry.id]
              const editorId = `prompt-editor-${lang}-${entry.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`
              const rows = Math.min(16, Math.max(4, value.split('\n').length))

              return (
                <div key={entry.id} className="border-b border-nova-border py-3 last:border-b-0 last:pb-0">
                  <button
                    type="button"
                    aria-expanded={isOpen}
                    aria-controls={editorId}
                    onClick={() => setExpanded((prev) => ({ ...prev, [entry.id]: !prev[entry.id] }))}
                    className="flex w-full items-start justify-between gap-3 rounded-md text-left outline-none transition-colors hover:text-nova-text-primary focus-visible:ring-2 focus-visible:ring-accent-40"
                  >
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className={T_LABEL}>{entry.title}</span>
                        {overridden && <SettingsBadge tone="accent">{t('prompts.overridden')}</SettingsBadge>}
                      </span>
                      <span className={`${T_META} block`}>{entry.description}</span>
                    </span>
                    <svg
                      aria-hidden="true"
                      className={`mt-1 shrink-0 text-nova-text-muted transition-transform ${isOpen ? 'rotate-90' : ''}`}
                      width="12"
                      height="12"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.5"
                      strokeLinecap="round"
                    >
                      <path d="m9 6 6 6-6 6" />
                    </svg>
                  </button>

                  {isOpen && (
                    <div id={editorId} className="mt-2 flex flex-col gap-1.5">
                      <SettingsTextarea
                        label={entry.title}
                        value={value}
                        rows={rows}
                        spellCheck={false}
                        onChange={(e) => {
                          const nextDrafts = { ...draftsRef.current, [key]: e.target.value }
                          draftsRef.current = nextDrafts
                          setDrafts(nextDrafts)
                          dirtyRef.current.add(key)
                        }}
                        onBlur={() => commitDraft(entry)}
                      />
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className={T_META}>
                          {entry.vars?.length
                            ? t('prompts.vars', { vars: entry.vars.map((v) => `{{${v}}}`).join(' · ') })
                            : null}
                        </span>
                        <span className="flex shrink-0 items-center gap-2">
                          <span className={T_META}>{t('prompts.charCount', { count: String(value.length) })}</span>
                          <SettingsButton
                            variant="ghost"
                            disabled={!canReset}
                            onClick={() => resetEntry(entry)}
                            aria-label={`${t('prompts.reset')} ${entry.title}`}
                          >
                            {t('prompts.reset')}
                          </SettingsButton>
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </section>
        ))
      )}
    </>
  )
}
