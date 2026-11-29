import { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo, Fragment, useSyncExternalStore } from 'react'
import { useChatStore } from '@/stores/chatStore'
import { useEditorStore } from '@/stores/editorStore'
import ChatMessage from './ChatMessage'
import ProcessStepRow, { ThinkingRow } from './ProcessStepRow'
import {
  collapseAllExpandedBlocks,
  getExpandedBlockCount,
  subscribeExpandedBlockCount,
} from './processFoldController'
import { StreamingMarkdown } from '../Common/MarkdownRenderer'
import projectLogo from '@/assets/ourcode-logo.png'
import { useI18n } from '@/i18n/useI18n'
import { useContextUsage } from '@/hooks/useContextUsage'
import ContextUsageRing from '@/components/Common/ContextUsageRing'
import type { ChatMessage as ChatMessageType } from '@/types'
import MSIcon from '@/components/Common/icons/MSIcon'

/** Drag handle for history reorder. ONLY the handle is draggable — making the
 *  whole message row `draggable` in history-edit mode broke mouse text
 *  selection (mousedown+move started a drag instead of selecting), so the text
 *  couldn't be copied. Hover-revealed next to each row in edit mode. */
function MessageDragHandle({
  onDragStart,
  onDragEnd,
}: {
  onDragStart: (e: React.DragEvent) => void
  onDragEnd: (e: React.DragEvent) => void
}) {
  return (
    <span
      draggable
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      className="absolute left-0.5 top-2 z-10 flex items-center justify-center w-5 h-6 cursor-grab active:cursor-grabbing text-nova-text-muted opacity-0 group-hover/row:opacity-70 hover:opacity-100 transition-opacity select-none"
      title="拖动排序"
    >
      <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
        <circle cx="9" cy="5" r="1.7" />
        <circle cx="15" cy="5" r="1.7" />
        <circle cx="9" cy="12" r="1.7" />
        <circle cx="15" cy="12" r="1.7" />
        <circle cx="9" cy="19" r="1.7" />
        <circle cx="15" cy="19" r="1.7" />
      </svg>
    </span>
  )
}

/** Start index of a transcript window containing at most `budget` messages,
 *  always including its newest turn. Module-level so the "load earlier"
 *  callback does not need it as a dependency. */
type WindowedTurn =
  | { kind: 'user'; message: unknown }
  | { kind: 'assistant'; messages: unknown[] }

function computeWindowStart(list: ReadonlyArray<WindowedTurn>, budget: number): number {
  let start = list.length
  let used = 0
  for (let i = list.length - 1; i >= 0; i--) {
    const turn = list[i]
    const size = turn.kind === 'assistant' ? turn.messages.length : 1
    if (used + size > budget && start < list.length) break
    used += size
    start = i
  }
  return start
}

