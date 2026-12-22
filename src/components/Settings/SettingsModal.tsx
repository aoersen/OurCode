import { useState, useEffect } from 'react'

import { useUIStore } from '@/stores/uiStore'
import { useConfigStore } from '@/stores/configStore'
import { useEditorStore } from '@/stores/editorStore'
import { useChatStore } from '@/stores/chatStore'
import { useShortcutStore, ShortcutPreset } from '@/stores/shortcutStore'
import { useUpdateStore } from '@/stores/updateStore'
import { UserPreferences } from '@/types'
import { resolveWebToolsConfig } from '@/services/web/config'
import { askText } from '@/components/Common/PromptDialog'
import { askConfirm } from '@/components/Common/confirmDialogRequest'
import { resolveLocale, getSystemLocale, type LanguagePreference } from '@/i18n'
import ApiConfigTab from './ApiConfigTab'
import CustomPromptsSettings from './CustomPromptsSettings'
import ClawChannelTab from './ClawChannelTab'
import AgentTasksPanel from '../Sidebar/AgentTasksPanel'
import UsagePanel from '../Sidebar/UsagePanel'
import SkillPanel from '../Skills/SkillPanel'
import McpPanel from '../Mcp/McpPanel'
import PluginSection from '../Plugin/PluginSection'
import NoLimitsSettingsSection from './NoLimitsSettingsSection'
import ComputerUseSection from './ComputerUseSection'
import BrowserSection from './BrowserSection'
import ClientSimulationSection from './ClientSimulationSection'
import SettingsLayout, { type SettingsNavGroup, type SettingsTabKey } from './SettingsLayout'
import {
  T_META,
  SettingsBadge,
  SettingsButton,
  SettingsInput,
  SettingsQueryContext,
  SettingsSection,
  SettingsSegmented,
  SettingsSelect,
  SettingsSwitch,
  SettingsTextarea,
  SettingRow,
  KeyCap,
} from './settings-ui'

// Accent color presets
const THEME_COLOR_PRESETS = ['#2563eb', '#7c5cbf', '#059669', '#e11d48', '#f59e0b', '#0891b2']

/** 白名单文本框 → 条目数组：按行拆分、去空行与注释、大小写去重。 */
function parseHostList(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const entry = line.trim()
    if (!entry || entry.startsWith('#')) continue
    const key = entry.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}

/** Icon size used in the navigation rail. */
const ICON = { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const }

const NAV_GROUPS: SettingsNavGroup[] = [
  {
    title: '连接',
    items: [
      {
        key: 'api',
        label: 'API 配置',
        hint: '接入点、密钥、默认模型与连接测试',
        icon: <svg {...ICON}><path d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" /></svg>,
      },
    ],
  },
  {
    title: '工作区',
    items: [
      {
        key: 'prompts',
        label: '自定义提示词',
        hint: '编辑内置提示词（工具定义与参数说明除外）',
        icon: <svg {...ICON}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /><path d="M8 13h8M8 17h8M8 9h2" /></svg>,
      },
      {
        key: 'nolimits',
        label: '无限制模式',
        hint: '提示词覆盖、免审批与危险命令豁免（默认关闭）',
        icon: <svg {...ICON}><rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 9.9-1" /></svg>,
      },
      {
        key: 'appearance',
        label: '外观偏好',
        hint: '主题、强调色、界面语言、提示词语言与字号',
        icon: <svg {...ICON}><rect x="2" y="3" width="20" height="14" rx="2" /><line x1="8" y1="21" x2="16" y2="21" /><line x1="12" y1="17" x2="12" y2="21" /></svg>,
      },
      {
        key: 'editor',
        label: '编辑器',
        hint: '编辑器行为、AI 助手、语言服务与数据重置',
        icon: <svg {...ICON}><polyline points="16 18 22 12 16 6" /><polyline points="8 6 2 12 8 18" /></svg>,
      },
      {
        key: 'shortcuts',
        label: '快捷键',
        hint: '按分类查看与调整键位绑定',
        icon: <svg {...ICON}><rect x="2" y="4" width="20" height="16" rx="2" /><path d="M6 8h.001M10 8h.001M14 8h.001M18 8h.001M8 12h.001M6 16h.001M10 16h.001M14 16h.001" /></svg>,
      },
    ],
  },
  {
    title: '扩展与系统',
    items: [
      {
        key: 'features',
        label: '功能',
        hint: '软件更新、渠道接入、插件与项目设置',
        icon: <svg {...ICON}><path d="M12 2l2.4 7.2H22l-6 4.6 2.3 7.2-6.3-4.5-6.3 4.5L8 13.8 2 9.2h7.6z" /></svg>,
      },
    ],
  },
  // 原左侧活动栏的工具面板里，Agent 任务 / 使用统计 / 技能 / MCP / 渠道接入
  // 仍留在设置；代码管理 / 文件变更跟随项目，在进入项目后的侧栏手风琴里
  // （见 Sidebar/ProjectSections.tsx）。fullBleed：这些面板自带滚动与内边距，
  // 是整高工作区而不是设置表单，不能再套一层 padding + scroll。
  {
    title: '工具',
    items: [
      {
        key: 'agent',
        label: 'Agent 任务',
        hint: '正在运行的任务与历史执行记录',
        fullBleed: true,
        icon: <svg {...ICON}><rect x="4" y="8" width="16" height="12" rx="2" /><path d="M12 8V4" /><circle cx="12" cy="3" r="1.2" /><path d="M9 13h.01M15 13h.01M9 17h6" /></svg>,
      },
      {
        key: 'usage',
        label: '使用统计',
        hint: 'Token 用量、请求趋势与技能排行',
        fullBleed: true,
        icon: <svg {...ICON}><line x1="4" y1="20" x2="4" y2="14" /><line x1="10" y1="20" x2="10" y2="6" /><line x1="16" y1="20" x2="16" y2="11" /><line x1="22" y1="20" x2="22" y2="3" /><path d="M2 20h22" /></svg>,
      },
      {
        key: 'skills',
        label: '技能',
        hint: '启用/停用技能，进入技能管理',
        fullBleed: true,
        icon: <svg {...ICON}><path d="M13 2 3 14h7v8l10-12h-7z" /></svg>,
      },
      {
        key: 'mcp',
        label: 'MCP 服务器',
        hint: '连接状态、配置、工具、资源与提示词',
        fullBleed: true,
        icon: <svg {...ICON}><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" /></svg>,
      },
      {
        key: 'claw',
        label: '渠道接入',
        hint: '微信 / 企业微信 / QQ / 飞书 / Telegram 的统一入口',
        fullBleed: true,
        icon: <svg {...ICON}><circle cx="12" cy="12" r="3" /><path d="M12 9V4" /><path d="M9.6 10.2 5.8 7.4" /><path d="M14.4 10.2 18.2 7.4" /><path d="M9.6 13.8 5.8 16.6" /><path d="M14.4 13.8 18.2 16.6" /><circle cx="12" cy="3.2" r="1.4" /><circle cx="4.9" cy="6.9" r="1.4" /><circle cx="19.1" cy="6.9" r="1.4" /><circle cx="4.9" cy="17.1" r="1.4" /><circle cx="19.1" cy="17.1" r="1.4" /></svg>,
      },
      {
        key: 'simulation',
        label: '模拟',
        hint: '把模型请求伪装成中转站白名单里的编程客户端',
        icon: <svg {...ICON}><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20c0-3.6 3-6.2 6.5-6.2 1.2 0 2.4.3 3.3.9" /><path d="m15.5 18 2 2 4-4" /></svg>,
      },
    ],
  },
]

