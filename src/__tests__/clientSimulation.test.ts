import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  CLIENT_SIMULATION_PRESETS,
  DEFAULT_CLIENT_SIMULATION_PRESET,
  buildClientSimulationHeaders,
  formatHeaderLines,
  getClientSimulationPreset,
  mergeClientSimulationHeaders,
  parseHeaderLines,
} from '@shared/clientSimulation'
import {
  applyClientSimulationHeaders,
  configureClientSimulation,
} from '@/services/llm/clientSimulation'
import { llmFetch } from '@/services/llm/http'

const CLAUDE_UA = 'claude-cli/2.1.75 (external, cli)'

afterEach(() => {
  configureClientSimulation(() => ({ enabled: false, userAgent: '', headers: {} }))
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

  it('gives the Claude Code preset its identity headers', () => {
    const preset = getClientSimulationPreset('claude-code')
    expect(preset?.userAgent).toBe(CLAUDE_UA)
    expect(preset?.headers['x-app']).toBe('cli')
    expect(preset?.headers['anthropic-beta']).toContain('claude-code-20250219')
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
