import { useCallback, useState, type MouseEvent } from 'react'
import MSIcon from '@/components/Common/icons/MSIcon'
import { useI18n } from '@/i18n/useI18n'
import { useShellRunLive } from '@/hooks/useShellRunLive'
import { killShellRun } from '@/services/tools/shellRuns'

interface CommandStopButtonProps {
  /** 工具调用 id —— 与 shellRuns 登记表的键一致 */
  toolCallId: string
  /** 轨迹视图的高密度行用纯图标；对话里的胶囊带文字 */
  compact?: boolean
  className?: string
}

/**
 * run_command 的「结束」按钮：只在命令真的还活着时渲染（已通过审批、已
 * spawn；等审批时不出现）。点击只杀这条命令的进程树，整轮运行继续 ——
 * exec promise 照常结算，模型收到「[已终止] 用户停止了任务…」而不会重试。
 *
 * 对话胶囊与轨迹行共用，避免两处按钮的行为/文案漂移。
 */
export default function CommandStopButton({ toolCallId, compact = false, className = '' }: CommandStopButtonProps) {
  const t = useI18n()
  const live = useShellRunLive(toolCallId)
  const [killing, setKilling] = useState(false)

  const stop = useCallback((event: MouseEvent) => {
    // 轨迹行整行是展开/收起的点击区 —— 点按钮不能顺带把详情折叠掉。
    event.stopPropagation()
    if (killing) return
    setKilling(true)
    void killShellRun(toolCallId).finally(() => setKilling(false))
  }, [killing, toolCallId])

  if (!live) return null

  return (
    <button
      type="button"
      onClick={stop}
      disabled={killing}
      title={t('tool.forceStopHint')}
      aria-label={t('tool.forceStopHint')}
      className={`flex shrink-0 items-center gap-1 rounded border border-error/25 bg-error-10 text-[11px] font-medium text-error-text transition-colors hover:border-error/40 hover:bg-error-20 disabled:opacity-50 ${
        compact ? 'p-0.5' : 'px-1.5 py-0.5'
      } ${className}`}
    >
      <MSIcon name="stop_circle" className={compact ? 'text-[14px] leading-none' : 'text-[13px] leading-none'} />
      {!compact && (killing ? t('tool.stopping') : t('tool.forceStop'))}
    </button>
  )
}
