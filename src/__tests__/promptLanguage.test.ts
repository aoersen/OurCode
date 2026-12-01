import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// Monaco's browser modules reference `window` at import time.
vi.mock('@/editor/monacoSetup', () => ({ monaco: {} }))
vi.mock('@/editor/modelRegistry', () => ({
  getFileContent: (_p: string, fallback: string) => fallback,
}))

import { setLocale } from '@/i18n'
import { promptLang, pickPrompt, setPromptLanguage } from '@/services/prompts'
import { buildSystemPrompt, buildTodoNudge, buildRepeatReminder, mcpAndSkillsGuidelines } from '@/stores/chatStore'
import { buildSummarizePrompt, formatFileOps } from '@/services/llm/compaction'
import { getBuiltinAgents } from '@/services/subagents/subagentDefinitions'
import { workerRules } from '@/services/office/workers'
import { inboundSenderTitle, isInboundMessage, stripInboundHeader } from '@/utils/inboundMessage'

const CJK = /[\u4e00-\u9fff]/

/** Stubs the renderer bridge the prompt builders touch (file search / rules). */
function stubBridge() {
  vi.stubGlobal('navigator', { platform: 'test' })
  vi.stubGlobal('window', {
    electronAPI: {
      searchFiles: async () => [],
      searchInFiles: async () => [],
      stat: async () => null,
      readFile: async () => ({ content: '', encoding: 'utf-8' }),
      listDir: async () => [],
    },
  })
}

beforeEach(() => {
  setPromptLanguage('zh-CN')
  setLocale('zh-CN')
  stubBridge()
})

afterEach(() => {
  setPromptLanguage('zh-CN')
  setLocale('zh-CN')
  vi.unstubAllGlobals()
})

describe('内置提示词语言：独立于界面语言', () => {
  it('promptLang / pickPrompt 随 setPromptLanguage 切换（不缓存模块加载时的语言）', () => {
    expect(promptLang()).toBe('zh')
    expect(pickPrompt('中', 'en')).toBe('中')

    setPromptLanguage('en-US')
    expect(promptLang()).toBe('en')
    expect(pickPrompt('中', 'en')).toBe('en')
  })

  it('界面语言不影响提示词语言', () => {
    // 英文界面 + 中文提示词（显式配置）
    setLocale('en-US')
    setPromptLanguage('zh-CN')
    expect(promptLang()).toBe('zh')
    expect(mcpAndSkillsGuidelines()).toMatch(CJK)

    // 中文界面 + 英文提示词（显式配置）
    setLocale('zh-CN')
    setPromptLanguage('en-US')
    expect(promptLang()).toBe('en')
    expect(mcpAndSkillsGuidelines()).not.toMatch(CJK)
  })

  it('英文提示词下系统提示词整段为英文（行为准则 / MCP / 输出风格 / 环境块）', async () => {
    setPromptLanguage('en-US')
    const { stable, dynamic } = await buildSystemPrompt('sys', 'continue', [], 'E:/proj', true)
    const full = stable + dynamic
    expect(full).not.toMatch(CJK)
    expect(stable).toContain('# Behavior guidelines')
    expect(stable).toContain('# MCP and skills')
    expect(stable).toContain('# Output style')
    expect(dynamic).toContain('Workspace path: E:/proj')
    expect(stable).toContain('Reply in the language of the user')
  })

  it('中文提示词下系统提示词保持中文并包含语言跟随规则', async () => {
    const { stable, dynamic } = await buildSystemPrompt('sys', '继续', [], 'E:/proj', true)
    expect(stable).toContain('# 行为准则')
    expect(stable).toContain('# MCP 与技能')
    expect(stable).toContain('# 输出风格准则')
    expect(dynamic).toContain('工作区路径: E:/proj')
    expect(stable).toContain('回复语言跟随用户最近一条消息')
  })

  it('英文提示词下注入式提醒（todo / 打转）为英文', () => {
    setPromptLanguage('en-US')
    expect(buildTodoNudge(2)).not.toMatch(CJK)
    expect(buildRepeatReminder('read_file', 3)).not.toMatch(CJK)
    expect(buildRepeatReminder('read_terminal_output', 3)).not.toMatch(CJK)
    expect(buildTodoNudge(2)).toContain('manage_todo')
  })

  it('英文提示词下摘要 / 文件清单 / 网页提取等辅助提示词为英文', () => {
    setPromptLanguage('en-US')
    const { system, user } = buildSummarizePrompt('', 'history')
    expect(system).not.toMatch(CJK)
    expect(user).toContain('Conversation history:')
    expect(formatFileOps(['a.ts'], ['b.ts'])).not.toMatch(CJK)

    const guide = mcpAndSkillsGuidelines()
    expect(guide).not.toMatch(CJK)
    expect(guide).toContain('mcp_config.json')
  })

  it('英文提示词下内置子智能体与员工规则为英文', () => {
    setPromptLanguage('en-US')
    const agents = getBuiltinAgents()
    expect(Object.keys(agents).length).toBeGreaterThan(0)
    for (const def of Object.values(agents)) {
      expect(def.description).not.toMatch(CJK)
      expect(def.systemPrompt).not.toMatch(CJK)
    }
    expect(workerRules()).not.toMatch(CJK)
    expect(workerRules()).toContain('send_message')
  })

  it('切换回中文提示词后恢复中文（同一进程内不残留）', async () => {
    setPromptLanguage('en-US')
    await buildSystemPrompt('sys', 'x', [], 'E:/proj', true)
    setPromptLanguage('zh-CN')
    const { stable } = await buildSystemPrompt('sys', '继续', [], 'E:/proj', true)
    expect(stable).toContain('# 行为准则')
  })
})

describe('会话间消息头：中英双格式都能解析', () => {
  it('解析中文会话间消息头', () => {
    const zh = '[来自会话「总监A」的会话间消息]\n\n任务内容'
    expect(isInboundMessage(zh)).toBe(true)
    expect(inboundSenderTitle(zh)).toBe('总监A')
    expect(stripInboundHeader(zh)).toBe('任务内容')
  })

  it('解析英文会话间消息头', () => {
    const en = '[Inter-session message from session "Director A"]\n\nDo the task'
    expect(isInboundMessage(en)).toBe(true)
    expect(inboundSenderTitle(en)).toBe('Director A')
    expect(stripInboundHeader(en)).toBe('Do the task')
  })

  it('普通用户消息不会被当成会话间消息', () => {
    expect(isInboundMessage('普通消息')).toBe(false)
    expect(isInboundMessage('[Inter-session]')).toBe(false)
    expect(inboundSenderTitle('hello')).toBeUndefined()
  })
})
