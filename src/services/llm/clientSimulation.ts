/**
 * 客户端模拟的运行时接线：设置页写偏好，LLM 传输层按请求惰性读取。
 *
 * 真实注入点在 `http.ts` 的 `llmFetch` —— 它是所有模型 HTTP 请求的唯一出口
 * （各 adapter 的对话 / 模型列表 / 连接测试都经过这里，主进程 llm:http 桥
 * 只是把最终请求头原样发出去）。放在这里而不是各 adapter 里，是为了保证
 * 任何新 adapter 都不会漏掉模拟头。
 */
import {
  buildClientSimulationHeaders,
  mergeClientSimulationHeaders,
} from '@shared/clientSimulation'

export interface ClientSimulationSettings {
  enabled: boolean
  userAgent: string
  headers: Record<string, string>
}

const DISABLED: ClientSimulationSettings = {
  enabled: false,
  userAgent: '',
  headers: {},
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
