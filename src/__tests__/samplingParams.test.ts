import { describe, it, expect, beforeEach, vi } from 'vitest'
import { sendLLMRequest, configureLLMCache } from '@/services/llm/LLMClient'
import { ApiConfigGroup, LLMRequest } from '@/types'

/**
 * Wire-body defaults: top_p=1 and zero penalties equal every provider's
 * default, and some upstreams pin those values (e.g. top_p fixed at 0.95) and
 * reject an explicit 1 with HTTP 400. The client must omit them.
 */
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
  provider: 'openai',
  customHeaders: {},
  createdAt: 0,
  updatedAt: 0,
}

function makeRequest(overrides: Partial<LLMRequest> = {}): LLMRequest {
  return {
    model: 'deepseek-flash',
    messages: [{ role: 'user', content: 'ping' }],
    temperature: 0,
    maxTokens: 16,
    topP: 1,
    frequencyPenalty: 0,
    presencePenalty: 0,
    stream: false,
    ...overrides,
  }
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

async function sentBody(overrides: Partial<LLMRequest> = {}): Promise<Record<string, any>> {
  llmFetchMock.mockResolvedValue(jsonResponse({
    choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }],
    usage: {},
  }))
  for await (const _ of sendLLMRequest(makeRequest(overrides), config)) { /* drain */ }
  const [, init] = llmFetchMock.mock.calls[0]
  return JSON.parse(init.body)
}

beforeEach(() => {
  llmFetchMock.mockReset()
  configureLLMCache({ responseCacheEnabled: () => false })
})

describe('sampling params on the wire', () => {
  it('omits top_p and zero penalties when they match provider defaults', async () => {
    const body = await sentBody()
    expect(body).not.toHaveProperty('top_p')
    expect(body).not.toHaveProperty('frequency_penalty')
    expect(body).not.toHaveProperty('presence_penalty')
    // Non-default sampling params are still sent.
    expect(body.temperature).toBe(0)
    expect(body.model).toBe('deepseek-flash')
  })

  it('keeps explicitly non-default values', async () => {
    const body = await sentBody({ topP: 0.95, frequencyPenalty: 0.5, presencePenalty: -0.5 })
    expect(body.top_p).toBe(0.95)
    expect(body.frequency_penalty).toBe(0.5)
    expect(body.presence_penalty).toBe(-0.5)
  })

  it('lets a model param override reintroduce top_p via extraBody', async () => {
    const body = await sentBody({ extraBody: { top_p: 0.95 } })
    expect(body.top_p).toBe(0.95)
  })
})
