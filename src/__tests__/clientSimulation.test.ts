import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  CLIENT_SIMULATION_PRESETS,
  DEFAULT_CLIENT_SIMULATION_PRESET,
  buildClientSimulationHeaders,
  formatHeaderLines,
  getClientSimulationPreset,
  mergeClientSimulationHeaders,
  parseHeaderLines,
  resolveClientSimulationSystemPrompt,
} from '@shared/clientSimulation'
import {
  applyClientSimulationHeaders,
  applyClientSimulationSystemPrompt,
  configureClientSimulation,
  prependSystemPromptSnippet,
} from '@/services/llm/clientSimulation'
import { llmFetch } from '@/services/llm/http'
import { sendLLMRequest } from '@/services/llm/LLMClient'
import type { ApiConfigGroup, LLMMessage, LLMRequest } from '@shared/types'

// Capture what the adapter receives so the sendLLMRequest wiring is asserted
// end-to-end (the pure helper tests alone would not catch a missing call site).
const adapterCalls = vi.hoisted(() => ({ requests: [] as LLMRequest[] }))

vi.mock('@/services/llm/adapters/OpenAIAdapter', () => ({
  OpenAIAdapter: class {
    async *sendRequest(req: LLMRequest) {
      adapterCalls.requests.push(req)
      yield { content: '', done: true }
    }
    async fetchModels() { return [] }
  },
}))

const CLAUDE_UA = 'claude-cli/2.1.75 (external, cli)'
const CLAUDE_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude."

afterEach(() => {
  configureClientSimulation(() => ({ enabled: false, userAgent: '', headers: {}, systemPrompt: '' }))
})

describe('client simulation presets', () => {
  it('ships a default preset with a non-empty User-Agent', () => {
    const preset = getClientSimulationPreset(DEFAULT_CLIENT_SIMULATION_PRESET)
    expect(preset).toBeTruthy()
    expect(preset?.userAgent.trim()).not.toBe('')
    expect(preset?.id).toBe('claude-code')
  })

  it('covers the programming clients named by the relay whitelist', () => {
    const ids = CLIENT_SIMULATION_PRESETS.map((preset) => preset.id)
    expect(ids).toEqual(expect.arrayContaining([
      'codex', 'claude-code', 'opencode', 'zcode', 'cursor', 'qoder',
      'kilo', 'cline', 'roo', 'trae', 'github-copilot', 'grok-cli',
    ]))
  })

  it('gives the Claude Code preset its identity headers and system prompt', () => {
    const preset = getClientSimulationPreset('claude-code')
    expect(preset?.userAgent).toBe(CLAUDE_UA)
    expect(preset?.headers['x-app']).toBe('cli')
    expect(preset?.headers['anthropic-beta']).toContain('claude-code-20250219')
    expect(preset?.systemPrompt).toContain('You are Claude Code')
  })
})

describe('parseHeaderLines / formatHeaderLines', () => {
  it('parses Header: Value lines and skips comments, blanks and malformed lines', () => {
    const parsed = parseHeaderLines([
      '# comment',
      '',
      'X-App: cli',
      'Originator: codex_cli_rs',
      'not a header',
      'Empty:',
      'Bad Header: value',
    ].join('\n'))
    expect(parsed).toEqual({ 'X-App': 'cli', Originator: 'codex_cli_rs' })
  })

  it('keeps the last value for case-insensitive duplicates', () => {
    const parsed = parseHeaderLines('X-App: one\nx-app: two')
    expect(parsed).toEqual({ 'x-app': 'two' })
  })

  it('round-trips through formatHeaderLines', () => {
    const headers = { 'x-app': 'cli', originator: 'codex_cli_rs' }
    expect(parseHeaderLines(formatHeaderLines(headers))).toEqual(headers)
  })
})

