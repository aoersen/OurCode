import { useEffect, useMemo, useRef, useState } from 'react'

import {
  getCatalogModel,
  getCatalogProvider,
  listCatalogProviders,
  MODEL_CATALOG_META,
  type CatalogWireFormat,
} from '@shared/modelCatalog'
import {
  FORMAT_META,
  getProviderMeta,
  resolveFormat,
  type EndpointFormat,
} from '@/services/llm/endpoints'
import { toFullConfigGroup } from '@/services/llm/configDraft'
import { useChatStore, sessionMessageCount } from '@/stores/chatStore'
import {
  useConfigStore,
  isConfigGroupEnabled,
  getLastModelForGroup,
  type ConnectionStep,
  type ConnectionTestResult,
} from '@/stores/configStore'
import type { ApiConfigGroup, CustomModel, ModelInfo } from '@/types'
import { askText } from '@/components/Common/PromptDialog'
import { askConfirm } from '@/components/Common/confirmDialogRequest'
import ModelConfigDialog from './ModelConfigDialog'
import ProviderPickerDialog, { type ProviderPick } from './ProviderPickerDialog'
import {
  T_META,
  SettingsBadge,
  SettingsButton,
  SettingsEmpty,
  SettingsGroupLabel,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  SettingsTextarea,
  SettingRow,
} from './settings-ui'

const CONFIG_COLORS = [
  '#6C9EFF', '#B77CFF', '#4ADE80', '#FB923C', '#F87171', '#FACC15', '#2DD4BF', '#F472B6',
]

/** Only these wire formats are offered as explicit overrides. */
const FORMAT_ORDER: EndpointFormat[] = ['openai', 'responses', 'anthropic']

/** Catalog provider ids that map onto the app's built-in provider values. */
const CATALOG_BUILTIN_PROVIDER: Record<string, ApiConfigGroup['provider']> = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'gemini',
  deepseek: 'deepseek',
  groq: 'groq',
  ollama: 'ollama',
  azure: 'azure',
}

/** Catalog wire format → explicit apiFormat for custom (non-built-in) vendors. */
const CATALOG_FORMAT: Record<CatalogWireFormat, NonNullable<ApiConfigGroup['apiFormat']>> = {
  openai: 'openai',
  anthropic: 'anthropic',
  gemini: 'gemini',
  ollama: 'ollama',
  azure: 'azure',
  unsupported: 'openai',
}

const MODALITY_LABELS: Record<string, string> = {
  text: '文本',
  image: '图片',
  audio: '音频',
  video: '视频',
  pdf: 'PDF',
}

function formatTokenCount(value?: number): string {
  if (!value || value <= 0) return '—'
  if (value >= 1_048_576) return `${(value / 1_048_576).toFixed(1).replace(/\.0$/, '')}M`
  if (value >= 1000) return `${Math.round(value / 1000)}K`
  return String(value)
}

/** 比较「用户可编辑字段」，用来判断保存按钮是否可用。 */
function editableSnapshot(group: Partial<ApiConfigGroup>): string {
  return JSON.stringify({
    name: group.name ?? '',
    baseUrl: group.baseUrl ?? '',
    apiKey: group.apiKey ?? '',
    systemPrompt: group.systemPrompt ?? '',
    defaultModel: group.defaultModel ?? '',
    provider: group.provider ?? '',
    apiFormat: group.apiFormat ?? 'auto',
    customHeaders: group.customHeaders ?? {},
    color: group.color ?? '',
    skipTlsVerify: Boolean(group.skipTlsVerify),
  })
}

function hostLabel(url: string | undefined): string {
  const raw = (url ?? '').trim()
  if (!raw) return '未填写地址'
  try {
    return new URL(raw).host
  } catch {
    return raw
  }
}

/**
 * API 配置。
 *
 * 主表单只留四件事：地址、密钥、请求格式、默认模型。厂商预设、自定义请求头、
 * 证书校验、颜色与模型规格收进按需展开的弹层/折叠区——选项还在，但不再和
 * 每次都要填的字段抢注意力。
 */
