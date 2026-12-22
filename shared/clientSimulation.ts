/**
 * 客户端模拟（中转站兼容）——把模型请求的客户端标识伪装成中转站白名单里的
 * 编程客户端。
 *
 * 部分中转站会按 User-Agent / 特定请求头识别调用方，只放行 Codex、Claude Code、
 * Cursor 等编程客户端，否则返回 `client_not_allowed`：
 *
 *   {"error":{"code":"client_not_allowed",
 *     "message":"本站仅支持编程客户端使用：Codex、Claude Code、OpenCode、ZCode…"}}
 *
 * 本模块只提供纯数据与纯函数（预设身份、请求头解析/合并），不依赖 window /
 * node API；实际注入点在 `src/services/llm/http.ts` 的 `llmFetch` —— 所有模型
 * 请求（对话、子智能体、摘要、模型列表、连接测试）的唯一出口。
 *
 * 版本号来自各客户端公开的 User-Agent 构造（例如 Claude Code 的
 * `claude-cli/<version> (external, cli)`、DeepSeek Harness 的
 * `deepseek-harness/<version> (+url)`）。客户端升级后版本可能变化，设置页允许
 * 直接编辑，不必等本仓库更新。
 */

export interface ClientSimulationPreset {
  id: string
  /** 设置页下拉里显示的名字 */
  label: string
  /** 这个预设模拟的客户端标识，显示在下方说明里 */
  hint: string
  /** 默认 User-Agent；空串表示不修改 UA */
  userAgent: string
  /** 附加请求头；与 User-Agent 一起注入每个模型请求 */
  headers: Record<string, string>
  /** 加到系统提示词开头的客户端标识；空串表示不修改。
   *  部分中转站不看 UA，而是检查 system 里是否出现特定客户端的身份声明。 */
  systemPrompt?: string
}

/** 中转站报错里点名的编程客户端，按报错示例的顺序排列。 */
export const CLIENT_SIMULATION_PRESETS: ClientSimulationPreset[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    hint: 'Claude Code CLI：claude-cli UA + x-app: cli + system 里的 Claude Code 身份声明',
    userAgent: 'claude-cli/2.1.75 (external, cli)',
    headers: {
      'x-app': 'cli',
      'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20',
    },
    systemPrompt: "You are Claude Code, Anthropic's official CLI for Claude.",
  },
  {
    id: 'codex',
    label: 'Codex',
    hint: 'OpenAI Codex CLI：codex_cli_rs UA + originator 头',
    userAgent: 'codex_cli_rs/0.55.0 (Windows 10.0.26200; x64)',
    headers: {
      originator: 'codex_cli_rs',
    },
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    hint: 'OpenCode：opencode/<version> UA',
    userAgent: 'opencode/1.0.180',
    headers: {},
  },
  {
    id: 'zcode',
    label: 'ZCode',
    hint: 'ZCode：ZCode/<version> UA',
    userAgent: 'ZCode/1.0.0',
    headers: {},
  },
  {
    id: 'deepseek-harness',
    label: 'DeepSeek Harness',
    hint: 'DeepSeek Harness：官方 User-Agent 格式（product/version + 仓库地址）',
    userAgent: 'deepseek-harness/0.1.0-rc.5 (+https://github.com/deepseek-ai/deepseek-harness)',
    headers: {},
  },
  {
    id: 'hermes-agent',
    label: 'Hermes Agent',
    hint: 'Hermes Agent：hermes-agent/<version> UA',
    userAgent: 'hermes-agent/1.0.0',
    headers: {},
  },
  {
    id: 'minis',
    label: 'Minis',
    hint: 'Minis：Minis/<version> UA',
    userAgent: 'Minis/1.0.0',
    headers: {},
  },
  {
    id: 'workbuddy',
    label: 'WorkBuddy',
    hint: 'WorkBuddy：WorkBuddy/<version> UA',
    userAgent: 'WorkBuddy/1.0.0',
    headers: {},
  },
  {
    id: 'cursor',
    label: 'Cursor',
    hint: 'Cursor：Cursor/<version> UA',
    userAgent: 'Cursor/2.0.0',
    headers: {},
  },
  {
    id: 'pi',
    label: 'pi / omp',
    hint: 'pi：pi (platform release; arch) UA（Codex 协议下还会带 originator: pi）',
    userAgent: 'pi (win32 10.0.26200; x64)',
    headers: {},
  },
  {
    id: 'qoder',
    label: 'Qoder',
    hint: 'Qoder：Qoder/<version> UA',
    userAgent: 'Qoder/1.0.0',
    headers: {},
  },
  {
    id: 'kilo',
    label: 'Kilo Code',
    hint: 'Kilo Code：Kilo-Code/<version> UA',
    userAgent: 'Kilo-Code/4.0.0',
    headers: {},
  },
  {
    id: 'cline',
    label: 'Cline',
    hint: 'Cline：Cline/<version> UA',
    userAgent: 'Cline/3.0.0',
    headers: {},
  },
  {
    id: 'roo',
    label: 'Roo Code',
    hint: 'Roo Code：Roo-Code/<version> UA',
    userAgent: 'Roo-Code/3.0.0',
    headers: {},
  },
  {
    id: 'trae',
    label: 'Trae',
    hint: 'Trae：Trae/<version> UA',
    userAgent: 'Trae/1.0.0',
    headers: {},
  },
  {
    id: 'github-copilot',
    label: 'GitHub Copilot',
    hint: 'GitHub Copilot：GitHubCopilotChat/<version> UA',
    userAgent: 'GitHubCopilotChat/0.35.0',
    headers: {},
  },
  {
    id: 'grok-cli',
    label: 'Grok CLI',
    hint: 'Grok CLI：grok-cli/<version> UA',
    userAgent: 'grok-cli/0.2.0',
    headers: {},
  },
]

