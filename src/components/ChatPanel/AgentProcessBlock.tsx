import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChatMessage as ChatMessageType } from '@/types'
import { useChatStore } from '@/stores/chatStore'
import { useI18n } from '@/i18n/useI18n'
import ToolStepRow, { extractKey } from './ToolStepRow'
import ProcessStepRow, { ThinkingRow, stepHeadline } from './ProcessStepRow'
import MSIcon from '@/components/Common/icons/MSIcon'
import {
  buildProcessRounds,
  describeProcessStatus,
  elapsedSinceStart,
  pendingToolsOf,
  stepStatusOf,
  summarizeProcess,
} from './processView'
import { registerExpandedBlock } from './processFoldController'

interface AgentProcessBlockProps {
  /** 同一气泡（turn）内全部 assistant 消息，按真实轮次顺序排列 */
  messages: ChatMessageType[]
  sessionId: string
  /** 运行/流式期间自动展开，输出结束后自动收起；用户手动点过折叠头/收起按钮
   *  后一切以用户为准（不再自动开合）。默认收起 */
  defaultExpanded?: boolean
  /** 该 turn 最后一条消息的正文是否仍未定稿（运行中，或调用方已切掉失败轮）：
   *  是则把它的正文也当过程旁白；否则它是最终回答，留给块下方渲染。 */
  unsettled?: boolean
  /** 时间线在块下方还有一步（当前流式轮）—— 此时不画块底部「收起」页脚，
   *  否则会把时间线从中间截断（页脚会给 16px 列表间距 + 一条 hairline）。 */
  continuesBelow?: boolean
}

/**
 * 用户对某一轮折叠块的手势选择。放在模块级而不是组件 state 里：流式提交、
 * 列表重排、会话切换都会让这个组件重挂载，纯组件 state 会把手势丢掉，用户
 * 刚收起的块又自己张开（或反过来）。按 turn 首条消息 id 记账，最多留 500 条。
 */
const foldChoiceByTurn = new Map<string, boolean>()

function rememberFoldChoice(turnKey: string, expanded: boolean): void {
  if (!turnKey) return
  if (foldChoiceByTurn.size >= 500) {
    const oldest = foldChoiceByTurn.keys().next()
    if (!oldest.done) foldChoiceByTurn.delete(oldest.value)
  }
  foldChoiceByTurn.set(turnKey, expanded)
}

/**
 * 「执行过程」折叠块 —— 一个气泡（turn）内所有轮次折算成一条步骤时间线。
 *
 * 一条 assistant 消息 = 一步；步内按真实顺序：思考 → 旁白 → 工具调用。
 *   - 历史步骤默认收成一行（序号 + 做了什么 + 耗时），点开才看全文；
 *   - 运行中最后一个已提交步骤默认展开，正在流式的那一步由 LiveStreamBlock
 *     用同一套 ProcessStepRow 渲染在下方，提交后只换状态、不换外观；
 *   - 思考在步骤内是独立的引用样式折叠行，与旁白结构上就不同；
 *   - 回答区只放最终回答，中间旁白不再常显在折叠块外（旧版会铺成一堵灰字墙）。
 */
