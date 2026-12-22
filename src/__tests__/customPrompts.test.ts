import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// Monaco's browser modules reference `window` at import time.
vi.mock('@/editor/monacoSetup', () => ({ monaco: {} }))
vi.mock('@/editor/modelRegistry', () => ({
  getFileContent: (_p: string, fallback: string) => fallback,
}))

import { setLocale } from '@/i18n'
import {
  promptText,
  setCustomPrompts,
  setPromptLanguage,
  getPromptOverridesRevision,
  hasPromptOverride,
  getPromptDefault,
  renderPromptVars,
} from '@/services/prompts'
import { PROMPT_CATALOG, PROMPT_BY_ID, PROMPT_CATEGORIES } from '@/services/promptCatalog'
import { buildSystemPrompt, buildTodoNudge } from '@/stores/chatStore'
import { buildSummarizePrompt, buildSummaryBlock, isSummaryMessage, SUMMARY_MARKER } from '@/services/llm/compaction'
import { getBuiltinAgents } from '@/services/subagents/subagentDefinitions'
import { workerRules, buildWorkerSystemPrompt } from '@/services/office/workers'
import { SLASH_COMMANDS, buildSlashPrompt } from '@/services/commands/slashCommands'
import { useAICommandsStore } from '@/stores/aiCommandsStore'
import { targetModeInstruction } from '@/stores/targetModeInstruction'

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
  setCustomPrompts({})
  stubBridge()
})

afterEach(() => {
  setPromptLanguage('zh-CN')
  setLocale('zh-CN')
  setCustomPrompts({})
  vi.unstubAllGlobals()
})

describe('自定义提示词目录', () => {
  it('id 唯一、分类有效、默认中英文正文非空且可解析', () => {
    const ids = PROMPT_CATALOG.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    const categoryIds = new Set(PROMPT_CATEGORIES.map((c) => c.id))
    for (const entry of PROMPT_CATALOG) {
      expect(categoryIds.has(entry.category)).toBe(true)
      expect(entry.title.trim().length).toBeGreaterThan(0)
      expect(entry.zh.trim().length).toBeGreaterThan(0)
      expect(entry.en.trim().length).toBeGreaterThan(0)
      expect(PROMPT_BY_ID[entry.id]).toBe(entry)
      expect(getPromptDefault(entry.id, 'zh')).toBe(entry.zh)
      expect(getPromptDefault(entry.id, 'en')).toBe(entry.en)
    }
    // 工具定义/参数 schema 不进入可编辑目录（协议必需，保持固定）。
    expect(PROMPT_CATALOG.some((entry) => entry.id.startsWith('tool'))).toBe(false)
  })

  it('按提示词语言返回默认正文，并支持按语言覆盖、回退与重置', () => {
    expect(promptText('system.behavior')).toContain('# 行为准则')
    setPromptLanguage('en-US')
    expect(promptText('system.behavior')).toContain('# Behavior guidelines')
    setPromptLanguage('zh-CN')

    const before = getPromptOverridesRevision()
    setCustomPrompts({ 'system.behavior': { zh: '# 我的准则\n- 只做 A' } })
    expect(getPromptOverridesRevision()).toBeGreaterThan(before)
    expect(hasPromptOverride('system.behavior', 'zh')).toBe(true)
    expect(hasPromptOverride('system.behavior', 'en')).toBe(false)
    expect(promptText('system.behavior')).toBe('# 我的准则\n- 只做 A')

    // 英文没有覆盖 → 回退英文默认
    setPromptLanguage('en-US')
    expect(promptText('system.behavior')).toBe(PROMPT_BY_ID['system.behavior'].en)
    setCustomPrompts({
      'system.behavior': { zh: '# 我的准则\n- 只做 A', en: '# My rules\n- Only A' },
    })
    expect(promptText('system.behavior')).toBe('# My rules\n- Only A')
    setPromptLanguage('zh-CN')

    // 空白覆盖视为没有覆盖；重新设置相同内容不会让 revision 增长
    setCustomPrompts({ 'system.behavior': { zh: '   ' } })
    expect(promptText('system.behavior')).toBe(PROMPT_BY_ID['system.behavior'].zh)
    setCustomPrompts({ 'system.behavior': { zh: 'X' } })
    const rev = getPromptOverridesRevision()
    setCustomPrompts({ 'system.behavior': { zh: 'X' } })
    expect(getPromptOverridesRevision()).toBe(rev)
  })

  it('变量替换：已知 {{var}} 替换，未知占位符保留', () => {
    expect(renderPromptVars('a {{x}} {{ y }} {{z}}', { x: 1, y: 'Y' })).toBe('a 1 Y {{z}}')
    expect(promptText('runtime.todoNudge', { rounds: 4 })).toContain('4 轮')
    setPromptLanguage('en-US')
    expect(promptText('runtime.todoNudge', { rounds: 4 })).toContain('4 rounds')
  })

  it('可覆盖 mode.agent 的 {{shellEnvironment}} 变量', () => {
    const defaultAgentPrompt = promptText('mode.agent', { shellEnvironment: 'SHELL-NOTE-X' })
    expect(defaultAgentPrompt).toContain('SHELL-NOTE-X')
    expect(defaultAgentPrompt).not.toContain('{{shellEnvironment}}')
    setCustomPrompts({ 'mode.agent': { zh: 'AGENT {{shellEnvironment}} END' } })
    expect(promptText('mode.agent', { shellEnvironment: 'bash' })).toBe('AGENT bash END')
  })
})

