import { useEffect, useMemo, useState } from 'react'

import { getLocale } from '@/i18n'
import { useI18n } from '@/i18n/useI18n'
import { useClawStore } from '@/stores/clawStore'
import { isConfigGroupEnabled, useConfigStore } from '@/stores/configStore'
import { useEditorStore } from '@/stores/editorStore'
import { useUIStore } from '@/stores/uiStore'
import { useQrDataUrl } from '@/components/Claw/useQrDataUrl'
import ClawAccessControlEditor from '@/components/Claw/ClawAccessControlEditor'
import ClawChannelIcon from '@/components/Claw/ClawChannelIcon'
import {
  CLAW_CHANNELS,
  DEFAULT_CLAW_POLICY,
  type ClawChannelField,
  type ClawChannelId,
} from '@shared/claw'
import { dropReasonText } from '@/services/claw/dropReasons'
import type { ClawAccessPolicy, ClawChannelConfig, ClawChannelStatus, ModelInfo } from '@/types'
import {
  T_LABEL,
  T_META,
  T_SECTION,
  SettingsBadge,
  SettingsButton,
  SettingsSwitch,
} from './settings-ui'

const CARD = 'rounded-xl border border-nova-border bg-nova-card'

/**
 * 设置 → 渠道接入。
 *
 * 一屏完成接入：左侧是渠道清单（状态 + 开关），右侧是选中渠道的登录/凭据、
 * 该渠道的接入控制，以及全渠道共享的 Agent 设置。以前凭据藏在「功能」标签里、
 * 扫码只显示一条链接，用户点完登录只能干等；现在扫码直接弹二维码窗口。
 */