export default function ChatMessages() {
  const messagesEndRef = useRef<HTMLDivElement>(null)
  // Derive the active session via id + find: the selector returns the session
  // OBJECT (stable reference unless that session itself changes), so unrelated
  // store churn — other sessions streaming, checkpoints loading, queue updates —
  // never re-renders the whole conversation. (The old getActiveSession()
  // function selector returns a stable function reference and never re-renders
  // at all; it only worked because of whole-store subscriptions elsewhere.)
  const activeSessionId = useChatStore((s) => s.activeSessionId)
  const activeSession = useChatStore((s) => (s.activeSessionId ? s.sessions.find((x) => x.id === s.activeSessionId) ?? null : null))
  const reorderMessages = useChatStore((s) => s.reorderMessages)
  const undoStack = useChatStore((s) => s.undoStack)
  const undoDelete = useChatStore((s) => s.undoDelete)
  // Loading / streaming state is per session — only the conversation the user
  // is viewing reacts to its own run; parallel sessions stream independently.
  const isThisSessionLoading = useChatStore((s) => !!activeSessionId && s.runningSessionIds.includes(activeSessionId))
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [overIndex, setOverIndex] = useState<number | null>(null)
  const [showUndoToast, setShowUndoToast] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [isSelectMode, setIsSelectMode] = useState(false)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  // 已展开的思考 / 执行过程块数量（processFoldController）—— 大于 0 时悬浮栏
  // 提供一键「收起」；数量由各折叠块在展开期间登记得出，块卸载自动回落。
  const expandedBlockCount = useSyncExternalStore(
    subscribeExpandedBlockCount,
    getExpandedBlockCount,
    getExpandedBlockCount,
  )
  const t = useI18n()

  // History is read-only by default; editing (drag reorder / inline edit /
  // batch delete) requires the "对话历史编辑" toggle in Settings.
  const editEnabled = useEditorStore((s) => s.preferences.chatHistoryEditMode)
  const scrollRef = useRef<HTMLDivElement>(null)
  const dragLockTopRef = useRef<number | null>(null)
  // True while the user is looking at the newest messages (near the bottom).
  // While the model streams a reply we only auto-scroll when this is true —
  // reading an earlier message must never get yanked down by new output.
  const isNearBottomRef = useRef(true)

  // Context warning banner — SAME view model the composer ring and the status
  // bar read (hooks/useContextUsage), so the three can never disagree. It only
  // appears once the window is genuinely tight (80% = the compaction trigger,
  // not an arbitrary 70%), and at 95% it offers the one action that helps.
  const contextUsage = useContextUsage()
  const createSession = useChatStore((s) => s.createSession)
  const showContextBanner = !!contextUsage && (contextUsage.level === 'warning' || contextUsage.level === 'critical')
  const startFreshSession = useCallback(() => {
    const session = useChatStore.getState().sessions.find((x) => x.id === useChatStore.getState().activeSessionId)
    if (!session) return
    createSession(session.configGroupId, session.projectPath)
  }, [createSession])

  // 跨天分隔：只在「本轮所在日期 ≠ 上一轮所在日期」时插入一条，长会话里
  // 一眼就能定位到某天；同一天连续多轮不重复挂标签。
  const startOfDay = (ts: number) => {
    const d = new Date(ts)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  }
  const formatDay = (ts: number) => {
    const diff = Math.round((startOfDay(Date.now()) - startOfDay(ts)) / 86_400_000)
    if (diff === 0) return t('chat.dayToday')
    if (diff === 1) return t('chat.dayYesterday')
    const d = new Date(ts)
    return t('chat.dayFormat', { month: d.getMonth() + 1, day: d.getDate() })
  }

  // Auto-scroll to the latest message when entering a session, when the
  // conversation grows, or while streaming. Crucially NOT when the user
  // reorders/edits history — that used to yank the whole view to the bottom
  // right after dropping a dragged message. We scroll ONLY the messages
  // container (never scrollIntoView, which would also scroll outer layout
  // containers if they ever overflow). New output only follows along while
  // the user is at the bottom — scrolling up to read an earlier message
  // pauses the auto-scroll until they return to the bottom.
  const prevLenRef = useRef(0)
  const prevSessionRef = useRef('')
  const scrollToLatest = useCallback(() => {
    const el = scrollRef.current
    if (!el || !isNearBottomRef.current) return
    // Instant jump (not smooth): during streaming this fires on every store
    // flush (~20/s), and a smooth-scroll animation per flush fights the
    // content growth and janks the main thread. The floating "back to latest"
    // button keeps the smooth behavior for the one-off user action.
    el.scrollTo({ top: el.scrollHeight, behavior: 'auto' })
    // chat-msg-row uses content-visibility, so rows resolve their real
    // height one frame after layout; nudge again if the first pass landed
    // short so long histories still end up at the true bottom.
    requestAnimationFrame(() => {
      if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 200) {
        el.scrollTo({ top: el.scrollHeight, behavior: 'auto' })
      }
    })
  }, [])
  useEffect(() => {
    if (!activeSession) return
    const sid = activeSession.id
    const len = activeSession.messages.length
    const sessionChanged = sid !== prevSessionRef.current
    const grew = len > prevLenRef.current
    prevSessionRef.current = sid
    prevLenRef.current = len
    // Entering a session resets the reading position — always follow the new
    // content; growth respects the user's scroll position.
    if (sessionChanged) {
      isNearBottomRef.current = true
      setShowScrollToBottom(false)
    }
    if (sessionChanged || grew) scrollToLatest()
  }, [activeSession, scrollToLatest])
  // While the model streams, the live block grows at up to 20 Hz. The scroll
  // must follow WITHOUT re-rendering the whole list, so this drives it through
  // the store's raw subscribe (filtered to this session's stream content)
  // instead of subscribing to the stream field — no React render is triggered.
  // The actual scroll is deferred to the next animation frame: the subscription
  // fires synchronously inside the store's set, BEFORE React commits the new
  // DOM, so scrolling immediately would read a stale scrollHeight and miss the
  // growth; by rAF time the DOM is updated and scrollToLatest lands on the true
  // bottom. Deferring also coalesces multiple flushes per frame into one scroll.
  useEffect(() => {
    if (!activeSessionId) return
    let lastContent = useChatStore.getState().streamingBySession[activeSessionId]?.content
    let rafId: number | null = null
    const scheduleScroll = () => {
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        scrollToLatest()
      })
    }
    const unsub = useChatStore.subscribe((state) => {
      const content = state.streamingBySession[activeSessionId]?.content
      if (content === lastContent) return
      lastContent = content
      scheduleScroll()
    })
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      unsub()
    }
  }, [activeSessionId, scrollToLatest])

  // Leaving history-edit mode resets any active batch selection.
  useEffect(() => {
    if (!editEnabled) {
      setIsSelectMode(false)
      setSelectedIds(new Set())
    }
  }, [editEnabled])

  // Jump back to the newest message — used by the floating down-arrow button
  // shown while the user is scrolled up reading earlier messages.
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    isNearBottomRef.current = true
    setShowScrollToBottom(false)
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [])

  // 悬浮「收起」：一次收起所有展开的思考 / 执行过程块。运行中的过程块可能有
  // 几十屏高，块底部自带的收起按钮远在视口之外；向上翻看时只能滚回去才能收。
  // 收起后内容高度骤减，滚动位置由浏览器夹紧/锚定，下一帧按真实 DOM 重新判断
  // 是否已经回到最近处，让「回到最新」与自动跟随状态跟实际位置一致。
  const collapseExpandedBlocks = useCallback(() => {
    collapseAllExpandedBlocks()
    requestAnimationFrame(() => {
      const el = scrollRef.current
      if (!el) return
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 100
      isNearBottomRef.current = nearBottom
      setShowScrollToBottom(!nearBottom)
    })
  }, [])

  const handleDragStart = useCallback((index: number, e: React.DragEvent) => {
    setDragIndex(index)
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', String(index))
    // Lock the list's scroll position while dragging so the browser's
    // edge auto-scroll can't slide the whole conversation around.
    if (scrollRef.current) dragLockTopRef.current = scrollRef.current.scrollTop
  }, [])

  const handleDragOver = useCallback((index: number, e: React.DragEvent) => {
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    setOverIndex(index)
  }, [])

  const handleDrop = useCallback((toIndex: number, e: React.DragEvent) => {
    e.preventDefault()
    if (dragIndex !== null && dragIndex !== toIndex && activeSession) {
      reorderMessages(activeSession.id, dragIndex, toIndex)
    }
    setDragIndex(null)
    setOverIndex(null)
    dragLockTopRef.current = null
  }, [dragIndex, activeSession, reorderMessages])

  const handleDragEnd = useCallback(() => {
    setDragIndex(null)
    setOverIndex(null)
    dragLockTopRef.current = null
  }, [])

  // Show undo toast when undo stack changes
  useEffect(() => {
    if (undoStack.length > 0) {
      setShowUndoToast(true)
      const timer = setTimeout(() => setShowUndoToast(false), 5000)
      return () => clearTimeout(timer)
    }
  }, [undoStack.length])

  // ── Linear transcript with turn grouping ──
  // HARD REQUIREMENT: one user message → ONE assistant bubble. Consecutive
  // assistant messages (multi-round agent runs) group into a single display
  // turn sharing one avatar/header; the events INSIDE merge into ONE
  // 「执行过程」collapse block (thinking → text → tool rows per round,
  // interleaved in real order), with the final answer below the block.
  // Tool pairing messages (role='tool') are skipped — their results already
  // render inline inside the assistant message's ToolStepRow.
  const messages = useMemo(() => activeSession?.messages || [], [activeSession?.messages])
  // false while a list-only session's body is being fetched from SQLite. The
  // empty/welcome state must stay hidden until the load resolves, otherwise a
  // restored long conversation flashes "no messages" (and looks wiped).
  const messagesLoaded = activeSession?.messagesLoaded !== false
  const visibleMessages = useMemo(() => messages.filter((m) => m.role !== 'tool'), [messages])
  // Message id → index in the unfiltered array, for O(1) drag-drop lookups in
  // the turn map below. findIndex per turn was O(turns×messages) recomputed on
  // every streaming flush (~20/s); a Map is built once per messages change.
  const messageIndex = useMemo(() => {
    const idx = new Map<string, number>()
    for (let i = 0; i < messages.length; i++) idx.set(messages[i].id, i)
    return idx
  }, [messages])
  const turns = useMemo(() => {
    // 连续 assistant 消息合并为一个气泡（turn），多轮思考与工具调用按真实
    // 顺序渲染进单个「执行过程」折叠块（思考 → 文字 → 工具 → …），
    // 最终回答的 markdown 正文显示在折叠块下方。
    const result: Array<{ kind: 'user'; message: ChatMessageType } | { kind: 'assistant'; messages: ChatMessageType[] }> = []
    for (const m of messages) {
      if (m.role === 'tool') continue
      if (m.role === 'assistant') {
        const last = result[result.length - 1]
        if (last && last.kind === 'assistant') last.messages.push(m)
        else result.push({ kind: 'assistant', messages: [m] })
      } else {
        result.push({ kind: 'user', message: m })
      }
    }
    return result
  }, [messages])

  // ── Transcript windowing ────────────────────────────────────────────────
  // A long agent session easily reaches 1000+ messages. Mounting every turn on
  // session switch costs seconds (React elements + marked/hljs parse + DOM)
  // even though only the last few screens are visible. Render only the newest
  // ~120 messages; scrolling near the top prepends the previous page while
  // keeping the reading position. History-edit mode opts out — drag reorder
  // needs the whole list and the mode is short-lived/explicit.
  const TRANSCRIPT_INITIAL_MESSAGES = 120
  const TRANSCRIPT_PAGE_MESSAGES = 120
  const windowRef = useRef<{ sessionId: string; start: number; pendingHydration: boolean } | null>(null)
  /** scrollHeight/scrollTop captured before prepending; consumed by the layout
   *  effect below to keep the user anchored to the same turn. */
  const pendingScrollAnchorRef = useRef<{ height: number; top: number } | null>(null)
  /** Bumped after `windowRef.start` changes — the ref is the source of truth so
   *  a session switch can compute its window during render (no all-history
   *  first paint), while this just schedules the re-render for "load earlier". */
  const [, bumpWindow] = useState(0)

  /** Start index (in `turns`) of the window rendered below. */
  const windowSessionId = activeSession?.id ?? ''
  if (!windowRef.current || windowRef.current.sessionId !== windowSessionId) {
    windowRef.current = {
      sessionId: windowSessionId,
      start: messagesLoaded ? computeWindowStart(turns, TRANSCRIPT_INITIAL_MESSAGES) : 0,
      // A list-only session renders once with an empty body before the lazy
      // load lands; the window must be computed AFTER hydration (otherwise the
      // start stays 0 and the whole restored history mounts).
      pendingHydration: !messagesLoaded,
    }
  } else if (windowRef.current.pendingHydration && messagesLoaded) {
    windowRef.current.pendingHydration = false
    windowRef.current.start = computeWindowStart(turns, TRANSCRIPT_INITIAL_MESSAGES)
  } else if (windowRef.current.start > turns.length) {
    // History shrank (delete / regenerate / undo) — clamp so the window is valid.
    windowRef.current.start = Math.max(0, turns.length - 1)
  }
  const renderStart = editEnabled
    ? 0
    : Math.min(windowRef.current.start, Math.max(0, turns.length - 1))
  const hasEarlierTurns = renderStart > 0

  const topSentinelRef = useRef<HTMLDivElement>(null)

  const loadEarlierTurns = useCallback(() => {
    if (!windowRef.current || !hasEarlierTurns) return
    const el = scrollRef.current
    if (el) pendingScrollAnchorRef.current = { height: el.scrollHeight, top: el.scrollTop }
    const earlier = turns.slice(0, renderStart)
    windowRef.current = {
      sessionId: windowRef.current.sessionId,
      start: computeWindowStart(earlier, TRANSCRIPT_PAGE_MESSAGES),
      pendingHydration: false,
    }
    bumpWindow((n) => n + 1)
  }, [hasEarlierTurns, renderStart, turns])

  // Keep the turn the user was reading at the same viewport position after
  // older turns are inserted above. Run twice: once synchronously after DOM
  // mutation and once on the next frame, when content-visibility rows have
  // resolved their real heights (their placeholder height differs otherwise).
  useLayoutEffect(() => {
    const el = scrollRef.current
    const anchor = pendingScrollAnchorRef.current
    pendingScrollAnchorRef.current = null
    if (!el || !anchor) return
    const apply = () => { el.scrollTop = anchor.top + (el.scrollHeight - anchor.height) }
    apply()
    const raf = window.requestAnimationFrame(apply)
    return () => window.cancelAnimationFrame(raf)
  })

  // Auto-load the previous page when the transcript nears the top (the button
  // in the sentinel is the fallback for short windows / disabled observers).
  useEffect(() => {
    const root = scrollRef.current
    const sentinel = topSentinelRef.current
    if (!root || !sentinel || !hasEarlierTurns) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadEarlierTurns()
      },
      { root, rootMargin: '600px 0px 0px 0px', threshold: 0 },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hasEarlierTurns, loadEarlierTurns])
  // True while the last committed assistant message still has tool calls awaiting
  // results — their ToolStepRows render above (spinner → ✓/✗ in place), so the
  // live turn below must stay hidden during that execution phase. NOTE: pairing
  // tool messages (role='tool') are appended AFTER the assistant message as each
  // tool finishes, so scan back past them to find the real last assistant message.
  const isToolsExecuting = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.role === 'tool') continue
      return (
        m.role === 'assistant' &&
        (m.toolCalls?.length || 0) > 0 &&
        m.toolCalls!.some((tc) => !m.toolResults?.some((r) => r.toolCallId === tc.id))
      )
    }
    return false
  }, [messages])

  // True when the conversation already ends with a committed assistant turn
  // (earlier rounds of the current agent run). The live streaming round then
  // continues that bubble instead of opening a second avatar/header, so the
  // whole run reads as ONE conversation bubble.
  const lastTurnIsAssistant = turns.length > 0 && turns[turns.length - 1].kind === 'assistant'
  // 时间线的步号：当前流式轮 = 已提交的轮数 + 1。与 AgentProcessBlock 的步骤
  // 编号同一套（空轮极少见，允许差一步），提交后不会换号。
  const lastTurn = turns[turns.length - 1]
  const liveStepIndex = lastTurn?.kind === 'assistant' ? lastTurn.messages.length + 1 : 1

  // Defined BEFORE the early return — React hooks must run unconditionally
  // (useCallback would otherwise be called conditionally when no session is open).
  const handleBatchDelete = () => {
    if (!activeSession || selectedIds.size === 0) return
    // Single batched operation: one undo entry, one save, no cascade side-effects
    useChatStore.getState().deleteMessages(activeSession.id, Array.from(selectedIds))
    setSelectedIds(new Set())
    setIsSelectMode(false)
  }

  const toggleSelect = useCallback((msgId: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(msgId)) next.delete(msgId)
      else next.add(msgId)
      return next
    })
  }, [])

  // 聚合模式：assistant turn 的复选框切换整个 turn 的全部消息 id ——
  // 批量删除时整轮一起删除，避免只删掉最后一条留下残缺轮次。
  const toggleTurnSelection = useCallback((members: ChatMessageType[], _id: string) => {
    setSelectedIds((prev) => {
      const ids = members.map((m) => m.id)
      const anySelected = ids.some((id) => prev.has(id))
      const next = new Set(prev)
      if (anySelected) ids.forEach((id) => next.delete(id))
      else ids.forEach((id) => next.add(id))
      return next
    })
  }, [])

  if (!activeSession) return null

  // min-h-0: 与底部决策卡同处一个 flex 列时，消息区必须能被压到 0 再靠自身
  // 滚动，否则决策卡一出现就会把消息区顶出可视范围。
  return (
    <div
      ref={scrollRef}
      onScroll={() => {
        // While a drag is active, hold the list in place so edge auto-scroll
        // doesn't slide the conversation up/down mid-drag.
        const lock = dragLockTopRef.current
        const el = scrollRef.current
        if (lock !== null && el && Math.abs(el.scrollTop - lock) > 1) el.scrollTop = lock
        // Track whether the user is near the bottom — auto-scroll during
        // streaming only follows along while they are. The state mirrors the
        // ref so the floating "back to latest" button shows/hides reactively.
        if (el) {
          isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100
          setShowScrollToBottom(!isNearBottomRef.current)
        }
      }}
      className="flex-1 min-h-0 overflow-y-auto px-6 py-4 relative"
    >
      {/* 阅读宽度约束 —— 超过 --chat-content-max（默认 80rem ≈ 1280px）后居中
          留白。这个上限只是「超宽屏别再拉长」的兜底，不是排版段宽：IDE 面板本
          身就不宽，用 48rem 那类正文档宽会白扔半个窗口。气泡、欢迎态、工具栏、
          回到最新按钮全部收进这一列，两条对齐轴线保持同一内容宽度；窄面板下自
          动退化为 100% 宽，不产生横向滚动。 */}
      <div className="mx-auto w-full max-w-[var(--chat-content-max)] flex flex-col gap-4 min-h-full">
      {/* Batch select toolbar — only in history-edit mode */}
      {editEnabled && visibleMessages.length > 0 && (
        <div className="flex items-center gap-2">
          <button
            onClick={() => { setIsSelectMode(!isSelectMode); setSelectedIds(new Set()) }}
            className={`px-2 py-1 text-[11px] rounded transition-colors ${isSelectMode ? 'bg-nova-accent/20 text-nova-accent' : 'bg-nova-hover text-nova-text-muted hover:text-nova-text-secondary'}`}
          >
            {isSelectMode ? t('chat.cancelSelect') : t('chat.multiSelect')}
          </button>
          {isSelectMode && selectedIds.size > 0 && (
            <>
              <span className="text-[11px] text-nova-text-muted">{t('chat.selectedCount', { count: selectedIds.size })}</span>
              <button
                onClick={handleBatchDelete}
                className="px-2 py-1 text-[11px] bg-red-500/20 text-red-400 rounded hover:bg-red-500/30 transition-colors"
              >
                {t('chat.deleteSelected')}
              </button>
            </>
          )}
        </div>
      )}

      {/* Context window banner — amber at 80% (the compaction trigger), red at
          95%. Only the critical state asks for an action: starting a fresh chat. */}
      {showContextBanner && contextUsage && (
        <div
          className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs shrink-0 ${
            contextUsage.level === 'critical'
              ? 'bg-error-10 border border-error-30 text-error-text'
              : 'banner-warning'
          }`}
          role="status"
        >
          <ContextUsageRing percent={contextUsage.percent} level={contextUsage.level} size={14} stroke={2} />
          <span className="font-medium min-w-0">
            {t('chat.tokenWarning', {
              percent: contextUsage.percent,
              used: (contextUsage.used / 1000).toFixed(1),
              total: (contextUsage.window / 1000).toFixed(0),
            })}
          </span>
          {contextUsage.level === 'critical' && (
            <button
              type="button"
              onClick={startFreshSession}
              className="ml-auto shrink-0 px-2.5 py-1 rounded-md text-[11px] font-medium text-error-text bg-[var(--surface-popover)] border border-error-30 hover:bg-error-10 transition-colors"
            >
              {t('context.usage.banner.newSession')}
            </button>
          )}
        </div>
      )}

      {!messagesLoaded && (
        <div className="flex-1 flex flex-col items-center justify-center gap-2 text-xs text-nova-text-muted py-10">
          <span className="w-4 h-4 rounded-full border-2 border-nova-border border-t-nova-accent animate-spin" />
          {t('chat.loadingHistory')}
        </div>
      )}

      {messagesLoaded && messages.length === 0 && !isThisSessionLoading && (
        <div className="flex-1 flex flex-col">
          {/* Welcome card (design: centered icon + title + description) */}
          <div className="flex-1 flex flex-col items-center justify-center text-center px-4 min-h-0">
            <div className="w-14 h-14 rounded-2xl overflow-hidden mb-4 border border-nova-border bg-nova-surface">
              <img src={projectLogo} alt="OurCode AI" className="w-full h-full object-cover" />
            </div>
            <div className="text-base font-semibold text-nova-text-primary">OurCode AI</div>
            <div className="text-xs text-nova-text-muted mt-1.5 max-w-[280px] leading-relaxed">
              {t('chat.welcomeDesc')}
            </div>
            {/* 起点建议：空面板最需要「我现在能做什么」。点击只填词，不直接发，
                给用户改的余地；键盘可达，焦点环走全局 focus-visible。 */}
            <div className="flex flex-col gap-2 mt-5 w-full max-w-[420px]">
              {(['chat.starter1', 'chat.starter2', 'chat.starter3'] as const).map((key) => (
                <button
                  key={key}
                  onClick={() =>
                    window.dispatchEvent(
                      new CustomEvent('ourcode:fill-input', { detail: { text: t(key) } }),
                    )
                  }
                  className="text-left text-xs px-3 py-2 rounded-lg border border-nova-border bg-nova-surface/60 text-nova-text-secondary hover:border-nova-accent/50 hover:bg-nova-hover hover:text-nova-text-primary transition-colors"
                >
                  {t(key)}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Windowed transcript: the sentinel prepends the previous page as the
          reader approaches the top (button click is the keyboard/no-observer
          fallback). Only mounted when older turns actually exist. */}
      {hasEarlierTurns && (
        <div ref={topSentinelRef} className="flex justify-center py-1">
          <button
            type="button"
            onClick={loadEarlierTurns}
            className="px-3 py-1.5 text-[11px] rounded-full border border-nova-border bg-nova-surface/60 text-nova-text-muted hover:text-nova-text-primary hover:bg-nova-hover transition-colors"
          >
            {t('chat.loadEarlier', { count: renderStart })}
          </button>
        </div>
      )}

      {turns.slice(renderStart).map((turn, localIndex) => {
        const index = renderStart + localIndex
        const turnAt = turn.kind === 'user' ? turn.message.createdAt : turn.messages[0].createdAt
        const prevTurn = index > 0 ? turns[index - 1] : null
        const prevAt = prevTurn
          ? prevTurn.kind === 'user'
            ? prevTurn.message.createdAt
            : prevTurn.messages[0].createdAt
          : null
        const daySeparator =
          prevAt === null || startOfDay(prevAt) !== startOfDay(turnAt) ? (
            <div className="flex items-center gap-3 py-1" role="separator" aria-label={formatDay(turnAt)}>
              <span className="h-px flex-1 bg-nova-border" aria-hidden />
              <span className="text-[11px] text-nova-text-muted shrink-0">{formatDay(turnAt)}</span>
              <span className="h-px flex-1 bg-nova-border" aria-hidden />
            </div>
          ) : null
        if (turn.kind === 'user') {
          // Find the real index in the unfiltered messages array for drag-drop
          const originalIndex = messageIndex.get(turn.message.id) ?? -1
          return (
            <Fragment key={turn.message.id}>
            {daySeparator}
            <div
              onDragOver={editEnabled ? (e) => handleDragOver(originalIndex, e) : undefined}
              onDrop={editEnabled ? (e) => handleDrop(originalIndex, e) : undefined}
              className={`chat-msg-row relative group/row transition-all ${
                dragIndex === originalIndex ? 'opacity-40' : ''
              } ${
                overIndex === originalIndex && dragIndex !== null && dragIndex !== originalIndex
                  ? 'border-t-2 border-nova-accent'
                  : ''
              }`}
            >
              {editEnabled && (
                <MessageDragHandle
                  onDragStart={(e) => handleDragStart(originalIndex, e)}
                  onDragEnd={handleDragEnd}
                />
              )}
              <ChatMessage
                message={turn.message}
                sessionId={activeSession.id}
                isSelectMode={isSelectMode}
                isSelected={selectedIds.has(turn.message.id)}
                onToggleSelect={toggleSelect}
              />
            </div>
            </Fragment>
          )
        }

        // Assistant turn — ONE bubble: one avatar/header, all rounds' thinking
        // and tool calls merged into ONE 「执行过程」collapse block, with
        // the final answer rendered below it.
        const firstId = turn.messages[0].id
        const originalIndex = messageIndex.get(firstId) ?? -1
        // 会话文件改动汇总只挂最后一条 assistant 消息（动作工具栏上方）。
        const isLastTurn = index === turns.length - 1
        return (
          <Fragment key={`turn-${firstId}`}>
          {daySeparator}
          <div
            onDragOver={editEnabled ? (e) => handleDragOver(originalIndex, e) : undefined}
            onDrop={editEnabled ? (e) => handleDrop(originalIndex, e) : undefined}
            className={`chat-msg-row relative group/row transition-all ${
              dragIndex === originalIndex ? 'opacity-40' : ''
            } ${
              overIndex === originalIndex && dragIndex !== null && dragIndex !== originalIndex
                ? 'border-t-2 border-nova-accent'
                : ''
            }`}
          >
            {editEnabled && (
              <MessageDragHandle
                onDragStart={(e) => handleDragStart(originalIndex, e)}
                onDragEnd={handleDragEnd}
              />
            )}
            <div className="flex flex-col gap-1.5">
              {/* 聚合模式：整个 turn 渲染为一个 ChatMessage —— 多轮思考与
                  工具调用合并进单个「执行过程」折叠块，最终回答在块下方。
                  key 必须用 turn 的首条消息 id（稳定身份）而非末条：agent 多轮
                  运行时每提交一轮就会往 turn 末尾追加一条 assistant 消息，若用
                  末条 id 作 key，整轮会重挂载，用户正展开查看的历史工具调用
                  详情（params/result）会被强行收起。 */}
              <ChatMessage
                key={turn.messages[0].id}
                message={turn.messages[turn.messages.length - 1]}
                turnMessages={turn.messages}
                sessionId={activeSession.id}
                isSelectMode={isSelectMode}
                isSelected={turn.messages.some((m) => selectedIds.has(m.id))}
                onToggleSelect={(id) => toggleTurnSelection(turn.messages, id)}
                renderFileChanges={isLastTurn}
                /* 只有「当前正在产出的这一轮」才把最后一条消息的正文当过程旁白；
                   历史 turn（即使新 turn 正在运行）最后一条永远是最终回答。 */
                liveTurn={isLastTurn && isThisSessionLoading}
              />
            </div>
          </div>
          </Fragment>
        )
      })}

      {/* 会话文件改动汇总已移入最后一条 assistant 消息内（动作工具栏上方）——
          ChatMessage 的 renderFileChanges 负责渲染，此处不再单独挂框。 */}

      {/* Live turn — only while the CURRENT LLM round is still streaming. Once
          the round commits (addMessage + clearStream in the agent loop) its
          thinking/text/tool rows render above from the committed message, so
          this block must NOT also appear. During tool execution the committed
          message's ToolStepRow shows the live spinner → ✓/✗ via appendToolResult.
          When an assistant turn is already committed (earlier rounds of the same
          run), this round continues THAT bubble — avatar/header hidden and the
          streaming answer rendered in the same card, so a multi-round agent run
          reads as ONE bubble instead of two. Rendered as its own component so
          the per-session stream fields (which churn ~20 Hz while streaming) and
          the 1 s elapsed clock re-render only this subtree, never the list. */}
      {activeSession && (
        <LiveStreamBlock
          sessionId={activeSession.id}
          isToolsExecuting={isToolsExecuting}
          lastTurnIsAssistant={lastTurnIsAssistant}
          stepIndex={liveStepIndex}
        />
      )}

      <div ref={messagesEndRef} />

      {/* Floating action pills — stick to the bottom of the visible viewport
          while the user is scrolled up reading earlier messages. 「回到最新」
          jumps back to the newest output；「收起」把已展开的思考 / 执行过程块
          一次收掉（运行中的块可能几十屏高，块底部的收起按钮远在视口之外）。 */}
      {(showScrollToBottom || expandedBlockCount > 0) && (
        <div className="sticky bottom-3 self-start z-10 flex items-center gap-2">
          {showScrollToBottom && (
            <button
              onClick={scrollToBottom}
              title={t('chat.scrollToBottom')}
              className="shrink-0 flex items-center gap-1.5 pl-2 pr-2.5 py-1.5 rounded-full bg-nova-card border border-nova-border shadow-lg text-nova-text-secondary hover:text-nova-text-primary hover:bg-nova-hover transition-colors animate-fade-in"
            >
              <MSIcon name="arrow_downward" className="text-[14px] leading-none" />
              <span className="text-[11px]">{t('chat.scrollToBottom')}</span>
            </button>
          )}
          {expandedBlockCount > 0 && (
            <button
              onClick={collapseExpandedBlocks}
              title={t('chat.collapseAllHint')}
              className="shrink-0 flex items-center gap-1.5 pl-2 pr-2.5 py-1.5 rounded-full bg-nova-card border border-nova-border shadow-lg text-nova-text-secondary hover:text-nova-text-primary hover:bg-nova-hover transition-colors animate-fade-in"
            >
              <MSIcon name="expand_less" className="text-[14px] leading-none" />
              <span className="text-[11px]">{t('chat.collapseProcess')}</span>
            </button>
          )}
        </div>
      )}

      {/* Undo toast */}
      {showUndoToast && undoStack.length > 0 && (
        <div className="fixed bottom-16 left-1/2 -translate-x-1/2 z-50 animate-fade-in">
          <div className="flex items-center gap-3 px-4 py-2 bg-nova-surface border border-nova-border rounded-lg shadow-xl">
            <span className="text-xs text-nova-text-secondary">{t('chat.deletedCount', { count: undoStack[undoStack.length - 1].messages.length })}</span>
            <button
              onClick={() => { undoDelete(); setShowUndoToast(false) }}
              className="px-3 py-1 text-xs bg-nova-accent text-white rounded hover:opacity-90 transition-opacity"
            >
              {t('chat.undo')}
            </button>
            <button
              onClick={() => setShowUndoToast(false)}
              className="text-nova-text-muted hover:text-nova-text-primary"
            >
              <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>
      )}
      </div>
    </div>
  )
}

/** The in-flight LLM turn while the current round streams. Kept as its own
 *  component so ONLY this small subtree subscribes to the per-session stream
 *  fields (which change up to 20 Hz while streaming) and drives its own 1 s
 *  elapsed clock — the historical message list must not re-render on every
 *  flush. Renders null whenever the session isn't actively loading or tools
 *  are still executing (their live rows live in the committed message). */
function LiveStreamBlock({
  sessionId,
  isToolsExecuting,
  lastTurnIsAssistant,
  stepIndex,
}: {
  sessionId: string
  isToolsExecuting: boolean
  lastTurnIsAssistant: boolean
  /** 当前流式轮在时间线中的步号（已提交轮数 + 1） */
  stepIndex: number
}) {
  const isThisSessionLoading = useChatStore((s) => s.runningSessionIds.includes(sessionId))
  const stream = useChatStore((s) => s.streamingBySession[sessionId])
  // Current agent-loop stage of this session (preparing / compacting / waiting
  // / streaming) + when it started — the "正在…" placeholder below shows the
  // real stage instead of a generic codebase-analysis label.
  const runPhase = useChatStore((s) => s.runPhaseBySession[sessionId])
  // The live agent run of this session — used to show how many seconds the
  // session has been running next to the "思考中…" pulse while it streams.
  const activeRun = useChatStore((s) => s.activeRuns[sessionId])
  const activeSession = useChatStore((s) => s.sessions.find((x) => x.id === sessionId) ?? null)
  // Idle clock: last time this session's agent produced any activity (chunk /
  // tool step / dialog). When it stays silent for > 1 min a warning badge
  // counts up the silence so the user knows the model is still "thinking".
  const lastActivityAt = useChatStore((s) => s.streamLastActivityBySession[sessionId])
  const t = useI18n()

  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!isThisSessionLoading) return
    // Re-sync immediately on entering a run, then tick every second while the
    // session runs. Deliberately NOT keyed on `lastActivityAt` — the stream's
    // per-chunk activity updates (~20/s) would tear down and recreate this
    // interval on every flush; the idleSeconds badge just reads the latest
    // activity timestamp against the ticking clock.
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [isThisSessionLoading])

  const idleSeconds = lastActivityAt ? Math.max(0, Math.floor((now - lastActivityAt) / 1000)) : 0
  // Elapsed seconds of the live run (0 until the run record exists) — the same
  // `now` ticker above drives it, so the counter updates every second.
  const liveRun = activeRun ? activeSession?.agentRuns?.find((r) => r.id === activeRun.runId) : undefined
  const runElapsed = liveRun ? Math.max(0, Math.floor((now - liveRun.startedAt) / 1000)) : 0
  // Seconds the session has spent in its CURRENT stage (resets on each phase
  // transition). For 'waiting' this is the model's time-to-first-token.
  const phaseElapsed = runPhase ? Math.max(0, Math.floor((now - runPhase.since) / 1000)) : 0

  if (!isThisSessionLoading || isToolsExecuting) return null

  return (
    <div className="animate-fade-in">
      <div className="min-w-0">
        {!lastTurnIsAssistant && (
          <div className="flex items-center gap-2 text-xs text-nova-text-muted font-medium mb-1.5 pl-0.5">
            <span className="font-semibold text-[13px] text-nova-text-primary">OurCode AI</span>
            <span className="flex items-center gap-1 text-nova-accent">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] animate-pulse-soft inline-block" />
              <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-nova-hover border border-nova-border">
                {t('chat.thinking')}…{runElapsed > 0 ? ` ${runElapsed}s` : ''}
              </span>
            </span>
          </div>
        )}
        {/* Idle warning — no data for > 1 min, keep counting up (the
            stream's 10-min idle timeout aborts if nothing arrives) */}
        {idleSeconds >= 60 && (
          <div
            className="flex items-center gap-1 text-nova-text-muted font-mono text-[11px] px-1.5 py-0.5 rounded bg-nova-hover border border-nova-border mb-1.5 w-fit"
            title={t('chat.idleWarning')}
          >
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
              <circle cx="12" cy="12" r="10" />
              <polyline points="12 6 12 12 16 14" />
            </svg>
            {t('chat.idleCount', { minutes: Math.floor(idleSeconds / 60), seconds: idleSeconds % 60 })}
          </div>
        )}
        {/* 当前流式轮 = 时间线上的下一步。和已提交步骤用同一套 ProcessStepRow：
            思考在步内是独立折叠行，正文是这一步的内容；提交后只换状态点，
            不换字号/颜色/位置（旧版流式用 14px 主色、提交后变 12px 灰字，
            每轮都「跳」一次，用户看到的就是思考与输出穿插着走）。 */}
        <div className="px-1.5">
          <ProcessStepRow
            index={stepIndex}
            live
            status="running"
            expanded
            expandable={false}
            last
            headline={
              stream?.content
                ? t('chat.processStatusWriting', { step: stepIndex })
                : t('chat.processStatusThinking', { step: stepIndex })
            }
          >
            {stream?.thinking && <ThinkingRow thinking={stream.thinking} streaming />}
            {stream?.content ? (
              <div className="text-sm text-nova-text-primary leading-relaxed">
                <StreamingMarkdown content={stream.content} />
                <span className="animate-pulse-dot text-nova-accent">▋</span>
              </div>
            ) : (
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-2 text-nova-text-muted text-sm">
                  <div className="flex gap-1">
                    <span className="w-1.5 h-1.5 rounded-full animate-think-bounce" style={{ background: 'var(--text-muted)' }} />
                    <span className="w-1.5 h-1.5 rounded-full animate-think-bounce" style={{ background: 'var(--text-muted)', animationDelay: '0.2s' }} />
                    <span className="w-1.5 h-1.5 rounded-full animate-think-bounce" style={{ background: 'var(--text-muted)', animationDelay: '0.4s' }} />
                  </div>
                  <span>{t('chat.thinking')}</span>
                </div>
                {/* 动作期状态反馈：真实阶段（准备上下文 / 压缩历史 / 等待模型首
                    token）+ 该阶段已耗时，而非笼统的「正在根据代码库分析…」。
                    无阶段时（理论上只有 loading 标记刚置位的瞬间）回落旧文案。 */}
                <div className="pl-0.5 text-[11px] text-nova-text-muted/70">
                  {runPhase?.phase === 'preparing' && t('chat.phasePreparing')}
                  {runPhase?.phase === 'compacting' && t('chat.phaseCompacting')}
                  {runPhase?.phase === 'waiting' && t('chat.phaseWaiting')}
                  {(!runPhase || runPhase.phase === 'streaming') && t('chat.analyzing')}
                  {phaseElapsed > 0 ? ` ${phaseElapsed}s` : ''}
                </div>
              </div>
            )}
          </ProcessStepRow>
        </div>
      </div>
    </div>
  )
}
