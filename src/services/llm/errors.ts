import type { ChatError } from '@/types'
import { t } from '@/i18n'
import { redactSecrets, type RedactSecretsOptions } from './redact'
import { isSessionTurnLimitError } from './turnLimit'

/** 余额/额度类错误：多数中转站与官方 API 都用 403 表示「额度不够」，与
 *  真正鉴权失败（Key 错/无权限）同码。这里按响应体特征区分，避免把
 *  「余额不足」误导成「无效的 API Key」。 */
const QUOTA_PATTERNS: RegExp[] = [
  /insufficient[_\s-]*user[_\s-]*quota/i,
  /insufficient[_\s-]*quota/i,
  /insufficient[_\s-]*(balance|funds|credit)/i,
  /credit\s+balance\s+is\s+too\s+low/i,
  /payment\s+required/i,
  /arrears/i,
  /预扣费/,
  /余额/,
  /剩余额度/,
  /额度(不足|用完|已用尽|耗尽)/,
]

function isQuotaError(message: string): boolean {
  return QUOTA_PATTERNS.some((re) => re.test(message))
}

/**
 * Parse an exception thrown by the LLM layer into a structured, user-friendly
 * ChatError. The adapters throw messages shaped like
 *   `API 请求失败 (401): {"error":{"message":"invalid api key"}}`
 * — the raw JSON body (if any) is kept in `detail` so the UI can render it in a
 * collapsible area instead of dumping it into the chat as plain text.
 *
 * `redact` (the request's own secrets) masks API keys that a provider error
 * body may echo back — defense in depth on top of LLMClient's choke-point
 * redaction.
 */
export function parseLLMError(error: unknown, opts?: { redact?: RedactSecretsOptions }): ChatError {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const message = opts?.redact ? redactSecrets(raw, opts.redact) : raw
  // Most adapters report `API 请求失败 (400): …`; some relays use the bare
  // `status_code=400` form — accept both so the code badge still shows.
  const codeMatch = message.match(/\((\d{3})\)/) ?? message.match(/status_code[=:]\s?(\d{3})/)
  const code = codeMatch ? Number(codeMatch[1]) : undefined

  let type: ChatError['type']
  if (isSessionTurnLimitError(message)) {
    // Relay gateway turn cap (Codex-style). The chat path normally recovers
    // automatically; this card only appears when compaction is disabled or the
    // retry also failed.
    type = 'turn_limit'
  } else if (message.includes('超时') || message.toLowerCase().includes('timeout')) {
    type = 'timeout'
  } else if (
    message.toLowerCase().includes('failed to fetch') ||
    message.toLowerCase().includes('networkerror') ||
    message.toLowerCase().includes('load failed') ||
    message.toLowerCase().includes('network') ||
    message.includes('网络')
  ) {
    type = 'network'
  } else if (isQuotaError(message)) {
    // 余额/额度不足通常也是 403（DeepSeek / one-api / new-api 都这样回），必须先于
    // auth 判定，否则会被显示成「无效的 API Key」，让人去反复核对密钥。
    type = 'quota'
  } else if (code === 401 || code === 403) {
    type = 'auth'
  } else if (code === 408 || code === 429) {
    type = 'rate_limit'
  } else if (code !== undefined && code >= 500) {
    type = 'server'
  } else if (code !== undefined && code >= 400) {
    // 400/404/413/415/422… — the provider rejected the payload: context too
    // long, an incomplete tool-call history, an unsupported body, etc. Show an
    // actionable hint instead of the generic "unknown error".
    type = 'bad_request'
  } else {
    type = 'unknown'
  }

  const friendly = {
    auth: () => t('chat.errorAuth'),
    quota: () => t('chat.errorQuota'),
    timeout: () => t('chat.errorTimeout'),
    network: () => t('chat.errorNetwork'),
    rate_limit: () => t('chat.errorRateLimit'),
    server: () => t('chat.errorServer', { code: code ?? 500 }),
    bad_request: () => t('chat.errorBadRequest', { code: code ?? 400 }),
    turn_limit: () => t('chat.errorTurnLimit'),
    unknown: () => t('chat.errorUnknown'),
  }[type]()

  // Everything after the status prefix, e.g. `API 请求失败 (401): ` — the raw
  // upstream error body. Only surfaced inside the card's collapsible detail.
  const detailMatch = message.match(/^[\s\S]*?\):\s*([\s\S]+)$/)
  const detail = detailMatch && detailMatch[1].trim() ? detailMatch[1].trim() : undefined

  return { code, type, message: friendly, detail }
}