export const DEFAULT_CLIENT_SIMULATION_PRESET = 'claude-code'

/** 设置页「自定义」选项：只保留当前字段，套用任何预设。 */
export const CUSTOM_CLIENT_SIMULATION_PRESET = 'custom'

export function getClientSimulationPreset(id: string | undefined): ClientSimulationPreset | undefined {
  if (!id) return undefined
  return CLIENT_SIMULATION_PRESETS.find((preset) => preset.id === id)
}

/**
 * 当前生效的系统提示词附加内容。显式值（包括用户手动清空后的空串）优先；
 * 字段缺失（升级前保存的偏好）时回退到所选预设，避免老用户升级后静默失效。
 */
export function resolveClientSimulationSystemPrompt(prefs: {
  clientSimulationPreset?: string
  clientSimulationSystemPrompt?: string
}): string {
  if (prefs.clientSimulationSystemPrompt !== undefined) {
    return prefs.clientSimulationSystemPrompt
  }
  const preset = getClientSimulationPreset(
    prefs.clientSimulationPreset || DEFAULT_CLIENT_SIMULATION_PRESET,
  )
  return preset?.systemPrompt ?? ''
}

/**
 * 模拟不能覆盖的鉴权 / 传输头：覆盖它们只会让请求本身失败（改不了客户端身份）。
 * 大小写不敏感。
 */
const PROTECTED_HEADER_NAMES = new Set([
  'authorization',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'content-type',
  'content-length',
  'host',
  'connection',
  'transfer-encoding',
])

// RFC 9110 field-name token；挡住误粘贴的整行 "User-Agent: xxx" 当名字用。
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
// 请求头值不能含 CR/LF/NUL —— 否则等于允许把换行写进头里去拆请求。
const HEADER_VALUE_FORBIDDEN_CHARS = ['\r', '\n', '\u0000']

function hasForbiddenHeaderValueChars(value: string): boolean {
  return HEADER_VALUE_FORBIDDEN_CHARS.some((char) => value.includes(char))
}

