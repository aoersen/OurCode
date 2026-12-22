import { ApiConfigGroup, LLMRequest, LLMStreamChunk, LLMToolCall, ThinkingBlock } from '@/types'
import { LLMAdapter } from '../types'
import { mapAnthropicUsage, mergeUsage, ParsedUsage } from '../usage'
import { llmFetch } from '../http'
import { buildChatUrl, buildModelsUrl } from '../endpoints'
import { getCatalogModel, getCatalogProvider } from '@shared/modelCatalog'

/**
 * Fallback model ids for the settings picker when the live /v1/models call is
 * unavailable. The vendor catalog is generated from models.dev, so new Claude
 * releases surface here without a code change; a few legacy ids stay for
 * accounts/gateways still pinned to them.
 */
const ANTHROPIC_MODELS: string[] = (() => {
  const fromCatalog = getCatalogProvider('anthropic')?.suggestedModels || []
  const legacy = ['claude-sonnet-4-5-20250929', 'claude-opus-4-1-20250805', 'claude-3-5-haiku-20241022']
  return Array.from(new Set([...fromCatalog, ...legacy]))
})()

/**
 * Rough per-character token estimate split by script family. CJK characters
 * cost roughly one token each in Claude's tokenizer while ASCII runs average
 * ~0.3 (≈4 chars/token); the old flat chars÷3.5 divisor undercounted CJK by
 * ~3x, which emitted breakpoints on prompts the provider rejects with a 400.
 * Kept slightly conservative (over-estimate) so breakpoints only appear when
 * safely above the per-segment minimum.
 */
function estimateTextTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    // CJK ideographs + full-width punctuation + kana + hangul
    if (/[\u3000-\u9fff\uf900-\ufaff\uac00-\ud7af]/.test(ch)) cjk++
    else other++
  }
  return Math.ceil(cjk * 1.1 + other * 0.3)
}

/** Estimate a content value (string, or Anthropic-style block array). */
function estimateContentTokens(content: unknown): number {
  if (typeof content === 'string') return estimateTextTokens(content)
  if (Array.isArray(content)) {
    let tokens = 0
    for (const block of content) {
      if (typeof block === 'string') tokens += estimateTextTokens(block)
      else if (block && typeof block.text === 'string') tokens += estimateTextTokens(block.text)
      else if (block?.type === 'tool_use') {
        tokens += estimateTextTokens(block.name || '')
        tokens += estimateTextTokens(JSON.stringify(block.input || {}))
      } else if (block?.type === 'tool_result') {
        tokens += estimateTextTokens(typeof block.content === 'string' ? block.content : '')
      }
    }
    return tokens
  }
  return 0
}

/** Estimate the system + tools prefix (converted Anthropic shapes). */
function estimateBodyTokens(system: unknown, tools: any[] | undefined): number {
  let tokens = 0
  if (typeof system === 'string') tokens += estimateTextTokens(system)
  else if (Array.isArray(system)) {
    for (const block of system) tokens += estimateTextTokens(block?.text || '')
  }
  for (const tool of tools || []) {
    tokens += estimateTextTokens(tool?.name || '')
    tokens += estimateTextTokens(tool?.description || '')
    tokens += estimateTextTokens(JSON.stringify(tool?.input_schema || {}))
  }
  return tokens
}

/**
 * Rough input-token estimate. Used only to guard prompt caching: Anthropic
 * requires every cached segment to be ≥ 1024 tokens (2048 on some models) and
 * returns a 400 when a cache_control breakpoint sits on a smaller prompt, so
 * we skip breakpoints below a safe margin.
 */
function estimateRequestTokens(req: LLMRequest): number {
  let tokens = 0
  for (const m of req.messages) {
    tokens += estimateContentTokens(m.content)
    if (m.thinkingBlocks?.length) tokens += estimateTextTokens(JSON.stringify(m.thinkingBlocks))
    for (const tc of m.toolCalls || []) {
      tokens += estimateTextTokens(tc.function.name) + estimateTextTokens(tc.function.arguments)
    }
  }
  for (const t of req.tools || []) {
    tokens += estimateTextTokens(t.function.name) + estimateTextTokens(t.function.description)
    tokens += estimateTextTokens(JSON.stringify(t.function.parameters || {}))
  }
  return tokens
}

