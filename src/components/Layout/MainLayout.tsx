import { useEffect, useRef, useState, useCallback, lazy, Suspense } from 'react'
import { useShallow } from 'zustand/react/shallow'
import TitleBar from './TitleBar'
import StatusBar from './StatusBar'
import Sidebar from '../Sidebar/Sidebar'
import TabBar from '../Editor/TabBar'
import ChatPanel from '../ChatPanel/ChatPanel'
import WelcomeHub from '../Welcome/WelcomeHub'
import ContextMenu from '../Common/ContextMenu'
import NotificationToasts from '../Common/NotificationToasts'
import UnsavedDialog from '../Common/UnsavedDialog'
import UpdateDialog from '../Common/UpdateDialog'
import { useProblemsStore } from '@/stores/problemsStore'
import { useRecentFilesStore } from '@/stores/recentFilesStore'
import { useDebugStore } from '@/stores/debugStore'
import { useEditorStore } from '@/stores/editorStore'
import { useUIStore } from '@/stores/uiStore'
import { useChatStore, sessionMessageCount } from '@/stores/chatStore'
import { useUpdateStore } from '@/stores/updateStore'
import { useShortcutStore, matchesShortcut } from '@/stores/shortcutStore'
import { executeCommand } from '@/services/commands/commandRegistry'
import { IS_OFFICE } from '@/utils/windowMode'

/**
 * Heavy surfaces are code-split. The editor chunk alone pulls Monaco (~9 MB
 * with its language contributions), the terminal pulls xterm, and the office
 * view + settings/skills dialogs are only reachable through explicit actions.
 * Statically importing them put everything in the first-paint chunk, so a
 * fresh window spent hundreds of ms parsing UI the user wasn't looking at.
 */
const EditorContainer = lazy(() => import('../Editor/EditorContainer'))
const TerminalPanel = lazy(() => import('../Terminal/TerminalPanel'))
const ProblemsPanel = lazy(() => import('../Editor/ProblemsPanel'))
const DebugPanel = lazy(() => import('../Editor/DebugPanel'))
const RecentFilesModal = lazy(() => import('../Editor/RecentFilesModal'))
const SettingsModal = lazy(() => import('../Settings/SettingsModal'))
const ClawLoginDialog = lazy(() => import('../Claw/ClawLoginDialog'))
const CommandPalette = lazy(() => import('../CommandPalette/CommandPalette'))
const QuickOpen = lazy(() => import('../Sidebar/QuickOpen'))
const SkillRegistryModal = lazy(() => import('../Skills/SkillRegistryModal'))
const MemoryModal = lazy(() => import('../ChatPanel/MemoryModal'))
const OfficeView = lazy(() => import('../Office/OfficeView'))

/** Neutral placeholder while a lazily-loaded panel chunk is fetched/parsed. */
function PanelFallback() {
  return (
    <div className="h-full w-full flex items-center justify-center text-[11px] text-nova-text-muted">
      <span className="w-4 h-4 rounded-full border-2 border-nova-border border-t-nova-accent animate-spin" />
    </div>
  )
}

const COMPACT_BREAKPOINT = 1024
const NARROW_BREAKPOINT = 768