export default function AgentProcessBlock({
  messages,
  sessionId,
  defaultExpanded = false,
  unsettled = false,
  continuesBelow = false,
}: AgentProcessBlockProps) {
  const t = useI18n()
  const isSessionRunning = useChatStore((s) => s.runningSessionIds.includes(sessionId))
  const runPhase = useChatStore((s) => s.runPhaseBySession[sessionId])

  const turnKey = messages[0]?.id ?? ''
  // 用户手势优先于自动开合；否则按 defaultExpanded 初始化。
  const chosen = foldChoiceByTurn.get(turnKey)
  const [isExpanded, setIsExpanded] = useState<boolean>(chosen ?? defaultExpanded)
  // 用户是否手动点过折叠头/收起按钮 —— 点过之后一切以用户为准，不再自动开合。
  const userToggledRef = useRef(chosen !== undefined)
  // 是否已经历过一次「运行结束」：结束后自动收起，且之后的运行不再自动展开
  // （用户不主动点击就不要展开）。
  const settledRef = useRef(chosen === undefined && !defaultExpanded)
  // 步骤展开/收起的手势（undefined = 走默认：运行中最后一步展开）。
  const [stepOverrides, setStepOverrides] = useState<Record<string, boolean>>({})

  // 输出期间自动展开展示执行过程；输出结束后自动收起。用户手动点过后（或该块
  // 已收场过一次）以用户为准，不再自动开合。
  useEffect(() => {
    if (userToggledRef.current || settledRef.current) return
    if (defaultExpanded) {
      setIsExpanded(true)
    } else {
      settledRef.current = true
      setIsExpanded(false)
    }
  }, [defaultExpanded])

  const rounds = useMemo(() => buildProcessRounds(messages, { unsettled }), [messages, unsettled])
  const summary = useMemo(() => summarizeProcess(rounds), [rounds])
  const pendingTools = useMemo(() => pendingToolsOf(messages), [messages])
  const hasProcess = rounds.length > 0
  const lastStepNo = rounds.length > 0 ? rounds[rounds.length - 1].index : 0
  // 只有「这一轮自己的输出还没定稿」才算运行中。会话级 isSessionRunning 在新
  // 一轮运行时也为 true，若直接用它，往上翻历史 turn 会看到假的「第 N 步 ·
  // 思考中」和一直走的秒表。
  const turnRunning = isSessionRunning && unsettled

  // 折叠状态下表头要能说明「现在在干什么 / 第几步」，所以运行中每秒走一次秒表。
  const [now, setNow] = useState(() => Date.now())
  const foldedWhileRunning = turnRunning && !isExpanded
  useEffect(() => {
    if (!foldedWhileRunning) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [foldedWhileRunning])

  const setExpanded = useCallback((next: boolean) => {
    userToggledRef.current = true
    rememberFoldChoice(turnKey, next)
    setIsExpanded(next)
  }, [turnKey])
  const collapse = useCallback(() => setExpanded(false), [setExpanded])
  // 展开期间登记到悬浮「收起」控制器：长块不用滚到块底部才能收起；由悬浮
  // 按钮收起同样记为用户手势，之后的运行不再自动展开。没有过程内容时不登记
  // （此时块渲染为空，登记只会让悬浮按钮收起一个看不见的块）。
  useEffect(() => {
    if (!isExpanded || !hasProcess) return
    return registerExpandedBlock(collapse)
  }, [isExpanded, hasProcess, collapse])

  if (!hasProcess) return null

  // 运行中：有工具在执行报「第 N 步 · 正在执行…」，否则报下一条正在生成的步骤；
  // 结束后报总步数/工具数。
  const statusStep = turnRunning
    ? pendingTools.length > 0
      ? Math.max(lastStepNo, 1)
      : lastStepNo + 1
    : lastStepNo
  const status = describeProcessStatus({
    running: turnRunning,
    phase: runPhase?.phase,
    pendingTools,
    summary,
    step: statusStep,
  })
  const toolElapsed = foldedWhileRunning ? elapsedSinceStart(pendingTools, now) : 0
  // run_command 只报工具名看不出去在跑什么 —— 折叠表头带上具体命令/路径。
  const pendingDetail =
    pendingTools.length === 1
      ? extractKey({ id: '', name: pendingTools[0].name, arguments: pendingTools[0].arguments ?? {} })
      : ''

  const toggle = () => setExpanded(!isExpanded)

  const toggleStep = (id: string, next: boolean) => {
    setStepOverrides((prev) => ({ ...prev, [id]: next }))
  }

  return (
    <div className="text-sm">
      <button
        onClick={toggle}
        aria-expanded={isExpanded}
        className="w-full flex items-center justify-between gap-2 px-1.5 py-1 text-left cursor-pointer select-none group rounded-md hover:bg-nova-hover/60 transition-colors"
      >
        <span className="flex items-center gap-1.5 min-w-0 text-nova-text-muted">
          <MSIcon name="psychology" className="text-[15px] leading-none shrink-0" />
          <span className="text-[11px] uppercase tracking-[0.05em] font-semibold shrink-0">
            {summary.tools > 0 ? t('chat.thinkingProcess') : t('chat.thinkingTitle')}
          </span>
          {/* 折叠时的实时状态 / 摘要 —— 收起后不是一片空白，用户知道模型在做什么、第几步 */}
          {!isExpanded && status && (
            <span className="flex items-center gap-1 min-w-0 truncate text-[11px] font-normal normal-case tracking-normal text-nova-text-muted">
              {turnRunning && (
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] animate-pulse-soft shrink-0" />
              )}
              <span className="truncate">
                {t(status.key, status.vars)}
                {pendingDetail ? ` · ${pendingDetail}` : ''}
                {toolElapsed > 0 ? ` ${toolElapsed}s` : ''}
              </span>
            </span>
          )}
        </span>
        <MSIcon name="expand_more" className={`text-[15px] leading-none text-nova-text-muted shrink-0 transition-transform duration-300 group-hover:text-nova-text-secondary ${isExpanded ? 'rotate-180' : ''}`} />
      </button>

      {isExpanded && (
        <div className="px-1.5 pt-0.5">
          <div className="flex flex-col">
            {rounds.map((round, ri) => {
              const isLast = ri === rounds.length - 1
              // 默认展开规则：整个过程只有一步时展开它（用户点开折叠块就是来
              // 看细节的，没必要再点一次）；运行中最后一个已提交步骤默认展开
              // —— 刚写下的旁白不要立刻缩成一行，用户正在读的文字不能因为下
              // 一轮开始流式就消失。
              const defaultOpen = rounds.length === 1 || (unsettled && isLast)
              const opened = stepOverrides[round.id] ?? defaultOpen
              return (
                <ProcessStepRow
                  key={round.id}
                  index={round.index}
                  headline={stepHeadline(round, t)}
                  status={stepStatusOf(round, { running: turnRunning })}
                  durationMs={round.durationMs}
                  expanded={opened}
                  onToggle={() => toggleStep(round.id, !opened)}
                  last={isLast && !continuesBelow}
                >
                  {/* 思考 —— 引用样式的独立折叠行，与下面的旁白一眼分得开 */}
                  {round.thinking && <ThinkingRow thinking={round.thinking} />}
                  {/* 旁白 —— 过程内容，属于这一步；回答区不再重复渲染 */}
                  {!!round.prose.trim() && (
                    <div className="text-[12px] leading-[1.7] text-nova-text-secondary whitespace-pre-wrap break-words">
                      {round.prose}
                    </div>
                  )}
                  {/* 同一轮的多个工具调用并排换行（内容宽度 chip），对齐
                      code.html 的「Tool Calls」区 */}
                  {round.toolCalls.length > 0 && (
                    <div className="flex flex-wrap items-start gap-1.5">
                      {round.toolCalls.map((tc) => {
                        const result = round.toolResults.find((r) => r.toolCallId === tc.id)
                        const rejected = !!result?.isError && /用户拒绝/.test(result.result)
                        return (
                          <ToolStepRow
                            key={tc.id}
                            toolCall={tc}
                            result={result}
                            rejected={rejected}
                            suspended={!result && !rejected && !turnRunning}
                          />
                        )
                      })}
                    </div>
                  )}
                </ProcessStepRow>
              )
            })}
          </div>
          {/* 底部 hairline + 收起按钮 —— 让用户知道上面是执行过程。
              时间线下方还有流式步骤时不画：页脚会把同一条时间线从中间截断，
              收起入口仍有折叠头与悬浮「收起」按钮。 */}
          {!continuesBelow && (
            <>
              <div className="mt-2 border-t border-nova-border" />
              <div className="flex justify-center">
                <button
                  onClick={collapse}
                  className="mt-1.5 flex items-center gap-1 px-2.5 py-1 text-[11px] text-nova-text-muted hover:text-nova-text-secondary hover:bg-nova-hover rounded-md transition-colors select-none"
                >
                  <MSIcon name="expand_less" className="text-[13px] leading-none" />
                  {t('chat.collapseProcess')}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}
