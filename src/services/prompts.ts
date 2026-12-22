/**
 * Built-in prompt language — a dedicated preference, INDEPENDENT of the UI
 * language.
 *
 * The prompt stack sent to the model (system guidelines, mode instructions,
 * environment blocks, summaries, web extraction, skill index, subagents,
 * worker rules) uses the language configured in Settings → 提示词语言
 * (`UserPreferences.promptLanguage`). The interface language only controls the
 * UI chrome; a Chinese UI can run English prompts and vice versa.
 *
 * The choice is evaluated per call (never frozen at module load) so changing
 * the preference applies on the next turn without restarting the app. The
 * reply itself still follows the language of the user's latest message (see
 * the language rule in the behavior guidelines).
 */

import type { CustomPromptOverride, CustomPromptOverrides } from '@shared/types'
import { PROMPT_BY_ID } from '@/services/promptCatalog'

export type PromptLanguage = 'zh-CN' | 'en-US'
export type PromptLang = 'zh' | 'en'

/** Default until the persisted preferences load: Chinese (historical default). */
let currentPromptLanguage: PromptLanguage = 'zh-CN'

/** User overrides mirrored from `UserPreferences.customPrompts` (see App). */
let customPromptOverrides: CustomPromptOverrides = {}
/** Monotonic counter bumped on override changes — used in prompt-related cache keys. */
let promptOverridesRevision = 0

/** Update the active prompt language (called by App when preferences load/change). */
export function setPromptLanguage(language: PromptLanguage | undefined): void {
  currentPromptLanguage = language === 'en-US' ? 'en-US' : 'zh-CN'
}

/** The configured prompt language. */
export function getPromptLanguage(): PromptLanguage {
  return currentPromptLanguage
}

/** Current prompt language in the short form used by the prompt packs. */
export function promptLang(): PromptLang {
  return currentPromptLanguage === 'en-US' ? 'en' : 'zh'
}

/** Pick the variant that matches the configured prompt language. */
export function pickPrompt<T>(zh: T, en: T): T {
  return currentPromptLanguage === 'en-US' ? en : zh
}

/**
 * Install the user's custom prompt overrides (called by App whenever
 * `preferences.customPrompts` changes). Only non-empty string values are kept;
 * everything else falls back to the built-in catalog default.
 */
export function setCustomPrompts(overrides: CustomPromptOverrides | undefined): void {
  const next: CustomPromptOverrides = {}
  if (overrides && typeof overrides === 'object') {
    for (const [id, raw] of Object.entries(overrides)) {
      if (!raw || typeof raw !== 'object') continue
      const entry: CustomPromptOverride = {}
      if (typeof raw.zh === 'string' && raw.zh.trim() !== '') entry.zh = raw.zh
      if (typeof raw.en === 'string' && raw.en.trim() !== '') entry.en = raw.en
      if (entry.zh !== undefined || entry.en !== undefined) next[id] = entry
    }
  }
  if (JSON.stringify(next) === JSON.stringify(customPromptOverrides)) return
  customPromptOverrides = next
  promptOverridesRevision++
}

/** Read the current custom override map (copy — callers may not mutate state). */
export function getCustomPrompts(): CustomPromptOverrides {
  const copy: CustomPromptOverrides = {}
  for (const [id, entry] of Object.entries(customPromptOverrides)) copy[id] = { ...entry }
  return copy
}

/** Revision bumped whenever the override map changes (for cache keys). */
export function getPromptOverridesRevision(): number {
  return promptOverridesRevision
}

/** Built-in default text for a catalog prompt in the given (or active) language. */
export function getPromptDefault(id: string, lang: PromptLang = promptLang()): string {
  return PROMPT_BY_ID[id]?.[lang] ?? ''
}

/** The active override for a catalog prompt (undefined when not customized). */
export function getPromptOverride(id: string, lang: PromptLang = promptLang()): string | undefined {
  const text = customPromptOverrides[id]?.[lang]
  return typeof text === 'string' && text.trim() !== '' ? text : undefined
}

export function hasPromptOverride(id: string, lang: PromptLang = promptLang()): boolean {
  return getPromptOverride(id, lang) !== undefined
}

const PROMPT_VAR_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g

/** Replace `{{name}}` placeholders; unknown placeholders are left untouched. */
export function renderPromptVars(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template
  return template.replace(PROMPT_VAR_RE, (match, name: string) =>
    name in vars ? String(vars[name]) : match,
  )
}

/**
 * Resolve a catalog prompt: a non-empty override for the active prompt language
 * wins, otherwise the catalog default. Then fill `{{var}}` placeholders.
 */
export function promptText(id: string, vars?: Record<string, string | number>): string {
  const lang = promptLang()
  const template = getPromptOverride(id, lang) ?? getPromptDefault(id, lang)
  return renderPromptVars(template, vars)
}