function isUsableHeader(name: string, value: string): boolean {
  return !!name && !!value && HEADER_NAME_RE.test(name) && !hasForbiddenHeaderValueChars(value)
}

/** 设置页多行文本 → 请求头 map：`Header: Value`，支持 # 注释与空行，后写覆盖先写。 */
export function parseHeaderLines(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  // name(lower) -> 实际写入 out 的 key，用于同名不同大小写的覆盖。
  const writtenKeys = new Map<string, string>()
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const idx = trimmed.indexOf(':')
    if (idx <= 0) continue
    const name = trimmed.slice(0, idx).trim()
    const value = trimmed.slice(idx + 1).trim()
    if (!isUsableHeader(name, value)) continue
    const lower = name.toLowerCase()
    const previous = writtenKeys.get(lower)
    if (previous && previous !== name) delete out[previous]
    writtenKeys.set(lower, name)
    out[name] = value
  }
  return out
}

/** 请求头 map → 设置页多行文本（与 parseHeaderLines 互逆）。 */
export function formatHeaderLines(headers: Record<string, string> | undefined): string {
  return Object.entries(headers || {})
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n')
}

/**
 * 由设置（UA + 自定义头）构造实际要注入的模拟请求头。
 *
 * - 过滤空值、非法头名、受保护头（Authorization / Content-Type 等）；
 * - 专用 User-Agent 字段优先于请求头文本里的 user-agent 行；
 * - `user-agent` 归一化为规范的 `User-Agent`。
 */
export function buildClientSimulationHeaders(settings: {
  userAgent?: string
  headers?: Record<string, string>
}): Record<string, string> {
  const out: Record<string, string> = {}

  // User-Agent first so the preview (and wire order) reads naturally.
  const userAgent = String(settings.userAgent || '').trim()
  const hasDedicatedUserAgent =
    !!userAgent && !hasForbiddenHeaderValueChars(userAgent)
  if (hasDedicatedUserAgent) out['User-Agent'] = userAgent

  for (const [rawName, rawValue] of Object.entries(settings.headers || {})) {
    const name = String(rawName || '').trim()
    const value = String(rawValue ?? '').trim()
    if (!isUsableHeader(name, value)) continue
    if (PROTECTED_HEADER_NAMES.has(name.toLowerCase())) continue
    // 专用 User-Agent 字段优先于请求头文本里的 user-agent 行。
    if (hasDedicatedUserAgent && name.toLowerCase() === 'user-agent') continue
    out[name] = value
  }

  return out
}

/** `anthropic-beta` / `openai-beta` 是能力声明清单，合并去重而不是互相覆盖。 */
function isBetaHeader(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === 'anthropic-beta' || lower === 'openai-beta'
}

function mergeBetaValues(existing: string, incoming: string): string {
  const values: string[] = []
  for (const part of [...existing.split(','), ...incoming.split(',')]) {
    const token = part.trim()
    if (token && !values.includes(token)) values.push(token)
  }
  return values.join(',')
}

/**
 * 把模拟头并入请求头：同名（大小写不敏感）时模拟值覆盖原值，`-beta` 类头合并
 * 去重。未配置任何模拟头时原样返回。
 */
export function mergeClientSimulationHeaders(
  base: Record<string, string> | undefined,
  simulated: Record<string, string> | undefined,
): Record<string, string> | undefined {
  const entries = Object.entries(simulated || {})
  if (entries.length === 0) return base
  const out: Record<string, string> = { ...(base || {}) }
  for (const [name, value] of entries) {
    const existingKey = Object.keys(out).find((key) => key.toLowerCase() === name.toLowerCase())
    if (!existingKey) {
      out[name] = value
      continue
    }
    out[existingKey] = isBetaHeader(name)
      ? mergeBetaValues(out[existingKey], value)
      : value
  }
  return out
}
