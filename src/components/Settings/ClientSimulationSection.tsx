/**
 * 设置 → 工具 → 模拟：客户端标识模拟（中转站兼容）。
 *
 * 一些中转站按 User-Agent / 特定请求头判定「是不是受支持的编程客户端」，
 * OurCode 不在白名单里时会直接返回
 * `client_not_allowed`（"本站仅支持编程客户端使用…"）。这里提供总开关、
 * 客户端预设与可编辑的 UA / 请求头；保存后由 LLM 传输层（llmFetch）给每个
 * 模型请求统一附加，无需重启。
 */
import { useState } from 'react'

import {
  CLIENT_SIMULATION_PRESETS,
  CUSTOM_CLIENT_SIMULATION_PRESET,
  buildClientSimulationHeaders,
  formatHeaderLines,
  getClientSimulationPreset,
  parseHeaderLines,
  resolveClientSimulationSystemPrompt,
} from '@shared/clientSimulation'
import { useEditorStore } from '@/stores/editorStore'
import {
  T_META,
  SettingRow,
  SettingsBadge,
  SettingsButton,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  SettingsTextarea,
} from './settings-ui'

interface ClientSimulationSectionProps {
  /** Jump to the API tab to run a real connection test. */
  onOpenApiTab?: () => void
}

export default function ClientSimulationSection({ onOpenApiTab }: ClientSimulationSectionProps) {
  const preferences = useEditorStore((s) => s.preferences)
  const savePreferences = useEditorStore((s) => s.savePreferences)

  const enabled = preferences.clientSimulationEnabled === true
  const presetId = preferences.clientSimulationPreset || CUSTOM_CLIENT_SIMULATION_PRESET
  const preset = getClientSimulationPreset(presetId)

  // Drafts are saved on blur (same pattern as the other settings tabs): saving
  // on every keystroke would race the async preference write and could drop a
  // neighbouring field's edit.
  const [uaDraft, setUaDraft] = useState(preferences.clientSimulationUserAgent ?? '')
  const [headersDraft, setHeadersDraft] = useState(
    formatHeaderLines(preferences.clientSimulationHeaders),
  )
  const [systemPromptDraft, setSystemPromptDraft] = useState(
    resolveClientSimulationSystemPrompt(preferences),
  )

  /**
   * Every change writes the complete simulation quartet, so an in-flight save
   * can never write back a stale switch/preset/UA combination.
   */
  const persist = (patch: {
    enabled?: boolean
    preset?: string
    userAgent?: string
    headers?: Record<string, string>
    systemPrompt?: string
  }) => {
    void savePreferences({
      clientSimulationEnabled: patch.enabled ?? enabled,
      clientSimulationPreset: patch.preset ?? presetId,
      clientSimulationUserAgent: (patch.userAgent ?? uaDraft).trim(),
      clientSimulationHeaders: patch.headers ?? parseHeaderLines(headersDraft),
      clientSimulationSystemPrompt: (patch.systemPrompt ?? systemPromptDraft).trim(),
    })
  }

  const applyPreset = (nextId: string) => {
    if (nextId === CUSTOM_CLIENT_SIMULATION_PRESET) {
      persist({ preset: CUSTOM_CLIENT_SIMULATION_PRESET })
      return
    }
    const next = getClientSimulationPreset(nextId)
    if (!next) return
    setUaDraft(next.userAgent)
    setHeadersDraft(formatHeaderLines(next.headers))
    setSystemPromptDraft(next.systemPrompt ?? '')
    persist({
      preset: next.id,
      userAgent: next.userAgent,
      headers: { ...next.headers },
      systemPrompt: next.systemPrompt ?? '',
    })
  }

  const restorePresetDefaults = () => {
    if (!preset) return
    setUaDraft(preset.userAgent)
    setHeadersDraft(formatHeaderLines(preset.headers))
    setSystemPromptDraft(preset.systemPrompt ?? '')
    persist({
      userAgent: preset.userAgent,
      headers: { ...preset.headers },
      systemPrompt: preset.systemPrompt ?? '',
    })
  }

  // What the request path will actually attach (draft values, live preview).
  const effectiveHeaders = buildClientSimulationHeaders({
    userAgent: uaDraft,
    headers: parseHeaderLines(headersDraft),
  })
  const effectiveEntries = Object.entries(effectiveHeaders)
  const effectiveText = effectiveEntries.map(([name, value]) => `${name}: ${value}`).join('\n')

  return (
    <>
      <SettingsSection
        title="客户端模拟"
        description="部分中转站只放行白名单里的编程客户端（Codex、Claude Code、Cursor 等），否则返回 client_not_allowed。开启后给所有模型请求附加下面的客户端标识（UA / 请求头 / 系统提示词）。"
        actions={
          <SettingsBadge tone={enabled ? 'success' : 'neutral'}>
            {enabled ? '已启用' : '已关闭'}
          </SettingsBadge>
        }
      >
        <SettingRow
          label="启用客户端模拟"
          desc="只作用于模型 API 请求；网页抓取、内置浏览器与终端不受影响"
          right={
            <SettingsSwitch
              label="启用客户端模拟"
              checked={enabled}
              onChange={(next) => persist({ enabled: next })}
            />
          }
        />
        <SettingRow
          label="模拟客户端"
          desc={preset?.hint || '自定义：保留下面手动填写的 User-Agent 与请求头'}
          right={
            <SettingsSelect
              label="模拟客户端"
              value={presetId}
              onChange={(e) => applyPreset(e.target.value)}
            >
              {CLIENT_SIMULATION_PRESETS.map((item) => (
                <option key={item.id} value={item.id}>{item.label}</option>
              ))}
              <option value={CUSTOM_CLIENT_SIMULATION_PRESET}>自定义（保留当前字段）</option>
            </SettingsSelect>
          }
        />
        <SettingRow
          label="User-Agent"
          desc="留空表示不修改；预设里的版本号可能随客户端更新，被拒绝时可改成站点要求的版本"
          stacked
          right={
            <SettingsInput
              label="User-Agent"
              value={uaDraft}
              onChange={(e) => setUaDraft(e.target.value)}
              onBlur={() => persist({ userAgent: uaDraft })}
              placeholder="claude-cli/2.1.75 (external, cli)"
              spellCheck={false}
              className="w-full font-mono"
            />
          }
        />
        <SettingRow
          label="附加请求头"
          desc="每行一条 Header: Value；同名头会覆盖各 API 配置里的自定义头（anthropic-beta / openai-beta 合并去重）。Authorization、x-api-key、Content-Type 等鉴权与传输头不会被覆盖"
          stacked
          right={
            <SettingsTextarea
              label="附加请求头"
              value={headersDraft}
              onChange={(e) => setHeadersDraft(e.target.value)}
              onBlur={() => persist({ headers: parseHeaderLines(headersDraft) })}
              placeholder={'x-app: cli\noriginator: codex_cli_rs'}
              spellCheck={false}
              className="min-h-[96px]"
            />
          }
        />
        <SettingRow
          label="系统提示词附加内容"
          desc="部分中转站不看 UA，而是检查 system 提示词里是否包含客户端标识（如 Claude Code 的 “You are Claude Code…”）。开启模拟时把这段文字加到系统提示词最前面；留空表示不修改。"
          stacked
          right={
            <SettingsTextarea
              label="系统提示词附加内容"
              value={systemPromptDraft}
              onChange={(e) => setSystemPromptDraft(e.target.value)}
              onBlur={() => persist({ systemPrompt: systemPromptDraft })}
              placeholder="You are Claude Code, Anthropic's official CLI for Claude."
              spellCheck={false}
              className="min-h-[72px]"
            />
          }
        />
        <SettingRow
          label="恢复预设默认值"
          desc={preset ? `把 User-Agent、请求头与系统提示词重置为「${preset.label}」预设` : '当前是自定义配置，从上方选择预设后再恢复'}
          right={
            <SettingsButton onClick={restorePresetDefaults} disabled={!preset}>
              恢复预设
            </SettingsButton>
          }
        />
        {enabled && effectiveEntries.length === 0 && !systemPromptDraft.trim() ? (
          <p className="mt-1 rounded-lg border border-warning-30 bg-warning-5 px-2.5 py-1.5 text-[12px] leading-[18px] text-warning-text">
            当前模拟为空：请填写 User-Agent、至少一条请求头或系统提示词附加内容，否则请求不会带上任何标识。
          </p>
        ) : null}
      </SettingsSection>

      <SettingsSection
        title="生效范围与验证"
        description="模拟在 LLM 传输层统一附加，切换开关或修改字段后下一次请求立即生效。"
      >
        <SettingRow
          label="生效范围"
          desc="对话、子智能体、上下文压缩、标题生成、模型列表与连接测试等所有模型请求"
          right={<SettingsBadge>{effectiveEntries.length} 个标识头</SettingsBadge>}
        />
        <SettingRow
          label="当前生效的请求头"
          desc={enabled ? '预览（鉴权与传输头已排除）' : '开启「启用客户端模拟」后生效'}
          stacked
          right={
            <pre className="max-h-40 w-full overflow-auto rounded-lg border border-nova-border bg-nova-input-bg px-2.5 py-2 font-mono text-[12px] leading-[18px] text-nova-text-secondary">
              {effectiveText || '（空）'}
            </pre>
          }
        />
        <SettingRow
          label="当前生效的系统提示词附加"
          desc={enabled ? '并入系统提示词最前面（内容已包含时不重复添加）' : '开启「启用客户端模拟」后生效'}
          stacked
          right={
            <pre className="max-h-32 w-full overflow-auto whitespace-pre-wrap rounded-lg border border-nova-border bg-nova-input-bg px-2.5 py-2 font-mono text-[12px] leading-[18px] text-nova-text-secondary">
              {systemPromptDraft.trim() || '（空）'}
            </pre>
          }
        />
        <SettingRow
          label="验证方式"
          desc="保存后在「API 配置」里对目标配置点「测试连接」。若仍返回 client_not_allowed，说明该站校验的不是 UA / 请求头 / 系统提示词（可能是 TLS 指纹或账号侧策略），需要按站点规则调整。"
          right={
            <SettingsButton onClick={onOpenApiTab} disabled={!onOpenApiTab}>
              去测试连接
            </SettingsButton>
          }
        />
        <p className={`${T_META} px-1`}>
          仅用于让自有/已获授权的编程工具接入中转站；请遵守站点服务条款。
        </p>
      </SettingsSection>
    </>
  )
}