describe('buildClientSimulationHeaders', () => {
  it('builds the canonical User-Agent plus custom headers', () => {
    const headers = buildClientSimulationHeaders({
      userAgent: CLAUDE_UA,
      headers: { 'x-app': 'cli' },
    })
    expect(headers).toEqual({ 'User-Agent': CLAUDE_UA, 'x-app': 'cli' })
  })

  it('lets the dedicated User-Agent field win over a header-line user-agent', () => {
    const headers = buildClientSimulationHeaders({
      userAgent: CLAUDE_UA,
      headers: { 'user-agent': 'other/1.0' },
    })
    expect(headers).toEqual({ 'User-Agent': CLAUDE_UA })
  })

  it('keeps a header-line user-agent when the dedicated field is empty', () => {
    const headers = buildClientSimulationHeaders({
      userAgent: '   ',
      headers: { 'user-agent': 'other/1.0' },
    })
    expect(headers).toEqual({ 'user-agent': 'other/1.0' })
  })

  it('never lets simulation override auth or transport headers', () => {
    const headers = buildClientSimulationHeaders({
      userAgent: CLAUDE_UA,
      headers: {
        authorization: 'Bearer leaked',
        'x-api-key': 'sk-leaked',
        'Content-Type': 'text/plain',
        Host: 'evil.example',
        'x-app': 'cli',
      },
    })
    expect(headers).toEqual({ 'User-Agent': CLAUDE_UA, 'x-app': 'cli' })
  })

  it('drops invalid names and empty values', () => {
    const headers = buildClientSimulationHeaders({
      userAgent: '',
      headers: { 'Bad Header': 'x', 'X-Ok': '   ', 'X-Good': 'v' },
    })
    expect(headers).toEqual({ 'X-Good': 'v' })
  })

  it('refuses CR/LF header injection from persisted values', () => {
    const headers = buildClientSimulationHeaders({
      userAgent: `${CLAUDE_UA}\r\nX-Evil: 1`,
      headers: { 'X-Good': 'v\r\nX-Evil: 1', 'X-Fine': 'ok' },
    })
    expect(headers).toEqual({ 'X-Fine': 'ok' })
  })
})

describe('mergeClientSimulationHeaders', () => {
  it('adds new headers and overrides same-name headers case-insensitively', () => {
    const merged = mergeClientSimulationHeaders(
      { 'user-agent': 'OurCode/0.6.5', 'X-Trace': 'keep' },
      { 'User-Agent': CLAUDE_UA, 'x-app': 'cli' },
    )
    expect(merged).toEqual({ 'user-agent': CLAUDE_UA, 'X-Trace': 'keep', 'x-app': 'cli' })
  })

  it('merges beta capability headers instead of replacing them', () => {
    const merged = mergeClientSimulationHeaders(
      { 'anthropic-beta': 'prompt-caching-2024-07-31' },
      { 'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20' },
    )
    expect(merged?.['anthropic-beta'])
      .toBe('prompt-caching-2024-07-31,claude-code-20250219,oauth-2025-04-20')
  })

  it('dedupes beta tokens and tolerates spacing', () => {
    const merged = mergeClientSimulationHeaders(
      { 'OpenAI-Beta': 'responses=experimental' },
      { 'openai-beta': 'responses=experimental, other-beta' },
    )
    expect(merged?.['OpenAI-Beta']).toBe('responses=experimental,other-beta')
  })

  it('returns the original headers untouched when nothing is simulated', () => {
    const base = { 'X-Trace': 'keep' }
    expect(mergeClientSimulationHeaders(base, {})).toBe(base)
  })
})

