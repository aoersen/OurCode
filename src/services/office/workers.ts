/**
 * 一人公司角色员工（M4）：8 工位动态编制。
 *
 * 编制模型（2026-09-24 定稿）：
 * - 固定：总监（用户只与他对话）、需求分析师、UI 研发；
 * - 动态：业务研发 N 名（最少 1）、测试 N 名（最少 1），按任务量增删；
 * - 每名研发/测试是独立会话（独立上下文、独立运行），研发1 干活时研发2
 *   可以并行领互不冲突的任务，也可以空闲。
 *
 * 员工会话 = ChatSession（workerRole/workerSlot/hidden），对用户隐藏；总监
 * 通过 send_message 派活，员工完成后（含出错/停止）主动 send_message 回报，
 * 回报入站触发总监续跑。员工创建的子智能体（run_subagent readonly）只读。
 */
import type { ChatSession } from '@shared/types'
import { promptText } from '@/services/prompts'

export interface WorkerDef {
  slot: number
  role: string
  title: string
}

/** 工位 → 默认员工（一人公司开张时的最低编制）。 */
export const WORKER_ROSTER: WorkerDef[] = [
  { slot: 2, role: 'tm-requirement-analyst', title: '需求分析师' },
  { slot: 3, role: 'tm-ui-developer', title: 'UI 研发' },
  { slot: 4, role: 'tm-developer', title: '业务研发-1' },
  { slot: 7, role: 'tm-tester', title: '测试-1' },
]

/** 研发工位池（4/5/6）与测试工位池（7/8）——动态增员时按序取空位。 */
export const DEV_SLOTS = [4, 5, 6]
export const TEST_SLOTS = [7, 8]

/** 增员岗位（研发 / 测试）。 */
export type WorkerKind = 'dev' | 'test'

/** 岗位 → 工位池（容量即池长度：研发 3、测试 2）。 */
export function workerPool(kind: WorkerKind): number[] {
  return kind === 'test' ? TEST_SLOTS : DEV_SLOTS
}

/**
 * 在岗位池里取第一个空位；满员返回 null。
 * 增员的成败判定单独抽成纯函数：调用方（store）据此区分「满员」和「没有模型」
 * 两种失败，看板按钮才能给出准确反馈，而不是一律弹「满员」。
 */
export function pickFreeSlot(kind: WorkerKind, occupied: Iterable<number>): number | null {
  const used = new Set(occupied)
  return workerPool(kind).find((n) => !used.has(n)) ?? null
}

/** 增员时可选的动态角色（研发/测试各自按池取号）。 */
export function roleForSlot(slot: number): string {
  if (DEV_SLOTS.includes(slot)) return 'tm-developer'
  if (TEST_SLOTS.includes(slot)) return 'tm-tester'
  return 'tm-developer'
}

export function titleForSlot(slot: number): string {
  if (DEV_SLOTS.includes(slot)) return `业务研发-${slot - 3}`
  if (TEST_SLOTS.includes(slot)) return `测试-${slot - 6}`
  if (slot === 2) return '需求分析师'
  if (slot === 3) return 'UI 研发'
  return `员工-${slot}`
}

/** 员工会话的运行时规则（拼在角色定义 systemPrompt 之后）。 */
export function workerRules(): string {
  return promptText('worker.rules')
}

/**
 * 员工会话的系统提示词（角色人设 + 员工规则）。角色定义（tools 白名单、
 * 读写路径、温度）走 loadAgentDefinition；这里只组装文本。
 */
export async function buildWorkerSystemPrompt(
  role: string,
  rolePrompt: string,
): Promise<string> {
  // loadAgentDefinition 失败时（角色定义被删）仍给出可用的兜底人设。
  const persona = rolePrompt?.trim() || promptText('worker.personaFallback', { role })
  return `${persona}\n\n${workerRules()}`
}

/** 员工会话是否为研发类（用于 UI 归组/槽位池判断）。 */
export function isDevWorker(s: ChatSession): boolean {
  return !!s.workerRole && DEV_SLOTS.includes(s.workerSlot ?? 0)
}

/** 员工会话是否为测试类。 */
export function isTestWorker(s: ChatSession): boolean {
  return !!s.workerRole && TEST_SLOTS.includes(s.workerSlot ?? 0)
}
