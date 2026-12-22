import { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useEditorStore } from '@/stores/editorStore'
import { useChatStore } from '@/stores/chatStore'
import { useContextUsage } from '@/hooks/useContextUsage'
import ContextUsageRing from '@/components/Common/ContextUsageRing'
import ContextBreakdownPopover from '@/components/ChatPanel/ContextBreakdownPopover'
import { formatTokenCount } from '@/services/llm/contextUsage'
import { isCurrentModelUnlisted, withCurrentModel } from '@/services/llm/modelList'
import { useConfigStore, isConfigGroupEnabled, setLastModelForGroup } from '@/stores/configStore'
import { useUIStore } from '@/stores/uiStore'
import { useProblemsStore } from '@/stores/problemsStore'
import { useUpdateStore } from '@/stores/updateStore'
import { useNoLimitsStore } from '@/stores/noLimitsStore'
import { describeNoLimits, isNoLimitsActive } from '@/services/noLimits/policy'
import { useI18n } from '@/i18n/useI18n'

export default function StatusBar() {
  // no-limits（能力取自 dsh-purge）：默认关闭，开启时在状态栏亮一个指示器。
  const noLimitsConfig = useNoLimitsStore((s) => s.config)
  const noLimitsActive = isNoLimitsActive(noLimitsConfig)
  // Targeted selectors — the previous whole-store subscriptions re-rendered the
  // bar on every editorStore/configStore change (each cursor move, keystroke…).
  const activeFilePath = useEditorStore((s) => s.activeFilePath)
  const cursorPosition = useEditorStore((s) => s.cursorPosition)
  const preferences = useEditorStore((s) => s.preferences)
  // Active file's display fields as primitives: no re-render when OTHER files
  // churn or on cursor moves.
  const activeFileEncoding = useEditorStore((s) => s.openFiles.find((f) => f.path === s.activeFilePath)?.encoding)
  const activeFileLineEnding = useEditorStore((s) => s.openFiles.find((f) => f.path === s.activeFilePath)?.lineEnding)
  // Primitive projection instead of the session object: the object is replaced
  // on every message/tool-result append, which re-rendered the whole status bar
  // (and re-ran its formatting) dozens of times per agent turn.
  const {
    projectPath: activeSessionProjectPath,
    model: activeSessionModel,
    configGroupId: activeSessionConfigGroupId,
  } = useChatStore(
    useShallow((s) => {
      const session = s.activeSessionId
        ? s.sessions.find((x) => x.id === s.activeSessionId) ?? null
        : null
      return {
        projectPath: session?.projectPath,
        model: session?.model,
        configGroupId: session?.configGroupId,
      }
    }),
  )
  const models = useConfigStore((s) => s.models)
  const configGroups = useConfigStore((s) => s.configGroups)
  const activeConfigGroupId = useConfigStore((s) => s.activeConfigGroupId)
  const setActiveConfigGroup = useConfigStore((s) => s.setActiveConfigGroup)
  const activeConfigGroup = useConfigStore((s) => s.configGroups.find((g) => g.id === s.activeConfigGroupId))
  // 停用的配置不参与切换（设置里的总开关），避免从状态栏把当前组换回停用项。
  const selectableConfigGroups = configGroups.filter(isConfigGroupEnabled)
  const isLoadingModels = useConfigStore((s) => s.isLoadingModels)
  const modelsError = useConfigStore((s) => s.modelsError)
  const fetchModels = useConfigStore((s) => s.fetchModels)
  const storeRootPath = useUIStore((s) => s.rootPath)
  // Git state follows the CURRENT project (the active session's bound project)
  // — the browsed folder only counts while no session exists yet.
  const gitRoot = activeSessionProjectPath ?? storeRootPath
  const t = useI18n()

  const [gitBranch, setGitBranch] = useState<string | null>(null)
  const [branches, setBranches] = useState<string[]>([])
  const [showBranchMenu, setShowBranchMenu] = useState(false)
  const branchMenuRef = useRef<HTMLDivElement>(null)

  const [showEncodingMenu, setShowEncodingMenu] = useState(false)
  const [showConfigMenu, setShowConfigMenu] = useState(false)
  const [showModelPicker, setShowModelPicker] = useState(false)
  const encodingMenuRef = useRef<HTMLDivElement>(null)
  const configMenuRef = useRef<HTMLDivElement>(null)
  const modelMenuRef = useRef<HTMLDivElement>(null)

  // Update state — shared with UpdateDialog via updateStore; the one-time
  // subscription wiring (version fetch + main-process pushes) lives in
  // MainLayout, which always mounts.
  const appVersion = useUpdateStore((s) => s.appVersion)
  const updateState = useUpdateStore((s) => s.uiState)
  const newVersion = useUpdateStore((s) => s.newVersion)
  const downloadPercent = useUpdateStore((s) => s.downloadPercent)
  const updateError = useUpdateStore((s) => s.errorMessage)
  const checkForUpdate = useUpdateStore((s) => s.check)
  const downloadUpdate = useUpdateStore((s) => s.download)
  const installUpdate = useUpdateStore((s) => s.install)

  // Fetch git branch
  useEffect(() => {
    const fetchBranch = async () => {
      try {
        if (!gitRoot) { setGitBranch(null); return }
        const result = await window.electronAPI.gitExec(gitRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])
        if (result.success) setGitBranch(result.output.trim())
        else setGitBranch(null)
      } catch { setGitBranch(null) }
    }
    fetchBranch()
    const interval = setInterval(fetchBranch, 10000)
    return () => clearInterval(interval)
  }, [gitRoot])

  const handleCheckUpdate = useCallback(async () => {
    await checkForUpdate()
  }, [checkForUpdate])

  const handleDownloadUpdate = useCallback(async () => {
    await downloadUpdate()
  }, [downloadUpdate])

  const handleInstallUpdate = useCallback(() => {
    installUpdate()
  }, [installUpdate])

  // 打开模型弹窗时若列表为空则自动拉取 —— 启动流程只 loadConfigGroups 不拉模型，
  // 从未手动切换过提供商时 models 恒为空，弹窗此前只会一直显示「未配置」。
  // fetchModels 命中 1 小时缓存时瞬时返回；失败时保留错误态由用户手动重试。
  const toggleModelPicker = () => {
    const opening = !showModelPicker
    setShowModelPicker(opening)
    if (opening) {
      const cfg = useConfigStore.getState()
      if (cfg.models.length === 0 && !cfg.isLoadingModels && !cfg.modelsError) {
        cfg.fetchModels()
      }
    }
  }

  const fetchBranches = async () => {
    try {
      if (!gitRoot) return
      const result = await window.electronAPI.gitExec(gitRoot, ['branch', '--format=%(refname:short)'])
      if (result.success) {
        setBranches(result.output.trim().split('\n').filter(Boolean))
      }
    } catch { /* ignore */ }
  }

  const handleCheckout = async (branch: string) => {
    try {
      if (!gitRoot) return
      const result = await window.electronAPI.gitExec(gitRoot, ['checkout', branch])
      if (result.success) {
        setGitBranch(branch)
        setShowBranchMenu(false)
      }
    } catch { /* ignore */ }
  }

  // Close menus on click outside
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (encodingMenuRef.current && !encodingMenuRef.current.contains(e.target as Node)) {
        setShowEncodingMenu(false)
      }
      if (configMenuRef.current && !configMenuRef.current.contains(e.target as Node)) {
        setShowConfigMenu(false)
      }
      if (branchMenuRef.current && !branchMenuRef.current.contains(e.target as Node)) {
        setShowBranchMenu(false)
      }
      if (modelMenuRef.current && !modelMenuRef.current.contains(e.target as Node)) {
        setShowModelPicker(false)
      }
      if (usageMenuRef.current && !usageMenuRef.current.contains(e.target as Node)) {
        setShowUsagePopover(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  // Context usage for the active session — one view model shared with the
  // composer ring and the warning banner (see hooks/useContextUsage).
  const contextUsage = useContextUsage()
  const [showUsagePopover, setShowUsagePopover] = useState(false)
  const usageMenuRef = useRef<HTMLDivElement>(null)
  // The chat loop resolves the runtime model from the session's OWN config
  // group (session.model || sessionGroup.defaultModel) — the global active
  // group can diverge from it (startup restore, manual group switch), which
  // made the indicator show nothing while a model was actually in use.
  const sessionGroup = useConfigStore((s) =>
    activeSessionConfigGroupId ? s.configGroups.find((g) => g.id === activeSessionConfigGroupId) : undefined
  )
  // Provider shown next to the model. With a conversation open it must be the
  // conversation's OWN group — the global pick can lag behind (startup restore,
  // a group that was just disabled), which read as "the wrong provider/model".
  const shownConfigGroup = sessionGroup ?? activeConfigGroup
  // Same fallback chain the chat loop uses — without the global group's default
  // model leaking into a conversation that belongs to another provider.
  const model = activeSessionModel || sessionGroup?.defaultModel || (activeSessionConfigGroupId ? '' : activeConfigGroup?.defaultModel) || ''
  const modelInfo = models.find((m) => m.id === model)
  // Hand-configured ids (relay aliases like `grok/auto`) may not be in the
  // provider's list — keep the current selection visible as a row.
  const currentUnlisted = isCurrentModelUnlisted(models, model)
  const modelChoices = useMemo(() => withCurrentModel(models, model), [models, model])

  // Live diagnostics counts (replaces the previously hardcoded 0 / 0)
  const problems = useProblemsStore((s) => s.problems)
  const errorCount = problems.filter((p) => p.severity === 'error').length
  const warningCount = problems.filter((p) => p.severity === 'warning').length
  const openProblems = () => useProblemsStore.getState().setOpen(true)

  const encodings = ['UTF-8', 'GBK', 'GB2312', 'GB18030', 'ASCII', 'ISO-8859-1', 'UTF-16']

  return (
    <div className="h-[28px] text-nova-text-muted text-[12px] flex items-center px-3 select-none shrink-0 rounded-xl glass-flat">
      {/* Left side */}
      <div className="flex items-center gap-3">
        {/* Git branch — or an explicit "no git" indicator when the current
            project isn't a git repo / git isn't available */}
        {gitBranch ? (
          <div className="relative" ref={branchMenuRef}>
            <button
              className="flex items-center gap-1 opacity-90 hover:opacity-100 cursor-pointer px-1.5 rounded-full hover:bg-nova-hover"
              onClick={() => { setShowBranchMenu(!showBranchMenu); if (!showBranchMenu) fetchBranches() }}
              title={t('statusBar.switchBranch')}
            >
              <span className="w-1.5 h-1.5 rounded-full" style={{ background: '#22c55e' }} />
              {gitBranch}
            </button>
            {showBranchMenu && branches.length > 0 && (
              <div className="absolute bottom-full left-0 mb-1 glass-panel rounded-lg py-1 min-w-[150px] z-50 max-h-[200px] overflow-y-auto">
                {branches.map((branch) => (
                  <button
                    key={branch}
                    className={`w-full text-left px-3 py-1.5 text-xs hover:bg-nova-accent/15 flex items-center gap-2 ${
                      branch === gitBranch ? 'text-nova-accent font-medium' : 'text-nova-text-secondary'
                    }`}
                    onClick={() => handleCheckout(branch)}
                  >
                    {branch === gitBranch && <span>✓</span>}
                    <span className="truncate">{branch}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <span className="flex items-center gap-1 opacity-70" title="当前项目不是 Git 仓库或未检测到 Git">
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <path d="M4.9 4.9l14.2 14.2" />
            </svg>
            无git环境
          </span>
        )}

        {/* Separator */}
        <div className="w-px h-3.5" style={{ background: 'var(--border)' }} />

        {/* Errors — click to open the Problems panel */}
        <button
          className="flex items-center gap-1 cursor-pointer hover:bg-nova-hover"
          style={{ background: errorCount > 0 ? 'rgba(244,135,113,0.9)' : undefined, padding: '0 5px', borderRadius: 2 }}
          onClick={openProblems}
          title={t('statusBar.problems')}
        >
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>
          {errorCount}
        </button>

        {/* Warnings — click to open the Problems panel */}
        <button
          className="flex items-center gap-1 cursor-pointer hover:bg-nova-hover"
          style={{ background: warningCount > 0 ? 'rgba(204,167,0,0.9)' : undefined, padding: '0 5px', borderRadius: 2 }}
          onClick={openProblems}
          title={t('statusBar.problems')}
        >
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
          {warningCount}
        </button>
      </div>

      {/* Right side */}
      <div className="flex items-center gap-3 ml-auto">
        {/* no-limits 指示器：只在开启时出现，点开设置里的开关分区 */}
        {noLimitsActive && (
          <button
            type="button"
            onClick={() => useUIStore.getState().openSettings({ tab: 'nolimits' })}
            title={describeNoLimits(noLimitsConfig)}
            className="flex items-center gap-1 px-1.5 rounded text-nova-accent hover:bg-nova-accent/15"
          >
            <span className="w-1.5 h-1.5 rounded-full" style={{ background: 'var(--accent)' }} />
            no-limits
          </button>
        )}

        {/* Auto-update indicator */}
        {updateState !== 'idle' && (
          <span
            className="flex items-center gap-1 px-1.5 rounded hover:bg-nova-hover cursor-pointer"
            onClick={
              updateState === 'available' ? handleDownloadUpdate
              : updateState === 'downloaded' ? handleInstallUpdate
              : updateState === 'error' ? handleCheckUpdate
              : undefined
            }
            title={t('statusBar.autoUpdate')}
          >
            {updateState === 'checking' && t('statusBar.checking')}
            {updateState === 'available' && t('statusBar.updateAvailable', { version: newVersion || '' })}
            {updateState === 'downloading' && t('statusBar.downloading', { percent: Math.round(downloadPercent) })}
            {updateState === 'downloaded' && t('statusBar.restartInstall')}
            {updateState === 'error' && `⚠ ${updateError || t('statusBar.updateFailed')}`}
          </span>
        )}

        {cursorPosition && (
          <span className="opacity-90">
            {t('statusBar.lineCol', { line: cursorPosition.line, col: cursorPosition.column })}
          </span>
        )}

        {activeFileEncoding && (
          <>
            {/* Encoding selector */}
            <div className="relative" ref={encodingMenuRef}>
              <button
                className="opacity-90 hover:opacity-100 cursor-pointer px-1 rounded hover:bg-nova-hover"
                onClick={() => setShowEncodingMenu(!showEncodingMenu)}
                title={t('statusBar.switchEncoding')}
              >
                {activeFileEncoding.toUpperCase()}
              </button>
              {showEncodingMenu && (
                <div className="absolute bottom-full left-0 mb-1 glass-panel rounded-lg py-1 min-w-[120px] z-50">
                  {encodings.map((enc) => (
                    <button
                      key={enc}
                      className={`w-full text-left px-3 py-1.5 text-xs hover:bg-nova-accent/15 ${
                        activeFileEncoding?.toUpperCase() === enc ? 'text-nova-accent font-medium' : 'text-nova-text-secondary'
                      }`}
                      onClick={() => {
                        // Re-encode this file with the chosen encoding on next save
                        if (activeFilePath) {
                          useEditorStore.getState().setFileEncoding(activeFilePath, enc.toLowerCase())
                        }
                        setShowEncodingMenu(false)
                      }}
                    >
                      {enc}
                      {activeFileEncoding?.toUpperCase() === enc && ' ✓'}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <span className="opacity-90">{activeFileLineEnding === 'crlf' ? 'CRLF' : 'LF'}</span>

            <span className="opacity-90">{t('statusBar.spaces', { count: preferences.tabSize })}</span>
          </>
        )}

        {/* Config group switcher — follows the CONVERSATION's provider, not the
            global pick: a conversation is what will actually run next. */}
        {selectableConfigGroups.length > 0 && (
          <div className="relative" ref={configMenuRef}>
            <button
              className="flex items-center gap-1 opacity-90 hover:opacity-100 cursor-pointer px-1 rounded hover:bg-nova-hover max-w-[140px]"
              onClick={() => setShowConfigMenu(!showConfigMenu)}
              title={t('statusBar.switchConfigGroup')}
            >
              <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: shownConfigGroup?.color || '#3b82f6' }} />
              <span className="truncate">
                {shownConfigGroup
                  ? shownConfigGroup.name?.trim() || t('statusBar.unnamedGroup')
                  : t('statusBar.notConfigured')}
              </span>
            </button>
            {showConfigMenu && (
              <div className="absolute bottom-full right-0 mb-1 glass-panel rounded-lg py-1 min-w-[160px] z-50 max-h-[240px] overflow-y-auto">
                {selectableConfigGroups.map((g) => (
                  <button
                    key={g.id}
                    className={`w-full text-left px-3 py-1.5 text-xs hover:bg-nova-accent/15 flex items-center gap-2 ${
                      g.id === shownConfigGroup?.id ? 'text-nova-accent font-medium' : 'text-nova-text-secondary'
                    }`}
                    onClick={() => {
                      setActiveConfigGroup(g.id)
                      // Switching provider is a change OF THIS CONVERSATION —
                      // bind it (and its model) right away so the model pill,
                      // the list and the next request all agree.
                      const sid = useChatStore.getState().activeSessionId
                      if (sid) useChatStore.getState().switchSessionProvider(sid, g.id)
                      setShowConfigMenu(false)
                    }}
                  >
                    {/* 固定宽度勾位：不加空位时「✓」会把文字挤成两列，看起来像
                        两条不同缩进的列表。 */}
                    <span className="w-3 shrink-0 text-[10px]">{g.id === shownConfigGroup?.id ? '✓' : ''}</span>
                    <span className="truncate">{g.name?.trim() || t('statusBar.unnamedGroup')}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* AI model indicator — clickable to switch model. Rendered whenever a
            provider exists, even before any model is resolved: previously the
            whole control vanished (`model && …`) for providers without a
            defaultModel, leaving the user nothing to click in the bottom-right. */}
        {(model || configGroups.length > 0) && (
          <div className="relative" ref={modelMenuRef}>
            <button
              className="flex items-center gap-1 opacity-90 hover:opacity-100 cursor-pointer px-1 rounded hover:bg-nova-hover"
              onClick={toggleModelPicker}
              title={t('chat.selectModel')}
            >
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ background: model ? '#4ade80' : 'rgba(148,163,184,0.5)' }}
              />
              <span className="truncate max-w-[140px]">
                {modelInfo?.alias?.trim() || model || t('chat.selectModel')}
              </span>
              <span className="text-[11px] opacity-50">▾</span>
            </button>
            {showModelPicker && (
              <div className="absolute bottom-full right-0 mb-1 glass-panel rounded-lg py-1 min-w-[240px] max-w-[340px] z-50 max-h-[300px] overflow-y-auto">
                {/* 列表归属的提供商上下文 —— 会话绑定的组可能与全局激活组不一致 */}
                {activeConfigGroup && (
                  <div className="flex items-center gap-1.5 px-3 py-1.5 mb-1 border-b" style={{ borderColor: 'var(--border)' }}>
                    <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: activeConfigGroup.color || '#3b82f6' }} />
                    <span className="text-[10px] font-semibold text-nova-text-secondary truncate flex-1">
                      {activeConfigGroup.name?.trim() || t('statusBar.unnamedGroup')}
                    </span>
                    {models.length > 0 && (
                      <span className="text-[11px] text-nova-text-muted shrink-0">
                        {t('statusBar.modelsCount', { count: models.length })}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => fetchModels(activeConfigGroupId ?? undefined, { force: true })}
                      disabled={isLoadingModels}
                      title={t('statusBar.refetchModels')}
                      aria-label={t('statusBar.refetchModels')}
                      className="shrink-0 p-0.5 rounded cursor-pointer text-nova-text-muted hover:text-nova-text-primary hover:bg-nova-hover disabled:opacity-50 transition-colors"
                    >
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={isLoadingModels ? 'animate-spin' : ''}>
                        <polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
                      </svg>
                    </button>
                  </div>
                )}

                {/* 拉取中 —— fetchModels 重试时不清空旧列表，列表与 spinner 可并存 */}
                {isLoadingModels && (
                  <div className="flex items-center gap-2 px-3 py-2.5 text-[11px] text-nova-text-muted">
                    <span
                      className="w-3 h-3 rounded-full animate-spin shrink-0"
                      style={{ border: '2px solid rgba(59,130,246,0.25)', borderTopColor: '#3b82f6' }}
                    />
                    {t('statusBar.fetchingModels')}
                  </div>
                )}

                {/* 拉取失败 —— 显示错误并允许重试，而不是只留一句「未配置」 */}
                {!isLoadingModels && modelsError && (
                  <div className="flex items-center gap-2 px-3 py-2 text-[11px]" style={{ color: '#ef4444' }}>
                    <span className="flex-1 min-w-0 truncate">{t('statusBar.fetchModelsFailed')}: {modelsError}</span>
                    <button
                      className="shrink-0 px-2 py-0.5 rounded cursor-pointer hover:opacity-80 transition-opacity"
                      style={{ background: 'rgba(239,68,68,0.15)' }}
                      onClick={() => fetchModels(activeConfigGroupId ?? undefined, { force: true })}
                    >
                      {t('statusBar.retry')}
                    </button>
                  </div>
                )}

                {/* 空列表兜底 —— 提供商返回了空列表（无错误）时可手动重新获取 */}
                {!isLoadingModels && !modelsError && models.length === 0 && (
                  <>
                    <div className="px-3 pt-1 pb-1 text-[10px] text-nova-text-muted">{t('statusBar.notConfigured')}</div>
                    <button
                      className="w-full text-left px-3 py-2 text-[11px] text-nova-accent hover:bg-nova-hover cursor-pointer transition-colors"
                      onClick={() => fetchModels(activeConfigGroupId ?? undefined, { force: true })}
                    >
                      ↻ {t('statusBar.refetchModels')}
                    </button>
                  </>
                )}

                {modelChoices.length > 0 &&
                  modelChoices
                    .slice()
                    .sort((a, b) => {
                      // The not-listed current model stays first — it is the
                      // one the next request will use.
                      if (currentUnlisted) {
                        if (a.id === model) return -1
                        if (b.id === model) return 1
                      }
                      if (a.isFavorite && !b.isFavorite) return -1
                      if (!a.isFavorite && b.isFavorite) return 1
                      return a.id.localeCompare(b.id)
                    })
                    .map((m) => (
                      <button
                        key={m.id}
                        title={m.id === model && currentUnlisted ? t('models.notListedHint') : undefined}
                        className={`w-full text-left px-3 py-1.5 text-xs hover:bg-nova-accent/15 flex items-center gap-2 ${
                          m.id === model ? 'text-nova-accent font-semibold' : 'text-nova-text-secondary'
                        }`}
                        onClick={() => {
                          const sid = useChatStore.getState().activeSessionId
                          // 弹窗展示的是「当前激活提供商」的模型列表：选中时把会话一并
                          // 绑定到该提供商。此前用 session.configGroupId 会导致把 A 家的
                          // 模型 ID 留在 B 家会话上（仍用旧 key 请求 → 401）。
                          const gid = activeConfigGroupId || activeSessionConfigGroupId
                          if (gid) {
                            setLastModelForGroup(gid, m.id)
                            if (sid) useChatStore.getState().updateSessionModel(sid, m.id, gid)
                          }
                          setShowModelPicker(false)
                        }}
                      >
                        {m.id === model && <span className="text-[10px]">✓</span>}
                        {m.isFavorite && <span className="text-[10px]">⭐</span>}
                        <span className="truncate">{m.alias?.trim() || m.id}</span>
                      </button>
                    ))}
              </div>
            )}
          </div>
        )}

        {/* Context usage — always-visible ring + percentage. Click opens the
            breakdown; the raw token count alone never told anyone whether they
            were near the window limit. */}
        {contextUsage && (
          <div className="relative" ref={usageMenuRef}>
            <button
              type="button"
              className="flex items-center gap-1 opacity-90 hover:opacity-100 cursor-pointer px-1.5 py-0.5 rounded hover:bg-nova-hover"
              onClick={() => setShowUsagePopover((v) => !v)}
              aria-label={t('context.usage.aria', {
                percent: contextUsage.percent,
                used: contextUsage.used.toLocaleString(),
                window: contextUsage.window.toLocaleString(),
              })}
              title={t('context.usage.tip')}
            >
              <ContextUsageRing percent={contextUsage.percent} level={contextUsage.level} size={12} stroke={2} />
              <span
                className={`font-mono tabular-nums ${contextUsage.level === 'critical' ? 'text-error-text' : contextUsage.level === 'warning' ? 'text-warning-text' : ''}`}
              >
                {contextUsage.percent}%
              </span>
              <span className="font-mono tabular-nums opacity-70 hidden lg:inline">
                {formatTokenCount(contextUsage.used)}/{formatTokenCount(contextUsage.window)}
              </span>
            </button>
            {showUsagePopover && (
              <ContextBreakdownPopover
                usage={contextUsage}
                placement="above"
                align="right"
                onClose={() => setShowUsagePopover(false)}
              />
            )}
          </div>
        )}

        {/* App version — click to check for updates */}
        {appVersion && (
          <span
            className="opacity-70 hover:opacity-100 cursor-pointer"
            title={t('statusBar.checkUpdate')}
            onClick={handleCheckUpdate}
          >
            {appVersion}
          </span>
        )}
      </div>
    </div>
  )
}