export default function SettingsModal() {
  const { preferences, savePreferences } = useEditorStore()
  // 编辑器页的「压缩使用模型」下拉需要当前配置组的模型列表。
  const models = useConfigStore((s) => s.models)
  // UI language for the labels of the language rows themselves. Derived from
  // the preference (not getLocale()) so the labels flip in the same render the
  // preference changes, without waiting for App's locale effect.
  const uiEnglish = resolveLocale(
    (preferences.language ?? 'system') as LanguagePreference,
    getSystemLocale(),
  ) === 'en-US'
  const { isSettingsOpen, closeSettings, setTheme, setThemeColor } = useUIStore()
  const themeColor = useUIStore((s) => s.themeColor)
  const shortcutStore = useShortcutStore()
  // The "current project" follows the ACTIVE SESSION — opening a folder only
  // browses it, so project settings (当前项目 label, MCP servers) use the
  // active conversation's bound project.
  const currentProjectPath = useChatStore((s) => s.sessions.find((x) => x.id === s.activeSessionId)?.projectPath ?? null)

  const [activeTab, setActiveTab] = useState<SettingsTabKey>('api')
  // Search narrows the visible rows of every tab (label + hint matching).
  const [query, setQuery] = useState('')
  // 打开目标：Claw 面板点「去设置」时要直接落到「功能」tab 的对应渠道上，
  // 而不是把用户丢在默认 tab 自己找。
  const settingsTarget = useUIStore((s) => s.settingsTarget)
  useEffect(() => {
    if (settingsTarget) setActiveTab(settingsTarget.tab)
  }, [settingsTarget])
  // 分区深链（顶部「扩展 → 插件」）只在打开后定位一次：滚完就清掉本地目标，
  // 否则用户切走再切回同一个 tab 时会被反复拽回该分区。
  const [pendingScrollId, setPendingScrollId] = useState<string | null>(null)
  useEffect(() => {
    const sectionId = isSettingsOpen ? settingsTarget?.sectionId ?? null : null
    if (!sectionId) return
    setPendingScrollId(sectionId)
    const timer = setTimeout(() => setPendingScrollId(null), 1000)
    return () => clearTimeout(timer)
  }, [isSettingsOpen, settingsTarget])
  const [webTest, setWebTest] = useState<{ state: 'idle' | 'running' | 'ok' | 'error'; message: string }>({
    state: 'idle',
    message: '',
  })
  // Text fields are drafts saved on blur: saving on every keystroke races the
  // async preference write and can drop a neighbouring field's edit.
  const [webDraft, setWebDraft] = useState({ apiKey: '', baseUrl: '', searxngUrl: '', allowedHosts: '' })

  useEffect(() => {
    if (!isSettingsOpen) return
    setWebDraft({
      apiKey: preferences.webSearchDeepseekApiKey || '',
      baseUrl: preferences.webSearchDeepseekBaseUrl || '',
      searxngUrl: preferences.webSearchSearxngUrl || '',
      allowedHosts: (preferences.webFetchAllowedHosts || []).join('\n'),
    })
    setWebTest({ state: 'idle', message: '' })
    // Refresh the drafts when the modal opens; preference changes are made by
    // these same fields, so re-syncing on every preference write would fight
    // the user's cursor position.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSettingsOpen])

  const [lspServersText, setLspServersText] = useState(
    Object.entries(preferences.lspServers ?? {})
      .map(([lang, cmd]) => `${lang}: ${cmd}`)
      .join('\n'),
  )
  const lspServerCount = Object.keys(preferences.lspServers ?? {}).length

  // 软件更新：检查按钮状态 + 自定义更新源草稿
  const appVersion = useUpdateStore((s) => s.appVersion)
  const updateUiState = useUpdateStore((s) => s.uiState)
  const checkForUpdate = useUpdateStore((s) => s.check)
  const [updateFeedUrl, setUpdateFeedUrl] = useState('')

  useEffect(() => {
    if (isSettingsOpen) {
      useShortcutStore.getState().loadShortcuts()
      // 带定位目标时（渠道面板的「去设置」）落到目标 tab，否则回到默认的 API 配置
      setActiveTab(settingsTarget?.tab ?? 'api')
      setQuery('')
      setUpdateFeedUrl(useEditorStore.getState().preferences.updateFeedUrl ?? '')
    }
  }, [isSettingsOpen, settingsTarget])

  const handleSaveFeedUrl = async () => {
    const url = updateFeedUrl.trim()
    await savePreferences({ updateFeedUrl: url })
    await window.electronAPI.setUpdateFeedUrl(url)
  }

  const testWebSearch = async () => {
    setWebTest({ state: 'running', message: '正在测试…' })
    try {
      // Flush the text drafts first: reading preferences before the async write
      // lands would test the previous key/URL.
      await savePreferences({
        webSearchDeepseekApiKey: webDraft.apiKey,
        webSearchDeepseekBaseUrl: webDraft.baseUrl,
        webSearchSearxngUrl: webDraft.searxngUrl,
      })
      const cfg = resolveWebToolsConfig()
      const res = await window.electronAPI.webSearch({
        query: 'DeepSeek Search API',
        count: 3,
        provider: cfg.searchProvider,
        deepseek: cfg.deepseek,
        searxng: cfg.searxng,
      })
      if (res.ok && res.results.length > 0) {
        const via = res.merged && res.providers?.length
          ? `multi (${res.providers.join(' + ')})`
          : res.provider
        setWebTest({ state: 'ok', message: `${via} · ${res.results.length} 条结果` })
      } else {
        setWebTest({ state: 'error', message: (res.error || '没有结果').slice(0, 300) })
      }
    } catch (error: any) {
      setWebTest({ state: 'error', message: (error?.message || '测试失败').slice(0, 300) })
    }
  }

  if (!isSettingsOpen) return null


  const appearanceTab = (
    <>
      <SettingsSection title="主题" description="界面主题与强调色即时生效。">
        <SettingRow
          label="界面主题"
          desc="选择深色、浅色或跟随系统"
          right={
            <SettingsSegmented
              label="界面主题"
              value={preferences.theme}
              onChange={(next) => { savePreferences({ theme: next as typeof preferences.theme }); setTheme(next as typeof preferences.theme) }}
              options={[
                { value: 'dark', label: '深色' },
                { value: 'light', label: '浅色' },
                { value: 'system', label: '跟随系统' },
              ]}
            />
          }
        />
        <SettingRow
          label="强调色"
          desc="用于按钮、选中态和焦点环"
          right={
            <div className="flex items-center gap-1.5">
              {THEME_COLOR_PRESETS.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={`使用强调色 ${c}`}
                  onClick={() => setThemeColor(c)}
                  className={`h-5 w-5 rounded-full border-2 transition-transform hover:scale-110 ${
                    themeColor.toLowerCase() === c ? 'border-white shadow-[0_0_0_2px_var(--accent)]' : 'border-transparent'
                  }`}
                  style={{ background: c }}
                />
              ))}
              <label className="ml-1 flex items-center gap-1.5">
                <span className="sr-only">自定义强调色</span>
                <input
                  type="color"
                  aria-label="自定义强调色"
                  value={themeColor}
                  onChange={(e) => setThemeColor(e.target.value)}
                  className="h-6 w-6 cursor-pointer rounded-full border-2 border-nova-border bg-transparent p-0"
                />
              </label>
            </div>
          }
        />
      </SettingsSection>

      <SettingsSection
        title={uiEnglish ? 'Language' : '语言'}
        description={uiEnglish
          ? 'The interface language and the AI prompt language are independent settings — one does not follow the other.'
          : '界面语言与 AI 提示词语言是两个独立设置，互不影响。'}
      >
        <SettingRow
          label={uiEnglish ? 'Interface language' : '界面语言'}
          desc={uiEnglish
            ? 'Switch the Chinese or English interface (fully effective after restart). Does not affect the AI prompt language.'
            : '切换中文或英文界面，重启后完全生效；不影响下面的提示词语言。'}
          right={
            <SettingsSegmented
              label={uiEnglish ? 'Interface language' : '界面语言'}
              value={preferences.language}
              onChange={(next) => savePreferences({ language: next as typeof preferences.language })}
              options={[
                { value: 'zh-CN', label: '简体中文' },
                { value: 'en-US', label: 'English' },
                { value: 'system', label: uiEnglish ? 'Follow system' : '跟随系统' },
              ]}
            />
          }
        />
        <SettingRow
          label={uiEnglish ? 'Prompt language' : '提示词语言'}
          desc={uiEnglish
            ? 'Language of the built-in AI prompts (system prompt, mode instructions, summaries, subagents, tool descriptions). Independent of the interface language; replies always follow the language you write in.'
            : 'AI 内置提示词（系统提示词、模式指令、摘要、子智能体、工具描述等）使用的语言，与界面语言无关；回复语言始终跟随你的提问语言。'}
          right={
            <SettingsSegmented
              label={uiEnglish ? 'Prompt language' : '提示词语言'}
              value={preferences.promptLanguage ?? 'zh-CN'}
              onChange={(next) => savePreferences({ promptLanguage: next as UserPreferences['promptLanguage'] })}
              options={[
                { value: 'zh-CN', label: '中文' },
                { value: 'en-US', label: 'English' },
              ]}
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="字体" description="只影响代码编辑器，不影响界面字号。">
        <SettingRow
          label="编辑器字号"
          desc="代码编辑器的字体大小"
          right={
            <div className="flex items-center gap-2">
              <input
                type="range"
                min={10}
                max={24}
                aria-label="编辑器字号"
                value={preferences.fontSize}
                onChange={(e) => savePreferences({ fontSize: Number(e.target.value) })}
                className="w-[132px] accent-nova-accent"
              />
              <span className="w-9 text-right text-[12px] leading-[18px] font-mono text-nova-text-muted">{preferences.fontSize}px</span>
            </div>
          }
        />
        <SettingRow
          label="制表符大小"
          desc="Tab 键对应的空格数"
          right={
            <SettingsSegmented
              label="制表符大小"
              value={String(preferences.tabSize)}
              onChange={(next) => savePreferences({ tabSize: Number(next) })}
              options={[
                { value: '2', label: '2' },
                { value: '4', label: '4' },
                { value: '8', label: '8' },
              ]}
            />
          }
        />
      </SettingsSection>
    </>
  )

  const editorTab = (
    <>
      <SettingsSection title="编辑器行为" description="日常编码时最常用的两项开关。">
        <SettingRow
          label="显示缩略图"
          desc="在编辑器右侧显示代码缩略导航图"
          right={<SettingsSwitch label="显示缩略图" checked={preferences.showMinimap} onChange={(v) => savePreferences({ showMinimap: v })} />}
        />
        <SettingRow
          label="对话历史编辑"
          desc="开启后支持编辑消息、拖动排序和批量删除"
          right={<SettingsSwitch label="对话历史编辑" checked={preferences.chatHistoryEditMode} onChange={(v) => savePreferences({ chatHistoryEditMode: v })} />}
        />
      </SettingsSection>

      <SettingsSection title="AI 助手" description="记忆、缓存、重试与上下文压缩策略。">
        <SettingRow
          label="允许 AI 自动记忆"
          desc="开启后 AI 可在对话中自动把重要信息保存到长期记忆"
          right={<SettingsSwitch label="允许 AI 自动记忆" checked={preferences.aiAutoMemory} onChange={(v) => savePreferences({ aiAutoMemory: v })} />}
        />
        <SettingRow
          label="提问自动继续"
          desc="Agent 提问默认 5 分钟倒计时，超时未回答时自动选择方向继续；悬停或任意操作会永久停止计时。关闭后提问一直等待（权限审批与计划审批始终等待，不受影响）"
          right={<SettingsSwitch label="提问自动继续" checked={preferences.questionAutoContinue !== false} onChange={(v) => savePreferences({ questionAutoContinue: v })} />}
        />
        <SettingRow
          label="LLM 响应缓存"
          desc="相同请求直接复用上次结果，不再调用 API"
          right={<SettingsSwitch label="LLM 响应缓存" checked={preferences.llmResponseCache} onChange={(v) => savePreferences({ llmResponseCache: v })} />}
        />
        <SettingRow
          label="Anthropic 提示词缓存"
          desc="重复的历史内容按缓存价计费（约 1/10）"
          right={<SettingsSwitch label="Anthropic 提示词缓存" checked={preferences.anthropicPromptCache} onChange={(v) => savePreferences({ anthropicPromptCache: v })} />}
        />
        <SettingRow
          label="Anthropic 缓存延长到 1 小时"
          desc="需模型支持，不支持时请求会失败"
          right={<SettingsSwitch label="Anthropic 缓存延长到 1 小时" checked={!!preferences.anthropicPromptCache1h} onChange={(v) => savePreferences({ anthropicPromptCache1h: v })} />}
        />
        <SettingRow
          label="接收会话间消息"
          desc="其他会话发来的消息如何处理"
          right={
            <SettingsSelect
              label="接收会话间消息"
              value={preferences.crossSessionInbound ?? 'accept'}
              onChange={(e) => savePreferences({ crossSessionInbound: e.target.value as 'accept' | 'hold' | 'refuse' })}
            >
              <option value="accept">接受并自动处理</option>
              <option value="hold">暂存（仅投递）</option>
              <option value="refuse">拒绝接收</option>
            </SettingsSelect>
          }
        />
        <SettingRow
          label="Agent 工具调用轮数上限"
          desc="Agent 循环中连续调用工具的轮数上限，防止一次运行过久"
          right={
            <SettingsSelect
              label="Agent 工具调用轮数上限"
              value={String(preferences.agentMaxIterations ?? 0)}
              onChange={(e) => savePreferences({ agentMaxIterations: Number(e.target.value) })}
            >
              <option value="0">无限（默认）</option>
              <option value="50">50 轮</option>
              <option value="100">100 轮</option>
              <option value="200">200 轮</option>
              <option value="500">500 轮</option>
            </SettingsSelect>
          }
        />
        <SettingRow
          label="LLM 请求自动重试"
          desc="自动重试瞬时性失败（超时 / 网络 / 限流）"
          right={<SettingsSwitch label="LLM 请求自动重试" checked={preferences.llmRetryEnabled !== false} onChange={(v) => savePreferences({ llmRetryEnabled: v })} />}
        />
        <SettingRow
          label="重试次数上限"
          desc="每次请求失败后最多自动重试的次数"
          right={
            <SettingsSelect
              label="重试次数上限"
              value={String(preferences.llmRetryMaxRetries ?? 2)}
              onChange={(e) => savePreferences({ llmRetryMaxRetries: Number(e.target.value) })}
            >
              <option value="0">0 次（关闭重试）</option>
              <option value="1">1 次</option>
              <option value="2">2 次（默认）</option>
              <option value="3">3 次</option>
            </SettingsSelect>
          }
        />
        <SettingRow
          label="模型请求日志"
          desc="把每次模型请求（脱敏）记录到本地日志文件；内容是明文，排查完建议关闭"
          right={
            <div className="flex items-center gap-2">
              <SettingsSwitch label="模型请求日志" checked={preferences.wireLogEnabled !== false} onChange={(v) => savePreferences({ wireLogEnabled: v })} />
              <SettingsButton onClick={() => { void window.electronAPI.wireLogOpenDir().catch(() => {}) }}>打开日志目录</SettingsButton>
            </div>
          }
        />
        <SettingRow
          label="工具输出截断上限"
          desc="工具结果超过该字符数时截断，保留首尾"
          right={
            <SettingsSelect
              label="工具输出截断上限"
              value={String(preferences.toolOutputMaxChars ?? 150000)}
              onChange={(e) => savePreferences({ toolOutputMaxChars: Number(e.target.value) })}
            >
              <option value="50000">50K 字符</option>
              <option value="100000">100K 字符</option>
              <option value="150000">150K 字符（默认）</option>
              <option value="200000">200K 字符</option>
              <option value="500000">500K 字符</option>
            </SettingsSelect>
          }
        />
        <SettingRow
          label="上下文压缩"
          desc="上下文接近窗口上限时，把较早的历史压缩为摘要（原始消息不删除）"
          right={<SettingsSwitch label="上下文压缩" checked={preferences.contextCompaction !== false} onChange={(v) => savePreferences({ contextCompaction: v })} />}
        />
        <SettingRow
          label="压缩触发阈值"
          desc="估算上下文占模型窗口的比例，超过即压缩"
          right={
            <SettingsSelect
              label="压缩触发阈值"
              value={String(preferences.contextCompactionRatio ?? 0.8)}
              onChange={(e) => savePreferences({ contextCompactionRatio: Number(e.target.value) })}
            >
              <option value="0.7">70%</option>
              <option value="0.8">80%（默认）</option>
              <option value="0.9">90%</option>
            </SettingsSelect>
          }
        />
        <SettingRow
          label="压缩使用模型"
          desc="生成压缩摘要的模型，可指定更便宜的模型省 token"
          right={
            <SettingsSelect
              label="压缩使用模型"
              value={preferences.contextCompactionModel ?? ''}
              onChange={(e) => savePreferences({ contextCompactionModel: e.target.value || undefined })}
            >
              <option value="">跟随会话模型（默认）</option>
              {models.map((m) => <option key={m.id} value={m.id}>{m.name || m.id}</option>)}
            </SettingsSelect>
          }
        />
      </SettingsSection>

      <SettingsSection
        title="联网工具"
        description="web_search / read_url 的检索与抓取后端。DeepSeek Search/Fetch 按成功请求计费（约 5 元/1000 次）；DuckDuckGo 兜底无需 Key。"
      >
        <SettingRow
          label="搜索后端"
          desc="自动：无 Key 时并行聚合 Bing + Brave + DuckDuckGo；有 DeepSeek Key 时优先 DeepSeek"
          right={
            <SettingsSelect
              label="搜索后端"
              value={preferences.webSearchProvider || 'auto'}
              onChange={(e) => savePreferences({
                webSearchProvider: e.target.value as NonNullable<UserPreferences['webSearchProvider']>,
              })}
            >
              <option value="auto">自动（推荐）</option>
              <option value="multi">多源聚合</option>
              <option value="deepseek">DeepSeek</option>
              <option value="searxng">SearXNG</option>
              <option value="bing">Bing（无 Key）</option>
              <option value="brave">Brave（无 Key）</option>
              <option value="duckduckgo">DuckDuckGo</option>
            </SettingsSelect>
          }
        />
        <SettingRow
          label="DeepSeek API Key"
          desc="留空则复用官方 DeepSeek 配置组的 Key；仅保存在本机"
          right={
            <SettingsInput
              label="DeepSeek API Key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              className="w-[260px]"
              placeholder="sk-…"
              value={webDraft.apiKey}
              onChange={(e) => setWebDraft((draft) => ({ ...draft, apiKey: e.target.value }))}
              onBlur={() => savePreferences({ webSearchDeepseekApiKey: webDraft.apiKey })}
            />
          }
        />
        <SettingRow
          label="DeepSeek Base URL"
          desc="默认 https://api.deepseek.com；使用代理时填写代理地址（可带 /v1）"
          right={
            <SettingsInput
              label="DeepSeek Base URL"
              className="w-[260px]"
              spellCheck={false}
              placeholder="https://api.deepseek.com"
              value={webDraft.baseUrl}
              onChange={(e) => setWebDraft((draft) => ({ ...draft, baseUrl: e.target.value }))}
              onBlur={() => savePreferences({ webSearchDeepseekBaseUrl: webDraft.baseUrl })}
            />
          }
        />
        <SettingRow
          label="SearXNG 地址"
          desc="自建实例地址；需在 settings.yml 的 search.formats 中开启 json"
          right={
            <SettingsInput
              label="SearXNG 地址"
              className="w-[260px]"
              spellCheck={false}
              placeholder="http://127.0.0.1:8080"
              value={webDraft.searxngUrl}
              onChange={(e) => setWebDraft((draft) => ({ ...draft, searxngUrl: e.target.value }))}
              onBlur={() => savePreferences({ webSearchSearxngUrl: webDraft.searxngUrl })}
            />
          }
        />
        <SettingRow
          label="网页抓取后端"
          desc="自动：本地正文抽取优先，失败或正文过短时回退 DeepSeek Fetch"
          right={
            <SettingsSelect
              label="网页抓取后端"
              value={preferences.webFetchProvider || 'auto'}
              onChange={(e) => savePreferences({
                webFetchProvider: e.target.value as NonNullable<UserPreferences['webFetchProvider']>,
              })}
            >
              <option value="auto">自动（推荐）</option>
              <option value="local">仅本地抽取</option>
              <option value="deepseek">仅 DeepSeek Fetch</option>
            </SettingsSelect>
          }
        />
        <SettingRow
          label="内网地址拦截"
          desc="默认关闭：read_url 可访问任意地址（含 127.0.0.1 / 内网 / 云元数据，存在 SSRF 风险）。开启后只拦截白名单之外的私有/本地地址"
          right={
            <SettingsSwitch
              label="内网地址拦截"
              checked={preferences.webFetchBlockEnabled === true}
              // 开启拦截时清掉历史「允许访问内网地址」，否则那个旧开关会继续
              // 让全部地址放行，界面显示与真实行为不一致。
              onChange={(v) => savePreferences({ webFetchBlockEnabled: v, ...(v ? { webFetchAllowPrivate: false } : {}) })}
            />
          }
        />
        <SettingRow
          label="内网白名单"
          desc="每行一条：example.com（精确）、*.example.com（含子域）、.example.com（仅子域）、10.66.1.72、198.18.0.0/15。命中后不受拦截与 DNS 校验限制（本机代理 fake-IP 可加 198.18.0.0/15）"
          stacked
          right={
            <SettingsTextarea
              label="内网白名单"
              className="min-h-[92px]"
              spellCheck={false}
              placeholder={'*.internal.corp\n10.66.1.72\n198.18.0.0/15'}
              value={webDraft.allowedHosts}
              onChange={(e) => setWebDraft((draft) => ({ ...draft, allowedHosts: e.target.value }))}
              onBlur={() => savePreferences({ webFetchAllowedHosts: parseHostList(webDraft.allowedHosts) })}
            />
          }
        />
        <SettingRow
          label="连接测试"
          desc="用当前配置搜索一次，验证 Key 或地址是否可用"
          right={
            <SettingsButton onClick={() => void testWebSearch()} disabled={webTest.state === 'running'}>
              {webTest.state === 'running' ? '测试中…' : '测试搜索'}
            </SettingsButton>
          }
        />
        {webTest.state !== 'idle' ? (
          <p className={`${T_META} py-2 ${webTest.state === 'ok' ? 'text-success' : webTest.state === 'error' ? 'text-error' : ''}`}>
            {webTest.message}
          </p>
        ) : null}
      </SettingsSection>

      <SettingsSection title="文件浏览器" description="文件树的可见范围。">
        <SettingRow
          label="显示隐藏文件"
          desc="在文件树中显示 . 开头的隐藏文件和文件夹"
          right={<SettingsSwitch label="显示隐藏文件" checked={preferences.showHiddenFiles} onChange={(v) => savePreferences({ showHiddenFiles: v })} />}
        />
      </SettingsSection>

      <SettingsSection
        title="语言服务"
        description={`为不同语言配置启动命令，每行一条，格式「语言ID: 命令」${lspServerCount > 0 ? ` · 已配置 ${lspServerCount} 个` : ''}`}
      >
        <SettingRow
          label="LSP 服务器"
          desc="失焦即保存；留空则关闭该语言的语言服务"
          stacked
          right={
            <SettingsTextarea
              label="LSP 服务器"
              value={lspServersText}
              onChange={(e) => setLspServersText(e.target.value)}
              onBlur={() => {
                const map: Record<string, string> = {}
                for (const line of lspServersText.split('\n')) {
                  const idx = line.indexOf(':')
                  if (idx > 0 && line.slice(idx + 1).trim()) map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
                }
                savePreferences({ lspServers: map })
              }}
              placeholder={'python: pylsp\ngo: gopls -mode stdio\nrust: rust-analyzer'}
              className="h-24"
              spellCheck={false}
            />
          }
        />
      </SettingsSection>

      <SettingsSection title="危险操作" tone="danger" description="重置所有设置、配置和聊天记录，此操作不可撤销。">
        <div className="flex items-center justify-between gap-4 py-2">
          <p className={T_META}>包括 API 配置、聊天记录和偏好设置，都会被清空。</p>
          <SettingsButton
            variant="danger"
            onClick={async () => {
              if (!(await askConfirm({ message: '确定要重置所有设置吗？此操作不可撤销！', variant: 'danger' }))) return
              if (!(await askConfirm({ message: '再次确认：所有数据将被清空，包括 API 配置、聊天记录和偏好设置。', variant: 'danger' }))) return
              window.electronAPI.resetAll().then(() => {
                useConfigStore.getState().resetStore()
                useChatStore.getState().resetStore()
                localStorage.clear()
                window.location.reload()
              })
            }}
          >
            重置所有设置
          </SettingsButton>
        </div>
      </SettingsSection>
    </>
  )

  const shortcutLabels: Record<string, string> = {
    file: '文件操作',
    edit: '编辑',
    view: '视图',
    chat: 'AI 助手',
    ai: 'AI 内联',
  }

  const shortcutsTab = (
    <>
      <SettingsSection
        title="键位方案"
        description="切换预设会覆盖当前自定义键位，可随时重置回 VS Code 方案。"
        actions={
          <>
            <SettingsSelect
              label="键位方案"
              value={shortcutStore.preset}
              onChange={(e) => shortcutStore.setPreset(e.target.value as ShortcutPreset)}
              className="min-w-[160px]"
            >
              <option value="vscode">VS Code 预设</option>
              <option value="jetbrains">JetBrains 预设</option>
              <option value="custom">自定义</option>
            </SettingsSelect>
            {shortcutStore.preset === 'custom' && (
              <SettingsButton onClick={() => shortcutStore.resetToPreset('vscode')}>重置</SettingsButton>
            )}
          </>
        }
      >
        <SettingRow
          label="自定义键位"
          desc={
            shortcutStore.preset === 'custom'
              ? '点击右侧键位可重新录入'
              : '切换到「自定义」后即可点击键位录入新的组合'
          }
          right={<SettingsBadge tone={shortcutStore.preset === 'custom' ? 'accent' : 'neutral'}>{shortcutStore.shortcuts.length} 个快捷键</SettingsBadge>}
        />
      </SettingsSection>

      {(['file', 'edit', 'view', 'chat', 'ai'] as const).map((category) => {
        const items = shortcutStore.shortcuts.filter((s) => s.category === category)
        if (items.length === 0) return null
        return (
          <SettingsSection key={category} title={shortcutLabels[category]} description={`${items.length} 个操作`}>
            {items.map((s) => (
              <SettingRow
                key={s.id}
                label={s.description}
                right={
                  <KeyCap
                    editable={shortcutStore.preset === 'custom'}
                    onClick={async () => {
                      if (shortcutStore.preset !== 'custom') return
                      const k = await askText({ title: '输入新快捷键', defaultValue: s.keys })
                      if (k) shortcutStore.updateShortcut(s.id, k)
                    }}
                  >
                    {s.keys}
                  </KeyCap>
                }
              />
            ))}
          </SettingsSection>
        )
      })}
    </>
  )

  /** In-page index for the (long) features tab. */
  const FEATURE_SECTIONS = [
    { id: 'settings-feature-update', label: '软件更新' },
    { id: 'settings-feature-entry', label: '功能入口' },
    { id: 'settings-feature-browser', label: '内置浏览器' },
    { id: 'settings-feature-computer', label: '电脑操控' },
    { id: 'settings-feature-plugins', label: '插件' },
    { id: 'settings-feature-project', label: '项目设置' },
    { id: 'settings-feature-mcp', label: 'MCP 服务器' },
  ]

  const jumpToSection = (id: string) => {
    const el = document.getElementById(id)
    if (!el) return
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    el.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' })
  }

  const featuresTab = (
    <>
      <nav aria-label="功能分区" className="flex flex-wrap items-center gap-1.5">
        {FEATURE_SECTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            onClick={() => jumpToSection(s.id)}
            className="h-7 rounded-full border border-nova-border px-2.5 text-[12px] leading-[18px] text-nova-text-secondary transition-colors hover:border-accent-40 hover:text-nova-text-primary"
          >
            {s.label}
          </button>
        ))}
      </nav>

      <SettingsSection id="settings-feature-update" title="软件更新" description="更新来源、自动检查与安装时机。">
        <SettingRow
          label="自动检查更新"
          desc="启动后自动检查新版本（后台静默检查，发现新版本时提示）"
          right={<SettingsSwitch label="自动检查更新" checked={preferences.autoUpdateCheck !== false} onChange={(v) => savePreferences({ autoUpdateCheck: v })} />}
        />
        <SettingRow
          label="自动下载更新"
          desc="发现新版本后自动后台下载，重启应用时安装"
          right={<SettingsSwitch label="自动下载更新" checked={!!preferences.autoUpdateDownload} onChange={(v) => savePreferences({ autoUpdateDownload: v })} />}
        />
        <SettingRow
          label="更新服务器"
          desc="留空使用默认源（GitHub Releases）；可填写自建服务器或镜像的 base URL，目录下需放 latest.yml 与安装包"
          stacked
          right={
            <div className="flex w-full items-center gap-2">
              <SettingsInput
                label="更新服务器"
                value={updateFeedUrl}
                onChange={(e) => setUpdateFeedUrl(e.target.value)}
                placeholder="https://example.com/updates"
                className="flex-1 font-mono"
              />
              <SettingsButton onClick={() => void handleSaveFeedUrl()} disabled={updateFeedUrl.trim() === (preferences.updateFeedUrl ?? '')}>
                保存
              </SettingsButton>
            </div>
          }
        />
        <SettingRow
          label="检查更新"
          desc={appVersion ? `当前版本 ${appVersion}` : '点击立即检查新版本'}
          right={
            <SettingsButton onClick={() => void checkForUpdate()} disabled={updateUiState === 'checking'}>
              {updateUiState === 'checking' ? '检查中…' : '立即检查'}
            </SettingsButton>
          }
        />
      </SettingsSection>

      {/* 渠道接入已升级为独立「渠道接入」标签页（登录、凭据、接入控制一屏完成） */}
      <SettingsSection
        id="settings-feature-entry"
        title="功能入口"
        description="渠道登录与记忆管理已拆到更合适的位置，这里只保留快捷入口。"
      >
        <SettingRow
          label="渠道接入"
          desc="微信 / 企业微信 / QQ / 飞书 / Telegram 的登录与凭据"
          right={<SettingsButton onClick={() => setActiveTab('claw')}>管理渠道</SettingsButton>}
        />
        <SettingRow
          label="记忆管理"
          desc="查看、搜索和删除长期记忆"
          right={<SettingsButton onClick={() => { closeSettings(); useUIStore.getState().openMemoryManager() }}>打开</SettingsButton>}
        />
      </SettingsSection>

      {/* 内置浏览器：Agent 的 browser_* 工具窗口，可自动/手动显示 */}
      <BrowserSection />

      {/* 电脑操控（Computer Use）：桌面应用观察/操作，默认关闭 */}
      <ComputerUseSection />

      <SettingsSection id="settings-feature-plugins" title="插件（扩展）" description="安装、启用与卸载第三方扩展。">
        <PluginSection />
      </SettingsSection>

      <SettingsSection id="settings-feature-project" title="项目设置" description="项目跟随当前会话，切换项目请先打开文件夹。">
        <SettingRow
          label="当前项目"
          desc={currentProjectPath || '尚未打开项目（打开文件夹后开始一个对话即绑定）'}
          right={
            <SettingsButton
              onClick={async () => {
                const path = await window.electronAPI.openFolder()
                if (!path) return
                const ui = useUIStore.getState()
                ui.setRootPath(path)
                ui.enterProject(path)
                // Opening a folder only browses it — the current project
                // follows the active session, so switching projects means
                // starting a conversation in the opened folder.
                const configId = useConfigStore.getState().activeConfigGroupId
                if (configId) useChatStore.getState().createSession(configId, path)
              }}
            >
              {currentProjectPath ? '切换项目' : '打开文件夹'}
            </SettingsButton>
          }
        />
      </SettingsSection>
    </>
  )

  return (
    <SettingsQueryContext.Provider value={query}>
      <SettingsLayout
        groups={NAV_GROUPS}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        query={query}
        onQueryChange={setQuery}
        onClose={closeSettings}
        scrollToId={pendingScrollId}
        footer={
          <div className="flex items-center justify-between gap-2">
            <span className={T_META}>{appVersion ? `版本 ${appVersion}` : 'OurCode IDE'}</span>
            <SettingsBadge tone="accent">Esc 关闭</SettingsBadge>
          </div>
        }
      >
        {activeTab === 'api' && <ApiConfigTab />}
        {activeTab === 'prompts' && <CustomPromptsSettings />}
        {activeTab === 'nolimits' && <NoLimitsSettingsSection />}
        {activeTab === 'appearance' && appearanceTab}
        {activeTab === 'editor' && editorTab}
        {activeTab === 'shortcuts' && shortcutsTab}
        {activeTab === 'features' && featuresTab}
        {/* 原活动栏工具面板 —— 整高工作区，居中限宽后交给面板自己滚动 */}
        {activeTab === 'agent' && (
          <div className="mx-auto flex h-full w-full max-w-[860px] min-h-0 flex-col px-4 pb-4">
            <AgentTasksPanel />
          </div>
        )}
        {activeTab === 'usage' && (
          <div className="mx-auto flex h-full w-full max-w-[860px] min-h-0 flex-col px-4 pb-4">
            <UsagePanel embedded />
          </div>
        )}
        {activeTab === 'skills' && (
          <div className="mx-auto flex h-full w-full max-w-[860px] min-h-0 flex-col px-4 pb-4">
            <SkillPanel embedded />
          </div>
        )}
        {activeTab === 'mcp' && (
          <div className="mx-auto flex h-full w-full max-w-[860px] min-h-0 flex-col px-4 pb-4">
            <McpPanel embedded />
          </div>
        )}
        {activeTab === 'claw' && <ClawChannelTab />}
        {activeTab === 'simulation' && (
          <ClientSimulationSection onOpenApiTab={() => setActiveTab('api')} />
        )}
      </SettingsLayout>
    </SettingsQueryContext.Provider>
  )
}