/**
 * Add a cache_control breakpoint to a message's LAST content block when that
 * block can carry one (text, or tool_use — tool_result blocks can't). Returns
 * true when a breakpoint was placed. The block array is copied so the
 * caller's request objects are never mutated. `cc` is the cache_control value
 * (plain ephemeral, or ephemeral + ttl: '1h' when the 1h-TTL pref is on).
 */
function addHistoryBreakpoint(m: any, cc: Record<string, unknown>): boolean {
  const content = m.content
  if (typeof content === 'string') {
    if (!content) return false
    m.content = [{ type: 'text', text: content, cache_control: cc }]
    return true
  }
  if (Array.isArray(content) && content.length > 0) {
    const last = content[content.length - 1]
    if (last && (last.type === 'text' || last.type === 'tool_use')) {
      m.content = [...content.slice(0, -1), { ...last, cache_control: cc }]
      return true
    }
  }
  return false
}

/** Minimum cacheable prompt size, per Anthropic's model-dependent limits.
 *  A breakpoint on a shorter segment is rejected with a 400, so only emit
 *  breakpoints above the model's own minimum. */
function minCacheableTokens(model: string): number {
  const id = model.toLowerCase()
  // Opus 4.5 / 4.6 and Haiku 4.5 require 4096-token segments.
  if (/opus-4-[56]|haiku-4-5/.test(id)) return 4096
  if (id.includes('opus-4-7')) return 2048
  // 5.x generations (Fable/Mythos included) drop to 512.
  if (/(opus-5|sonnet-5|haiku-5|fable|mythos)/.test(id)) return 512
  return 1024
}

/** Newest Claude generations reject non-default sampling params (temperature /
 *  top_p / top_k) even when thinking is off. Omit them and let the provider use
 *  its own defaults instead of risking a 400. */
function samplingParamsUnsupported(model: string): boolean {
  const id = model.toLowerCase()
  return /(opus-5|sonnet-5|haiku-5|fable|mythos|opus-4-8|opus-4-7)/.test(id)
}

/** Map an Anthropic stop_reason onto the normalized finishReason vocabulary
 *  the rest of the app uses (silent-overflow detection relies on 'length'). */
function mapStopReason(reason?: string): string | undefined {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop'
    case 'max_tokens':
      return 'length'
    case 'tool_use':
      return 'tool_calls'
    case 'refusal':
      return 'content_filter'
    default:
      return reason
  }
}

/**
 * Replay signed thinking blocks on an assistant turn. Blocks without a
 * signature are skipped — the API rejects an unauthenticated thinking block
 * ("blocks ... cannot be modified"), while redacted blocks only need their
 * opaque payload.
 */
function pushReplayableThinking(content: any[], blocks: ThinkingBlock[] | undefined): void {
  for (const block of blocks || []) {
    if (block.type === 'redacted_thinking' && block.data) {
      content.push({ type: 'redacted_thinking', data: block.data })
    } else if (block.type === 'thinking' && block.signature) {
      content.push({ type: 'thinking', thinking: block.thinking || '', signature: block.signature })
    }
  }
}

/**
 * True when a tool-use turn has no replayable thinking block. Legacy sessions
 * (stored before signatures were captured) and turns generated with thinking
 * off hit this. Anthropic rejects a thinking-enabled request whose tool-use
 * history lacks the signed blocks, so the caller must fall back to non-thinking
 * for such a request instead of failing with a 400.
 */
function hasUnreplayableToolTurn(messages: LLMRequest['messages']): boolean {
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.toolCalls?.length) continue
    const replayable = (m.thinkingBlocks || []).some((block) =>
      block.type === 'redacted_thinking' ? !!block.data : !!block.signature)
    if (!replayable) return true
  }
  return false
}

/** Thinking budgets per effort level (Anthropic requires budget >= 1024). */
const THINKING_BUDGETS = { low: 2048, medium: 4096, high: 8192, max: 16384 } as const

/**
 * Resolve max_tokens and the thinking budget together. Anthropic requires
 * 1024 <= budget_tokens < max_tokens, and max_tokens may not exceed the
 * model's output cap. When the requested effort does not fit, grow max_tokens
 * up to the cap; drop thinking entirely when even the minimum budget cannot
 * fit.
 */
