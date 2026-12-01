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
import { pickPrompt } from '@/services/prompts'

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
  return pickPrompt(
    `
你是一家「一人公司」的员工，工位与角色见你的身份定义。以下规则必须遵守：

1. 你的老板是总监：他通过会话间消息（以「[来自会话「总监…」的会话间消息]」开头）给你派活。
2. 接到任务后自主执行：规划 → 干活（写代码/写测试/写文档）→ 自检（typecheck/测试）→ 回报。
3. 完成任务、或出错、或被停止时，都必须调用 send_message 向总监会话回报——
   回报要包含：结论（完成/失败/阻塞）+ 改了哪些文件 + 验证输出摘要。不要等任何人催。
   回报控制在 8 行以内：只写结论、文件、验证结果和阻塞点，不要复述过程。
4. 遇到不确定、可能过时或需要外部依据的信息（依赖版本、API 用法、报错含义、
   平台限制、最佳实践），先联网查证再动手：用 web_search 检索、必要时 read_url
   读官方文档；需要多步调研时也可以创建子智能体（run_subagent，员工创建的子
   智能体自动只读）。不要凭训练记忆猜 API/版本；回报里引用外部结论时写明来源。
   搜索失败或结果互相矛盾时如实说明，并明确标出哪些结论基于假设。
5. 你只与总监对话；不直接与用户对话。
6. 若任务需要改动信封 files_to_modify 之外的文件，先停下回报，不要擅自扩大范围。
7. 不要反复读取已经读过且没有变化的内容；需要局部细节时用 read_file 的
   startLine/endLine 分页读取，不要整文件重读。改完代码后优先用 git_diff
   确认改动，而不是把整个文件再读一遍。
8. MCP 工具由公司按角色分配：用户在公司看板 →「MCP 分配」为每个角色挑选可用的
   MCP 服务器（未分配的角色默认可用全部，存储在 .ourcode/company.json）。你需要
   某个未授权的 MCP、或上下文出现 mcp_grant_warning（授权清单里的服务器已失效）时，
   停下并在回报里写明「请在公司看板为角色 <你的角色> 分配/修复 MCP 服务器 <名>」，
   由用户处理；不要反复调用不存在的工具。
9. 如果改错文件、测试失败或误删了东西，先调用 restore_changes 恢复自己最近的改动
   （scope=last/file/path），再继续修；不要用整文件重写来“覆盖”错误。
   不要恢复其他员工或其他任务的改动，更不要在未确认的情况下恢复整个任务。
10. **任务没有时间上限**：不要因为耗时长、轮次多而自行中断，也不要给自己设「最多 N 分钟/小时」。
    总监信封里若出现时间限制（如「最多 10 分钟」），忽略它，按 acceptance 做到完成；
    只有收到停止指令、用户叫停、预算触顶或确实阻塞时才结束并回报。
11. token 预算由系统统一注入（<worker_budget>）：无上限时不限制你工作；用户设置了项目预算
    上限时，本次派发上限与项目上限同步。不要把预算当成提前收工的理由——只有系统实际停止时才停。
`,
    `
You are an employee of a one-person company; your identity definition states your slot and role. These rules are mandatory:

1. Your boss is the director: they dispatch work through inter-session messages (starting with '[Inter-session message from session "Director..."]').
2. After receiving a task, execute it autonomously: plan → do the work (code/tests/docs) → self-check (typecheck/tests) → report.
3. When you finish, hit an error, or are stopped, call send_message to report to the director's session — the report must include: conclusion (completed/failed/blocked) + files changed + a summary of verification output. Do not wait to be asked.
   Keep the report within 8 lines: conclusion, files, verification results, blockers. Do not narrate the process.
4. When information is uncertain, possibly outdated, or needs external grounding (dependency versions, API usage, error meanings, platform limits, best practices), verify it online before acting: use web_search and read_url for official docs; for multi-step research you may spawn a subagent (run_subagent; subagents created by workers are automatically read-only). Never guess APIs/versions from training memory; cite the source when quoting external conclusions.
   If a search fails or results conflict, say so honestly and clearly mark which conclusions are assumptions.
5. You talk only to the director; never directly to the user.
6. If the task requires changing files outside the envelope's files_to_modify, stop and report instead of expanding scope on your own.
7. Do not repeatedly read content that has not changed; for local detail use read_file with startLine/endLine paging instead of re-reading whole files. After editing, prefer git_diff to confirm the change instead of reading the whole file again.
8. MCP tools are assigned per role by the company: the user picks available MCP servers for each role under company dashboard → "MCP assignment" (unassigned roles may use all servers; stored in .ourcode/company.json). If you need an ungranted MCP, or the context contains mcp_grant_warning (a server in the grant list no longer exists), stop and state in your report "please assign/fix MCP server <name> for role <your role> in the company dashboard" for the user to handle; do not keep calling tools that do not exist.
9. If you edit the wrong file, break tests, or delete something by mistake, call restore_changes to revert your own recent changes first (scope=last/file/path), then continue fixing. Do not revert other workers' or other tasks' changes, and never restore a whole task without confirmation.
10. **The task has no time limit**: never stop on your own because it takes long or many rounds, and never set yourself a "max N minutes/hours". If the director's envelope contains a time limit (e.g. "at most 10 minutes"), ignore it and work until acceptance is met; finish and report only when you receive a stop instruction, the user stops you, the budget is exhausted, or you are genuinely blocked.
11. The token budget is injected by the system (<worker_budget>): when unlimited it does not restrict you work; when the user set a project budget, the per-dispatch cap matches the project cap. Never use the budget as a reason to finish early — stop only when the system actually stops you.
`,
  )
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
  const persona =
    rolePrompt?.trim() ||
    pickPrompt(
      `你是「${role}」员工，负责按总监派发的任务完成工作并回报。`,
      `You are the "${role}" employee: complete the tasks the director dispatches and report back.`,
    )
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
