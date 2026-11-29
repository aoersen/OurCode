/**
 * Model choice for the welcome hub.
 *
 * Before the first message there is often no session to hold the choice, so
 * the hub owns it here: the pick is written to the same "last model per
 * provider" slot a new session is seeded from, and re-applied to the pending
 * (still empty) session when one is already open. Chip label, the first
 * request and later conversations therefore all agree on one model — the
 * first version of this screen only ever showed the provider's default and
 * bounced the user into Settings to change anything.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { getLastModelForGroup, setLastModelForGroup, isConfigGroupEnabled, useConfigStore } from '@/stores/configStore'
import { useChatStore, sessionMessageCount } from '@/stores/chatStore'
import { useUIStore } from '@/stores/uiStore'
import type { ApiConfigGroup, ModelInfo } from '@/types'

export interface WelcomeModelPicker {
  groups: ApiConfigGroup[]
  /** Provider the next message will run on (null = nothing configured yet). */
  group: ApiConfigGroup | null
  /** Model that will answer the first message ('' when unknown). */
  modelId: string
  /** "72中转 · deepseek-flash" — the composer chip label. */
  label: string
  /** Models of the active provider. */
  models: ModelInfo[]
  isLoading: boolean
  error: string | null
  open: boolean
  toggle: () => void
  close: () => void
  selectGroup: (groupId: string) => void
  selectModel: (modelId: string) => void
  toggleFavorite: (modelId: string) => void
  refresh: () => void
  openSettings: () => void
}

export function useWelcomeModelPicker(): WelcomeModelPicker {
  const allGroups = useConfigStore((s) => s.configGroups)
  // 停用的配置不参与首条消息的提供商选择（与聊天面板/状态栏一致）。
  const groups = useMemo(() => allGroups.filter(isConfigGroupEnabled), [allGroups])
  const activeConfigGroupId = useConfigStore((s) => s.activeConfigGroupId)
  const models = useConfigStore((s) => s.models)
  const isLoading = useConfigStore((s) => s.isLoadingModels)
  const error = useConfigStore((s) => s.modelsError)
  const toggleFavorite = useConfigStore((s) => s.toggleFavorite)

  // The empty conversation behind this page, if any: it is what the first
  // message will actually run in, so its own model wins over the defaults.
  const pendingSession = useChatStore((s) => {
    const session = s.activeSessionId ? s.sessions.find((x) => x.id === s.activeSessionId) : undefined
    return session && sessionMessageCount(session) === 0 && session.messagesLoaded !== false ? session : undefined
  })

  const [open, setOpen] = useState(false)
  // Kept separately from the session because there may be no session yet (it
  // is created lazily on the first send) — without it the chip would keep
  // showing the provider default after a pick.
  const [picked, setPicked] = useState<{ groupId: string; modelId: string } | null>(null)

  const group = useMemo(
    () => groups.find((g) => g.id === activeConfigGroupId) ?? null,
    [groups, activeConfigGroupId],
  )
  const groupId = group?.id ?? null

  const modelId = useMemo(() => {
    if (!group) return ''
    if (picked && picked.groupId === group.id) return picked.modelId
    // A pending session created elsewhere (or restored) already carries the
    // model it will run with.
    if (pendingSession?.configGroupId === group.id && pendingSession.model) return pendingSession.model
    return getLastModelForGroup(group.id) || group.defaultModel || ''
  }, [group, picked, pendingSession])

  // Startup only restores the config groups — the model list is fetched on
  // demand, so the first open would otherwise show "no models" on an install
  // that never opened the chat panel's selector.
  useEffect(() => {
    if (!open) return
    const cfg = useConfigStore.getState()
    if (cfg.models.length === 0 && !cfg.isLoadingModels && !cfg.modelsError) void cfg.fetchModels()
  }, [open])

  /** Point the unused conversation at this provider+model. A conversation with
   *  messages keeps its own choice — changing it silently would misrepresent
   *  what already ran. */
  const applyToPendingSession = useCallback((nextGroupId: string, nextModelId: string) => {
    const chat = useChatStore.getState()
    const session = chat.sessions.find((x) => x.id === chat.activeSessionId)
    if (session && sessionMessageCount(session) === 0 && session.messagesLoaded !== false) {
      chat.updateSessionModel(session.id, nextModelId, nextGroupId)
    }
  }, [])

  const selectModel = useCallback(
    (nextModelId: string) => {
      if (!groupId || !nextModelId) return
      setLastModelForGroup(groupId, nextModelId)
      setPicked({ groupId, modelId: nextModelId })
      applyToPendingSession(groupId, nextModelId)
      setOpen(false)
    },
    [applyToPendingSession, groupId],
  )

  const selectGroup = useCallback(
    (nextGroupId: string) => {
      const cfg = useConfigStore.getState()
      const next = cfg.configGroups.find((g) => g.id === nextGroupId)
      if (!next || next.id === cfg.activeConfigGroupId) return
      // Persists the global active group and refetches its model list.
      cfg.setActiveConfigGroup(next.id)
      // The old model id belongs to the old provider — binding it to the new
      // group would 404 on send. Fall back to this group's own default.
      const nextModel = getLastModelForGroup(next.id) || next.defaultModel || ''
      setPicked(nextModel ? { groupId: next.id, modelId: nextModel } : null)
      applyToPendingSession(next.id, nextModel)
    },
    [applyToPendingSession],
  )

  const refresh = useCallback(() => {
    const cfg = useConfigStore.getState()
    void cfg.fetchModels(cfg.activeConfigGroupId ?? undefined, { force: true })
  }, [])

  const toggle = useCallback(() => setOpen((value) => !value), [])
  const close = useCallback(() => setOpen(false), [])

  const openSettings = useCallback(() => {
    setOpen(false)
    useUIStore.getState().openSettings({ tab: 'api' })
  }, [])

  const label = useMemo(
    () => (group ? [group.name, modelId].filter(Boolean).join(' · ') : ''),
    [group, modelId],
  )

  return {
    groups,
    group,
    modelId,
    label,
    models,
    isLoading,
    error,
    open,
    toggle,
    close,
    selectGroup,
    selectModel,
    toggleFavorite,
    refresh,
    openSettings,
  }
}