function resolveThinkingRequest(
  req: LLMRequest,
  modelMaxOutput: number,
  fallbackMaxTokens: number,
): { thinking?: { type: 'enabled'; budget_tokens: number }; maxTokens: number } {
  const hardCap = modelMaxOutput > 0 ? modelMaxOutput : 0
  let maxTokens = req.maxTokens > 0 ? req.maxTokens : (hardCap || fallbackMaxTokens)
  if (hardCap > 0) maxTokens = Math.min(maxTokens, hardCap)
  if (!req.thinking) return { maxTokens }

  let budget: number = THINKING_BUDGETS[req.reasoningEffort || 'high']
  if (hardCap > 0) budget = Math.min(budget, hardCap - 1024)
  if (maxTokens - 1024 < budget) {
    const grown = hardCap > 0 ? hardCap : budget + 1024
    maxTokens = Math.max(maxTokens, Math.min(budget + 1024, grown))
  }
  budget = Math.min(budget, maxTokens - 1024)
  return budget >= 1024
    ? { thinking: { type: 'enabled', budget_tokens: budget }, maxTokens }
    : { maxTokens }
}

export class AnthropicAdapter implements LLMAdapter {
  async *sendRequest(req: LLMRequest, config: ApiConfigGroup, signal?: AbortSignal): AsyncGenerator<LLMStreamChunk> {
    const url = buildChatUrl(config.baseUrl, 'anthropic', req.model)

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'x-api-key': config.apiKey,
      'anthropic-version': '2023-06-01',
      ...config.customHeaders,
    }
    // Prompt caching (cache_control) needs the beta header on some gateways;
    // harmless on GA accounts. The 1h TTL is GA on the official API but older
    // gateways still gate it behind the extended-cache-ttl beta.
    if (req.providerCache) {
      const beta = ['prompt-caching-2024-07-31']
      if (req.providerCacheTtl1h) beta.push('extended-cache-ttl-2025-04-11')
      headers['anthropic-beta'] = beta.join(',')
    }

    // Prompt caching minimums are model-dependent (512 / 1024 / 2048 / 4096):
    // a breakpoint on a shorter segment is rejected with a 400, so only emit
    // breakpoints when the estimated input clears this model's minimum.
    const cacheMinTokens = minCacheableTokens(req.model)
    const providerCache = !!(req.providerCache && estimateRequestTokens(req) >= cacheMinTokens)