export default function ClawChannelTab() {
  const t = useI18n()
  const isZh = getLocale() === 'zh-CN'

  const { preferences, savePreferences } = useEditorStore()
  const { configGroups, fetchModelsForGroup } = useConfigStore()
  const hub = useClawStore((s) => s.hub)
  const configs = useClawStore((s) => s.configs)
  const drops = useClawStore((s) => s.drops)
  const refreshStatus = useClawStore((s) => s.refreshStatus)
  const loadConfigs = useClawStore((s) => s.loadConfigs)
  const saveChannel = useClawStore((s) => s.saveChannel)
  const setChannelEnabled = useClawStore((s) => s.setChannelEnabled)
  const agentState = useClawStore((s) => s.agentState)
  const saveAgentState = useClawStore((s) => s.saveAgentState)
  const clearDrops = useClawStore((s) => s.clearDrops)

  const settingsTarget = useUIStore((s) => s.settingsTarget)
  const openSettings = useUIStore((s) => s.openSettings)

  const [activeId, setActiveId] = useState<ClawChannelId>(() => {
    const saved = localStorage.getItem('claw.lastChannel') as ClawChannelId | null
    return saved && CLAW_CHANNELS.some((c) => c.id === saved) ? saved : 'wechat'
  })
  const [savedFlash, setSavedFlash] = useState(false)
  /** 凭据草稿：输入时不落库（每次落库都会重启渠道进程），失焦提交。 */
  const [draft, setDraft] = useState<Record<string, string> | null>(null)
  const [groupModels, setGroupModels] = useState<ModelInfo[]>([])

  const masterEnabled = preferences.clawEnabled !== false
  const activeMeta = CLAW_CHANNELS.find((c) => c.id === activeId) ?? CLAW_CHANNELS[0]
  const activeConfig = configs.find((c) => c.id === activeId)
  const activeStatus = hub?.channels.find((c) => c.id === activeId)
  const enabledCount = hub?.channels.filter((c) => c.enabled).length ?? 0

  const workspaceDir = preferences.clawWorkspaceDir ?? ''
  const approvalMode = agentState?.approvalMode ?? preferences.clawApprovalMode ?? 'approve'
  const groupIdPref = agentState?.configGroupId ?? preferences.clawConfigGroupId ?? ''
  const selectedGroup =
    configGroups.find((g) => g.id === groupIdPref) ??
    configGroups.find(isConfigGroupEnabled) ??
    configGroups[0]
  const selectedGroupId = selectedGroup?.id
  const modelIdPref = agentState?.modelId ?? preferences.clawModelId ?? ''
  const agentWorkspace = agentState?.currentWorkspace || agentState?.sandboxPath || ''

  useEffect(() => {
    void refreshStatus()
    void loadConfigs()
  }, [refreshStatus, loadConfigs])

  // 「去设置」带过来的目标渠道优先；同时记住上次停留的渠道。
  useEffect(() => {
    if (settingsTarget?.clawChannel) setActiveId(settingsTarget.clawChannel)
  }, [settingsTarget])
  useEffect(() => {
    localStorage.setItem('claw.lastChannel', activeId)
    setDraft(null)
    setSavedFlash(false)
  }, [activeId])

  // 只拉当前 Agent 配置组的模型列表；失败就只保留「跟随组默认」。
  useEffect(() => {
    let cancelled = false
    setGroupModels([])
    const group = selectedGroupId ? configGroups.find((g) => g.id === selectedGroupId) : undefined
    if (group) {
      fetchModelsForGroup(group)
        .then((models) => {
          if (!cancelled) setGroupModels(models)
        })
        .catch(() => {
          if (!cancelled) setGroupModels([])
        })
    }
    return () => {
      cancelled = true
    }
  }, [selectedGroupId, configGroups, fetchModelsForGroup])

  const modelOptions = useMemo(
    () =>
      Array.from(
        new Set([
          ...groupModels.map((m) => m.id),
          ...(selectedGroup?.defaultModel ? [selectedGroup.defaultModel] : []),
        ]),
      ),
    [groupModels, selectedGroup?.defaultModel],
  )

  const toggleMaster = (on: boolean) => {
    void savePreferences({ clawEnabled: on })
    void window.electronAPI.setClawMasterEnabled(on).then(() => refreshStatus())
  }

  const pickGroup = (id: string) => {
    void savePreferences({ clawConfigGroupId: id, clawModelId: '' })
    void saveAgentState({ configGroupId: id, modelId: null })
  }

  const pickModel = (id: string) => {
    void savePreferences({ clawModelId: id })
    void saveAgentState({ modelId: id || null })
  }

  const pickApprovalMode = (mode: 'approve' | 'full_access') => {
    void savePreferences({ clawApprovalMode: mode })
    void saveAgentState({ approvalMode: mode })
  }

  const pickWorkspace = async () => {
    const dir = await window.electronAPI.openFolder()
    if (!dir) return
    await window.electronAPI.openProject(dir)
    void savePreferences({ clawWorkspaceDir: dir })
    if (!agentState?.currentWorkspace) void saveAgentState({ currentWorkspace: dir })
  }

  const patchConfig = async (patch: Partial<ClawChannelConfig>) => {
    const base: ClawChannelConfig =
      activeConfig ?? {
        id: activeId,
        enabled: false,
        values: {},
        policy: { ...DEFAULT_CLAW_POLICY },
        updatedAt: Date.now(),
      }
    const next: ClawChannelConfig = { ...base, ...patch, updatedAt: Date.now() }
    const res = await saveChannel(next)
    if (res.ok) {
      setSavedFlash(true)
      setTimeout(() => setSavedFlash(false), 1500)
    }
  }

  const values = draft ?? activeConfig?.values ?? {}

  const commitDraft = () => {
    if (!draft) return
    const current = activeConfig?.values ?? {}
    const changed = Object.keys(draft).some((k) => draft[k] !== current[k])
    setDraft(null)
    if (changed) void patchConfig({ values: draft })
  }

  const channelSummary = (policy: ClawAccessPolicy | undefined): string => {
    const p = policy ?? DEFAULT_CLAW_POLICY
    const allow = p.allowlist.length
    const mention = p.groupRequireMention ? (isZh ? '群聊需 @' : 'groups need @') : isZh ? '群聊不强制 @' : 'groups open'
    const quiet = p.quietHours?.enabled ? (isZh ? '免打扰开' : 'quiet hours on') : ''
    return [
      allow > 0 ? (isZh ? `白名单 ${allow} 条` : `${allow} allowed`) : isZh ? '白名单未设置' : 'no allowlist',
      mention,
      quiet,
    ].filter(Boolean).join(' · ')
  }

  return (
    <div className="flex h-full min-h-0">
      {/* ── 渠道清单 ── */}
      <aside className="flex w-[264px] shrink-0 flex-col border-r border-nova-border bg-nova-surface">
        <div className="flex items-start justify-between gap-3 px-4 pb-3 pt-4">
          <div className="min-w-0">
            <h3 className={T_SECTION}>{t('claw.channelRailTitle')}</h3>
            <p className={`${T_META} mt-0.5`}>{t('claw.enabledChannels', { count: enabledCount })}</p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1">
            <SettingsSwitch
              label={t('claw.masterSwitch')}
              title={t('claw.masterSwitchDesc')}
              checked={masterEnabled}
              onChange={toggleMaster}
            />
            <span className="text-[11px] leading-[16px] text-nova-text-muted">{t('claw.masterSwitch')}</span>
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-3 pb-3">
          {CLAW_CHANNELS.map((meta) => (
            <ChannelRailItem
              key={meta.id}
              meta={meta}
              active={meta.id === activeId}
              status={hub?.channels.find((c) => c.id === meta.id)}
              config={configs.find((c) => c.id === meta.id)}
              onSelect={() => setActiveId(meta.id)}
              onLogin={() => {
                setActiveId(meta.id)
                void useClawStore.getState().startLogin(meta.id)
              }}
              onToggle={(enabled) => {
                // 开关也定位到该渠道：启用一个渠道时，用户下一步就是要看它的
                // 登录/凭据，而不是继续盯着上一个渠道。
                setActiveId(meta.id)
                void setChannelEnabled(meta.id, enabled)
              }}
            />
          ))}
        </div>

        {/* 最近拦截 + 网关状态 */}
        <div className="shrink-0 border-t border-nova-border px-3 py-2.5">
          <div className="mb-1 flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-nova-text-muted">
              {t('claw.sectionDrops')}
            </span>
            {drops.length > 0 && (
              <button type="button" className="text-[11px] text-nova-text-muted hover:text-nova-text-primary" onClick={clearDrops}>
                {t('claw.clearDrops')}
              </button>
            )}
          </div>
          {drops.length === 0 ? (
            <p className="text-[11px] leading-4 text-nova-text-muted">{t('claw.noDrops')}</p>
          ) : (
            <div className="flex flex-col gap-1">
              {drops.slice(0, 3).map((d, i) => (
                <div key={`${d.channel}-${d.at}-${i}`} className="flex items-start gap-1.5 text-[11px] leading-4">
                  <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-warning" />
                  <span className="min-w-0 flex-1 text-nova-text-secondary">
                    {dropReasonText(d.reason, t)}
                    <span className="text-nova-text-muted">
                      {' · '}
                      {CLAW_CHANNELS.find((c) => c.id === d.channel)?.label ?? d.channel}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          )}
          <div className="mt-2 flex items-center justify-between border-t border-nova-border pt-2 text-[11px] text-nova-text-muted">
            <span>{t('claw.gatewayFooter', { count: CLAW_CHANNELS.length })}</span>
            <button
              type="button"
              className="text-accent-text hover:underline"
              onClick={() => {
                void refreshStatus()
                void loadConfigs()
              }}
            >
              {t('claw.refresh')}
            </button>
          </div>
        </div>
      </aside>

      {/* ── 选中渠道详情 ── */}
      <div className="min-w-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-4 px-5 pb-6 pt-5">
          <ChannelHeader
            meta={activeMeta}
            status={activeStatus}
            config={activeConfig}
            onToggle={(enabled) => void setChannelEnabled(activeMeta.id, enabled)}
          />

          {activeMeta.loginMode === 'qr' ? (
            <QrLoginPanel meta={activeMeta} status={activeStatus} config={activeConfig} />
          ) : (
            <CredentialsPanel
              meta={activeMeta}
              status={activeStatus}
              config={activeConfig}
              values={values}
              savedFlash={savedFlash}
              onChange={(key, value) => setDraft({ ...values, [key]: value })}
              onCommit={commitDraft}
              onSave={(next) => void patchConfig({ values: next ?? values })}
              onReconnect={() => {
                void setChannelEnabled(activeMeta.id, false).then(() => setChannelEnabled(activeMeta.id, true))
              }}
            />
          )}

          <Disclosure
            title={t('claw.accessControlShort')}
            desc={t('claw.accessControlShortDesc')}
            summary={channelSummary(activeConfig?.policy)}
          >
            <ClawAccessControlEditor
              policy={activeConfig?.policy ?? DEFAULT_CLAW_POLICY}
              onChange={(policy) => void patchConfig({ policy })}
            />
          </Disclosure>

          <Disclosure
            title={t('claw.agentSharedTitle')}
            desc={t('claw.agentSharedDesc')}
            summary={
              [
                selectedGroup?.name ?? (isZh ? '未选择配置组' : 'no config group'),
                assistantModelLabel(selectedGroup?.defaultModel, modelIdPref),
                approvalMode === 'full_access' ? t('claw.approvalFull') : t('claw.approvalAsk'),
              ].join(' · ')
            }
          >
            <div className="flex flex-col">
              <SettingLine
                label={t('claw.agentWorkspace')}
                desc={t('claw.agentWorkspaceDesc')}
                control={
                  <div className="flex max-w-[320px] flex-col items-end gap-0.5 text-[12px] leading-[18px] text-nova-text-secondary">
                    <span className="max-w-full truncate">
                      {agentWorkspace
                        ? agentState?.currentWorkspace ?? t('claw.sandboxLabel', { path: agentState?.sandboxPath ?? '' })
                        : t('claw.notInitialized')}
                    </span>
                    <span>
                      {t('claw.approvalMode')}：
                      {agentState?.approvalMode === 'full_access' ? t('claw.approvalFull') : t('claw.approvalAsk')}
                      {' · '}
                      {t('claw.memoryCount', { count: agentState?.memory?.length ?? 0 })}
                    </span>
                  </div>
                }
              />

              <SettingLine
                label={t('claw.agentGroup')}
                desc={t('claw.agentGroupDesc')}
                control={
                  <select
                    aria-label={t('claw.agentGroup')}
                    value={selectedGroup?.id ?? ''}
                    onChange={(e) => pickGroup(e.target.value)}
                    className="h-8 max-w-[240px] rounded-lg border border-nova-border bg-nova-input-bg px-2 text-[12px] text-nova-text-primary outline-none"
                  >
                    {configGroups.length === 0 && <option value="">{t('claw.noGroup')}</option>}
                    {configGroups.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}（{g.defaultModel || t('claw.defaultModel')}）
                      </option>
                    ))}
                  </select>
                }
              />

              <SettingLine
                label={t('claw.agentModel')}
                desc={
                  selectedGroup?.defaultModel
                    ? t('claw.agentModelDesc', { model: selectedGroup.defaultModel })
                    : t('claw.agentModelDescNoDefault')
                }
                control={
                  <select
                    aria-label={t('claw.agentModel')}
                    value={modelOptions.includes(modelIdPref) ? modelIdPref : ''}
                    onChange={(e) => pickModel(e.target.value)}
                    disabled={modelOptions.length === 0}
                    className="h-8 max-w-[240px] rounded-lg border border-nova-border bg-nova-input-bg px-2 text-[12px] text-nova-text-primary outline-none disabled:opacity-50"
                  >
                    <option value="">{t('claw.groupDefaultModel')}</option>
                    {modelOptions.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                }
              />

              <SettingLine
                label={t('claw.agentApproval')}
                desc={t('claw.agentApprovalDesc')}
                control={
                  <select
                    aria-label={t('claw.agentApproval')}
                    value={approvalMode}
                    onChange={(e) => pickApprovalMode(e.target.value as 'approve' | 'full_access')}
                    className="h-8 rounded-lg border border-nova-border bg-nova-input-bg px-2 text-[12px] text-nova-text-primary outline-none"
                  >
                    <option value="approve">{t('claw.approvalAsk')}</option>
                    <option value="full_access">{t('claw.approvalFull')}</option>
                  </select>
                }
              />

              <SettingLine
                label={t('claw.agentInitialWorkspace')}
                desc={t('claw.agentInitialWorkspaceDesc')}
                control={
                  <div className="flex items-center gap-1.5">
                    <input
                      aria-label={t('claw.agentInitialWorkspace')}
                      type="text"
                      value={workspaceDir}
                      onChange={(e) => {
                        void savePreferences({ clawWorkspaceDir: e.target.value })
                        if (!agentState?.currentWorkspace) {
                          void saveAgentState({ currentWorkspace: e.target.value.trim() || null })
                        }
                      }}
                      placeholder={t('claw.workspacePlaceholder')}
                      className="h-8 w-[220px] rounded-lg border border-nova-border bg-nova-input-bg px-2 font-mono text-[12px] text-nova-text-primary outline-none"
                    />
                    <SettingsButton onClick={() => void pickWorkspace()}>{t('claw.browse')}</SettingsButton>
                  </div>
                }
              />

              {selectedGroup ? null : (
                <div className="mt-2 flex items-center justify-between gap-3 rounded-lg border border-warning-30 bg-warning-5 px-3 py-2">
                  <span className="text-[12px] leading-[18px] text-warning">{t('claw.configGroupMissing')}</span>
                  <SettingsButton onClick={() => openSettings({ tab: 'api' })}>{t('claw.openApiSettings')}</SettingsButton>
                </div>
              )}
            </div>
          </Disclosure>
        </div>
      </div>
    </div>
  )
}

/** 左侧渠道项：状态点 + 名称 + 开关。 */
function ChannelRailItem({
  meta,
  active,
  status,
  config,
  onSelect,
  onToggle,
  onLogin,
}: {
  meta: (typeof CLAW_CHANNELS)[number]
  active: boolean
  status?: ClawChannelStatus
  config?: ClawChannelConfig
  onSelect: () => void
  onToggle: (enabled: boolean) => void
  onLogin: () => void
}) {
  const t = useI18n()
  const uiState = useClawStore((s) => s.channels[meta.id])
  const enabled = config?.enabled ?? status?.enabled ?? false
  const configured = status?.configured ?? (meta.loginMode === 'qr' ? true : Object.keys(config?.values ?? {}).length > 0)
  const state = uiState?.state ?? status?.state ?? 'stopped'
  const badge = channelBadge(t, state, enabled, configured)
  const canLogin = enabled && meta.loginMode === 'qr' && state !== 'connected'
  const loginActive = state === 'loggingIn' || Boolean(uiState?.qrUrl)

  return (
    <div
      className={`rounded-xl border px-2.5 py-2 transition-colors ${
        active
          ? 'border-accent-40 bg-accent-10'
          : 'border-nova-border bg-nova-card hover:border-accent-30'
      }`}
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onSelect}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          aria-current={active ? 'true' : undefined}
        >
          <ClawChannelIcon id={meta.id} color={meta.brandColor} size={30} radius={9} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-[13px] leading-[18px] font-medium text-nova-text-primary">{meta.label}</span>
              {meta.maturity === 'beta' && <SettingsBadge>BETA</SettingsBadge>}
            </span>
            <span className="flex items-center gap-1.5">
              <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: badge.color }} />
              <span className="truncate text-[11px] leading-[16px] text-nova-text-muted">{badge.label}</span>
            </span>
          </span>
        </button>
        <SettingsSwitch label={t('claw.toggleChannel', { name: meta.label })} checked={enabled} onChange={onToggle} />
      </div>
      {canLogin && (
        <button
          type="button"
          onClick={onLogin}
          className="mt-1.5 w-full rounded-md px-1.5 py-1 text-left text-[11px] leading-4 text-accent-text hover:bg-accent-10"
        >
          {loginActive ? t('claw.viewQr') : t('claw.loginNow')} →
        </button>
      )}
    </div>
  )
}

