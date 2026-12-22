/**
 * Session turn-limit detection for Codex-style relays (Xingchi et al.).
 *
 * These gateways reject a request once the history it carries exceeds a turn
 * budget (commonly 20 user turns or 100 model replies) and answer with either
 *   - HTTP 400 `param=session_turn_limit_exceeded`, or
 *   - a normal 200 assistant reply containing the gateway's notice.
 * The notice is a fixed, bilingual sentence family; everything here matches it
 * exactly (anchored at the start, bounded length, both /compact and /new
 * present). The detection is deliberately narrow: normal providers never emit
 * this text, and a model merely quoting the sentence must not trigger a lossy
 * compaction, so callers additionally gate on the request actually having a
 * long history (see isLongEnoughForTurnLimit).
 */

/** The gateway's structured error param — unambiguous when present. */
export const TURN_LIMIT_CODE = 'session_turn_limit_exceeded'
const TURN_LIMIT_CODE_RE = new RegExp(TURN_LIMIT_CODE, 'i')

/** Notice bodies longer than this are never treated as the gateway sentence. */
const NOTICE_MAX_CHARS = 800
/** Bound JSON error-body parsing (huge HTML/JSON error pages stay untouched). */
const MAX_JSON_ERROR_CHARS = 64 * 1024

/** Gateway sentence openings (Chinese and English variants). */
const ZH_NOTICE = /^当前会话模型已回复\s*\d+\s*轮[，,]\s*达到上限/
const EN_NOTICE = /^This conversation has reached\s*\d+\s+model turns\b/i
/** The notice ends with one of these instructions; a normal answer that quotes
 *  the sentence and then keeps explaining must not match. */
const NOTICE_TAIL = /(?:\/new to start a new session\.?|其他客户端请新建对话。?)\s*$/i

/** Strip the adapters' error prefix (`API 请求失败 (400): …`, `status_code=400, …`). */
function stripStatusPrefix(text: string): string {
  const prefixed = /^[\s\S]{0,80}?\(\d{3}\):\s*/.exec(text)
  if (prefixed) return text.slice(prefixed[0].length)
  const bare = /^status_code=\d{3}[,:]\s*/i.exec(text)
  if (bare) return text.slice(bare[0].length)
  return text
}

/** Pull `error.message` out of a JSON error body (prefix already stripped). */
function jsonErrorMessage(text: string): string | undefined {
  const trimmed = text.trim()
  if (trimmed.length > MAX_JSON_ERROR_CHARS) return undefined
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined
  try {
    const parsed = JSON.parse(trimmed)
    const message = parsed?.error?.message ?? parsed?.message
    return typeof message === 'string' ? message : undefined
  } catch {
    return undefined
  }
}

function isNoticeText(text: string): boolean {
  const s = text.trim()
  if (!s || s.length > NOTICE_MAX_CHARS) return false
  if (!ZH_NOTICE.test(s) && !EN_NOTICE.test(s)) return false
  return /\/compact/i.test(s) && /\/new/i.test(s) && NOTICE_TAIL.test(s)
}

/** True when a response body / assistant reply is exactly the gateway notice. */
export function isExactTurnLimitNotice(text: string): boolean {
  const raw = String(text ?? '').trim()
  if (!raw) return false
  if (isNoticeText(raw)) return true
  const stripped = stripStatusPrefix(raw).trim()
  if (stripped !== raw) {
    if (isNoticeText(stripped)) return true
    const message = jsonErrorMessage(stripped)
    if (message && isNoticeText(message)) return true
  }
  const message = jsonErrorMessage(raw)
  return !!message && isNoticeText(message)
}

/** True when the error carries the gateway's structured turn-limit param. */
export function hasTurnLimitCode(message: string): boolean {
  return TURN_LIMIT_CODE_RE.test(String(message ?? ''))
}

/** True when an error is the gateway's turn-limit rejection (code or notice). */
export function isSessionTurnLimitError(message: string): boolean {
  return hasTurnLimitCode(message) || isExactTurnLimitNotice(message)
}

export interface TurnCounts {
  userTurns: number
  modelTurns: number
}

/**
 * Count the turns a request carries the way the gateway describes them.
 * A model reply counts as 1 plus its tool-call declarations: the Responses wire
 * format expands each tool call into its own `function_call` item, and some
 * gateways count those items as model turns. Over-counting is intentional —
 * it only makes the recovery compactor more conservative.
 */
export function countRequestTurns(
  messages: ReadonlyArray<{ role: string; toolCalls?: ReadonlyArray<unknown> }>,
): TurnCounts {
  let userTurns = 0
  let modelTurns = 0
  for (const m of messages) {
    if (m.role === 'user') {
      userTurns += 1
    } else if (m.role === 'assistant') {
      modelTurns += 1 + (m.toolCalls?.length ?? 0)
    }
  }
  return { userTurns, modelTurns }
}

/**
 * Sanity gate for TEXT-ONLY limit signals (a bare 400 body or a 200 reply).
 * The gateway only emits its notice when the request is genuinely long; a
 * normal model quoting the sentence in a short conversation must fall through
 * to the normal path instead of losing context to a compaction.
 */
export function isLongEnoughForTurnLimit(counts: TurnCounts): boolean {
  return counts.userTurns >= 10 || counts.modelTurns >= 30
}

/** Retained-tail budgets for turn-limit recovery. Comfortably under the
 *  observed 20-user / 100-model gateway ceilings while keeping recent work. */
export const TURN_GUARD_KEEP_RECENT: { user: number; model: number } = { user: 6, model: 30 }

/** Fallback cut when the first recovery found nothing to summarize. */
export const TURN_GUARD_KEEP_RECENT_AGGRESSIVE: { user: number; model: number } = { user: 2, model: 8 }
