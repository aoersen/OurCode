/**
 * 「执行过程」时间线的纯视图模型。
 *
 * 一个气泡（turn）内的多条 assistant 消息 = 时间线上的多步（一条消息一步），
 * 每步按真实顺序包含：思考 → 旁白 → 工具调用。抽成纯函数是为了能在 Node
 * 环境（vitest）里直接单测，不必挂载 React。
 *
 * 关键产品约束（与旧版不同，改版原因见下）：
 *   - **中间轮次的正文是「过程旁白」，不是回答**：它和思考、工具一起进折叠块，
 *     以步骤行的形式呈现；回答区只放最终那条消息的正文。
 *   - 旧版把中间正文常显在折叠区外（「正文永不折叠」），长任务里几十轮旁白
 *     铺成一大段无标记的灰字，用户分不清哪段是思考、哪段是输出——已废弃。
 *   - 运行中的最后一轮仍算旁白（`unsettled`）：此时它还没盖棺为最终回答，
 *     若按回答渲染，每提交一轮同一段文字就会在「回答」和「过程」之间跳一次。
 *     调用方切掉失败轮后，保留下来的最后一条也按 unsettled 处理。
 */
import type { AgentRunPhase, ChatMessage } from '@/types'
import type { TranslationKey } from '@/i18n'

export type ProcessToolCall = NonNullable<ChatMessage['toolCalls']>[number]
export type ProcessToolResult = NonNullable<ChatMessage['toolResults']>[number]

export interface ProcessRound {
  id: string
  /** 在时间线中的序号（1 起）—— 表头与步骤行都显式标「第几步」 */
  index: number
  /** 该轮的思考独白（步骤内的独立折叠行） */
  thinking?: string
  /** 该轮的旁白正文（过程内容；只有 turn 结束后的最后一条才是最终回答） */
  prose: string
  /** 该轮的工具调用 */
  toolCalls: ProcessToolCall[]
  /** 该轮的工具结果 */
  toolResults: ProcessToolResult[]
  /** 该轮 LLM 请求耗时（毫秒），步骤行右侧的小号耗时 */
  durationMs?: number
}

export interface ProcessSummary {
  /** 时间线上的步骤数（一条 assistant 消息 = 一步） */
  steps: number
  /** 工具调用总次数 */
  tools: number
}

export interface PendingTool {
  name: string
  startedAt?: number
  /** 原始参数 —— 表头据此显示真实操作对象（run_command 的具体命令等） */
  arguments?: Record<string, any>
}

export interface ProcessStatus {
  key: TranslationKey
  vars?: Record<string, string | number>
}

/**
 * 把 turn 内的消息折算成时间线步骤。
 *
 * @param opts.unsettled 该 turn 的输出是否还没定稿（仍在运行，或调用方切
 *   掉了失败轮）。未定稿时最后一条消息的正文也是过程旁白，要进折叠块；
 *   定稿后最后一条才是最终回答，留给调用方渲染在折叠块下方，避免正文出现两次。
 */
export function buildProcessRounds(
  messages: ChatMessage[],
  opts: { unsettled?: boolean } = {},
): ProcessRound[] {
  const last = messages.length - 1
  const unsettled = opts.unsettled === true
  return messages
    .map((m, i) => ({
      id: m.id,
      index: 0,
      thinking: m.thinking,
      prose: i < last || unsettled ? m.content ?? '' : '',
      toolCalls: m.toolCalls ?? [],
      toolResults: m.toolResults ?? [],
      durationMs: m.requestDurationMs,
    }))
    .filter((r) => !!r.thinking || r.prose.trim().length > 0 || r.toolCalls.length > 0)
    .map((r, i) => ({ ...r, index: i + 1 }))
}

/** 折叠表头右侧的一行摘要来源。 */
export function summarizeProcess(rounds: ProcessRound[]): ProcessSummary {
  let toolCount = 0
  for (const r of rounds) toolCount += r.toolCalls.length
  return { steps: rounds.length, tools: toolCount }
}

/**
 * 「已发出、还没有结果」的工具调用 —— 从最后一条 assistant 消息往回找，
 * 并行调用时可能不止一个。命中即为当前正在执行的动作。
 */
export function pendingToolsOf(messages: ChatMessage[]): PendingTool[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role !== 'assistant') continue
    const results = m.toolResults ?? []
    return (m.toolCalls ?? [])
      .filter((tc) => !results.some((r) => r.toolCallId === tc.id))
      .map((tc) => ({ name: tc.name, startedAt: tc.startedAt, arguments: tc.arguments }))
  }
  return []
}

/**
 * 折叠表头的状态文案。
 * 运行中：报「第 N 步」+ 正在执行什么工具 / 所处阶段，保证折叠起来也能看出
 * 现在推进到哪一步；结束后报「N 步 · M 次工具」摘要。
 */
export function describeProcessStatus(input: {
  running: boolean
  phase?: AgentRunPhase
  pendingTools: PendingTool[]
  summary: ProcessSummary
  /** 当前（或最后）步骤序号，用于运行中的「第 N 步」 */
  step: number
}): ProcessStatus | null {
  const { running, phase, pendingTools, summary, step } = input
  if (running) {
    if (pendingTools.length === 1) {
      return { key: 'chat.processStatusTool', vars: { step, name: pendingTools[0].name } }
    }
    if (pendingTools.length > 1) {
      return { key: 'chat.processStatusTools', vars: { step, count: pendingTools.length } }
    }
    if (phase === 'preparing') return { key: 'chat.processStatusPreparing', vars: { step } }
    if (phase === 'compacting') return { key: 'chat.processStatusCompacting', vars: { step } }
    if (phase === 'waiting') return { key: 'chat.processStatusWaiting', vars: { step } }
    return { key: 'chat.processStatusThinking', vars: { step } }
  }
  if (summary.steps === 0 && summary.tools === 0) return null
  if (summary.tools > 0) {
    return { key: 'chat.processSummary', vars: { steps: summary.steps, tools: summary.tools } }
  }
  return { key: 'chat.processSummaryNoTools', vars: { steps: summary.steps } }
}

export type ProcessStepStatus = 'running' | 'done' | 'idle' | 'error' | 'suspended'

/**
 * 时间线步骤行的状态点：
 *   - live：当前正在推进的这一步（流式），恒为运行中；
 *   - 有工具且全部有结果 → done；有 isError（含用户拒绝）→ error；
 *   - 有工具未出结果：会话还在跑 → running（spinner），已停 → suspended；
 *   - 纯思考/纯旁白步骤 → idle（空心点，不假装「完成了一个动作」）。
 */
export function stepStatusOf(
  round: ProcessRound,
  opts: { running: boolean; live?: boolean },
): ProcessStepStatus {
  if (opts.live) return 'running'
  const results = round.toolResults
  if (results.some((r) => r.isError)) return 'error'
  const pending = round.toolCalls.filter((tc) => !results.some((r) => r.toolCallId === tc.id))
  if (pending.length > 0) return opts.running ? 'running' : 'suspended'
  if (round.toolCalls.length > 0) return 'done'
  return 'idle'
}

/** 运行中工具已耗时（秒）—— 取最早开始的 pending 工具，无时间戳返回 0。 */
export function elapsedSinceStart(pendingTools: PendingTool[], now: number): number {
  let earliest = Number.POSITIVE_INFINITY
  for (const t of pendingTools) {
    if (typeof t.startedAt === 'number' && t.startedAt < earliest) earliest = t.startedAt
  }
  if (!Number.isFinite(earliest)) return 0
  return Math.max(0, Math.floor((now - earliest) / 1000))
}
