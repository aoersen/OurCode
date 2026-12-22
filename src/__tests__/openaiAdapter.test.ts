import { describe, it, expect, beforeEach, vi } from 'vitest'
import { OpenAIAdapter } from '@/services/llm/adapters/OpenAIAdapter'
import { ApiConfigGroup, LLMRequest } from '@/types'

vi.mock('@/services/llm/http', () => ({ llmFetch: vi.fn() }))
import { llmFetch } from '@/services/llm/http'

const llmFetchMock = llmFetch as unknown as ReturnType<typeof vi.fn>

const config: ApiConfigGroup = {
  id: 'g1',
  name: 'Gateway',
  baseUrl: 'https://api.example.com',
  apiKey: 'sk-test',
  systemPrompt: '',
  defaultModel: '',
  provider: 'custom',
  customHeaders: {},
  createdAt: 0,
  updatedAt: 0,
}

function makeRequest(overrides: Partial<LLMRequest> = {}): LLMRequest {
  return {
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0.7,
    maxTokens: 128,
    topP: 1,
    frequencyPenalty: 0,
    presencePenalty: 0,
    stream: true,
    ...overrides,
  }
}

function sseResponse(text: string): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

beforeEach(() => {
  llmFetchMock.mockReset()
})

describe('OpenAIAdapter streaming', () => {
  it('still yields normal content deltas', async () => {
    llmFetchMock.mockResolvedValue(sseResponse(
      'data: {"choices":[{"delta":{"content":"hel"}}]}\n\n' +
      'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n' +
      'data: [DONE]\n\n',
    ))

    const adapter = new OpenAIAdapter()
    const chunks = []
    for await (const chunk of adapter.sendRequest(makeRequest(), config)) chunks.push(chunk)

    expect(chunks.filter((c) => c.content).map((c) => c.content)).toEqual(['hel', 'lo'])
    expect(chunks[chunks.length - 1].done).toBe(true)
  })

  it('surfaces a relay SSE error object instead of ending with an empty reply', async () => {
    llmFetchMock.mockResolvedValue(sseResponse(
      'data: {"error":{"code":"session_turn_limit_exceeded","message":"limit reached"}}\n\n',
    ))

    const adapter = new OpenAIAdapter()
    await expect(async () => {
      for await (const _ of adapter.sendRequest(makeRequest(), config)) { /* drain */ }
    }).rejects.toThrow(/session_turn_limit_exceeded/)
  })

  it('skips malformed chunks and still completes', async () => {
    llmFetchMock.mockResolvedValue(sseResponse(
      'data: not-json\n\n' +
      'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n' +
      'data: [DONE]\n\n',
    ))

    const adapter = new OpenAIAdapter()
    const chunks = []
    for await (const chunk of adapter.sendRequest(makeRequest(), config)) chunks.push(chunk)

    expect(chunks.some((c) => c.content === 'ok')).toBe(true)
    expect(chunks[chunks.length - 1].done).toBe(true)
  })
})