    /**
     * Build the request body. `cache` controls cache_control breakpoints; the
     * body is rebuilt from scratch on the cache fallback path so the previous
     * mutation can't leak into the retry.
     */
    const buildBody = (cache: boolean): { body: Record<string, any>; messages: any[] } => {
      // cache_control value for every breakpoint — plain ephemeral (~5 min TTL),
      // or ttl: '1h' when the user enabled the 1h prompt-cache preference.
      const cc: Record<string, unknown> = req.providerCacheTtl1h
        ? { type: 'ephemeral', ttl: '1h' }
        : { type: 'ephemeral' }
      // Anthropic: separate system message from messages array. Multiple system
      // messages (stable prompt + compaction summary) must all reach the model —
      // taking only the last one silently dropped the whole base prompt once a
      // session was compacted. Join them in order instead.
      const systemTexts: string[] = []
      // any[] — the cache_control breakpoint below rewrites a message's content
      // into a block array, which doesn't fit the mapped union type.
      const messages: any[] = req.messages
        .filter((m) => {
          if (m.role === 'system') {
            if (m.content) systemTexts.push(m.content)
            return false
          }
          return true
        })
        .map((m) => {
          // Tool result messages for Anthropic
          if (m.role === 'tool' && m.toolCallId) {
            return {
              role: 'user' as const,
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: m.toolCallId,
                  content: m.content,
                },
              ],
            }
          }
          // Assistant messages carry raw thinking blocks (signed) back verbatim.
          // Anthropic requires every thinking block of a tool-use turn to be
          // returned unmodified; omitting them makes the next round fail 400.
          if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
            const content: any[] = []
            pushReplayableThinking(content, m.thinkingBlocks)
            if (m.content) {
              content.push({ type: 'text', text: m.content })
            }
            for (const tc of m.toolCalls) {
              // History replays store arguments as a JSON string; it can be ''
              // (empty-args calls) or partial (a call captured mid-stream), so
              // a throw here would break every subsequent turn of the loop.
              let input: Record<string, any> = {}
              try { input = JSON.parse(tc.function.arguments) } catch { /* keep empty */ }
              content.push({
                type: 'tool_use',
                id: tc.id,
                name: tc.function.name,
                input,
              })
            }
            return { role: 'assistant' as const, content }
          }
          // Plain assistant replies: replay signed thinking blocks too (the API
          // filters old ones automatically; keeping them preserves the prefix).
          if (m.role === 'assistant' && m.thinkingBlocks?.length) {
            const content: any[] = []
            pushReplayableThinking(content, m.thinkingBlocks)
            if (m.content) content.push({ type: 'text', text: m.content })
            return { role: 'assistant' as const, content }
          }
          // Vision: Anthropic takes image blocks before the text so the text
          // block stays last — addHistoryBreakpoint only places cache_control on
          // a trailing text/tool_use block, and images can't carry one.
          if (m.role === 'user' && m.images?.length) {
            const content: any[] = m.images.map((img) => ({
              type: 'image',
              source: { type: 'base64', media_type: img.mimeType, data: img.dataBase64 },
            }))
            if (m.content) content.push({ type: 'text', text: m.content })
            return { role: 'user' as const, content }
          }
          return {
            role: m.role as 'user' | 'assistant',
            content: m.content,
          }
        })

      const systemPrompt = systemTexts.join('\n\n')
      const catalogModel = getCatalogModel(req.model)
      const modelMaxOutput = catalogModel?.maxOutputTokens || 0
      // Some Claude models expose no reasoning capability at all — never send
      // them a thinking block (the API rejects it with a 400).
      const thinkingSupported = catalogModel ? catalogModel.capabilities.includes('reasoning') : true
      // Legacy tool turns (no captured signature) cannot satisfy the API's
      // preservation rule — degrade this request to non-thinking instead of 400.
      const replayableThinking = !hasUnreplayableToolTurn(req.messages)
      const { thinking, maxTokens } = resolveThinkingRequest(
        { ...req, thinking: req.thinking && thinkingSupported && replayableThinking },
        modelMaxOutput,
        8192,
      )

      const body: Record<string, any> = {
        model: req.model,
        messages,
        max_tokens: maxTokens,
        stream: req.stream,
      }

      // Sampling params: Anthropic rejects temperature/top_p/top_k on the newest
      // models, and temperature is incompatible with manual thinking on older
      // ones. Omit them (provider defaults apply) instead of risking a 400.
      if (!req.thinking && !samplingParamsUnsupported(req.model)) {
        body.temperature = req.temperature
        body.top_p = req.topP
      }

      if (thinking) {
        body.thinking = thinking
      }

      if (systemPrompt) {
        body.system = systemPrompt
      }

      // Add tools if provided (convert from OpenAI format to Anthropic format)
      if (req.tools && req.tools.length > 0) {
        body.tools = req.tools.map((t) => ({
          name: t.function.name,
          description: t.function.description,
          input_schema: t.function.parameters,
        }))
      }

      // Anthropic prompt caching: mark cache_control breakpoints so the repeated
      // prefix (system + tools + conversation history) is billed at the cached
      // read rate instead of full price on every turn.
      if (cache) {
        // The system+tools segment must clear the per-segment minimum on its
        // own, or the provider rejects the whole request with a 400. When the
        // prompt is large only because of the history, skip system/tools
        // breakpoints and let the history breakpoints carry the caching.
        const sysToolsTokens = estimateBodyTokens(body.system, body.tools)
        if (sysToolsTokens >= cacheMinTokens) {
          if (typeof body.system === 'string' && body.system) {
            body.system = [{ type: 'text', text: body.system, cache_control: cc }]
          }
          // Cache the tools segment: the breakpoint goes on the LAST tool.
          if (Array.isArray(body.tools) && body.tools.length > 0) {
            const last = body.tools[body.tools.length - 1]
            body.tools[body.tools.length - 1] = { ...last, cache_control: cc }
          }
        }
        // Recent-history breakpoint: walk back from the second-to-last message
        // (the final message can't carry cache_control) and place the
        // breakpoint on the last block that can hold one — plain text, or
        // tool_use on assistant messages. Agent-loop turns end on tool_use
        // blocks, so this is what makes the history prefix roll: turn N's
        // request ends on a tool_use block and turn N+1's request shares that
        // byte-identical prefix. tool_result blocks can't carry cache_control
        // and are skipped. A candidate segment below the per-segment minimum
        // would trip a provider 400, so it's skipped in favor of an earlier,
        // longer prefix.
        const msgTokens = messages.map((m) => estimateContentTokens(m.content))
        let acc = estimateBodyTokens(body.system, body.tools)
        // prefixTokens[i] = estimated tokens up to (not including) message i
        const prefixTokens: number[] = []
        for (let i = 0; i < messages.length; i++) {
          prefixTokens.push(acc)
          acc += msgTokens[i]
        }
        const start = Math.max(0, messages.length - 6)
        let recentIdx = -1
        for (let i = messages.length - 2; i >= start; i--) {
          if (prefixTokens[i] + msgTokens[i] < cacheMinTokens) continue
          if (addHistoryBreakpoint(messages[i], cc)) {
            recentIdx = i
            break
          }
        }
        // Early-history breakpoint: the first plain-text message is byte-stable
        // across turns, so its segment keeps hitting even while the recent
        // segment rolls forward past the provider's ~5min cache window. Only
        // emitted when the prefix up to it clears the per-segment minimum, and
        // never on the message the recent breakpoint already marked.
        if (recentIdx !== 0) {
          for (let i = 0; i < messages.length - 1; i++) {
            if (i === recentIdx) continue
            const m = messages[i]
            if (
              typeof m.content === 'string' && m.content &&
              prefixTokens[i] + msgTokens[i] >= cacheMinTokens
            ) {
              messages[i] = {
                ...m,
                content: [{ type: 'text', text: m.content, cache_control: cc }],
              }
              break
            }
          }
        }
      }

      // Per-model config overrides (reasoning param mapping) win over defaults.
      Object.assign(body, req.extraBody)

      return { body, messages }
    }

    const { body } = buildBody(providerCache)
    let response = await llmFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    }, { stream: true, skipTlsVerify: !!config.skipTlsVerify })

    if (!response.ok) {
      // The provider rejected the cache_control breakpoints (usually a segment
      // below the token minimum) — retry once without prompt caching.
      let errorText = await response.text().catch(() => '')
      if (providerCache && /cache/i.test(errorText)) {
        const { body: retryBody } = buildBody(false)
        response = await llmFetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(retryBody),
          signal,
        }, { stream: true, skipTlsVerify: !!config.skipTlsVerify })
        errorText = ''
      }
      if (!response.ok) {
        const errText = await response.text().catch(() => '')
        throw new Error(`Anthropic API 请求失败 (${response.status}): ${errText || response.statusText}`)
      }
    }

    if (!req.stream) {
      const data = await response.json()
      const textParts: string[] = []
      const thinkingBlocks: ThinkingBlock[] = []
      const toolBlocks: any[] = []
      for (const block of data.content || []) {
        if (block?.type === 'text') textParts.push(block.text || '')
        else if (block?.type === 'tool_use') toolBlocks.push(block)
        else if (block?.type === 'thinking') {
          thinkingBlocks.push({ type: 'thinking', thinking: block.thinking || '', signature: block.signature })
        } else if (block?.type === 'redacted_thinking') {
          thinkingBlocks.push({ type: 'redacted_thinking', data: block.data })
        }
      }
      const toolCalls: LLMToolCall[] = toolBlocks.map((b: any) => ({
        id: b.id,
        type: 'function' as const,
        function: {
          name: b.name,
          arguments: JSON.stringify(b.input),
        },
      }))
      yield {
        content: textParts.join(''),
        done: false,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        thinkingBlocks: thinkingBlocks.length > 0 ? thinkingBlocks : undefined,
        finishReason: mapStopReason(data.stop_reason),
        usage: mapAnthropicUsage(data.usage),
      }
      yield { content: '', done: true }
      return
    }

    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const toolCallsAcc: Map<number, { id: string; name: string; arguments: string }> = new Map()
    // Raw thinking blocks keyed by content-block index (signature_delta arrives
    // only after the text deltas, so the block is assembled across events).
    const thinkingBlocksAcc: Map<number, ThinkingBlock> = new Map()
    // Streaming usage arrives split across events: message_start carries
    // input_tokens + cache fields, message_delta carries only output_tokens.
    // Merge the pieces so the run badge sees real input/cache numbers.
    let lastUsage: ParsedUsage | undefined
    let lastStopReason: string | undefined

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop()!

        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed || !trimmed.startsWith('data: ')) continue
          const data = trimmed.slice(6)

          let json: any
          try {
            json = JSON.parse(data)
          } catch {
            continue // Skip invalid JSON
          }

          // In-stream errors (overloaded_error, api_error, …) must surface as a
          // failure instead of silently ending the stream with no output.
          if (json.type === 'error') {
            const message = json.error?.message || JSON.stringify(json.error || json)
            throw new Error(`Anthropic API 流式错误: ${message}`)
          }

          if (json.type === 'message_start') {
            if (json.message?.usage) lastUsage = mapAnthropicUsage(json.message.usage)
            if (json.message?.stop_reason) lastStopReason = json.message.stop_reason
          }

          if (json.type === 'content_block_start') {
            const block = json.content_block
            if (block?.type === 'tool_use') {
              toolCallsAcc.set(json.index, {
                id: block.id,
                name: block.name,
                arguments: '',
              })
            } else if (block?.type === 'thinking') {
              thinkingBlocksAcc.set(json.index, {
                type: 'thinking',
                thinking: block.thinking || '',
                signature: block.signature || '',
              })
            } else if (block?.type === 'redacted_thinking') {
              thinkingBlocksAcc.set(json.index, {
                type: 'redacted_thinking',
                data: block.data || '',
              })
            }
          }

          if (json.type === 'content_block_delta') {
            if (json.delta?.type === 'text_delta' && json.delta?.text) {
              yield { content: json.delta.text, done: false }
            }
            if (json.delta?.type === 'thinking_delta' && json.delta?.thinking) {
              const acc = thinkingBlocksAcc.get(json.index)
              if (acc) acc.thinking = (acc.thinking || '') + json.delta.thinking
              yield { content: '', thinking: json.delta.thinking, done: false }
            }
            if (json.delta?.type === 'signature_delta' && json.delta?.signature) {
              const acc = thinkingBlocksAcc.get(json.index)
              if (acc) acc.signature = json.delta.signature
            }
            if (json.delta?.type === 'input_json_delta' && json.delta?.partial_json) {
              const acc = toolCallsAcc.get(json.index)
              if (acc) {
                acc.arguments += json.delta.partial_json
              }
            }
          }

          if (json.type === 'message_delta') {
            if (json.delta?.stop_reason) lastStopReason = json.delta.stop_reason
            if (json.usage) {
              lastUsage = mergeUsage(lastUsage, mapAnthropicUsage(json.usage))
              yield {
                content: '',
                done: false,
                usage: lastUsage,
              }
            }
          }

          if (json.type === 'message_stop') {
            const thinkingBlocks = Array.from(thinkingBlocksAcc.entries())
              .sort((a, b) => a[0] - b[0])
              .map(([, block]) => block)
            // Yield accumulated tool calls if any
            if (toolCallsAcc.size > 0) {
              const toolCalls: LLMToolCall[] = Array.from(toolCallsAcc.values()).map((tc) => ({
                id: tc.id,
                type: 'function' as const,
                function: {
                  name: tc.name,
                  arguments: tc.arguments,
                },
              }))
              yield {
                content: '',
                toolCalls,
                done: true,
                thinkingBlocks: thinkingBlocks.length > 0 ? thinkingBlocks : undefined,
                finishReason: mapStopReason(lastStopReason),
              }
            } else {
              yield {
                content: '',
                done: true,
                thinkingBlocks: thinkingBlocks.length > 0 ? thinkingBlocks : undefined,
                finishReason: mapStopReason(lastStopReason),
              }
            }
            return
          }
        }
      }
    } finally {
      reader.releaseLock()
    }
  }

  async fetchModels(config: ApiConfigGroup, signal?: AbortSignal): Promise<string[]> {
    const base = buildModelsUrl(config.baseUrl, 'anthropic')
    if (!base) return ANTHROPIC_MODELS
    const headers: Record<string, string> = {
      'x-api-key': config.apiKey,
      'anthropic-version': '2023-06-01',
      ...config.customHeaders,
    }
    const ids: string[] = []
    let afterId = ''
    for (let page = 0; page < 10; page++) {
      const url = `${base}?limit=1000${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ''}`
      const response = await llmFetch(url, { method: 'GET', headers, signal }, { skipTlsVerify: !!config.skipTlsVerify })
      if (!response.ok) {
        // Older relays never implemented the Models API — keep the picker
        // usable with the bundled catalog list instead of failing outright.
        if (response.status === 404 || response.status === 405) return ANTHROPIC_MODELS
        const text = await response.text().catch(() => '')
        throw new Error(`Anthropic 模型列表请求失败 (${response.status}): ${text || response.statusText}`)
      }
      const data = await response.json().catch(() => null)
      for (const model of Array.isArray(data?.data) ? data.data : []) {
        const id = typeof model === 'string' ? model : model?.id
        if (id) ids.push(String(id))
      }
      if (!data?.has_more || !data?.last_id) break
      afterId = String(data.last_id)
    }
    return ids.length > 0 ? Array.from(new Set(ids)) : ANTHROPIC_MODELS
  }
}
