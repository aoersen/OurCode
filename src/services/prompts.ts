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

export type PromptLanguage = 'zh-CN' | 'en-US'
export type PromptLang = 'zh' | 'en'

/** Default until the persisted preferences load: Chinese (historical default). */
let currentPromptLanguage: PromptLanguage = 'zh-CN'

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
