/**
 * Welcome hub — the launch pad a new conversation starts on.
 *
 * Six blocks, each answering one question, in the order a person actually
 * asks them: where am I → which project will this run in → what do I want →
 * what else can I start → what if I have no idea → is my environment usable.
 * Every block hides itself when its data does not exist (no MCP config, no
 * context window) rather than rendering a placeholder that looks like data.
 *
 * Shown whenever the active conversation has no messages yet — i.e. right after
 * 新建会话 / 新建对话 / 空会话. Sending the first message turns it into a real
 * conversation and the normal chat panel takes over.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useChatStore, sessionMessageCount } from '@/stores/chatStore'
import { useConfigStore } from '@/stores/configStore'
import { useUIStore } from '@/stores/uiStore'
import { useI18n } from '@/i18n/useI18n'
import { useImageAttachments } from '@/hooks/useImageAttachments'
import { basename, isPathInside, makeFileLink } from '@/utils/fileRefs'
import { useWelcomeEnv, useWelcomeProjects } from './useWelcomeData'
import { useWelcomeModelPicker } from './useWelcomeModelPicker'
import { projectName, type WelcomeProjectSummary } from './welcomeUtils'
import ProjectContextBar from './ProjectContextBar'
import WelcomeComposer from './WelcomeComposer'
import WelcomeModelPicker from './WelcomeModelPicker'
import ActionRow from './ActionRow'
import StarterRail from './StarterRail'
import EnvLine from './EnvLine'
import { WarningIcon } from './WelcomeIcons'

/** Project the next conversation should be created in. Mirrors the design
 *  rule: the active (still unused) session's project first, then the workspace
 *  being browsed, then the most recently known project. */
function resolveInitialProjectPath(): string | null {
  const chat = useChatStore.getState()
  const active = chat.sessions.find((s) => s.id === chat.activeSessionId)
  if (active?.projectPath) return active.projectPath
  const ui = useUIStore.getState()
  return ui.rootPath ?? ui.recentProjects[0] ?? null
}