export default function MainLayout() {
  // Individual selectors: the layout must not re-render on every uiStore change
  // (notifications, context menus) or every editorStore keystroke/cursor move.
  const sidebarWidth = useUIStore((s) => s.sidebarWidth)
  const activeSidebarTab = useUIStore((s) => s.activeSidebarTab)
  const chatWidth = useUIStore((s) => s.chatWidth)
  const isChatVisible = useUIStore((s) => s.isChatVisible)
  const isTerminalVisible = useUIStore((s) => s.isTerminalVisible)
  const terminalHeight = useUIStore((s) => s.terminalHeight)
  const isCommandPaletteOpen = useUIStore((s) => s.isCommandPaletteOpen)
  const isQuickOpenOpen = useUIStore((s) => s.isQuickOpenOpen)
  const contextMenu = useUIStore((s) => s.contextMenu)
  const rootPath = useUIStore((s) => s.rootPath)
  const isEditorVisible = useUIStore((s) => s.isEditorVisible)
  const panelOrder = useEditorStore((s) => s.panelOrder)
  // 有标签打开时编辑器区域才显示（空 TabBar + 空编辑区不占位）；一旦打开文件
  // 就自动恢复。手动隐藏（toggleEditorVisible）仍优先——isEditorVisible 为
  // false 时无论有没有文件都不显示。
  // 注意判断依据是「各面板 tabOrder 里还有没有标签」，不是 openFiles 长度——
  // closeFile 只把文件移出所在面板的 tabOrder，openFiles 里仍保留（文件可能
  // 还在其它面板开着），用 openFiles 判断会让「关掉最后一个标签」后编辑器
  // 仍显示空框。
  const hasOpenTabs = useEditorStore((s) =>
    s.panelOrder.some((pid) => (s.panels[pid]?.tabOrder?.length ?? 0) > 0),
  )
  // A diff ("Open Changes" / source-control diff) is shown INSTEAD of a tab's
  // content, so the editor area has to mount for it even when nothing is open —
  // otherwise 查看变更 from the 文件变更历史 panel silently does nothing.
  const hasActiveDiff = useEditorStore((s) => !!s.activeDiff)
  const editorShown = isEditorVisible && (hasOpenTabs || hasActiveDiff)
  // 「新建会话」= 欢迎对话页：活跃会话还没有任何消息时，对话区呈现欢迎页
  // （项目归属 + 续接 + 输入卡 + 起手模板），首条消息发出后自动切回聊天面板。
  // 正在跑的会话不算空白（运行中可能暂时没有消息），仍显示聊天面板。
  // Primitive projection: selecting the whole session object re-rendered this
  // root layout on every message/tool-result append (the session object is
  // replaced on each update). We only need "is there one / is it hydrated / is
  // it empty", all of which are stable across message churn.
  const { hasActiveSession, activeSessionLoaded, activeSessionEmpty } = useChatStore(
    useShallow((s) => {
      const session = s.activeSessionId
        ? s.sessions.find((x) => x.id === s.activeSessionId) ?? null
        : null
      const loaded = session ? session.messagesLoaded !== false : true
      return {
        hasActiveSession: !!session,
        activeSessionLoaded: loaded,
        activeSessionEmpty: loaded && !!session && sessionMessageCount(session) === 0,
      }
    }),
  )
  const activeSessionRunning = useChatStore(
    (s) => !!s.activeSessionId && s.runningSessionIds.includes(s.activeSessionId),
  )
  const welcomeShown =
    !IS_OFFICE &&
    isChatVisible &&
    // A list-only session (messages not hydrated yet) is NOT an empty chat —
    // showing the welcome hub there would look like its history vanished.
    (!hasActiveSession || (activeSessionLoaded && activeSessionEmpty && !activeSessionRunning))
  const splitDirection = useEditorStore((s) => s.splitDirection)
  const splitRatios = useEditorStore((s) => s.splitRatios)
  const isProblemsOpen = useProblemsStore((s) => s.isOpen)
  const isRecentFilesOpen = useRecentFilesStore((s) => s.isOpen)
  const isDebugOpen = useDebugStore((s) => s.isOpen)
  const isMemoryManagerOpen = useUIStore((s) => s.isMemoryManagerOpen)
  const closeMemoryManager = useUIStore((s) => s.closeMemoryManager)
  const isSettingsOpen = useUIStore((s) => s.isSettingsOpen)
  const isSkillRegistryOpen = useUIStore((s) => s.isSkillRegistryOpen)
  // The "current project" follows the ACTIVE SESSION — memory scoping (and the
  // 当前项目 label) uses the active conversation's project, not the folder
  // being browsed in the sidebar file tree.
  const currentProjectPath = useChatStore((s) => s.sessions.find((x) => x.id === s.activeSessionId)?.projectPath ?? null)

  const [windowWidth, setWindowWidth] = useState(typeof window !== 'undefined' ? window.innerWidth : 1400)

  // Use refs for values accessed in the keyboard handler to avoid stale closures
  const isCommandPaletteOpenRef = useRef(isCommandPaletteOpen)
  const isQuickOpenOpenRef = useRef(isQuickOpenOpen)
  const contextMenuRef = useRef(contextMenu)
  const isChatVisibleRef = useRef(isChatVisible)
  useEffect(() => { isCommandPaletteOpenRef.current = isCommandPaletteOpen }, [isCommandPaletteOpen])
  useEffect(() => { isQuickOpenOpenRef.current = isQuickOpenOpen }, [isQuickOpenOpen])
  useEffect(() => { contextMenuRef.current = contextMenu }, [contextMenu])
  useEffect(() => { isChatVisibleRef.current = isChatVisible }, [isChatVisible])

  useEffect(() => {
    const handleResize = () => setWindowWidth(window.innerWidth)
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  // Auto-update wiring: fetch the app version once and subscribe to the
  // main-process update pushes. Single subscriber for the whole layout — the
  // status bar and the update dialog both read from the store.
  useEffect(() => {
    return useUpdateStore.getState().init()
  }, [])

  // While an HTML5 drag (file in the tree, message reorder, ...) is in flight,
  // disable the title bar's -webkit-app-region so the OS can't hijack the drag
  // into a window move — that made the whole interface "slide up" mid-drag.
  useEffect(() => {
    const onDragStart = () => document.body.classList.add('app-dragging')
    const onDragEnd = () => document.body.classList.remove('app-dragging')
    window.addEventListener('dragstart', onDragStart, true)
    window.addEventListener('dragend', onDragEnd, true)
    window.addEventListener('drop', onDragEnd, true)
    return () => {
      window.removeEventListener('dragstart', onDragStart, true)
      window.removeEventListener('dragend', onDragEnd, true)
      window.removeEventListener('drop', onDragEnd, true)
    }
  }, [])

  const isCompact = windowWidth < COMPACT_BREAKPOINT
  const isNarrow = windowWidth < NARROW_BREAKPOINT

  // 「一人公司」：整窗展示。注意这里**不卸载**常规工作区（编辑器/聊天/终端），
  // 而是把工作区隐藏、在其上方盖一层办公室视图 —— 否则切回对话时整个工作区
  // 会重建：长对话全文 markdown 重渲染 + Monaco 实例重建会卡死主线程数秒。
  // 主窗口不再有 office 标签页（入口改为打开独立办公室窗口），因此覆盖逻辑
  // 只在办公室窗口（IS_OFFICE）内启用；办公室视图展示与侧栏折叠无关。
  const isOfficeShown = IS_OFFICE && activeSidebarTab === 'office'

  // Keyboard shortcuts — resolved live from the shortcutStore so the presets /
  // custom bindings configured in Settings actually take effect.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const shortcuts = useShortcutStore.getState()
      // matches an action's configured binding (plus any legacy extra keys)
      const matches = (action: string, extraKeys?: string[]) => {
        if (matchesShortcut(e, shortcuts.getShortcut(action))) return true
        return extraKeys?.some((k) => matchesShortcut(e, k)) ?? false
      }

      // Preset/custom shortcut actions all dispatch through the unified command
      // registry (same IDs the command palette and plugins use)
      const actionCommands: Array<[action: string, command: string, extraKeys?: string[]]> = [
        ['saveFile', 'saveFile'],
        ['saveAll', 'saveAll'],
        ['newFile', 'newFile'],
        ['openFolder', 'openFolder'],
        ['closeTab', 'closeTab'],
        ['find', 'find'],
        ['replace', 'replace'],
        ['toggleTerminal', 'toggleTerminal', ['Ctrl+`']],
        ['toggleChat', 'toggleChat'],
        ['toggleProblems', 'toggleProblems'],
        ['toggleDebugPanel', 'toggleDebugPanel'],
        ['commandPalette', 'commandPalette'],
        ['quickOpen', 'quickOpen'],
        ['recentFiles', 'recentFiles'],
        ['zoomIn', 'zoomIn'],
        ['zoomOut', 'zoomOut'],
        ['newChatSession', 'newChatSession'],
        ['sendSelectionToAI', 'sendSelectionToAI'],
      ]
      for (const [action, command, extra] of actionCommands) {
        if (matches(action, extra)) {
          e.preventDefault()
          executeCommand(command)
          return
        }
      }

      // --- Fixed bindings (not part of the shortcut presets) ---
      if (matchesShortcut(e, 'Ctrl+Shift+X')) {
        e.preventDefault()
        executeCommand('openMcpCenter')
        return
      }

      if (matchesShortcut(e, 'Ctrl+\\')) {
        e.preventDefault()
        executeCommand('splitPanelHorizontal')
        return
      }

      if (matchesShortcut(e, 'Ctrl+Shift+\\')) {
        e.preventDefault()
        executeCommand('cyclePanelFocus')
        return
      }

      // --- Escape: close overlays ---
      if (e.key === 'Escape') {
        const ui = useUIStore.getState()
        if (ui.isCommandPaletteOpen) ui.closeCommandPalette()
        if (ui.isQuickOpenOpen) ui.closeQuickOpen()
        if (ui.contextMenu) ui.hideContextMenu()
        // Close the central diff view (file changes history → 查看变更)
        useEditorStore.getState().closeDiff()
        return
      }
    }

    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, []) // No deps — reads live store state

  const effectiveSidebarWidth = isCompact ? Math.min(sidebarWidth, 200) : sidebarWidth
  // The project list is part of the fixed layout — there is no hide/collapse
  // affordance anymore. On a very narrow window the chat panel wins the width
  // (responsive rule only): below 768px a 200px rail plus the chat leaves no
  // room to read either side.
  const sidebarShown = !(isNarrow && isChatVisible)

  // Resizable panel drag handler
  const handlePanelResize = useCallback((panel: 'sidebar' | 'chat', e: React.MouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startWidth = panel === 'sidebar'
      ? useUIStore.getState().sidebarWidth
      : useUIStore.getState().chatWidth

    const handleMove = (ev: MouseEvent) => {
      const delta = ev.clientX - startX
      if (panel === 'sidebar') {
        const newWidth = Math.max(150, Math.min(500, startWidth + delta))
        useUIStore.getState().setSidebarWidth(newWidth)
      } else {
        // Chat panel — allow much wider than before (up to ~75% of the window)
        const maxChatWidth = Math.max(560, Math.min(1100, Math.round(window.innerWidth * 0.75)))
        const newWidth = Math.max(250, Math.min(maxChatWidth, startWidth - delta))
        useUIStore.getState().setChatWidth(newWidth)
      }
    }
    const handleUp = () => {
      document.removeEventListener('mousemove', handleMove)
      document.removeEventListener('mouseup', handleUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    document.addEventListener('mousemove', handleMove)
    document.addEventListener('mouseup', handleUp)
  }, [])

  return (
    <div className="h-full min-h-0 flex flex-col bg-nova-bg text-nova-text-primary overflow-hidden p-2 gap-2 isolate">
      <TitleBar />
      <div className="flex-1 h-full min-h-0 flex gap-2 overflow-hidden">
        <div className="relative flex-1 h-full min-h-0 overflow-hidden">
          {/* 常规工作区（侧栏 + 编辑器 + 聊天 + 终端）：始终挂载。
              办公室展示时仅 visibility:hidden，切回对话/编辑器是纯显示切换，
              不再整体重建（见 isOfficeShown 注释）。 */}
          <div className={`h-full min-h-0 flex gap-2 overflow-hidden ${isOfficeShown ? 'invisible' : ''}`}>
            {/* 办公室视图整窗展示时不挂侧栏（它自带「项目/任务」左栏）；
                从办公室文件树打开文件进入工作区后，侧栏（项目/文件树）照常
                挂载，左上角也有「返回一人公司」入口。 */}
            {(!IS_OFFICE || !isOfficeShown) && (
              <div
                style={{ width: effectiveSidebarWidth }}
                className={`shrink-0 relative ${sidebarShown ? '' : 'hidden'}`}
              >
                <div className="h-full rounded-xl overflow-hidden glass-chrome"><Sidebar /></div>
                <div
                  className="resizer absolute right-0 top-0 h-full z-10"
                  onMouseDown={(e) => handlePanelResize('sidebar', e)}
                />
              </div>
            )}
            <div className="flex-1 h-full min-h-0 flex flex-col gap-2 overflow-hidden">
              <div className={`flex-1 h-full min-h-0 flex ${isNarrow ? 'flex-col' : ''} overflow-hidden`}>
                {editorShown && (
                  <>
                    {/* glass-flat (no backdrop-filter) instead of glass-chrome: on
                        some Windows GPUs the OS cursor fails to composite over
                        backdrop-filter regions, leaving the pointer invisible over
                        the editor. The editor's content is opaque, so the blur
                        behind it was invisible anyway. */}
                    <div className={`flex-1 h-full min-w-0 min-h-0 overflow-hidden flex rounded-xl glass-flat ${splitDirection === 'horizontal' ? 'flex-row' : 'flex-col'}`}>
                      {panelOrder.map((pid, index) => (
                        <div key={pid} className="flex-1 h-full min-w-0 min-h-0 overflow-hidden flex flex-col" style={panelOrder.length > 1 && splitRatios[index - 1] ? { flex: `0 0 ${splitRatios[index - 1] * 100}%` } : undefined}>
                          <TabBar panelId={pid} />
                          <div className="flex-1 h-full min-h-0 flex flex-col">
                            <Suspense fallback={<PanelFallback />}>
                              <EditorContainer panelId={pid} />
                            </Suspense>
                          </div>
                          {index < panelOrder.length - 1 && (
                            <div
                              className={`${splitDirection === 'horizontal' ? 'w-1 cursor-col-resize hover:bg-nova-accent/30' : 'h-1 cursor-row-resize hover:bg-nova-accent/30'} bg-nova-border shrink-0`}
                              onMouseDown={(e) => {
                                e.preventDefault()
                                const startPos = splitDirection === 'horizontal' ? e.clientX : e.clientY
                                const container = (e.target as HTMLElement).parentElement
                                if (!container) return
                                const startSize = splitDirection === 'horizontal' ? container.offsetWidth : container.offsetHeight
                                const handleMove = (ev: MouseEvent) => {
                                  const currentPos = splitDirection === 'horizontal' ? ev.clientX : ev.clientY
                                  const delta = currentPos - startPos
                                  const newSize = Math.max(200, startSize + delta)
                                  const parent = container.parentElement
                                  if (!parent) return
                                  const parentSize = splitDirection === 'horizontal' ? parent.offsetWidth : parent.offsetHeight
                                  const ratio = newSize / parentSize
                                  useEditorStore.getState().resizeSplit(index, Math.max(0.15, Math.min(0.85, ratio)))
                                }
                                const handleUp = () => {
                                  document.removeEventListener('mousemove', handleMove)
                                  document.removeEventListener('mouseup', handleUp)
                                  document.body.style.cursor = ''
                                  document.body.style.userSelect = ''
                                }
                                document.body.style.cursor = splitDirection === 'horizontal' ? 'col-resize' : 'row-resize'
                                document.body.style.userSelect = 'none'
                                document.addEventListener('mousemove', handleMove)
                                document.addEventListener('mouseup', handleUp)
                              }}
                            />
                          )}
                        </div>
                      ))}
                    </div>
                    {isChatVisible && !isNarrow && (
                      <div
                        className="resizer"
                        onMouseDown={(e) => handlePanelResize('chat', e)}
                      />
                    )}
                  </>
                )}
                {isChatVisible && !IS_OFFICE && (
                  <div
                    style={isNarrow || !editorShown ? undefined : { width: Math.min(chatWidth, Math.max(360, windowWidth - 100)) + 'px' }}
                    className={`h-full rounded-xl overflow-hidden glass-chrome ${editorShown && !isNarrow ? 'shrink-0' : 'flex-1 min-w-0'} ${isNarrow ? 'flex-1 min-w-0' : ''}`}
                  >{welcomeShown ? <WelcomeHub /> : <ChatPanel />}</div>
                )}
              </div>
              {isProblemsOpen && (
                <div className="shrink-0 rounded-xl overflow-hidden glass-chrome relative z-[6]" style={{ height: 160 }}>
                  <Suspense fallback={<PanelFallback />}><ProblemsPanel /></Suspense>
                </div>
              )}
              {isDebugOpen && (
                <div className="shrink-0 rounded-xl overflow-hidden glass-chrome relative z-[6]" style={{ height: 200 }}>
                  <Suspense fallback={<PanelFallback />}><DebugPanel /></Suspense>
                </div>
              )}
              {isTerminalVisible && (
                <div style={{ height: isCompact ? Math.min(terminalHeight, 180) : Math.min(terminalHeight, windowWidth < 800 ? 200 : 500) }} className="rounded-xl overflow-hidden glass-chrome shrink-0 relative z-[6]">
                  <Suspense fallback={<PanelFallback />}><TerminalPanel rootPath={rootPath} /></Suspense>
                </div>
              )}
            </div>
          </div>

          {/* 「一人公司」整窗覆盖层：盖在工作区上方，工作区保持挂载 */}
          {isOfficeShown && (
            <div className="absolute inset-0 rounded-xl overflow-hidden glass-chrome z-10">
              <Suspense fallback={<PanelFallback />}><OfficeView /></Suspense>
            </div>
          )}
        </div>
      </div>
      <StatusBar />
      {isSettingsOpen && <Suspense fallback={null}><SettingsModal /></Suspense>}
      {/* 扫码登录弹窗独立挂载：在设置弹层之上，且不随设置关闭而丢失二维码状态 */}
      <Suspense fallback={null}><ClawLoginDialog /></Suspense>
      {isCommandPaletteOpen && <Suspense fallback={null}><CommandPalette /></Suspense>}
      {isQuickOpenOpen && rootPath && <Suspense fallback={null}><QuickOpen rootPath={rootPath} /></Suspense>}
      {isRecentFilesOpen && <Suspense fallback={null}><RecentFilesModal /></Suspense>}
      {contextMenu && <ContextMenu />}
      {isSkillRegistryOpen && <Suspense fallback={null}><SkillRegistryModal /></Suspense>}
      {isMemoryManagerOpen && (
        <Suspense fallback={null}>
          <MemoryModal onClose={closeMemoryManager} currentProjectPath={currentProjectPath} />
        </Suspense>
      )}
      <NotificationToasts />
      <UnsavedDialog />
      <UpdateDialog />
    </div>
  )
}
