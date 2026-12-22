/**
 * 客户端模拟的运行时接线：设置页写偏好，LLM 传输层按请求惰性读取。
 *
 * 真实注入点分两处：
 * - `http.ts` 的 `llmFetch` —— 所有模型 HTTP 请求的唯一出口（各 adapter 的
 *   对话 / 模型列表 / 连接测试都经过这里），负责附加 User-Agent 与请求头；
 * - `LLMClient.ts` 的 `sendLLMRequest` —— 负责把系统提示词附加内容并进请求。
 *   部分中转站不看 UA，而是检查 system 里是否包含特定客户端的身份声明。
 * 放在这两处而不是各 adapter 里，是为了保证任何新 adapter 都不会漏掉模拟。
 */
import type { LLMMessage, LLMRequest } from '@shared/types'
import {
  buildClientSimulationHeaders,
  mergeClientSimulationHeaders,
} from '@shared/clientSimulation'

export interface ClientSimulationSettings {
  enabled: boolean
  userAgent: string
  headers: Record<string, string>
  /** 加到系统提示词开头的客户端标识；空串表示不修改。 */
  systemPrompt?: string
}

const DISABLED: ClientSimulationSettings = {
  enabled: false,
  userAgent: '',
  headers: {},
  systemPrompt: '',
}

let readSettings: () => ClientSimulationSettings = () => DISABLED

/** 接线偏好读取器（惰性求值：每次请求都读最新偏好，切换后立即生效）。 */
export function configureClientSimulation(reader: () => ClientSimulationSettings): void {
  readSettings = reader
}

/**
 * 给一次模型请求附加模拟的客户端标识。关闭 / 未配置 / 读取偏好抛错时原样
 * 返回入参，请求链路不受影响。
 */
export function applyClientSimulationHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  let settings: ClientSimulationSettings
  try {
    settings = readSettings()
  } catch {
    return headers
  }
  if (!settings?.enabled) return headers
  const simulated = buildClientSimulationHeaders(settings)
  return mergeClientSimulationHeaders(headers, simulated)
}

/**
 * 把一段客户端身份声明并入系统提示词：已有 system 消息则放在其最前面，没有
 * 则插入一条新的 system。内容里已经包含这段文字时不重复添加（重试 / 用户自己
 * 也写了同一句时保持幂等）。
 *
 * 用「包含」而不是「等于」来判重，因为各家中转站的校验也是包含匹配——多一层
 * 前缀不会让校验失败，但重复插入会白白多花 token。
 */
export function prependSystemPromptSnippet(messages: LLMMessage[], snippet: string): LLMMessage[] {
  const text = String(snippet || '').trim()
  if (!text) return messages
  const index = messages.findIndex((message) => message.role === 'system')
  if (index === -1) return [{ role: 'system', content: text }, ...messages]
  const existing = messages[index]
  if (String(existing.content || '').includes(text)) return messages
  const next = [...messages]
  next[index] = {
    ...existing,
    content: existing.content ? `${text}\n\n${existing.content}` : text,
  }
  return next
}

/** 按当前模拟设置给请求加上系统提示词内容；关闭时原样返回。 */
export function applyClientSimulationSystemPrompt(req: LLMRequest): LLMRequest {
  let settings: ClientSimulationSettings
  try {
    settings = readSettings()
  } catch {
    return req
  }
  if (!settings?.enabled || !settings.systemPrompt) return req
  const messages = prependSystemPromptSnippet(req.messages, settings.systemPrompt)
  return messages === req.messages ? req : { ...req, messages }
}