export default function WelcomeHub() {
  const t = useI18n()
  const env = useWelcomeEnv()
  const projects = useWelcomeProjects()
  const activeSessionProject = useChatStore(
    (s) => (s.activeSessionId ? s.sessions.find((x) => x.id === s.activeSessionId)?.projectPath ?? null : null),
  )

  // Which project the first message will be created in. Opening / switching it
  // never rewrites a real conversation — only the unused session behind this
  // page changes its owner (see rebindPendingSessionProject).
  const [selectedPath, setSelectedPath] = useState<string | null>(resolveInitialProjectPath)
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  // A screenshot can be the whole request before a session exists, so the
  // launch pad stages images exactly like the chat composer does.
  const { images, addImageFiles, removeImage, clearImages } = useImageAttachments()
  const addImages = useCallback((files: File[]) => { void addImageFiles(files) }, [addImageFiles])
  const [contextFiles, setContextFiles] = useState<string[]>([])
  /** path → isDirectory, resolved lazily via fs:stat so chips show a folder
   *  icon and the sent markdown link gets a trailing slash. */
  const [dirMap, setDirMap] = useState<Record<string, boolean>>({})
  const composerRef = useRef<HTMLDivElement>(null)
  // Model choice belongs to the page, not to Settings: the picker edits the
  // same "last model per provider" slot a new session is seeded from.
  const modelPicker = useWelcomeModelPicker()
  const modelChipRef = useRef<HTMLButtonElement>(null)

  // Another entry point may bind a new empty session to a different project
  // while this page stays mounted (e.g. 项目卡片 → 新建对话): follow it.
  useEffect(() => {
    if (activeSessionProject) setSelectedPath(activeSessionProject)
  }, [activeSessionProject])

  const selectedProject = useMemo<WelcomeProjectSummary | null>(() => {
    if (!selectedPath) return null
    const known = projects.find((p) => p.path === selectedPath)
    if (known) return known
    // The workspace can be open without being in the recent list yet — show it
    // anyway instead of pretending nothing is selected.
    return {
      path: selectedPath,
      name: projectName(selectedPath),
      lastOpened: 0,
      sessionCount: 0,
      lastSession: null,
    }
  }, [projects, selectedPath])

  // The resume card was removed from this page: the sidebar already lists every
  // conversation, and a duplicate "continue" row on the launch pad was noise
  // (the user's call). Project switching stays in the context bar above.

  /** Point the pending (unused) session at `path` and make the workspace real.
   *  With no active session nothing is rebound — send() creates it lazily. */
  const bindPendingSession = useCallback((path: string | null) => {
    const chat = useChatStore.getState()
    const active = chat.sessions.find((s) => s.id === chat.activeSessionId)
    if (active && sessionMessageCount(active) === 0 && active.messagesLoaded !== false) {
      chat.rebindPendingSessionProject(active.id, path ?? undefined)
    }
    if (path) useUIStore.getState().setRootPath(path)
  }, [])

  const selectProject = useCallback(
    (path: string) => {
      setSelectedPath(path)
      setSwitcherOpen(false)
      bindPendingSession(path)
    },
    [bindPendingSession],
  )

  const openFolder = useCallback(async () => {
    const path = await window.electronAPI.openFolder()
    if (!path) return
    setSwitcherOpen(false)
    setSelectedPath(path)
    bindPendingSession(path)
  }, [bindPendingSession])

  /** Remove a project from the welcome page. The pending empty session is just
   *  re-bound to the next project; a real conversation keeps its existing
   *  roll-away behavior (never silently rewritten). */
  const removeProjectFromList = useCallback(
    (path: string) => {
      const chat = useChatStore.getState()
      const active = chat.sessions.find((s) => s.id === chat.activeSessionId)
      const pending = active && sessionMessageCount(active) === 0 && active.messagesLoaded !== false
      const next = projects.find((p) => p.path !== path)?.path ?? null

      useUIStore.getState().removeProject(path)
      if (pending && active?.projectPath === path) {
        setSelectedPath(next)
        bindPendingSession(next)
      } else {
        chat.rollActiveSessionAwayFrom(path)
        if (selectedPath === path) setSelectedPath(next)
      }
      setSwitcherOpen(false)
    },
    [bindPendingSession, projects, selectedPath],
  )

  const removeContextFile = useCallback((path: string) => {
    setContextFiles((prev) => prev.filter((p) => p !== path))
    setDirMap((m) => {
      const { [path]: _drop, ...rest } = m
      return rest
    })
  }, [])

  /** Attach dropped files as chips. A path dragged out of the app's own file
   *  tree is already visible to the user, so `trusted` skips the native
   *  permission dialog; OS drops outside the selected project still need the
   *  same one-time read grant the chat composer asks for. */
  const addContextFiles = useCallback(async (paths: string[], opts?: { trusted?: boolean }) => {
    const root = selectedPath ?? useUIStore.getState().rootPath ?? ''
    const unique = [...new Set(paths.filter(Boolean))]
    if (unique.length === 0) return

    let keep = unique
    if (!opts?.trusted) {
      // The session's project edit mode shapes the native permission dialog
      // (per-file vs. with a session-wide option); it never grants anything.
      const editMode = useChatStore.getState().getActiveSession()?.projectEditMode || 'confirm_before_change'
      const granted = new Set<string>()
      for (const p of unique) {
        if (isPathInside(p, root)) {
          granted.add(p)
          continue
        }
        let ok = false
        try {
          ok = await window.electronAPI.requestFileTrust(p, editMode)
        } catch {
          ok = false
        }
        if (!ok) {
          useUIStore.getState().showNotification(t('chat.fileTrustDenied', { name: basename(p) }), 'warning')
          continue
        }
        granted.add(p)
      }
      keep = unique.filter((p) => granted.has(p))
    }
    if (keep.length === 0) return

    setContextFiles((prev) => [...new Set([...prev, ...keep])])
    for (const p of keep) {
      if (!isPathInside(p, root)) continue
      window.electronAPI
        .stat(p)
        .then((s) => {
          if (!s?.isDirectory) return
          setDirMap((m) => (m[p] ? m : { ...m, [p]: true }))
        })
        .catch(() => { /* unreadable — stays a file chip */ })
    }
  }, [selectedPath, t])

  // A session is created lazily on the first send — opening the app must not
  // litter the session list with empty conversations. An image or an attached
  // file alone counts as a message: "what is this?" is often implicit.
  const send = useCallback(async () => {
    const text = input.trim()
    // Attached files travel as markdown links (same as the chat composer):
    // [name](./relative/path) inside the project, [name](abs) outside.
    const root = selectedPath ?? ''
    const links = contextFiles.map((f) => makeFileLink(f, root, dirMap[f] === true))
    const content = [text, links.join('  ')].filter(Boolean).join('  ')
    if ((!content && images.length === 0) || sending) return

    const configId = useConfigStore.getState().activeConfigGroupId
    if (!configId) {
      useUIStore.getState().openSettings()
      return
    }

    setSending(true)
    try {
      const chat = useChatStore.getState()
      const active = chat.sessions.find((s) => s.id === chat.activeSessionId)
      let sessionId: string
      if (active && sessionMessageCount(active) === 0 && active.messagesLoaded !== false) {
        // The page owns this unused conversation — make sure it starts in the
        // project the user actually has selected right now.
        chat.rebindPendingSessionProject(active.id, selectedPath ?? undefined)
        sessionId = active.id
      } else {
        sessionId = chat.createSession(configId, selectedPath ?? undefined)
      }
      setInput('')
      setContextFiles([])
      setDirMap({})
      clearImages()
      await useChatStore.getState().sendMessage(sessionId, content, contextFiles, images)
    } finally {
      setSending(false)
    }
  }, [input, images, sending, selectedPath, contextFiles, dirMap, clearImages])

  const fill = useCallback((text: string) => {
    setInput(text)
    composerRef.current?.querySelector('textarea')?.focus()
  }, [])

  const openModelSettings = useCallback(() => {
    useUIStore.getState().openSettings()
  }, [])

  const greeting = useMemo(
    () => (env.modelConfigured ? t('welcome.greetingReturn') : t('welcome.greetingFirstRun')),
    [env.modelConfigured, t],
  )

  return (
    <div className="w-full flex-1 min-w-0 h-full min-h-0 overflow-auto flex flex-col px-6 py-6">
      <div className="my-auto w-full max-w-[760px] mx-auto flex flex-col gap-7">
        {/* ① Where am I */}
        <header className="flex flex-col gap-1">
          <h1 className="text-[24px] font-semibold tracking-[-0.01em] text-nova-text-primary">
            {greeting}
          </h1>
          {!env.modelConfigured && (
            <p className="text-[13px] text-nova-text-muted">{t('welcome.firstRunHint')}</p>
          )}
        </header>

        {/* ② Which project will this conversation run in */}
        <ProjectContextBar
          project={selectedProject}
          projects={projects}
          open={switcherOpen}
          onToggle={() => {
            // Nothing to choose from — go straight to the folder picker.
            if (projects.length === 0) void openFolder()
            else setSwitcherOpen((open) => !open)
          }}
          onClose={() => setSwitcherOpen(false)}
          onSelect={selectProject}
          onOpenFolder={() => void openFolder()}
          onRemove={removeProjectFromList}
        />

        {/* ③ The anchor: describe the goal */}
        <div ref={composerRef} className="flex flex-col gap-2.5">
          {!env.modelConfigured && (
            <div className="flex items-center gap-2 h-10 px-3.5 rounded-xl border border-orange-500/30 bg-orange-500/[0.06]">
              <WarningIcon className="w-4 h-4 text-orange-500" />
              <span className="flex-1 min-w-0 text-[12.5px] text-nova-text-secondary truncate">
                {t('welcome.notice.modelMissing')}
              </span>
              <button
                type="button"
                onClick={openModelSettings}
                className="shrink-0 h-7 px-3 rounded-md bg-nova-accent text-white text-[11.5px] font-medium hover:brightness-110 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nova-accent/40"
              >
                {t('welcome.notice.configure')}
              </button>
            </div>
          )}

          <WelcomeComposer
            value={input}
            onChange={setInput}
            onSubmit={() => void send()}
            modelLabel={modelPicker.label}
            modelConfigured={env.modelConfigured}
            onToggleModelPicker={modelPicker.toggle}
            modelPickerOpen={modelPicker.open}
            modelChipRef={modelChipRef}
            projectName={selectedProject?.name ?? ''}
            onOpenProjectSwitcher={() => setSwitcherOpen(true)}
            images={images}
            onAddImages={addImages}
            onRemoveImage={removeImage}
            contextFiles={contextFiles}
            rootPath={selectedPath ?? ''}
            onAddContextFiles={addContextFiles}
            onRemoveContextFile={removeContextFile}
            autoFocus
          />
        </div>

        {/* ④ What else can I start */}
        <ActionRow />

        {/* ⑤ What if I have no idea yet */}
        <StarterRail onPick={fill} />

        {/* ⑥ Is this environment usable */}
        <EnvLine env={env} />
      </div>

      {/* Model picker floats above the page (portalled, fixed) so the launch
          pad never reflows when it opens. */}
      {modelPicker.open && (
        <WelcomeModelPicker
          anchorRef={modelChipRef}
          groups={modelPicker.groups}
          group={modelPicker.group}
          currentModelId={modelPicker.modelId}
          models={modelPicker.models}
          isLoading={modelPicker.isLoading}
          error={modelPicker.error}
          onSelectGroup={modelPicker.selectGroup}
          onSelectModel={modelPicker.selectModel}
          onToggleFavorite={modelPicker.toggleFavorite}
          onRefresh={modelPicker.refresh}
          onOpenSettings={modelPicker.openSettings}
          onClose={modelPicker.close}
        />
      )}
    </div>
  )
}