export default function ApiConfigTab() {
  const {
    configGroups, activeConfigGroupId, models, configLoadError,
    loadConfigGroups, createConfigGroup, updateConfigGroup, setConfigGroupEnabled,
    deleteConfigGroup, setActiveConfigGroup, fetchModelsForGroup, testConnectionGroup,
    upsertCustomModel, removeCustomModel, customModels,
  } = useConfigStore()

  const [editingGroup, setEditingGroup] = useState<Partial<ApiConfigGroup> | null>(null)
  const [isCreating, setIsCreating] = useState(false)
  const [baseline, setBaseline] = useState('')
  const [savedFlash, setSavedFlash] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [picker, setPicker] = useState<'create' | 'preset' | null>(null)

  const [testing, setTesting] = useState(false)
  const [testSteps, setTestSteps] = useState<ConnectionStep[]>([])
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null)

  const [editorModels, setEditorModels] = useState<ModelInfo[]>([])
  const [fetchingModels, setFetchingModels] = useState(false)
  const [modelFetchError, setModelFetchError] = useState<string | null>(null)
  const [modelsOpen, setModelsOpen] = useState(false)
  const [newModelName, setNewModelName] = useState('')
  const [modelEditor, setModelEditor] = useState<{ initial?: CustomModel | null; seedModelId?: string } | null>(null)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [headersText, setHeadersText] = useState('')

  const didInit = useRef(false)

  useEffect(() => {
    void loadConfigGroups()
  }, [loadConfigGroups])

  // 打开设置时直接选中「使用中」的配置：先看到可编辑的表单，而不是空状态。
  useEffect(() => {
    if (didInit.current || configGroups.length === 0) return
    didInit.current = true
    const group = configGroups.find((g) => g.id === activeConfigGroupId) ?? configGroups[0]
    openSavedGroup(group)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在首次拿到配置列表时定位一次
  }, [configGroups, activeConfigGroupId])

  const providerPresets = useMemo(
    () => listCatalogProviders().filter((p) => p.api && p.format !== 'unsupported'),
    [],
  )

  const fmt = resolveFormat(editingGroup?.provider || 'custom', editingGroup?.apiFormat)
  const providerMeta = getProviderMeta(editingGroup?.provider || '')
  const nativeFormat = providerMeta?.nativeFormat || 'openai'
  const formatOverrideWarning =
    Boolean(editingGroup?.apiFormat) &&
    editingGroup?.apiFormat !== 'auto' &&
    editingGroup?.apiFormat !== nativeFormat
  const defaultModelInfo =
    editorModels.find((m) => m.id === editingGroup?.defaultModel) ??
    (editingGroup?.defaultModel ? getCatalogModel(editingGroup.defaultModel) : undefined)
  const parsedHeaderCount = headersText.split('\n').reduce((n, line) => {
    const idx = line.indexOf(':')
    return idx > 0 && line.slice(idx + 1).trim() ? n + 1 : n
  }, 0)

  const dirty = Boolean(editingGroup) && editableSnapshot(editingGroup ?? {}) !== baseline
  const canSave = Boolean(editingGroup) && (isCreating || dirty)
  const activeSelected = !isCreating && editingGroup?.id && editingGroup.id === activeConfigGroupId

  function resetTransient() {
    setSavedFlash(false)
    setFormError(null)
    setTesting(false)
    setTestSteps([])
    setTestResult(null)
    setEditorModels([])
    setFetchingModels(false)
    setModelFetchError(null)
    setModelsOpen(false)
    setNewModelName('')
    setModelEditor(null)
    setShowKey(false)
    setHeadersText('')
    setAdvancedOpen(false)
  }

  function seedModels(group: Partial<ApiConfigGroup>, creating: boolean) {
    if (!creating && group.id === activeConfigGroupId && models.length > 0) {
      setEditorModels(models)
      return
    }
    if (creating) {
      const defaults = getProviderMeta(group.provider || '')?.defaultModels ?? []
      setEditorModels(
        defaults.map((id) => ({ id, name: id, isFree: false, isFavorite: false })),
      )
      return
    }
    setEditorModels(
      customModels
        .filter((c) => c.provider === group.provider)
        .map((c) => ({
          id: c.id,
          name: c.name,
          isFree: false,
          isFavorite: false,
          contextWindow: c.contextWindow,
          vision: c.vision,
          functionCall: c.functionCall,
        })),
    )
  }

  function applyDraft(draft: Partial<ApiConfigGroup>, creating: boolean) {
    resetTransient()
    didInit.current = true
    setIsCreating(creating)
    setEditingGroup({ ...draft, apiFormat: draft.apiFormat ?? 'auto' })
    setBaseline(editableSnapshot(draft))
    setHeadersText(
      Object.entries(draft.customHeaders ?? {})
        .map(([k, v]) => `${k}: ${v}`)
        .join('\n'),
    )
    seedModels(draft, creating)
  }

  function startNewForProvider(provider: string) {
    const meta = getProviderMeta(provider)
    setPicker(null)
    applyDraft(
      {
        name: meta?.label && provider !== 'custom' ? `${meta.label} 配置` : '',
        baseUrl: meta?.defaultBaseUrl || '',
        apiKey: '',
        systemPrompt: '',
        defaultModel: meta?.defaultModels[0] ?? '',
        provider: provider as ApiConfigGroup['provider'],
        apiFormat: 'auto',
        customHeaders: {},
        color: meta?.color || '#6C9EFF',
        enabled: true,
      },
      true,
    )
  }

  function startNewFromCatalog(catalogId: string) {
    const preset = getCatalogProvider(catalogId)
    if (!preset?.api) return
    const builtin = CATALOG_BUILTIN_PROVIDER[preset.id]
    setPicker(null)
    applyDraft(
      {
        name: `${preset.name} 配置`,
        baseUrl: preset.api,
        apiKey: '',
        systemPrompt: '',
        defaultModel: preset.suggestedModels[0] ?? '',
        provider: builtin || 'custom',
        apiFormat: builtin ? 'auto' : CATALOG_FORMAT[preset.format],
        customHeaders: {},
        color: CONFIG_COLORS[Math.floor(Math.random() * CONFIG_COLORS.length)],
        enabled: true,
      },
      true,
    )
  }

  /** 给当前草稿套用厂商预设的官方地址/格式（保留名称、密钥与已选模型）。 */
  function applyCatalogPreset(catalogId: string) {
    const preset = getCatalogProvider(catalogId)
    setPicker(null)
    if (!preset?.api || !editingGroup) return
    const builtin = CATALOG_BUILTIN_PROVIDER[preset.id]
    setEditingGroup({
      ...editingGroup,
      provider: builtin || 'custom',
      apiFormat: builtin ? 'auto' : CATALOG_FORMAT[preset.format],
      baseUrl: preset.api,
      defaultModel: editingGroup.defaultModel || preset.suggestedModels[0] || '',
    })
  }

  /** 编辑已有配置时切换提供商类型：只改类型/地址，不新建配置。 */
  function applyBuiltinPreset(provider: string) {
    setPicker(null)
    if (!editingGroup) return
    const meta = getProviderMeta(provider)
    setEditingGroup({
      ...editingGroup,
      provider: provider as ApiConfigGroup['provider'],
      apiFormat: 'auto',
      baseUrl: meta?.defaultBaseUrl || editingGroup.baseUrl,
      defaultModel: editingGroup.defaultModel || meta?.defaultModels[0] || '',
    })
  }

  function openSavedGroup(group: ApiConfigGroup) {
    applyDraft({ ...group }, false)
  }

  /** 放弃当前草稿：新建时回到第一个已有配置，编辑时丢弃未保存的改动。 */
  function handleCancel() {
    const current = editingGroup?.id ? configGroups.find((g) => g.id === editingGroup.id) : undefined
    if (!isCreating && current) {
      openSavedGroup(current)
      return
    }
    const first = configGroups[0]
    if (first) openSavedGroup(first)
    else {
      setEditingGroup(null)
      setIsCreating(false)
      setBaseline('')
      resetTransient()
    }
  }

  function handlePick(pick: ProviderPick) {
    if (picker === 'create') {
      if (pick.kind === 'builtin') startNewForProvider(pick.provider)
      else startNewFromCatalog(pick.catalogId)
      return
    }
    if (pick.kind === 'catalog') applyCatalogPreset(pick.catalogId)
    else applyBuiltinPreset(pick.provider)
  }

  const handleToggleGroupEnabled = async (group: ApiConfigGroup, next: boolean) => {
    await setConfigGroupEnabled(group.id, next)
    setEditingGroup((prev) => (prev && prev.id === group.id ? { ...prev, enabled: next } : prev))
  }

  const handleToggleEnabled = async (next: boolean) => {
    if (!editingGroup) return
    if (isCreating || !editingGroup.id) {
      setEditingGroup({ ...editingGroup, enabled: next })
      return
    }
    await handleToggleGroupEnabled(editingGroup as ApiConfigGroup, next)
  }

  const handleSaveGroup = async () => {
    if (!editingGroup) return
    const name = (editingGroup.name ?? '').trim()
    const baseUrl = (editingGroup.baseUrl ?? '').trim()
    if (!name) {
      setFormError('请填写配置名称')
      return
    }
    if (!baseUrl) {
      setFormError('请填写 API 基础 URL')
      return
    }
    if (configGroups.some((g) => g.name === name && g.id !== editingGroup.id)) {
      setFormError('配置名称已存在，换一个名字')
      return
    }
    setFormError(null)

    const previous = !isCreating && editingGroup.id
      ? configGroups.find((g) => g.id === editingGroup.id)
      : undefined
    const previousDefault = (previous?.defaultModel ?? '').trim()
    const previousLast = previous ? getLastModelForGroup(previous.id) : ''
    const nextDefault = (editingGroup.defaultModel ?? '').trim()
    const draft = { ...editingGroup, name, baseUrl }

    if (isCreating) {
      const saved = await createConfigGroup(draft)
      setIsCreating(false)
      setEditingGroup(saved)
      setBaseline(editableSnapshot(saved))
    } else if (editingGroup.id) {
      await updateConfigGroup(editingGroup.id, draft)
      // 以 store 里实际落库的值为准：解不开的旧密钥只改了名字时，服务端会保留
      // 原密文并继续标记 keyUnreadable；填了新密钥则标记消失。直接用 draft 会把
      // 界面状态和服务端不一致。
      const persisted = useConfigStore.getState().configGroups.find((g) => g.id === editingGroup.id)
      const next = persisted ? { ...persisted } : { ...draft }
      setEditingGroup(next)
      setBaseline(editableSnapshot(next))
    }

    // Unused conversations were seeded from the previous default; editing the
    // default must reach them, otherwise the composer keeps the old model.
    if (previous && editingGroup.id && nextDefault && nextDefault !== previousDefault) {
      const chat = useChatStore.getState()
      for (const session of chat.sessions) {
        if (session.configGroupId !== previous.id || sessionMessageCount(session) > 0) continue
        const current = (session.model ?? '').trim()
        if (current && current !== previousDefault && current !== previousLast) continue
        chat.updateSessionModel(session.id, nextDefault, previous.id)
      }
    }

    setSavedFlash(true)
    setTimeout(() => setSavedFlash(false), 1800)
  }

  const handleTest = async () => {
    if (!editingGroup) return
    const baseUrl = (editingGroup.baseUrl ?? '').trim()
    const apiKey = (editingGroup.apiKey ?? '').trim()
    if (!baseUrl) {
      setFormError('请先填写 API 基础 URL')
      return
    }
    const provider = editingGroup.provider || 'openai'
    if (provider !== 'ollama' && provider !== 'custom' && !apiKey) {
      setFormError('请先填写 API 密钥')
      return
    }
    setFormError(null)
    setTesting(true)
    setTestResult(null)
    setTestSteps([])
    try {
      const result = await testConnectionGroup(toFullConfigGroup(editingGroup), (step) => {
        setTestSteps((prev) => [...prev, step])
      })
      setTestResult(result)
    } catch (error: unknown) {
      setFormError(error instanceof Error ? error.message : '测试连接失败，请稍后重试')
    } finally {
      setTesting(false)
    }
  }

  const handleDeleteGroup = async () => {
    if (!editingGroup?.id || isCreating) return
    if (!(await askConfirm({ message: '确定要删除此配置吗？', variant: 'danger' }))) return
    await deleteConfigGroup(editingGroup.id)
    const next = configGroups.find((g) => g.id !== editingGroup.id)
    if (next) openSavedGroup(next)
    else {
      setEditingGroup(null)
      setIsCreating(false)
      setBaseline('')
      resetTransient()
    }
  }

  const handleFetchModels = async () => {
    if (!editingGroup) return
    if (!(editingGroup.baseUrl ?? '').trim()) {
      setModelFetchError('请先填写 API 基础 URL')
      return
    }
    setFetchingModels(true)
    setModelFetchError(null)
    try {
      const list = await fetchModelsForGroup(toFullConfigGroup(editingGroup))
      setEditorModels(list)
      if (list.length === 0) setModelFetchError('接口没有返回模型，可手动添加')
      else setModelsOpen(true)
      if (!editingGroup.defaultModel && list[0]) {
        setEditingGroup((prev) => (prev ? { ...prev, defaultModel: list[0].id } : prev))
      }
    } catch (error: unknown) {
      setModelFetchError(error instanceof Error ? error.message : '获取模型列表失败')
    } finally {
      setFetchingModels(false)
    }
  }

  const handleAddModel = () => {
    setModelEditor({ seedModelId: newModelName.trim() || undefined })
  }

  const handleSaveModelConfig = (model: CustomModel, originalId?: string) => {
    if (originalId && originalId !== model.id) removeCustomModel(originalId)
    upsertCustomModel(model)
    setEditorModels((prev) => {
      const withoutOld = originalId ? prev.filter((m) => m.id !== originalId) : prev
      const entry: ModelInfo = {
        id: model.id,
        name: model.name,
        isFree: false,
        isFavorite: false,
        contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens,
        inputModalities: model.inputModalities,
        outputModalities: model.outputModalities,
        capabilities: model.capabilities,
        reasoningLevels: model.reasoningLevels,
        vision: model.vision,
        functionCall: model.functionCall,
      }
      const idx = withoutOld.findIndex((m) => m.id === model.id)
      return idx >= 0
        ? withoutOld.map((m, i) => (i === idx ? { ...m, ...entry } : m))
        : [...withoutOld, entry]
    })
    if (editingGroup && (!editingGroup.defaultModel || editingGroup.defaultModel === originalId)) {
      setEditingGroup({ ...editingGroup, defaultModel: model.id })
    }
    setModelEditor(null)
    setNewModelName('')
  }

  const handleRemoveModel = (id: string) => {
    if (customModels.some((c) => c.id === id)) removeCustomModel(id)
    setEditorModels((prev) => prev.filter((m) => m.id !== id))
  }

  const applyHeaders = (raw: string) => {
    const map: Record<string, string> = {}
    for (const line of raw.split('\n')) {
      const idx = line.indexOf(':')
      if (idx > 0 && line.slice(idx + 1).trim()) map[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
    }
    setEditingGroup((prev) => (prev ? { ...prev, customHeaders: map } : prev))
  }

  const handleImport = async () => {
    const { importConfigGroups } = useConfigStore.getState()
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json'
    input.onchange = async (e) => {
      const file = (e.target as HTMLInputElement).files?.[0]
      if (!file) return
      const text = await file.text()
      const password = await askText({ title: '输入导入密码（无密码请留空）', allowEmpty: true })
      await importConfigGroups(text, password || undefined)
      await loadConfigGroups()
    }
    input.click()
  }

  const handleExport = async () => {
    const { exportConfigGroups } = useConfigStore.getState()
    const password = await askText({ title: '设置导出密码（无密码请留空）', allowEmpty: true })
    const data = await exportConfigGroups(password || undefined)
    const blob = new Blob([data], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `ourcode-configs-${Date.now()}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="flex flex-col gap-3">
      {configLoadError && (
        <div
          role="alert"
          className="rounded-xl border border-error-20 bg-error-10 px-3 py-2 text-[12px] leading-[18px] text-error"
        >
          <div className="flex items-start justify-between gap-3">
            <p className="font-medium">读取本地 API 配置失败，下面显示的可能不是最新数据。</p>
            <SettingsButton onClick={() => void loadConfigGroups()}>重试</SettingsButton>
          </div>
          <p className="mt-1 break-all opacity-80">{configLoadError}</p>
          <p className="mt-1 text-nova-text-muted">
            配置仍保存在本机数据库（userData/data/ourcode.db），通常不是被删除了。请先关闭其他应用实例后重试；
            若持续失败，检查该文件是否被杀毒软件锁定或损坏。
          </p>
        </div>
      )}

      <div className="grid grid-cols-[248px_minmax(0,1fr)] items-start gap-4">
      {/* ── 已保存配置 ── */}
      <aside className="sticky top-0 flex flex-col gap-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <SettingsGroupLabel>接入点（{configGroups.length}）</SettingsGroupLabel>
            <p className={`${T_META} mt-0.5`}>同一时间只有一个「使用中」</p>
          </div>
          <SettingsButton variant="primary" onClick={() => setPicker('create')}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            新建
          </SettingsButton>
        </div>

        <div className="flex flex-col gap-1">
          {configGroups.length === 0 ? (
            <p className={`${T_META} rounded-lg border border-dashed border-nova-border px-3 py-4 text-center`}>
              还没有接入点。点「新建」选择提供商开始。
            </p>
          ) : (
            configGroups.map((group) => (
              <ConfigRailItem
                key={group.id}
                group={group}
                active={group.id === activeConfigGroupId}
                selected={!isCreating && editingGroup?.id === group.id}
                onSelect={() => openSavedGroup(group)}
                onToggle={(next) => void handleToggleGroupEnabled(group, next)}
              />
            ))
          )}
        </div>

        <div className="mt-1 flex items-center gap-1 border-t border-nova-border pt-2">
          <button
            type="button"
            onClick={() => void handleImport()}
            className="rounded-md px-2 py-1 text-[12px] text-nova-text-muted transition-colors hover:bg-nova-hover hover:text-nova-text-primary"
          >
            导入
          </button>
          <span className="text-nova-border">·</span>
          <button
            type="button"
            onClick={() => void handleExport()}
            className="rounded-md px-2 py-1 text-[12px] text-nova-text-muted transition-colors hover:bg-nova-hover hover:text-nova-text-primary"
          >
            导出
          </button>
        </div>
      </aside>

      {/* ── 编辑区 ── */}
      <div className="flex min-w-0 flex-col gap-3">
        {!editingGroup ? (
          <SettingsEmpty
            title="选择或新建一个接入点"
            desc="接入点 = 一个 API 地址 + 密钥 + 默认模型。配置好后可在对话顶部的模型选择器里切换。"
            action={
              <SettingsButton variant="primary" onClick={() => setPicker('create')}>
                新建接入点
              </SettingsButton>
            }
          />
        ) : (
          <>
            {/* 身份 + 主操作 */}
            <div className="flex items-start gap-3 rounded-xl border border-nova-border bg-nova-card px-4 py-3">
              <span
                aria-hidden="true"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[14px] font-semibold"
                style={{
                  background: `${providerMeta?.color || '#6C9EFF'}1f`,
                  color: providerMeta?.color || '#6C9EFF',
                }}
              >
                {providerMeta?.icon || '·'}
              </span>
              <div className="min-w-0 flex-1">
                <input
                  aria-label="配置名称"
                  value={editingGroup.name ?? ''}
                  onChange={(e) => setEditingGroup({ ...editingGroup, name: e.target.value })}
                  placeholder="给这个接入点起个名字"
                  className="w-full rounded-md bg-transparent text-[16px] leading-[24px] font-semibold text-nova-text-primary outline-none placeholder:text-nova-text-muted focus:bg-nova-hover"
                />
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-4 text-nova-text-muted">
                  <span>{providerMeta?.label || '自定义'}</span>
                  <span>·</span>
                  <span>{FORMAT_META[fmt]?.label || fmt}</span>
                  {activeSelected && <SettingsBadge tone="accent">使用中</SettingsBadge>}
                  {!isCreating && !activeSelected && editingGroup.id && (
                    <button
                      type="button"
                      onClick={() => setActiveConfigGroup(editingGroup.id!)}
                      className="text-accent-text hover:underline"
                    >
                      设为当前
                    </button>
                  )}
                  {savedFlash && <span className="text-success">已保存</span>}
                  {dirty && !isCreating && <span className="text-warning">未保存</span>}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="text-[11px] text-nova-text-muted">启用</span>
                <SettingsSwitch
                  label="启用此配置"
                  checked={editingGroup.enabled !== false}
                  onChange={(next) => void handleToggleEnabled(next)}
                />
                <SettingsButton onClick={() => void handleTest()} disabled={testing}>
                  {testing ? '测试中…' : '测试连接'}
                </SettingsButton>
                <SettingsButton variant="primary" onClick={() => void handleSaveGroup()} disabled={!canSave || testing}>
                  保存
                </SettingsButton>
                {(isCreating || dirty) && (
                  <SettingsButton variant="ghost" onClick={handleCancel}>
                    取消
                  </SettingsButton>
                )}
                {!isCreating && (
                  <button
                    type="button"
                    aria-label="删除此配置"
                    title="删除此配置"
                    onClick={() => void handleDeleteGroup()}
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-nova-text-muted transition-colors hover:bg-error-10 hover:text-error"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                      <path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14" />
                    </svg>
                  </button>
                )}
              </div>
            </div>

            {formError && (
              <div className="flex items-start justify-between gap-3 rounded-lg border border-error-20 bg-error-10 px-3 py-2 text-[12px] leading-[18px] text-error">
                <span>{formError}</span>
                <button type="button" className="shrink-0" onClick={() => setFormError(null)} aria-label="关闭错误提示">
                  ×
                </button>
              </div>
            )}

            {/* 连接测试结果 */}
            {(testing || testSteps.length > 0) && (
              <section className="flex flex-col gap-2 rounded-xl border border-nova-border bg-nova-card px-4 py-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-[14px] leading-[20px] font-semibold text-nova-text-primary">连接测试</h3>
                  {testing && <SettingsBadge tone="neutral">测试中</SettingsBadge>}
                  {!testing && testResult && (
                    <SettingsBadge tone={testResult.success ? 'success' : 'danger'}>
                      {testResult.success ? '连接成功' : '连接失败'}
                    </SettingsBadge>
                  )}
                </div>
                {testSteps.length > 0 && <TestResultPanel steps={testSteps} success={testResult?.success} />}
              </section>
            )}

            {/* 连接 */}
            <SettingsSection title="连接" description="密钥只保存在本机；没有密钥的本地模型可留空。">
              <SettingRow
                label="API 基础 URL"
                desc="通常以 /v1 结尾；不确定就点「厂商预设」"
                stacked
                right={
                  <div className="flex w-full items-center gap-2">
                    <SettingsInput
                      label="API 基础 URL"
                      value={editingGroup.baseUrl ?? ''}
                      onChange={(e) => setEditingGroup({ ...editingGroup, baseUrl: e.target.value })}
                      placeholder={providerMeta?.defaultBaseUrl || 'https://api.example.com/v1'}
                      className="min-w-0 flex-1 font-mono"
                    />
                    <SettingsButton onClick={() => setPicker('preset')}>厂商预设</SettingsButton>
                  </div>
                }
              />
              <SettingRow
                label="API 密钥"
                desc="可直接填 sk-… ，也可填环境变量名在运行时读取"
                stacked
                right={
                  <div className="flex w-full items-center gap-2">
                    <SettingsInput
                      label="API 密钥"
                      type={showKey ? 'text' : 'password'}
                      value={editingGroup.apiKey ?? ''}
                      onChange={(e) => setEditingGroup({ ...editingGroup, apiKey: e.target.value })}
                      placeholder="sk-… 或 $MY_API_KEY"
                      className="min-w-0 flex-1 font-mono"
                    />
                    <SettingsButton onClick={() => setShowKey((v) => !v)}>
                      {showKey ? '隐藏' : '显示'}
                    </SettingsButton>
                  </div>
                }
              />
              {editingGroup.keyUnreadable && (
                <p className="mt-2 rounded-lg border border-warning-30 bg-warning-5 px-2.5 py-1.5 text-[12px] leading-[18px] text-warning">
                  已保存的 API 密钥无法在当前电脑解密（常见于从另一台电脑复制数据、或重装系统后）。
                  配置本身仍可用，请重新填写密钥并保存；未填新密钥直接保存不会覆盖原密文。
                </p>
              )}
              <SettingRow
                label="请求格式"
                desc={`跟随提供商的默认格式${formatOverrideWarning ? '；当前已手动覆盖' : ''}`}
                right={
                  <SettingsSelect
                    label="请求格式"
                    value={editingGroup.apiFormat ?? 'auto'}
                    onChange={(e) => setEditingGroup({ ...editingGroup, apiFormat: e.target.value as ApiConfigGroup['apiFormat'] })}
                    className="w-[262px]"
                  >
                    <option value="auto">跟随默认（{FORMAT_META[nativeFormat].label}）</option>
                    {FORMAT_ORDER.map((f) => (
                      <option key={f} value={f}>
                        {FORMAT_META[f].label}
                      </option>
                    ))}
                  </SettingsSelect>
                }
              />
              {formatOverrideWarning && (
                <p className="mt-2 rounded-lg border border-warning-30 bg-warning-5 px-2.5 py-1.5 text-[12px] leading-[18px] text-warning">
                  该格式与提供商默认（{FORMAT_META[nativeFormat].label}）不同，请确认网关确实支持。
                </p>
              )}
            </SettingsSection>

            {/* 模型 */}
            <SettingsSection
              title="模型"
              description="默认模型用于新会话，也可以随时在对话顶部切换。"
              actions={
                <SettingsButton onClick={() => void handleFetchModels()} disabled={fetchingModels}>
                  {fetchingModels ? '获取中…' : '获取模型列表'}
                </SettingsButton>
              }
            >
              <SettingRow
                label="默认模型"
                desc="可输入任意模型名，或从获取到的列表里选"
                stacked
                right={
                  <>
                    <SettingsInput
                      label="默认模型"
                      list="api-default-model-options"
                      value={editingGroup.defaultModel ?? ''}
                      onChange={(e) => setEditingGroup({ ...editingGroup, defaultModel: e.target.value })}
                      placeholder="例如 deepseek-chat"
                      className="w-full font-mono"
                    />
                    <datalist id="api-default-model-options">
                      {editorModels.map((m) => (
                        <option key={m.id} value={m.id} />
                      ))}
                    </datalist>
                  </>
                }
              />

              {modelFetchError && (
                <p className="mt-2 rounded-lg border border-error-20 bg-error-10 px-2.5 py-1.5 text-[12px] leading-[18px] text-error">
                  {modelFetchError}
                </p>
              )}

              {defaultModelInfo && (
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] leading-[18px] text-nova-text-muted">
                  <span className="font-medium text-nova-text-secondary">当前规格</span>
                  <span>上下文 {formatTokenCount(defaultModelInfo.contextWindow)}</span>
                  <span>输出 {formatTokenCount(defaultModelInfo.maxOutputTokens)}</span>
                  {defaultModelInfo.inputModalities?.length ? (
                    <span>输入 {defaultModelInfo.inputModalities.map((m) => MODALITY_LABELS[m] ?? m).join('/')}</span>
                  ) : null}
                  {defaultModelInfo.capabilities?.includes('tool_call') ? <span>工具调用</span> : null}
                  <button
                    type="button"
                    onClick={() =>
                      setModelEditor({
                        initial: customModels.find((c) => c.id === defaultModelInfo.id) ?? null,
                        seedModelId: defaultModelInfo.id,
                      })
                    }
                    className="text-accent-text hover:underline"
                  >
                    调整
                  </button>
                </div>
              )}

              <button
                type="button"
                onClick={() => setModelsOpen((v) => !v)}
                aria-expanded={modelsOpen}
                className="mt-3 flex items-center gap-1.5 self-start text-[12px] leading-[18px] text-nova-text-secondary hover:text-nova-text-primary"
              >
                <svg
                  aria-hidden="true"
                  className={`transition-transform ${modelsOpen ? 'rotate-90' : ''}`}
                  width="10"
                  height="10"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                >
                  <path d="m9 6 6 6-6 6" />
                </svg>
                模型列表（{editorModels.length}）· 目录收录 {MODEL_CATALOG_META.modelCount} 个
              </button>

              {modelsOpen && (
                <div className="mt-2 flex flex-col gap-2">
                  {editorModels.length > 0 ? (
                    <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
                      {editorModels.map((m) => {
                        const isDefault = m.id === editingGroup.defaultModel
                        const isCustom = customModels.some((c) => c.id === m.id)
                        return (
                          <span
                            key={m.id}
                            className={`group inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[12px] leading-[18px] ${
                              isDefault
                                ? 'border-accent-50 bg-accent-10 text-accent-text'
                                : 'border-nova-border bg-nova-card text-nova-text-secondary hover:border-accent-50'
                            }`}
                          >
                            <button type="button" onClick={() => setEditingGroup({ ...editingGroup, defaultModel: m.id })}>
                              {m.id}
                            </button>
                            <button
                              type="button"
                              aria-label={`编辑模型 ${m.id}`}
                              title="调整模型规格"
                              onClick={() =>
                                setModelEditor({
                                  initial: customModels.find((c) => c.id === m.id) ?? null,
                                  seedModelId: m.id,
                                })
                              }
                              className="text-nova-text-muted opacity-0 transition-opacity hover:text-accent-text focus-visible:opacity-100 group-hover:opacity-100"
                            >
                              <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                                <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                              </svg>
                            </button>
                            {isCustom && (
                              <button
                                type="button"
                                aria-label={`移除模型 ${m.id}`}
                                title="移除自定义模型"
                                onClick={() => handleRemoveModel(m.id)}
                                className="text-nova-text-muted transition-colors hover:text-error"
                              >
                                <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                                  <path d="M18 6 6 18" /><path d="m6 6 12 12" />
                                </svg>
                              </button>
                            )}
                          </span>
                        )
                      })}
                    </div>
                  ) : (
                    <p className="rounded-lg border border-dashed border-nova-border px-2.5 py-2 text-[12px] leading-[18px] text-nova-text-muted">
                      列表还是空的：点「获取模型列表」，或直接在上面输入模型名。
                    </p>
                  )}
                  <div className="flex items-center gap-2">
                    <SettingsInput
                      label="手动添加模型"
                      value={newModelName}
                      onChange={(e) => setNewModelName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') handleAddModel()
                      }}
                      placeholder="手动添加模型名，如 deepseek-reasoner"
                      className="min-w-0 flex-1 font-mono"
                    />
                    <SettingsButton onClick={handleAddModel}>添加</SettingsButton>
                  </div>
                </div>
              )}
            </SettingsSection>

            {/* 系统提示词（可选）：留空时使用「自定义提示词」里的基础系统提示词 */}
            <SettingsSection
              title="系统提示词（可选）"
              description="只对当前接入点生效，支持 {{language}}、{{framework}}、{{projectName}}、{{currentFile}}、{{gitBranch}}、{{date}} 变量；留空则使用「自定义提示词」里的基础系统提示词。"
            >
              <SettingRow
                label="接入点系统提示词"
                desc="原样拼在系统提示词最前面；修改后记得点右上角「保存」"
                stacked
                right={
                  <SettingsTextarea
                    label="接入点系统提示词"
                    value={editingGroup.systemPrompt ?? ''}
                    onChange={(e) => setEditingGroup({ ...editingGroup, systemPrompt: e.target.value })}
                    placeholder="留空使用全局基础系统提示词；也可以在这里写这个接入点专属的人设或规则…"
                    rows={4}
                    spellCheck={false}
                  />
                }
              />
              <div className="flex items-center justify-end gap-2 pt-2">
                <span className={T_META}>{(editingGroup.systemPrompt ?? '').length} 字符</span>
                {(editingGroup.systemPrompt ?? '').length > 0 && (
                  <SettingsButton
                    variant="ghost"
                    onClick={() => setEditingGroup({ ...editingGroup, systemPrompt: '' })}
                  >
                    清空
                  </SettingsButton>
                )}
              </div>
            </SettingsSection>

            {/* 高级（默认收起） */}
            <section className="rounded-xl border border-nova-border bg-nova-card">
              <button
                type="button"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
                className="flex w-full items-center justify-between gap-3 rounded-xl px-4 py-3 text-left transition-colors hover:bg-nova-hover"
              >
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[14px] leading-[20px] font-semibold text-nova-text-primary">高级</span>
                  <span className={`${T_META}`}>
                    请求头、证书校验与标识颜色
                    {parsedHeaderCount > 0 ? ` · 已填 ${parsedHeaderCount} 条请求头` : ''}
                  </span>
                </span>
                <svg
                  aria-hidden="true"
                  className={`shrink-0 text-nova-text-muted transition-transform ${advancedOpen ? 'rotate-180' : ''}`}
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
              {advancedOpen && (
                <div className="border-t border-nova-border px-4 py-1">
                  <SettingRow
                    label="标识颜色"
                    desc="用于列表与对话里的配置识别"
                    right={
                      <div className="flex flex-wrap items-center gap-1.5">
                        {CONFIG_COLORS.map((c) => (
                          <button
                            key={c}
                            type="button"
                            aria-label={`使用颜色 ${c}`}
                            onClick={() => setEditingGroup({ ...editingGroup, color: c })}
                            className={`h-5 w-5 rounded-full border-2 transition-transform hover:scale-110 ${
                              editingGroup.color === c ? 'border-white shadow-[0_0_0_2px_var(--accent)]' : 'border-transparent'
                            }`}
                            style={{ background: c }}
                          />
                        ))}
                      </div>
                    }
                  />
                  <SettingRow
                    label="跳过证书校验"
                    desc="仅用于内网自签名证书，生产环境请保持关闭"
                    right={
                      <SettingsSwitch
                        label="跳过证书校验"
                        checked={Boolean(editingGroup.skipTlsVerify)}
                        onChange={(next) => setEditingGroup({ ...editingGroup, skipTlsVerify: next })}
                      />
                    }
                  />
                  <SettingRow
                    label="自定义请求头"
                    desc={parsedHeaderCount > 0 ? `已填写 ${parsedHeaderCount} 条，格式 Header: Value` : '每行一条，格式 Header: Value'}
                    stacked
                    right={
                      <SettingsTextarea
                        label="自定义请求头"
                        value={headersText}
                        onChange={(e) => setHeadersText(e.target.value)}
                        onBlur={() => applyHeaders(headersText)}
                        placeholder={'Authorization: Bearer sk-xxx\nX-API-Key: xxx'}
                        className="min-h-[64px]"
                      />
                    }
                  />
                </div>
              )}
            </section>

            {isCreating && (
              <p className={`${T_META}`}>
                这是新接入点，填好后点右上角「保存」；也可以先「测试连接」确认地址与密钥可用。
              </p>
            )}
            <p className="text-[11px] leading-4 text-nova-text-muted">
              厂商预设共 {providerPresets.length} 个，可通过「厂商预设」按钮搜索套用。
            </p>
          </>
        )}
      </div>

      {picker && (
        <ProviderPickerDialog
          mode={picker}
          onClose={() => setPicker(null)}
          onPick={handlePick}
        />
      )}

      {modelEditor && editingGroup && (
        <ModelConfigDialog
          provider={editingGroup.provider || 'custom'}
          initial={modelEditor.initial}
          seedModelId={modelEditor.seedModelId}
          existingCustomIds={customModels.map((c) => c.id)}
          onSave={handleSaveModelConfig}
          onClose={() => setModelEditor(null)}
        />
      )}
      </div>
    </div>
  )
}

/** 左侧已保存配置：颜色点 + 名称 + 地址 + 开关。 */
function ConfigRailItem({
  group,
  active,
  selected,
  onSelect,
  onToggle,
}: {
  group: ApiConfigGroup
  active: boolean
  selected: boolean
  onSelect: () => void
  onToggle: (next: boolean) => void
}) {
  const enabled = isConfigGroupEnabled(group)
  return (
    <div
      className={`flex items-center gap-1.5 rounded-lg border pr-1.5 transition-colors ${
        selected ? 'border-accent-40 bg-accent-10' : 'border-transparent hover:border-nova-border hover:bg-nova-hover'
      } ${enabled ? '' : 'opacity-60'}`}
    >
      <button type="button" onClick={onSelect} className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left">
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: group.color || '#6C9EFF' }} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex items-center gap-1.5">
            <span className="truncate text-[13px] leading-[18px] font-medium text-nova-text-primary">{group.name}</span>
            {active && <SettingsBadge tone="accent">使用中</SettingsBadge>}
            {!enabled && <SettingsBadge>停用</SettingsBadge>}
            {group.keyUnreadable && <SettingsBadge tone="danger">密钥失效</SettingsBadge>}
          </span>
          <span className="truncate font-mono text-[11px] leading-4 text-nova-text-muted">{hostLabel(group.baseUrl)}</span>
        </span>
      </button>
      <SettingsSwitch
        label={`${enabled ? '停用' : '启用'}配置 ${group.name}`}
        title={enabled ? '停用后不会出现在模型选择中' : '启用后可在模型选择中使用'}
        checked={enabled}
        onChange={onToggle}
      />
    </div>
  )
}

/** Per-step connection test report. */
function TestResultPanel({ steps, success }: { steps: ConnectionStep[]; success?: boolean }) {
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border border-nova-border bg-nova-input-bg p-2.5">
      {steps.map((step) => (
        <div key={step.name} className="flex flex-col gap-0.5">
          <div className="flex items-center gap-1.5 text-[12px] leading-[18px]">
            <span className={step.ok ? 'text-success' : 'text-error'} aria-hidden="true">
              {step.ok ? '✓' : '✗'}
            </span>
            <span className="shrink-0 text-nova-text-primary">{step.name}</span>
            <span className="flex-1 truncate text-nova-text-muted">{step.detail}</span>
            {step.ms !== undefined && <span className="shrink-0 font-mono text-nova-text-muted">{step.ms}ms</span>}
          </div>
          {step.url && <div className="break-all pl-4 font-mono text-[11px] leading-4 text-nova-text-muted">{step.url}</div>}
        </div>
      ))}
      {success === undefined && <p className="text-[11px] text-nova-text-muted">正在测试…</p>}
    </div>
  )
}
