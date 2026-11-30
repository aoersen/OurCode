import { useSyncExternalStore } from 'react'
import { isShellRunLive, subscribeShellRuns } from '@/services/tools/shellRuns'

/**
 * 这条工具调用背后是否还有活着的 shell 进程 —— 工具胶囊据此决定是否
 * 显示「结束」按钮。快照是布尔原始值，引用天然稳定，不会引起额外渲染。
 */
export function useShellRunLive(toolCallId: string): boolean {
  return useSyncExternalStore(
    subscribeShellRuns,
    () => isShellRunLive(toolCallId),
    () => false,
  )
}
