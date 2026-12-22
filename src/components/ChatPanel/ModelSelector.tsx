import { useState, useMemo, lazy, Suspense } from 'react'
import { useConfigStore, isConfigGroupEnabled, setLastModelForGroup } from '@/stores/configStore'
import { useChatStore } from '@/stores/chatStore'
import { useUIStore } from '@/stores/uiStore'
import { getKnownContextWindow } from '@/services/llm/modelDefaults'
import { isCurrentModelUnlisted, withCurrentModel } from '@/services/llm/modelList'
import { useI18n } from '@/i18n/useI18n'

const ModelCompareView = lazy(() => import('./ModelCompareView'))

/** Extract provider hint from model ID */
function getProviderFromModelId(modelId: string): string {
  const lower = modelId.toLowerCase()
  if (lower.startsWith('gpt') || lower.startsWith('o1') || lower.startsWith('o3') || lower.startsWith('chatgpt')) return 'openai'
  if (lower.startsWith('claude')) return 'anthropic'
  if (lower.startsWith('gemini') || lower.startsWith('palm')) return 'google'
  if (lower.startsWith('deepseek')) return 'deepseek'
  if (lower.startsWith('llama') || lower.startsWith('mixtral') || lower.startsWith('gemma')) return 'groq'
  if (lower.includes('qwen')) return 'alibaba'
  if (lower.includes('mistral')) return 'mistral'
  return 'other'
}

const PROVIDER_COLORS: Record<string, string> = {
  openai: '#10a37f', anthropic: '#d47757', google: '#4285f4', deepseek: '#4f46e5', groq: '#f97316', other: 'var(--accent)',
}

/** 半透明同色底：token 色不能用 `#rrggbb` + alpha 后缀拼接（`var(--accent)20`
 *  不是合法颜色），统一走 color-mix。 */
const tint = (color: string, percent: number) => `color-mix(in srgb, ${color} ${percent}%, transparent)`