describe('applyClientSimulationHeaders', () => {
  it('is a no-op while the switch is off', () => {
    const base = { 'user-agent': 'OurCode/0.6.5' }
    expect(applyClientSimulationHeaders(base)).toBe(base)
  })

  it('attaches the simulated identity when enabled', () => {
    configureClientSimulation(() => ({
      enabled: true,
      userAgent: CLAUDE_UA,
      headers: { 'x-app': 'cli' },
    }))
    const headers = applyClientSimulationHeaders({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk-test',
      'user-agent': 'OurCode/0.6.5',
    })
    expect(headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk-test',
      'user-agent': CLAUDE_UA,
      'x-app': 'cli',
    })
  })

  it('keeps real auth headers and merges provider beta headers', () => {
    configureClientSimulation(() => ({
      enabled: true,
      userAgent: CLAUDE_UA,
      headers: { 'x-app': 'cli', 'anthropic-beta': 'claude-code-20250219' },
    }))
    const headers = applyClientSimulationHeaders({
      'x-api-key': 'sk-real',
      'anthropic-beta': 'prompt-caching-2024-07-31',
    })
    expect(headers?.['x-api-key']).toBe('sk-real')
    expect(headers?.['anthropic-beta']).toBe('prompt-caching-2024-07-31,claude-code-20250219')
  })

  it('falls back to passthrough when the preference reader throws', () => {
    configureClientSimulation(() => {
      throw new Error('store unavailable')
    })
    const base = { 'X-Trace': 'keep' }
    expect(applyClientSimulationHeaders(base)).toBe(base)
  })
})

describe('resolveClientSimulationSystemPrompt', () => {
  it('falls back to the selected preset when the field is missing (pre-upgrade prefs)', () => {
    expect(resolveClientSimulationSystemPrompt({ clientSimulationPreset: 'claude-code' }))
      .toBe(CLAUDE_SYSTEM)
  })

  it('falls back to the default preset when no preset is stored either', () => {
    expect(resolveClientSimulationSystemPrompt({})).toBe(CLAUDE_SYSTEM)
  })

  it('lets an explicit value win, including a deliberate empty string', () => {
    expect(resolveClientSimulationSystemPrompt({
      clientSimulationPreset: 'claude-code',
      clientSimulationSystemPrompt: '',
    })).toBe('')
    expect(resolveClientSimulationSystemPrompt({
      clientSimulationPreset: 'claude-code',
      clientSimulationSystemPrompt: 'custom identity',
    })).toBe('custom identity')
  })

  it('has no snippet for the custom preset without an explicit value', () => {
    expect(resolveClientSimulationSystemPrompt({ clientSimulationPreset: 'custom' })).toBe('')
  })
})

describe('prependSystemPromptSnippet', () => {
  const userMessage: LLMMessage = { role: 'user', content: 'hi' }

  it('prepends the snippet to the first system message', () => {
    const messages: LLMMessage[] = [
      { role: 'system', content: 'You are a helpful AI coding assistant.' },
      userMessage,
    ]
    expect(prependSystemPromptSnippet(messages, CLAUDE_SYSTEM)).toEqual([
      { role: 'system', content: `${CLAUDE_SYSTEM}\n\nYou are a helpful AI coding assistant.` },
      userMessage,
    ])
  })

  it('inserts a system message when the request has none', () => {
    expect(prependSystemPromptSnippet([userMessage], CLAUDE_SYSTEM)).toEqual([
      { role: 'system', content: CLAUDE_SYSTEM },
      userMessage,
    ])
  })

  it('adds nothing when the snippet is already present', () => {
    const messages: LLMMessage[] = [
      { role: 'system', content: `Prefix\n\n${CLAUDE_SYSTEM}\n\nYou are a helpful assistant.` },
      userMessage,
    ]
    expect(prependSystemPromptSnippet(messages, CLAUDE_SYSTEM)).toBe(messages)
  })

  it('is a no-op for an empty snippet', () => {
    const messages: LLMMessage[] = [userMessage]
    expect(prependSystemPromptSnippet(messages, '   ')).toBe(messages)
  })
})

