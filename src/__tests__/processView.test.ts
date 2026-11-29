import { describe, it, expect } from 'vitest'
import type { ChatMessage } from '@/types'
import {
  buildProcessRounds,
  summarizeProcess,
  pendingToolsOf,
  describeProcessStatus,
  elapsedSinceStart,
  stepStatusOf,
} from '@/components/ChatPanel/processView'

function msg(partial: Partial<ChatMessage> & { id: string }): ChatMessage {
  return {
    role: 'assistant',
    content: '',
    sortOrder: 0,
    contextFiles: [],
    tokenCount: 0,
    createdAt: 0,
    ...partial,
  }
}

describe('buildProcessRounds', () => {
  it('keeps the final answer out of the timeline (rendered below by the caller)', () => {
    const rounds = buildProcessRounds([
      msg({ id: 'a', thinking: '先看看文件', content: '我先读一下配置。', requestDurationMs: 1200 }),
      msg({ id: 'b', thinking: '再改', content: '最终回答：改好了。' }),
    ])
    expect(rounds.map((r) => r.id)).toEqual(['a', 'b'])
    // 中间轮次正文是过程旁白 —— 进时间线
    expect(rounds[0].prose).toBe('我先读一下配置。')
    expect(rounds[0].thinking).toBe('先看看文件')
    expect(rounds[0].durationMs).toBe(1200)
    // 最后一条是最终回答，不在时间线里重复渲染
    expect(rounds[1].prose).toBe('')
    // 步号 1 起、连续
    expect(rounds.map((r) => r.index)).toEqual([1, 2])
  })

  it('treats the last round as process narration while the turn is still live', () => {
    const rounds = buildProcessRounds(
      [
        msg({ id: 'a', content: '第一步旁白' }),
        msg({ id: 'b', content: '正在写的内容' }),
      ],
      { unsettled: true },
    )
    // 还没定稿 —— 最后一条正文也要进时间线，不能当回答提前渲染
    expect(rounds.map((r) => r.prose)).toEqual(['第一步旁白', '正在写的内容'])
  })

  it('keeps a single-round message visible as text but without duplicate prose', () => {
    const rounds = buildProcessRounds([msg({ id: 'only', thinking: 'think', content: 'answer' })])
    expect(rounds).toHaveLength(1)
    expect(rounds[0].prose).toBe('')
  })

  it('drops rounds with no thinking, no prose and no tool calls', () => {
    const rounds = buildProcessRounds([
      msg({ id: 'empty', content: '   ' }),
      msg({ id: 'tool', toolCalls: [{ id: 't1', name: 'read_file', arguments: {} }] }),
      msg({ id: 'final', content: 'done' }),
    ])
    // 被丢弃的空轮不占步号
    expect(rounds.map((r) => r.id)).toEqual(['tool'])
    expect(rounds[0].index).toBe(1)
    expect(rounds[0].toolCalls).toHaveLength(1)
  })
})

describe('summarizeProcess', () => {
  it('counts timeline steps and every tool call', () => {
    const rounds = buildProcessRounds([
      msg({ id: 'a', thinking: 'x', toolCalls: [{ id: 't1', name: 'read_file', arguments: {} }] }),
      msg({ id: 'b', content: '中间说明' }),
      msg({ id: 'c', content: '最终' }),
    ])
    expect(summarizeProcess(rounds)).toEqual({ steps: 2, tools: 1 })
  })

  it('returns zeros for an empty turn', () => {
    expect(summarizeProcess([])).toEqual({ steps: 0, tools: 0 })
  })
})

describe('pendingToolsOf', () => {
  it('returns tool calls of the latest assistant message that have no result yet', () => {
    const pending = pendingToolsOf([
      msg({ id: 'user', role: 'user', content: 'hi' }),
      msg({
        id: 'a',
        toolCalls: [
          { id: 't1', name: 'read_file', arguments: { path: '/a.ts' }, startedAt: 1000 },
          { id: 't2', name: 'search_in_files', arguments: { query: 'x' }, startedAt: 1500 },
        ],
        toolResults: [{ toolCallId: 't1', name: 'read_file', result: 'ok' }],
      }),
    ])
    expect(pending).toEqual([
      { name: 'search_in_files', startedAt: 1500, arguments: { query: 'x' } },
    ])
  })

  it('reports nothing while the model is writing (all calls resolved)', () => {
    const pending = pendingToolsOf([
      msg({
        id: 'a',
        toolCalls: [{ id: 't1', name: 'read_file', arguments: {} }],
        toolResults: [{ toolCallId: 't1', name: 'read_file', result: 'ok' }],
      }),
    ])
    expect(pending).toEqual([])
  })

  it('ignores non-assistant messages', () => {
    expect(pendingToolsOf([msg({ id: 'u', role: 'user', content: 'hi' })])).toEqual([])
  })
})

