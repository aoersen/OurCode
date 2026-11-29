import { useState, type ReactNode } from 'react'
import { useI18n } from '@/i18n/useI18n'
import type { TranslationKey } from '@/i18n'
import MSIcon from '@/components/Common/icons/MSIcon'
import { extractKey, formatMs, toolLabelKey } from './ToolStepRow'
import type { ProcessRound, ProcessStepStatus } from './processView'

type Translator = (key: TranslationKey, vars?: Record<string, string | number>) => string

/** 旁白首行做步骤标题：压平空白、截断，避免整段灌进一行里把行高撑爆。 */
function firstLine(text: string, max = 64): string {
  const line = text.split(/\r?\n/).find((l) => l.trim()) ?? ''
  const flat = line.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/**
 * 步骤行的一行摘要 —— 这一步「做了什么」：
 *   有工具 → 工具名 + 关键参数（run_command 的具体命令 / 文件路径）；
 *   没工具 → 旁白首行；再没有 → 「思考」。
 * 历史步骤收成这一行，所以它必须能独立读懂。
 */
export function stepHeadline(round: ProcessRound, t: Translator): string {
  if (round.toolCalls.length > 0) {
    // 工具步骤报「第一个工具 + 参数」，并行的其余调用用 +N 收尾 —— 比干巴巴的
    // 「4 个工具」更能一眼看出这一步在干什么。
    const tc = round.toolCalls[0]
    const key = toolLabelKey(tc.name)
    const label = key ? t(key) : tc.name
    const detail = extractKey(tc)
    const base = detail ? `${label} · ${detail}` : label
    return round.toolCalls.length > 1 ? `${base} +${round.toolCalls.length - 1}` : base
  }
  const prose = firstLine(round.prose)
  if (prose) return prose
  if (round.thinking) return t('chat.processThinkingOnly')
  return t('chat.processStepNumber', { index: round.index })
}

function StepMarker({ status }: { status: ProcessStepStatus }) {
  if (status === 'running') {
    return <span className="w-2 h-2 rounded-full bg-[var(--accent)] animate-pulse-soft" />
  }
  if (status === 'done') {
    return <MSIcon name="check" className="text-[13px] leading-none text-nova-text-muted" />
  }
  if (status === 'error') {
    return <MSIcon name="close" className="text-[13px] leading-none text-error" />
  }
  if (status === 'suspended') {
    return <span className="text-[12px] leading-none text-nova-text-muted">–</span>
  }
  return <span className="w-1.5 h-1.5 rounded-full border border-nova-text-muted/50" />
}

interface ProcessStepRowProps {
  /** 步骤序号（1 起），显示在行首 */
  index: number
  headline: ReactNode
  status: ProcessStepStatus
  /** 该步 LLM 请求耗时（毫秒） */
  durationMs?: number
  /** 当前正在推进的步骤：高亮 + 展开 */
  live?: boolean
  /** 是否可点开/收起（live 步骤恒展开、不可折叠） */
  expandable?: boolean
  expanded?: boolean
  onToggle?: () => void
  /** 时间线最后一行不画向下延伸的竖线 */
  last?: boolean
  children?: ReactNode
}

/**
 * 时间线步骤行 —— 一条 assistant 消息 = 一步。
 * 表头一行（序号 + 摘要 + 耗时 + 箭头），展开后是这一步的思考/旁白/工具。
 * 历史步骤默认只有这一行，当前步骤（live）恒展开 —— 长任务不会铺成一堵墙。
 */
export default function ProcessStepRow({
  index,
  headline,
  status,
  durationMs,
  live = false,
  expandable = true,
  expanded = false,
  onToggle,
  last = false,
  children,
}: ProcessStepRowProps) {
  return (
    <div className="relative">
      {/* 时间线竖线：从状态点下方连到本步底部（展开时穿过正文） */}
      {!last && (
        <span
          aria-hidden
          className="absolute left-[13px] top-6 bottom-0 w-px bg-nova-border/60"
        />
      )}
      <button
        onClick={expandable ? onToggle : undefined}
        disabled={!expandable}
        aria-expanded={expandable ? expanded : undefined}
        className={`w-full flex items-center gap-1.5 px-1.5 py-1 rounded-md text-left transition-colors select-none ${
          live ? 'bg-nova-accent/[0.04]' : expandable ? 'hover:bg-nova-hover/60 cursor-pointer' : 'cursor-default'
        }`}
      >
        <span className="relative z-10 flex h-5 w-3.5 shrink-0 items-center justify-center">
          <StepMarker status={status} />
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="shrink-0 font-mono text-[10px] tabular-nums text-nova-text-muted/70">
            {String(index).padStart(2, '0')}
          </span>
          <span
            className={`min-w-0 truncate text-[12px] ${
              live ? 'text-nova-text-primary' : 'text-nova-text-secondary'
            }`}
          >
            {headline}
          </span>
        </span>
        {durationMs != null && durationMs > 0 && (
          <span className="shrink-0 font-mono text-[10px] text-nova-text-muted/70">{formatMs(durationMs)}</span>
        )}
        {expandable && (
          <MSIcon
            name="expand_more"
            className={`shrink-0 text-[13px] leading-none text-nova-text-muted transition-transform duration-200 ${
              expanded ? 'rotate-180' : ''
            }`}
          />
        )}
      </button>
      {expanded && children && (
        <div className="pr-1.5 pb-2 ml-[26px] flex flex-col gap-1.5">{children}</div>
      )}
    </div>
  )
}

/**
 * 步骤内的「思考」行 —— 引用样式 + 独立折叠，默认收起。
 * 与旁白（正常小字、无引用线）在结构上就不同，不会再混在一起看不出哪段是思考。
 */
export function ThinkingRow({ thinking, streaming = false }: { thinking: string; streaming?: boolean }) {
  const t = useI18n()
  const [open, setOpen] = useState(false)
  const lines = Math.max(1, thinking.trim() ? thinking.trim().split(/\r?\n/).length : 0)

  return (
    <div className="min-w-0">
      <button
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="-ml-1 flex items-center gap-1.5 rounded-md px-1 py-0.5 text-[11px] text-nova-text-muted transition-colors select-none hover:bg-nova-hover/60"
      >
        <MSIcon name="psychology" className="shrink-0 text-[13px] leading-none" />
        <span className="shrink-0 font-semibold uppercase tracking-[0.05em]">{t('chat.thinkingTitle')}</span>
        <span className="shrink-0 text-[10px] font-normal normal-case tracking-normal text-nova-text-muted/70">
          {t('chat.processThinkingLines', { count: lines })}
        </span>
        {streaming && !open && (
          <span className="ml-0.5 inline-flex shrink-0 gap-0.5" aria-hidden>
            {[0, 0.2, 0.4].map((delay) => (
              <span
                key={delay}
                className="w-1 h-1 rounded-full animate-think-bounce"
                style={{ background: 'var(--text-muted)', animationDelay: `${delay}s` }}
              />
            ))}
          </span>
        )}
        <MSIcon
          name="expand_more"
          className={`shrink-0 text-[13px] leading-none transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {open && (
        <div className="mt-1 ml-0.5 border-l-2 border-nova-border/70 pl-2.5 text-[12px] leading-[1.7] text-nova-text-muted whitespace-pre-wrap break-words">
          {thinking}
          {streaming && (
            <span className="ml-0.5 inline-block h-3 w-1 align-[-2px] animate-pulse-dot bg-nova-text-muted/60" />
          )}
        </div>
      )}
    </div>
  )
}