describe('applyClientSimulationSystemPrompt', () => {
  const request: LLMRequest = {
    model: 'claude-opus-5-5',
    messages: [
      { role: 'system', content: 'You are a helpful AI coding assistant.' },
      { role: 'user', content: 'hi' },
    ],
    temperature: 0,
    maxTokens: 128,
    stream: true,
  }

  it('is a no-op while the switch is off', () => {
    expect(applyClientSimulationSystemPrompt(request)).toBe(request)
  })

  it('prepends the configured system prompt when enabled', () => {
    configureClientSimulation(() => ({
      enabled: true,
      userAgent: '',
      headers: {},
      systemPrompt: CLAUDE_SYSTEM,
    }))
    const next = applyClientSimulationSystemPrompt(request)
    expect(next).not.toBe(request)
    expect(next.messages[0]).toEqual({
      role: 'system',
      content: `${CLAUDE_SYSTEM}\n\nYou are a helpful AI coding assistant.`,
    })
    // The caller's request object must stay untouched (retries / cache reuse).
    expect(request.messages[0].content).toBe('You are a helpful AI coding assistant.')
  })
})

describe('sendLLMRequest system prompt wiring', () => {
  const config: ApiConfigGroup = {
    id: 'g1',
    name: 'Relay',
    baseUrl: 'https://relay.example/v1',
    apiKey: 'sk-test',
    systemPrompt: '',
    defaultModel: '',
    provider: 'openai',
    customHeaders: {},
    createdAt: 0,
    updatedAt: 0,
  }

  it('hands the adapter a request whose system prompt carries the simulated identity', async () => {
    configureClientSimulation(() => ({
      enabled: true,
      userAgent: '',
      headers: {},
      systemPrompt: CLAUDE_SYSTEM,
    }))
    adapterCalls.requests.length = 0
    const request: LLMRequest = {
      model: 'gpt-4o',
      messages: [
        { role: 'system', content: 'You are a helpful assistant.' },
        { role: 'user', content: 'hi' },
      ],
      temperature: 0,
      maxTokens: 128,
      stream: true,
    }

    for await (const _chunk of sendLLMRequest(request, config)) { /* drain */ }

    expect(adapterCalls.requests).toHaveLength(1)
    expect(adapterCalls.requests[0].messages[0]).toEqual({
      role: 'system',
      content: `${CLAUDE_SYSTEM}\n\nYou are a helpful assistant.`,
    })
    // The caller's request object is not mutated.
    expect(request.messages[0].content).toBe('You are a helpful assistant.')
  })
})

describe('llmFetch choke point', () => {
  const fakeResponse = {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: { get: () => null },
    text: async () => '{}',
    json: async () => ({}),
    arrayBuffer: async () => new ArrayBuffer(0),
    body: null,
  }

  it('attaches the simulated client identity to the outgoing HTTP request', async () => {
    configureClientSimulation(() => ({
      enabled: true,
      userAgent: CLAUDE_UA,
      headers: {
        'x-app': 'cli',
        'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20',
      },
    }))
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse as any)
    try {
      const response = await llmFetch('https://relay.example/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'user-agent': 'OurCode/0.6.5',
          'anthropic-beta': 'prompt-caching-2024-07-31',
        },
        body: '{}',
      })
      expect(response.ok).toBe(true)
      const sent = fetchSpy.mock.calls[0][1] as { headers: Record<string, string> }
      expect(sent.headers['user-agent']).toBe(CLAUDE_UA)
      expect(sent.headers['x-app']).toBe('cli')
      expect(sent.headers['anthropic-beta'])
        .toBe('prompt-caching-2024-07-31,claude-code-20250219,oauth-2025-04-20')
      expect(sent.headers['Content-Type']).toBe('application/json')
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('leaves outgoing headers untouched while the switch is off', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(fakeResponse as any)
    try {
      await llmFetch('https://relay.example/v1/chat/completions', {
        method: 'POST',
        headers: { 'user-agent': 'OurCode/0.6.5' },
        body: '{}',
      })
      const sent = fetchSpy.mock.calls[0][1] as { headers: Record<string, string> }
      expect(sent.headers).toEqual({ 'user-agent': 'OurCode/0.6.5' })
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