/** 详情页头部：渠道身份 + 状态 + 启用开关。 */
function ChannelHeader({
  meta,
  status,
  config,
  onToggle,
}: {
  meta: (typeof CLAW_CHANNELS)[number]
  status?: ClawChannelStatus
  config?: ClawChannelConfig
  onToggle: (enabled: boolean) => void
}) {
  const t = useI18n()
  const isZh = getLocale() === 'zh-CN'
  const enabled = config?.enabled ?? status?.enabled ?? false
  const configured = status?.configured ?? (meta.loginMode === 'qr' ? true : Object.keys(config?.values ?? {}).length > 0)
  const state = status?.state ?? 'stopped'
  const badge = channelBadge(t, state, enabled, configured)

  return (
    <div className="flex items-start gap-3">
      <ClawChannelIcon id={meta.id} color={meta.brandColor} size={44} radius={13} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[18px] leading-[26px] font-semibold text-nova-text-primary">{meta.label}</h2>
          {meta.maturity === 'beta' && (
            <SettingsBadge>
              <span title={t('claw.betaHint')}>BETA</span>
            </SettingsBadge>
          )}
          <span className="inline-flex items-center gap-1.5 rounded-full bg-nova-hover px-2 py-0.5 text-[12px] leading-[18px] text-nova-text-secondary">
            <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ background: badge.color }} />
            {badge.label}
          </span>
        </div>
        <p className={`${T_META} mt-0.5`}>{isZh ? meta.description : meta.descriptionEn}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2 pt-1">
        <span className="text-[12px] leading-[18px] text-nova-text-muted">{t('claw.channelEnable')}</span>
        <SettingsSwitch label={t('claw.channelEnable')} checked={enabled} onChange={onToggle} />
      </div>
    </div>
  )
}