export default function ModelSelector() {
  const t = useI18n()
  const models = useConfigStore((s) => s.models)
  const isLoadingModels = useConfigStore((s) => s.isLoadingModels)
  const modelsError = useConfigStore((s) => s.modelsError)
  const configGroups = useConfigStore((s) => s.configGroups)
  // 设置里停用的配置不进入提供商下拉：停用即「不参与新选择」。
  const enabledConfigGroups = useMemo(() => configGroups.filter(isConfigGroupEnabled), [configGroups])
  const activeConfigGroupId = useConfigStore((s) => s.activeConfigGroupId)
  const setActiveConfigGroup = useConfigStore((s) => s.setActiveConfigGroup)
  const fetchModels = useConfigStore((s) => s.fetchModels)
  const getActiveConfigGroup = useConfigStore((s) => s.getActiveConfigGroup)
  const toggleFavorite = useConfigStore((s) => s.toggleFavorite)
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const getActiveSession = useChatStore((s) => s.getActiveSession)
  const updateSessionModel = useChatStore((s) => s.updateSessionModel)
  const switchSessionProvider = useChatStore((s) => s.switchSessionProvider)
  const openSettings = useUIStore((s) => s.openSettings)

  const [showProviderMenu, setShowProviderMenu] = useState(false)
  const [showModelList, setShowModelList] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [freeOnly, setFreeOnly] = useState(false)
  const [showFavorites, setShowFavorites] = useState(false)
  const [showCompare, setShowCompare] = useState(false)

  const activeSession = getActiveSession()
  const activeGroup = getActiveConfigGroup()
  // The session's OWN config group — the runtime model resolves from
  // session.model || session.configGroup.defaultModel (chatStore), so the
  // selector must follow the session's group, NOT the globally active one
  // (they can diverge right after startup or a group switch — using the global
  // group's defaultModel showed a freshly-added default as "current" even
  // though the conversation still ran on its own group's model).
  const sessionConfigGroup = useConfigStore((s) =>
    activeSession ? s.configGroups.find((g) => g.id === activeSession.configGroupId) : undefined
  )
  // Never fall back to the GLOBAL group's default model here: this picker sits
  // in a specific conversation, and another provider's default is not a model
  // this conversation can run.
  const currentModel = activeSession?.model || sessionConfigGroup?.defaultModel || ''
  // Provider the dropdown should mark as current — the conversation's own one.
  const shownGroupId = sessionConfigGroup?.id ?? activeConfigGroupId
  // Effective window: the enriched list entry already merges custom config →
  // curated table → catalog; fall back for models not in the current list.
  const currentModelContext = models.find((m) => m.id === currentModel)?.contextWindow
    ?? getKnownContextWindow(currentModel)
  // The session's model may be a hand-configured id the provider does not list
  // (relay aliases like `grok/auto`). Show it as a row anyway so the current
  // choice is visible and re-selectable instead of silently missing.
  const currentUnlisted = isCurrentModelUnlisted(models, currentModel)
  const sourceModels = useMemo(
    () => withCurrentModel(models, currentModel),
    [models, currentModel]
  )

  // Filter models of the currently selected provider
  const filteredModels = useMemo(() => {
    let result = [...sourceModels]
    if (freeOnly) result = result.filter((m) => m.isFree)
    if (showFavorites) result = result.filter((m) => m.isFavorite)
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase()
      result = result.filter((m) => m.id.toLowerCase().includes(q) || (m.alias && m.alias.toLowerCase().includes(q)))
    }
    result.sort((a, b) => {
      if (currentUnlisted) {
        if (a.id === currentModel) return -1
        if (b.id === currentModel) return 1
      }
      if (a.isFavorite && !b.isFavorite) return -1
      if (!a.isFavorite && b.isFavorite) return 1
      return a.id.localeCompare(b.id)
    })
    return result
  }, [sourceModels, freeOnly, searchQuery, showFavorites, currentUnlisted, currentModel])

  // Favorite models (for horizontal quick-access strip)
  const favoriteModels = useMemo(() => models.filter((m) => m.isFavorite), [models])

  const handleProviderSelect = (groupId: string) => {
    setShowProviderMenu(false)
    setShowModelList(false)
    if (groupId === activeConfigGroupId) return
    setActiveConfigGroup(groupId)
    // The dropdown above the model list already names this provider, so the
    // conversation must move with it — otherwise it keeps authenticating and
    // running against the previous group while the UI shows the new one.
    if (activeSessionId) switchSessionProvider(activeSessionId, groupId)
  }

  const handleModelChange = (modelId: string) => {
    // Remember this choice so new sessions for this group start with it
    if (activeConfigGroupId) setLastModelForGroup(activeConfigGroupId, modelId)
    if (activeSessionId) {
      // Rebinding the session to the active group keeps its API key/base URL
      // in sync with the provider the model was picked from. Without this the
      // session keeps authenticating with a stale group's key (401).
      updateSessionModel(activeSessionId, modelId, activeConfigGroupId || undefined)
    }
    setShowModelList(false)
  }

  const freeCount = models.filter((m) => m.isFree).length

  return (
    <div className="space-y-2">
      {/* ── Provider first, then model ── */}
      <div className="flex items-center gap-2">
        {/* Provider selector */}
        <button
          onClick={() => { setShowProviderMenu(!showProviderMenu); setShowModelList(false) }}
          className="flex items-center gap-1.5 py-1.5 pl-2.5 pr-2 bg-nova-input-bg text-nova-text-secondary rounded-full border border-nova-border text-xs hover:border-nova-accent/40 transition-colors max-w-[45%]"
        >
          <span className="w-2 h-2 rounded-full shrink-0" style={{ background: (sessionConfigGroup ?? activeGroup)?.color || 'var(--accent)' }} />
          <span className="truncate">{(sessionConfigGroup ?? activeGroup)?.name || '选择提供商'}</span>
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="shrink-0 opacity-60"><polyline points="6 9 12 15 18 9" /></svg>
        </button>

        {/* Model selector */}
        <button
          onClick={() => { setShowModelList(!showModelList); setShowProviderMenu(false) }}
          className="flex-1 min-w-0 py-1.5 px-3 bg-nova-input-bg text-nova-text-secondary rounded-full border border-nova-border text-xs text-left flex items-center gap-2 hover:border-nova-accent/40 transition-colors"
        >
          {currentModel ? (
            <>
              <span className="truncate">{currentModel}</span>
              {currentModelContext && (
                <span className="text-[11px] text-nova-text-muted shrink-0">
                  {currentModelContext >= 1048576 ? `${Math.round(currentModelContext / 1048576)}M` : `${Math.round(currentModelContext / 1000)}K`}
                </span>
              )}
            </>
          ) : (
            <span className="text-nova-text-muted">
              {isLoadingModels ? '加载中…' : '选择模型'}
            </span>
          )}
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="shrink-0 ml-auto opacity-60"><polyline points="6 9 12 15 18 9" /></svg>
        </button>

        <button onClick={() => fetchModels(undefined, { force: true })} disabled={isLoadingModels}
          className="p-1.5 rounded-lg text-nova-text-muted hover:text-nova-text-primary hover:bg-nova-hover disabled:opacity-50 transition-colors" title="刷新模型列表">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
          </svg>
        </button>

        {models.length > 0 && (
          <button onClick={() => setShowCompare(true)}
            className="p-1.5 rounded-lg text-nova-text-muted hover:text-nova-text-primary hover:bg-nova-hover transition-colors" title="模型对比">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <line x1="18" y1="20" x2="18" y2="10" /><line x1="12" y1="20" x2="12" y2="4" /><line x1="6" y1="20" x2="6" y2="14" />
            </svg>
          </button>
        )}
      </div>

      {/* ── Provider dropdown ── */}
      {showProviderMenu && (
        <div className="bg-nova-card border border-nova-border rounded-xl overflow-hidden" style={{ animation: 'fadeIn 0.15s ease-out' }}>
          {configGroups.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-4 py-6 text-center">
              <div className="text-xs font-medium text-nova-text-primary">还没有 API 配置</div>
              <div className="text-[11px] text-nova-text-muted">添加一个提供商后即可选择模型</div>
              <button
                onClick={() => { setShowProviderMenu(false); openSettings() }}
                className="mt-1 px-3 py-1.5 text-[11px] bg-nova-accent text-white rounded-lg hover:opacity-90 transition-opacity">
                去设置添加配置
              </button>
            </div>
          ) : enabledConfigGroups.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-4 py-6 text-center">
              <div className="text-xs font-medium text-nova-text-primary">所有 API 配置都已停用</div>
              <div className="text-[11px] text-nova-text-muted">在设置里打开至少一个配置的开关后即可选择模型</div>
              <button
                onClick={() => { setShowProviderMenu(false); openSettings() }}
                className="mt-1 px-3 py-1.5 text-[11px] bg-nova-accent text-white rounded-lg hover:opacity-90 transition-opacity">
                去设置启用配置
              </button>
            </div>
          ) : (
            <div className="py-1">
              <div className="text-[11px] font-semibold text-nova-text-muted uppercase tracking-wider px-3 py-1.5">选择 API 配置（提供商）</div>
              {enabledConfigGroups.map((g) => {
                const active = g.id === shownGroupId
                return (
                  <button key={g.id} onClick={() => handleProviderSelect(g.id)}
                    className={`flex items-center gap-2.5 w-full px-3.5 py-2 text-left transition-colors ${
                      active ? 'bg-nova-accent/10' : 'hover:bg-nova-hover'
                    }`}>
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ background: g.color || 'var(--accent)' }} />
                    <span className="flex-1 min-w-0">
                      <span className="block text-[12px] font-medium text-nova-text-primary truncate">{g.name}</span>
                      <span className="block text-[11px] text-nova-text-muted truncate font-mono">{g.baseUrl}</span>
                    </span>
                    {active && <span className="text-[11px] text-nova-accent shrink-0">✓</span>}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* ── Model dropdown ── */}
      {showModelList && (
        <div className="bg-nova-card border border-nova-border rounded-xl overflow-hidden" style={{ animation: 'fadeIn 0.15s ease-out' }}>
          {models.length > 0 && (
            <>
              {/* Search */}
              <div className="relative px-2.5 pt-2">
                <svg className="absolute left-4.5 top-3.5 w-3 h-3 text-nova-text-muted pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <circle cx="11" cy="11" r="8" strokeWidth="2" /><line x1="21" y1="21" x2="16.65" y2="16.65" strokeWidth="2" />
                </svg>
                <input type="text" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索模型..."
                  className="w-full pl-6 pr-2 py-1.5 bg-nova-input-bg border border-nova-border rounded text-[11px] text-nova-text-primary outline-none focus:border-nova-accent/50 placeholder-nova-text-muted" />
              </div>
              {/* Filters */}
              <div className="flex items-center gap-1.5 px-2.5 py-1.5">
                <button onClick={() => setFreeOnly(!freeOnly)}
                  className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded-full border transition-colors ${
                    freeOnly ? 'bg-green-500/15 text-green-400 border-green-500/40' : 'bg-nova-hover text-nova-text-muted border-transparent hover:text-nova-text-secondary'
                  }`}>
                  免费 {freeCount > 0 && `(${freeCount})`}
                </button>
                <button onClick={() => setShowFavorites(!showFavorites)}
                  className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded-full border transition-colors ${
                    showFavorites ? 'bg-yellow-500/15 text-yellow-400 border-yellow-500/40' : 'bg-nova-hover text-nova-text-muted border-transparent hover:text-nova-text-secondary'
                  }`}>
                  ★ 收藏
                </button>
              </div>
            </>
          )}

          {/* Loading */}
          {isLoadingModels && (
            <div className="flex items-center gap-2 px-3.5 py-4 text-[11px] text-nova-text-secondary">
              <span className="w-3.5 h-3.5 border-2 border-nova-accent/30 border-t-nova-accent rounded-full animate-spin" />
              正在获取模型列表…
            </div>
          )}

          {/* Error */}
          {modelsError && (
            <div className="flex items-center gap-2 px-3.5 py-3 text-[11px] bg-red-500/10 border-t border-red-500/30 text-red-400">
              <span className="flex-1 truncate">获取模型失败: {modelsError}</span>
              <button onClick={() => fetchModels(undefined, { force: true })} disabled={isLoadingModels}
                className="shrink-0 px-2 py-0.5 bg-red-500/20 text-red-300 rounded hover:bg-red-500/30 disabled:opacity-50 transition-colors">重试</button>
            </div>
          )}

          {/* Empty / no match */}
          {!isLoadingModels && !modelsError && filteredModels.length === 0 && (
            <div className="flex flex-col items-center gap-2 px-4 py-5 text-center">
              {models.length === 0 ? (
                <>
                  <div className="text-xs font-medium text-nova-text-primary">暂无模型</div>
                  <div className="text-[11px] text-nova-text-muted">点「刷新」从接口拉取，或在设置里添加模型</div>
                  <button onClick={() => fetchModels(undefined, { force: true })} className="mt-1 px-3 py-1.5 text-[11px] bg-nova-hover text-nova-text-secondary rounded-lg hover:text-nova-text-primary transition-colors">
                    刷新获取模型
                  </button>
                </>
              ) : (
                <div className="text-[11px] text-nova-text-muted">没有匹配的模型</div>
              )}
            </div>
          )}

          {/* Model list */}
          {!isLoadingModels && filteredModels.length > 0 && (
            <div className="max-h-[220px] overflow-y-auto border-t border-nova-border">
              {filteredModels.slice(0, 50).map((model) => {
                const provider = getProviderFromModelId(model.id)
                return (
                  <div
                    key={model.id}
                    className={`flex items-center gap-2.5 px-3.5 py-2.5 cursor-pointer transition-colors border-b border-nova-border last:border-b-0 ${
                      currentModel === model.id ? 'bg-nova-accent/10' : 'hover:bg-nova-hover'
                    }`}
                    onClick={() => handleModelChange(model.id)}
                  >
                    {/* Star */}
                    <button onClick={(e) => { e.stopPropagation(); toggleFavorite(model.id) }}
                      className={`shrink-0 text-sm ${model.isFavorite ? 'text-yellow-400' : 'text-nova-text-muted hover:text-yellow-400'} bg-transparent border-none cursor-pointer`}>
                      {model.isFavorite ? '★' : '☆'}
                    </button>

                    {/* Provider icon */}
                    <div className="w-7 h-7 rounded-md flex items-center justify-center text-[11px] font-bold shrink-0"
                      style={{ background: tint(PROVIDER_COLORS[provider] || 'var(--accent)', 13), color: PROVIDER_COLORS[provider] || 'var(--accent)' }}>
                      {provider.charAt(0).toUpperCase()}
                    </div>

                    {/* Info */}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[12px] font-medium text-nova-text-primary truncate">{model.alias || model.id}</span>
                        {model.id === currentModel && currentUnlisted && (
                          <span title={t('models.notListedHint')} className="shrink-0 text-[10px] px-1 py-0.5 rounded bg-amber-500/15 text-amber-500">
                            {t('models.configuredTag')}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-nova-text-muted">{provider}</div>
                    </div>

                    {/* Meta tags */}
                    <div className="flex items-center gap-1.5 shrink-0">
                      {model.contextWindow && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-nova-hover text-nova-text-muted">
                          {model.contextWindow >= 1048576 ? `${Math.round(model.contextWindow / 1048576)}M` : `${Math.round(model.contextWindow / 1000)}K`}
                        </span>
                      )}
                      {model.vision && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-nova-accent/10 text-nova-accent">👁 视觉</span>
                      )}
                      {model.functionCall && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-nova-accent/10 text-nova-accent">⚡ 函数调用</span>
                      )}
                      {model.isFree && (
                        <span className="text-[11px] px-1.5 py-0.5 rounded-full bg-green-500/15 text-green-400">免费</span>
                      )}
                    </div>
                  </div>
                )
              })}
              {filteredModels.length > 50 && (
                <div className="text-[11px] text-nova-text-muted text-center py-2">还有 {filteredModels.length - 50} 个模型...</div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Persistent error banner (collapsed state) */}
      {modelsError && !showModelList && (
        <div className="flex items-center gap-2 px-3 py-2 rounded-lg text-[11px] bg-red-500/10 border border-red-500/30 text-red-400">
          <span className="flex-1 truncate">获取模型失败: {modelsError}</span>
          <button onClick={() => fetchModels(undefined, { force: true })} disabled={isLoadingModels}
            className="shrink-0 px-2 py-0.5 bg-red-500/20 text-red-300 rounded hover:bg-red-500/30 disabled:opacity-50 transition-colors">重试</button>
        </div>
      )}

      {/* Favorites quick-access strip */}
      {favoriteModels.length > 0 && (
        <div className="flex gap-2 overflow-x-auto py-1">
          {favoriteModels.map((m) => {
            const provider = getProviderFromModelId(m.id)
            return (
              <button
                key={m.id}
                onClick={() => handleModelChange(m.id)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full shrink-0 border transition-all ${
                  currentModel === m.id
                    ? 'border-nova-accent bg-nova-accent/10'
                    : 'border-nova-border bg-nova-card hover:border-nova-accent/50'
                }`}
              >
                <span className="w-2 h-2 rounded-full shrink-0" style={{ background: PROVIDER_COLORS[provider] || 'var(--accent)' }} />
                <span className="text-[11px] font-medium text-nova-text-primary">{m.alias || m.id}</span>
                {m.contextWindow && (
                  <span className="text-[11px] text-nova-text-muted">{m.contextWindow >= 1048576 ? `${Math.round(m.contextWindow / 1048576)}M` : `${Math.round(m.contextWindow / 1000)}K`}</span>
                )}
                <span className="text-[11px] text-yellow-400">★</span>
              </button>
            )
          })}
          <button
            onClick={() => setShowModelList(true)}
            className="flex items-center justify-center w-9 h-9 rounded-full border border-dashed border-nova-border text-nova-text-muted hover:text-nova-text-primary hover:border-nova-accent/50 transition-colors shrink-0"
            style={{ minWidth: 36 }}
          >
            <span className="text-sm">+</span>
          </button>
        </div>
      )}

      {/* Model comparison modal */}
      {showCompare && (
        <Suspense fallback={<div className="text-xs text-nova-text-muted">加载中...</div>}>
          <ModelCompareView onClose={() => setShowCompare(false)} />
        </Suspense>
      )}
    </div>
  )
}
