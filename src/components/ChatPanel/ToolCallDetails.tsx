import { useMemo, useState } from 'react'
import { useI18n } from '@/i18n/useI18n'
import type { ChatMessage } from '@/types'

interface ToolCallDetailsProps {
  toolCall: NonNullable<ChatMessage['toolCalls']>[number]
  result?: { result: string; isError?: boolean }
}

/**
 * Large tool results are still a single DOM text node in the expanded card.
 * The cursor already caps persistence at 150 KB / spills the rest, but a
 * legacy row (or a 140 KB MCP result) would add that whole string to the
 * layout the moment the row is expanded. Show a bounded preview with an
 * explicit "show full" action instead; the copy button always copies everything.
 */
const RESULT_RENDER_CAP = 40_000
const PARAMS_RENDER_CAP = 12_000

/** 工具调用的展开详情：参数 JSON + 完整结果（可复制），错误结果以错误色显示。
 *  轨迹时间线（TraceRow）与对话视图的工具胶囊（ToolStepRow）共用。 */
export default function ToolCallDetails({ toolCall, result }: ToolCallDetailsProps) {
  const t = useI18n()
  const isError = !!result?.isError
  const [showFullResult, setShowFullResult] = useState(false)

  const paramsText = useMemo(() => {
    const text = JSON.stringify(toolCall.arguments, null, 2)
    return text.length > PARAMS_RENDER_CAP
      ? `${text.slice(0, PARAMS_RENDER_CAP)}\n…`
      : text
  }, [toolCall.arguments])

  const resultText = result?.result ?? ''
  const resultTruncated = resultText.length > RESULT_RENDER_CAP && !showFullResult
  const visibleResult = resultTruncated ? resultText.slice(0, RESULT_RENDER_CAP) : resultText

  // run_command 的命令是这一步的主信息，但 JSON 里的值带引号转义、难读也难复制。
  // 单独给一个命令块（原文 + 复制 + cwd），参数 JSON 保留给其它字段。
  const command =
    toolCall.name === 'run_command' && typeof toolCall.arguments.command === 'string'
      ? toolCall.arguments.command
      : ''
  const commandCwd =
    command && typeof toolCall.arguments.cwd === 'string' ? toolCall.arguments.cwd : ''

  return (
    <div className="border border-nova-border rounded-lg overflow-hidden bg-nova-surface/40">
      {command && (
        <div className="px-2.5 pt-1.5 pb-1.5 border-b border-nova-border/60">
          <div className="flex items-center justify-between">
            <span className="text-[11px] uppercase tracking-wider text-nova-text-muted font-semibold">
              {t('tool.command')}
            </span>
            <button
              onClick={() => { navigator.clipboard.writeText(command).catch(() => { /* ignore */ }) }}
              title={t('common.copy')}
              className="text-[11px] px-1.5 py-0.5 rounded bg-nova-hover border border-nova-border text-nova-text-muted hover:text-nova-text-primary hover:border-nova-accent/40 transition-colors"
            >
              {t('common.copy')}
            </button>
          </div>
          <pre className="pt-0.5 text-[12px] font-mono text-nova-text-primary whitespace-pre-wrap break-words leading-[1.55] max-h-40 overflow-y-auto">
            {command}
          </pre>
          {commandCwd && (
            <div className="mt-0.5 font-mono text-[11px] text-nova-text-muted break-all">cwd: {commandCwd}</div>
          )}
        </div>
      )}
      <div className="px-2.5 pt-1.5 text-[11px] uppercase tracking-wider text-nova-text-muted font-semibold">
        {t('tool.params')}
      </div>
      <pre className="px-2.5 pb-1.5 pt-0.5 text-[12px] font-mono text-nova-text-secondary whitespace-pre-wrap break-all leading-[1.55] max-h-32 overflow-y-auto">
        {paramsText}
      </pre>
      {result && (
        <>
          <div className="px-2.5 pt-1.5 flex items-center justify-between border-t border-nova-border/60">
            <span className="text-[11px] uppercase tracking-wider text-nova-text-muted font-semibold">
              {t('tool.result')}
            </span>
            <button
              onClick={() => { navigator.clipboard.writeText(result.result).catch(() => { /* ignore */ }) }}
              title={t('common.copy')}
              className="text-[11px] px-1.5 py-0.5 rounded bg-nova-hover border border-nova-border text-nova-text-muted hover:text-nova-text-primary hover:border-nova-accent/40 transition-colors"
            >
              {t('common.copy')}
            </button>
          </div>
          <pre className={`px-2.5 pb-2 pt-0.5 text-[12px] font-mono whitespace-pre-wrap break-all leading-[1.55] max-h-40 overflow-y-auto ${
            isError ? 'text-error' : 'text-nova-text-secondary'
          }`}>
            {visibleResult}
            {resultTruncated && `\n…`}
          </pre>
          {resultText.length > RESULT_RENDER_CAP && (
            <button
              type="button"
              onClick={() => setShowFullResult((v) => !v)}
              className="mx-2.5 mb-2 px-2 py-1 rounded text-[11px] bg-nova-hover border border-nova-border text-nova-text-muted hover:text-nova-text-primary hover:border-nova-accent/40 transition-colors"
            >
              {showFullResult
                ? t('tool.collapseResult')
                : t('tool.showFullResult', { count: resultText.length })}
            </button>
          )}
        </>
      )}
    </div>
  )
}
