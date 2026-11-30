/**
 * 仍在运行的前台 shell 进程登记表（toolCallId → requestId）。
 *
 * run_command 是唯一可能让用户干等几分钟、而 UI 里没有任何单条出口的工具：
 * 全局「结束」会中止整轮 agent，而不是只停下这条命令。这里把正在执行的命令
 * 按工具调用 id 登记下来，工具行就能提供一个「结束」按钮，走主进程的
 * shell:kill 杀掉整棵子进程树，同时不打断这一轮——exec promise 照常结算，
 * 模型收到的仍是已有的「[已终止] 用户停止了任务」结果，不会原样重试。
 *
 * 放模块级而不是 chatStore：这是短暂的过程态（每条命令只变两次），
 * 且只影响当前这一行工具胶囊，不能因为注册/注销触发整棵消息列表重渲染。
 */

export interface LiveShellRun {
  /** shell:exec 的取消句柄——shell:kill 按它找子进程 */
  requestId: string
  /** 原始命令（UI 悬停/展开时用，未经转义） */
  command: string
  startedAt: number
}

const liveRuns = new Map<string, LiveShellRun>()
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of listeners) listener()
}

/** 命令真正启动后登记；工具行据此显示「结束」按钮。 */
export function registerShellRun(toolCallId: string, run: LiveShellRun): void {
  if (!toolCallId) return
  liveRuns.set(toolCallId, run)
  notify()
}

/** exec promise 结算（正常退出 / 报错 / 被强杀）后注销。 */
export function unregisterShellRun(toolCallId: string): void {
  if (!toolCallId || !liveRuns.delete(toolCallId)) return
  notify()
}

export function isShellRunLive(toolCallId: string): boolean {
  return liveRuns.has(toolCallId)
}

export function getShellRun(toolCallId: string): LiveShellRun | undefined {
  return liveRuns.get(toolCallId)
}

export function subscribeShellRuns(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 强制结束某条命令（连同子进程树）。返回 false 表示命令已经自己结束了
 * ——调用方无需报错，exec 的 finally 会把登记项清掉。
 */
export async function killShellRun(toolCallId: string): Promise<boolean> {
  const run = liveRuns.get(toolCallId)
  if (!run) return false
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined
  if (!api) return false
  try {
    return await api.shellKill(run.requestId)
  } catch {
    return false
  }
}