/** 微信：扫码登录状态 + 二维码预览 + 登录动作。 */
function QrLoginPanel({
  meta,
  status,
  config,
}: {
  meta: (typeof CLAW_CHANNELS)[number]
  status?: ClawChannelStatus
  config?: ClawChannelConfig
}) {
  const t = useI18n()
  const ui = useClawStore((s) => s.channels[meta.id])
  const hub = useClawStore((s) => s.hub)
  const startLogin = useClawStore((s) => s.startLogin)
  const openLoginDialog = useClawStore((s) => s.openLoginDialog)
  const logout = useClawStore((s) => s.logout)
  const setChannelEnabled = useClawStore((s) => s.setChannelEnabled)

  const enabled = config?.enabled ?? false
  const state = ui?.state ?? status?.state ?? 'stopped'
  const connected = state === 'connected'
  const loggingIn = state === 'loggingIn'
  const accountId = hub?.channels.find((c) => c.id === meta.id)?.accountId
  const error = ui?.notice ?? ui?.lastError ?? status?.lastError ?? null
  const qr = useQrDataUrl(ui?.qrUrl, 200)

  return (
    <section className={`${CARD} px-4 py-4`}>
      <header className="mb-3">
        <h3 className={T_SECTION}>{t('claw.loginPanelTitle')}</h3>
        <p className={`${T_META} mt-0.5`}>{t('claw.loginPanelDesc')}</p>
      </header>

      {connected ? (
        <div className="flex items-center gap-4">
          <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-success-10 text-success">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="m5 12 4.5 4.5L19 7" />
            </svg>
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[13px] leading-[18px] font-medium text-nova-text-primary">{t('claw.stateConnected')}</p>
            <p className="text-[12px] leading-[18px] text-nova-text-secondary">
              {accountId ? t('claw.loggedInAs', { account: accountId }) : t('claw.loginSuccessNoAccount')}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <SettingsButton
              onClick={() => {
                openLoginDialog(meta.id)
                void startLogin(meta.id)
              }}
            >
              {t('claw.relogin')}
            </SettingsButton>
            <SettingsButton variant="danger" onClick={() => void logout(meta.id)}>
              {t('claw.logout')}
            </SettingsButton>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-4">
          {/* 二维码预览：有码时固定白底，保证扫码识别率；空闲时用虚线占位不抢眼 */}
          <div
            className={`flex h-[200px] w-[200px] shrink-0 items-center justify-center overflow-hidden rounded-xl border ${
              qr.dataUrl || loggingIn ? 'border-nova-border bg-white' : 'border-dashed border-nova-border bg-nova-hover'
            }`}
          >
            {qr.dataUrl ? (
              <img src={qr.dataUrl} alt={t('claw.loginQrAlt')} className="h-[184px] w-[184px]" />
            ) : loggingIn && !ui?.qrUrl ? (
              <div className="flex flex-col items-center gap-2 px-4 text-center text-[12px] leading-[18px] text-[#4b5563]">
                <span className="h-5 w-5 animate-spin rounded-full border-2 border-[#9ca3af] border-t-transparent" />
                {t('claw.loginStatusPreparing')}
              </div>
            ) : (
              <div className="flex flex-col items-center gap-2 px-5 text-center text-[12px] leading-[18px] text-[#6b7280]">
                <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
                  <rect x="3" y="3" width="7" height="7" rx="1" />
                  <rect x="14" y="3" width="7" height="7" rx="1" />
                  <rect x="3" y="14" width="7" height="7" rx="1" />
                  <path d="M14 14h3v3h-3zM20 14v.01M14 20v.01M20 20v.01" />
                </svg>
                {enabled ? t('claw.loginQrIdle') : t('claw.channelNeedEnableHint')}
              </div>
            )}
          </div>

          <div className="flex min-w-0 flex-1 flex-col gap-2.5">
            <div className="flex items-center gap-2">
              <span
                className="inline-block h-2 w-2 rounded-full"
                style={{
                  background: connected
                    ? 'var(--success)'
                    : error
                      ? 'var(--error)'
                      : loggingIn
                        ? 'var(--warning)'
                        : 'var(--text-muted)',
                }}
              />
              <span className="text-[13px] leading-[18px] font-medium text-nova-text-primary">
                {ui?.verifyBlocked
                  ? t('claw.loginStatusVerifyBlocked')
                  : ui?.needVerifyCode
                    ? t('claw.loginStatusVerify')
                    : ui?.scanned
                      ? t('claw.loginStatusScanned')
                      : ui?.qrUrl
                        ? t('claw.loginStatusWaiting')
                        : loggingIn
                          ? t('claw.loginStatusPreparing')
                          : error
                            ? t('claw.loginStatusFailed')
                            : enabled
                              ? t('claw.stateIdle')
                              : t('claw.stateDisabled')}
              </span>
            </div>

            {error && !loggingIn && (
              <p className="rounded-lg border border-error-20 bg-error-10 px-2.5 py-1.5 text-[12px] leading-[18px] text-error">
                {error}
              </p>
            )}

            <p className="text-[12px] leading-[18px] text-nova-text-secondary">
              {getLocale() === 'zh-CN' ? meta.credentialHint : meta.credentialHintEn}
            </p>

            <div className="mt-auto flex flex-wrap items-center gap-2">
              {enabled ? (
                loggingIn ? (
                  <>
                    <SettingsButton onClick={() => openLoginDialog(meta.id)}>{t('claw.viewQr')}</SettingsButton>
                    <SettingsButton variant="danger" onClick={() => void logout(meta.id)}>
                      {t('claw.loginCancel')}
                    </SettingsButton>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => void startLogin(meta.id)}
                    className="h-8 rounded-lg px-3 text-[12px] font-medium text-white"
                    style={{ background: 'var(--accent)' }}
                  >
                    {error ? t('claw.loginRetry') : t('claw.loginNow')}
                  </button>
                )
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => void setChannelEnabled(meta.id, true)}
                    className="h-8 rounded-lg px-3 text-[12px] font-medium text-white"
                    style={{ background: 'var(--accent)' }}
                  >
                    {t('claw.enableAndScan')}
                  </button>
                  <span className="text-[11px] text-nova-text-muted">{t('claw.enableRequired')}</span>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

/** 凭据型渠道：字段 + 保存/重连 + 当前连接状态。 */
function CredentialsPanel({
  meta,
  status,
  config,
  values,
  savedFlash,
  onChange,
  onCommit,
  onSave,
  onReconnect,
}: {
  meta: (typeof CLAW_CHANNELS)[number]
  status?: ClawChannelStatus
  config?: ClawChannelConfig
  values: Record<string, string>
  savedFlash: boolean
  onChange: (key: string, value: string) => void
  onCommit: () => void
  onSave: (values?: Record<string, string>) => void
  onReconnect: () => void
}) {
  const t = useI18n()
  const isZh = getLocale() === 'zh-CN'
  const enabled = config?.enabled ?? false
  const state = status?.state ?? 'stopped'
  const configured = status?.configured ?? false
  const error = status?.lastError ?? null

  return (
    <section className={`${CARD} px-4 py-4`}>
      <header className="mb-3 flex items-start justify-between gap-3">
        <div>
          <h3 className={T_SECTION}>{t('claw.credentialTitle')}</h3>
          <p className={`${T_META} mt-0.5`}>{t('claw.credentialDesc')}</p>
        </div>
        <div className="flex items-center gap-2">
          {savedFlash && <span className="text-[11px] text-success">{t('claw.autoSaved')}</span>}
          <SettingsBadge
            tone={!enabled ? 'neutral' : state === 'connected' ? 'success' : configured ? 'warning' : 'danger'}
          >
            {!enabled ? t('claw.stateDisabled') : state === 'connected' ? t('claw.stateConnected') : configured ? t('claw.stateDisconnected') : t('claw.stateUnconfigured')}
          </SettingsBadge>
        </div>
      </header>

      <div className="grid grid-cols-2 gap-3">
        {meta.fields.map((field) => (
          <FieldInput
            key={field.key}
            field={field}
            zh={isZh}
            value={values[field.key] ?? ''}
            onChange={(value) => {
              onChange(field.key, value)
              // 开关没有失焦时机：切完立即落库，否则下一次渲染又回到旧值。
              if (field.type === 'switch') onSave({ ...values, [field.key]: value })
            }}
            onBlur={onCommit}
          />
        ))}
      </div>

      <p className="mt-2 text-[11px] leading-4 text-nova-text-muted">{t('claw.connectionMode')}</p>

      {error && (
        <p className="mt-3 rounded-lg border border-error-20 bg-error-10 px-2.5 py-1.5 text-[12px] leading-[18px] text-error">
          {error}
        </p>
      )}
      {!enabled && <p className="mt-3 text-[12px] leading-[18px] text-nova-text-muted">{t('claw.enableRequired')}</p>}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <SettingsButton variant="primary" onClick={() => onSave()}>{t('claw.saveReconnect')}</SettingsButton>
        {enabled && <SettingsButton onClick={onReconnect}>{t('claw.refresh')}</SettingsButton>}
        <span className="text-[11px] leading-4 text-nova-text-muted">
          {isZh ? meta.credentialHint : meta.credentialHintEn}
        </span>
      </div>
    </section>
  )
}

function FieldInput({
  field,
  value,
  onChange,
  onBlur,
  zh,
}: {
  field: ClawChannelField
  value: string
  onChange: (value: string) => void
  onBlur: () => void
  zh: boolean
}) {
  const label = zh ? field.label : field.labelEn
  const help = zh ? field.help : field.helpEn
  if (field.type === 'switch') {
    const on = value === 'true' || value === '1'
    return (
      <div className="col-span-2 flex items-center justify-between gap-3 rounded-lg border border-nova-border bg-nova-input-bg px-3 py-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-[12px] leading-[18px] font-medium text-nova-text-secondary">{label}</span>
          {help && <span className="text-[11px] leading-4 text-nova-text-muted">{help}</span>}
        </div>
        <SettingsSwitch
          label={label}
          checked={on}
          onChange={(next) => onChange(next ? 'true' : 'false')}
        />
      </div>
    )
  }
  return (
    <label className="flex min-w-0 flex-col gap-1">
      <span className="text-[12px] leading-[18px] font-medium text-nova-text-secondary">
        {label}
        {field.required && <span className="text-error"> *</span>}
      </span>
      <input
        aria-label={label}
        type={field.type === 'password' ? 'password' : field.type === 'number' ? 'number' : 'text'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        placeholder={field.placeholder}
        className={`h-9 rounded-lg border border-nova-border bg-nova-input-bg px-2.5 text-[13px] leading-[18px] text-nova-text-primary outline-none transition-colors focus:border-accent-60 ${
          field.type === 'password' ? 'font-mono' : ''
        }`}
        autoComplete="off"
      />
      {help && <span className="text-[11px] leading-4 text-nova-text-muted">{help}</span>}
    </label>
  )
}

/** 可折叠卡片（接入控制 / 共用 Agent 设置）：标题常驻，内容按需展开。 */
function Disclosure({
  title,
  desc,
  summary,
  children,
  defaultOpen = false,
}: {
  title: string
  desc: string
  summary?: string
  children: React.ReactNode
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <section className="rounded-xl border border-nova-border bg-nova-card">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-start justify-between gap-4 rounded-xl px-4 py-3 text-left transition-colors hover:bg-nova-hover"
      >
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className={T_SECTION}>{title}</span>
          <span className={T_META}>{desc}</span>
          {!open && summary && <span className="truncate text-[11px] leading-4 text-nova-text-muted">{summary}</span>}
        </span>
        <svg
          aria-hidden="true"
          className={`mt-1 shrink-0 text-nova-text-muted transition-transform ${open ? 'rotate-180' : ''}`}
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        >
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && <div className="border-t border-nova-border px-4 py-3">{children}</div>}
    </section>
  )
}

function SettingLine({ label, desc, control }: { label: string; desc: string; control: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 border-b border-nova-border py-2.5 last:border-b-0">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className={T_LABEL}>{label}</span>
        <span className={`${T_META} leading-4`}>{desc}</span>
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  )
}

function assistantModelLabel(groupDefault: string | undefined, picked: string): string {
  return picked || groupDefault || '—'
}

/** 状态徽章：颜色只表示「可用 / 需动作 / 停用」三态。 */
function channelBadge(
  t: ReturnType<typeof useI18n>,
  state: ClawChannelStatus['state'],
  enabled: boolean,
  configured: boolean,
): { label: string; color: string } {
  if (!enabled) return { label: t('claw.stateDisabled'), color: 'var(--text-muted)' }
  if (!configured) return { label: t('claw.stateUnconfigured'), color: 'var(--text-muted)' }
  switch (state) {
    case 'connected':
      return { label: t('claw.stateConnected'), color: 'var(--success)' }
    case 'loggingIn':
      return { label: t('claw.stateLoggingIn'), color: 'var(--warning)' }
    case 'disconnected':
      return { label: t('claw.stateDisconnected'), color: 'var(--warning)' }
    case 'idle':
      return { label: t('claw.stateIdle'), color: 'var(--warning)' }
    default:
      return { label: t('claw.stateStopped'), color: 'var(--text-muted)' }
  }
}