describe('自定义提示词生效链路', () => {
  it('系统提示词中的行为准则使用覆盖文本', async () => {
    setCustomPrompts({ 'system.behavior': { zh: '# 自定义准则\n- 唯一标记 XYZ-123' } })
    const { stable } = await buildSystemPrompt('sys', 'hello', [], 'E:/proj', true)
    expect(stable).toContain('# 自定义准则\n- 唯一标记 XYZ-123')
    expect(stable).not.toContain('# 行为准则')
  })

  it('内置子智能体、员工规则与员工人设使用覆盖文本', async () => {
    setCustomPrompts({
      'subagent.codeReviewer': { zh: 'CUSTOM-REVIEWER' },
      'worker.rules': { zh: 'CUSTOM-WORKER-RULES' },
      'worker.personaFallback': { zh: 'PERSONA-{{role}}' },
    })
    expect(getBuiltinAgents()['code-reviewer'].systemPrompt).toBe('CUSTOM-REVIEWER')
    expect(workerRules()).toBe('CUSTOM-WORKER-RULES')
    expect(await buildWorkerSystemPrompt('tm-developer', '')).toBe('PERSONA-tm-developer\n\nCUSTOM-WORKER-RULES')
  })

  it('上下文压缩提示词与摘要块可覆盖，摘要识别标记仍有效', () => {
    setCustomPrompts({
      'compaction.summarizeSystem': { zh: 'CUSTOM-SUMMARIZER' },
      'compaction.existingSummary': { zh: 'ANCHOR[{{anchor}}]' },
      'compaction.summarizeUser': { zh: 'USER[{{anchorBlock}}|{{history}}]' },
      'compaction.summaryBlock': { zh: '{{marker}} CUSTOM-SUMMARY\n\n{{summary}}' },
    })
    const { system, user } = buildSummarizePrompt('old', 'hist')
    expect(system).toBe('CUSTOM-SUMMARIZER')
    expect(user).toBe('USER[ANCHOR[old]|hist]')
    const block = buildSummaryBlock('body')
    expect(block).toBe(`${SUMMARY_MARKER} CUSTOM-SUMMARY\n\nbody`)
    expect(isSummaryMessage({ role: 'system', content: block })).toBe(true)
  })

  it('目标模式指令与规范可覆盖（{{spec}} 替换）', () => {
    setCustomPrompts({
      'system.targetMode': { zh: 'TM {{spec}}' },
      'system.targetModeSpec': { zh: 'CUSTOM-SPEC' },
    })
    expect(targetModeInstruction()).toBe('\n\nTM CUSTOM-SPEC')
  })

  it('斜杠命令与 AI 快捷指令模板可覆盖，占位符由调用方填充', () => {
    setCustomPrompts({
      'slash.explain': { zh: 'SLASH-{{language}}:\n{{selection}}' },
      'aiCommand.explain': { zh: 'AI-CMD {language}: {selection}' },
    })
    const explain = SLASH_COMMANDS.find((c) => c.id === 'explain')!
    expect(buildSlashPrompt(explain, { selection: 'const a = 1', file: 'a.ts', language: 'ts' }))
      .toBe('SLASH-ts:\nconst a = 1')
    expect(useAICommandsStore.getState().executeCommand('default-explain', {
      selection: 'const a = 1',
      language: 'ts',
      file: 'a.ts',
    })).toBe('AI-CMD ts: const a = 1')
  })

  it('运行时提醒使用覆盖文本并保留变量', () => {
    setCustomPrompts({ 'runtime.todoNudge': { zh: 'NUDGE-{{rounds}}' } })
    expect(buildTodoNudge(3)).toBe('NUDGE-3')
  })
})