describe('describeProcessStatus', () => {
  const summary = { steps: 3, tools: 2 }

  it('names the running tool and the step while one call is in flight', () => {
    expect(
      describeProcessStatus({
        running: true,
        pendingTools: [{ name: 'run_command' }],
        summary,
        step: 3,
      }),
    ).toEqual({ key: 'chat.processStatusTool', vars: { step: 3, name: 'run_command' } })
  })

  it('counts parallel calls', () => {
    expect(
      describeProcessStatus({
        running: true,
        pendingTools: [{ name: 'a' }, { name: 'b' }],
        summary,
        step: 4,
      }),
    ).toEqual({ key: 'chat.processStatusTools', vars: { step: 4, count: 2 } })
  })

  it('falls back to the run phase when nothing is executing', () => {
    expect(
      describeProcessStatus({ running: true, phase: 'waiting', pendingTools: [], summary, step: 2 }),
    ).toEqual({ key: 'chat.processStatusWaiting', vars: { step: 2 } })
    expect(
      describeProcessStatus({ running: true, phase: 'preparing', pendingTools: [], summary, step: 2 }),
    ).toEqual({ key: 'chat.processStatusPreparing', vars: { step: 2 } })
    expect(
      describeProcessStatus({ running: true, phase: 'compacting', pendingTools: [], summary, step: 2 }),
    ).toEqual({ key: 'chat.processStatusCompacting', vars: { step: 2 } })
    expect(
      describeProcessStatus({ running: true, phase: 'streaming', pendingTools: [], summary, step: 2 }),
    ).toEqual({ key: 'chat.processStatusThinking', vars: { step: 2 } })
  })

  it('summarises a settled turn and stays silent when there is no process', () => {
    expect(describeProcessStatus({ running: false, pendingTools: [], summary, step: 3 })).toEqual({
      key: 'chat.processSummary',
      vars: { steps: 3, tools: 2 },
    })
    expect(
      describeProcessStatus({
        running: false,
        pendingTools: [],
        summary: { steps: 2, tools: 0 },
        step: 2,
      }),
    ).toEqual({ key: 'chat.processSummaryNoTools', vars: { steps: 2 } })
    expect(
      describeProcessStatus({
        running: false,
        pendingTools: [],
        summary: { steps: 0, tools: 0 },
        step: 0,
      }),
    ).toBeNull()
  })
})

describe('stepStatusOf', () => {
  it('marks the live step as running regardless of tools', () => {
    const rounds = buildProcessRounds([msg({ id: 'a', content: 'x' })], { unsettled: true })
    expect(stepStatusOf(rounds[0], { running: true, live: true })).toBe('running')
  })

  it('done when every tool call resolved, error when any result failed', () => {
    const [ok] = buildProcessRounds([
      msg({
        id: 'a',
        toolCalls: [{ id: 't1', name: 'read_file', arguments: {} }],
        toolResults: [{ toolCallId: 't1', name: 'read_file', result: 'ok' }],
      }),
    ])
    expect(stepStatusOf(ok, { running: false })).toBe('done')

    const [bad] = buildProcessRounds([
      msg({
        id: 'a',
        toolCalls: [{ id: 't1', name: 'read_file', arguments: {} }],
        toolResults: [{ toolCallId: 't1', name: 'read_file', result: 'boom', isError: true }],
      }),
    ])
    expect(stepStatusOf(bad, { running: false })).toBe('error')
  })

  it('running while the session runs, suspended after it stopped', () => {
    const [pending] = buildProcessRounds([
      msg({ id: 'a', toolCalls: [{ id: 't1', name: 'run_command', arguments: {} }] }),
    ])
    expect(stepStatusOf(pending, { running: true })).toBe('running')
    expect(stepStatusOf(pending, { running: false })).toBe('suspended')
  })

  it('idle for thinking/narration-only steps', () => {
    const [only] = buildProcessRounds([msg({ id: 'a', thinking: 'x' })])
    expect(stepStatusOf(only, { running: false })).toBe('idle')
  })
})

describe('elapsedSinceStart', () => {
  it('measures from the earliest startedAt', () => {
    expect(elapsedSinceStart([{ name: 'a', startedAt: 1_000 }, { name: 'b', startedAt: 4_000 }], 9_500)).toBe(8)
  })

  it('returns 0 without timestamps and never goes negative', () => {
    expect(elapsedSinceStart([{ name: 'a' }], 9_500)).toBe(0)
    expect(elapsedSinceStart([{ name: 'a', startedAt: 9_000 }], 1_000)).toBe(0)
    expect(elapsedSinceStart([], 9_500)).toBe(0)
  })
})
