import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { useChatStore } from '@/stores/chatStore'
import { useUIStore } from '@/stores/uiStore'
import { useI18n } from '@/i18n/useI18n'
import { DEV_SLOTS, TEST_SLOTS, type WorkerKind } from '@/services/office/workers'
import { readStatus, type TargetModeStatus } from '@/services/targetMode/targetModeService'
import { readSupervisorLog, type LogEntry } from '@/services/targetMode/dashboardData'
import {
  roleLabel,
  summarizeTask,
  roleGroup,
  ROLE_GROUPS,
  OFFICE_SLOTS,
  computeSlotAssignments,
  SLOT_GROUP,
  type RoleGroup,
  type SlotStatus,
} from '@/services/office/mapping'
import { buildDirectorActivities, type DirectorActivity } from '@/services/office/taskRequests'
import { MONO, CANVAS, GRADIENT, roleAvatar } from './officeTheme'
import RoleMcpSettingsCard from './RoleMcpSettingsCard'
import { useThrottledValue } from '@/utils/useThrottledValue'
import { useElementSize } from '@/hooks/useElementSize'
import { stripInboundHeader } from '@/utils/inboundMessage'
import { shouldStackDashboard } from '@/services/office/dashboardLayout'
import type { SubAgentProgress } from '@shared/types'

const POLL_INTERVAL = 5000

/** 主循环相位的用户可读文案（相位 id 不直接上屏）。 */
const SUPERVISOR_PHASE_TEXT: Record<string, string> = {
  preparing: '准备上下文',
  compacting: '压缩历史',
  waiting: '等待模型响应',
  streaming: '执行中',
}

/** 数据/状态专用等宽字体(时间戳、代号、百分比、状态词)。 */
const MONO_FONT = "'JetBrains Mono', ui-monospace, 'Cascadia Mono', Consolas, monospace"

/** 看板发丝线色(与设计稿 rgba(15,23,42,0.08) 对齐)。 */
const HAIRLINE = 'rgba(15, 23, 42, 0.08)'

/** HH:MM 紧凑时间戳(工作记录 / 汇报条)。 */
function fmtTime(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 运行中任务的真实耗时(mm:ss / h:mm:ss)。 */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

/** 工具参数摘要(工作记录里步骤的可读描述,截断到一行)。 */
function summarizeArgs(args: Record<string, any>): string {
  try {
    const s = JSON.stringify(args ?? {})
    return s.length > 44 ? s.slice(0, 44) + '…' : s
  } catch {
    return ''
  }
}

/**
 * 角色行状态(对齐设计稿 V_K:左侧整条色条 + 右侧中文状态药片 + 悬浮窗角标)。
 * labelKey 走 i18n,渲染处用 t() 解析。
 */
const GROUP_STATUS = {
  working: { dot: '#0058bc', text: '#0058bc', pillBg: 'rgba(0, 88, 188, 0.08)', bar: '#0058bc', labelKey: 'office.statusWorking' },
  completed: { dot: '#16a34a', text: '#16a34a', pillBg: 'rgba(22, 163, 74, 0.08)', bar: 'rgba(22, 163, 74, 0.4)', labelKey: 'office.statusDone' },
  error: { dot: '#dc2626', text: '#dc2626', pillBg: 'rgba(220, 38, 38, 0.08)', bar: '#dc2626', labelKey: 'office.statusError' },
  idle: { dot: '#CBD5E1', text: '#94A3B8', pillBg: 'rgba(148, 163, 184, 0.14)', bar: 'transparent', labelKey: 'office.statusIdle' },
} as const
type GroupStatus = keyof typeof GROUP_STATUS

/** 工作记录条目(全部来自真实事件:任务开始有真实时间;工具步骤/结束态无时间戳则省略)。 */
interface WorkEntry {
  t: string | null
  kind: 'start' | 'step' | 'done' | 'error'
  title: string
  desc?: string
  meta?: string
}

interface GroupedTask {
  key: string
  p: SubAgentProgress
}

/** 子 Agent 状态排序:运行中在前,其余按启动时间倒序。 */
const rankTask = (s: SubAgentProgress['status']) => (s === 'running' ? 0 : s === 'done' ? 1 : 2)

/** 工作记录/选中目标:4 大角色组或 1 号监管(总监,无 subagent 进度,看经营日志)。 */
type BoardSelection = RoleGroup | '监管'

/** 选中目标的展示名:监管显示工位角色名(总监),角色组用组名。 */
function selectionName(sel: BoardSelection): string {
  return sel === '监管' ? '总监' : sel
}

/** 团队状态栏 8 工位常驻卡的展示信息。 */
interface SlotCard {
  slot: (typeof OFFICE_SLOTS)[number]
  st: SlotStatus
  doing: string
  selection: BoardSelection
  /** 该工位对应的员工会话（M4）——有值才能解雇（− 按钮）。 */
  workerSessionId?: string
  /** 该工位是否已雇佣员工。8 张卡常驻，空位与「在岗但空闲」必须能区分开。 */
  staffed: boolean
}

/**
 * 「一人公司」看板 — 版本 K「融合采纳版」落地。
 *
 * 三栏布局(与设计稿对齐):
 *   栏 1 总任务进度:整体进度条 + 任务分组(进行中/已完成/失败/待办空态)
 *   栏 2 团队状态:8 个工位角色常驻卡(编制固定,不随任务增减),
 *        按真实状态排列(工作中 → 失败 → 已完成 → 空闲中);点击角色卡 →
 *        右侧工作记录切换为该角色(1 号监管显示经营日志)
 *   栏 3 工作记录 · <角色>:选中角色的时间线(任务开始/工具步骤/结束态 + NOW 实时行)
 *   底部 最新状态:渐变描边汇报条(经营日志最新一条)
 *
 * 数据全部来自真实状态(subagentProgress / implementationStatus.md / supervisor.md),
 * 不造假:进度百分比来自模型自报;工作记录的时间只来自有真实时间戳的事件。
 *
 * 性能三点:
 * - active=false(场景 Tab 被切走 / 面板被收起)时停止文件轮询,回到前台立即刷新;
 * - subagentProgress 订阅走 800ms 节流(高频进度推送逐帧跟会让三栏看板每秒
 *   重渲染多次),监控粒度 1Hz 足以;
 * - 工作记录时间线只渲染最近 60 条(子任务步骤全量可达上千行 DOM,反复重建
 *   会让看板在长任务期间明显卡顿);grid 行高用 minmax(0,1fr) 保证三栏在
 *   内容超高时收缩滚动而不是整体溢出被裁(竖向展示不全)。
 */
export default function CompanyDashboard({ active = true }: { active?: boolean }) {
  const t = useI18n()

  // 三栏看板可用宽度：窄面板下三栏并排会把每栏压到几十像素（标题全成「需…」、
  // 工位卡截成两个字），低于阈值时改为纵向堆叠，各栏保底高度、看板整体滚动。
  const gridRef = useRef<HTMLDivElement>(null)
  const { width: gridWidth } = useElementSize(gridRef)
  const stacked = shouldStackDashboard(gridWidth)

  const activeSession = useChatStore((s) =>
    s.activeSessionId ? s.sessions.find((x) => x.id === s.activeSessionId) ?? null : null,
  )
  const sessionId = activeSession?.id || ''
  const rawProgress = useChatStore((s) => s.subagentProgress)
  const subagentProgress = useThrottledValue(rawProgress, 800)
  // 主循环运行相位(驱动 1 号监管工位的状态)
  const phaseEntry = useChatStore((s) => (s.activeSessionId ? s.runPhaseBySession[s.activeSessionId] : undefined))

  const [status, setStatus] = useState<TargetModeStatus | null>(null)
  const [log, setLog] = useState<LogEntry[]>([])
  // 「MCP 分配」面板（v1.2）：按角色分配可用的 MCP 服务器，写 .ourcode/company.json
  const [mcpPanelOpen, setMcpPanelOpen] = useState(false)

  const refresh = useCallback(async () => {
    const root = activeSession?.projectPath || ''
    if (!root) return
    const [s, l] = await Promise.all([readStatus(root), readSupervisorLog(root)])
    setStatus(s)
    setLog(l)
  }, [activeSession?.projectPath])

  useEffect(() => {
    if (!active) return
    refresh()
    const timer = window.setInterval(refresh, POLL_INTERVAL)
    return () => window.clearInterval(timer)
  }, [refresh, active])

  // 项目选择不在此处：项目切换统一走左侧「项目/任务」栏（双击项目/单击任务），
  // 看板只跟随当前激活会话所属的项目展示。
  const currentPath = activeSession?.projectPath ?? null

  // ── 本会话子任务 + 按角色组聚合 ────────────────────────────────────────────
  const sessionTasks = useMemo(
    () => Object.entries(subagentProgress).filter(([, p]) => p.sessionId === sessionId),
    [subagentProgress, sessionId],
  )

  const tasksByGroup = useMemo(() => {
    const map = new Map<RoleGroup, GroupedTask[]>()
    for (const [key, p] of sessionTasks) {
      const g = roleGroup(p.task, p.name)
      if (!map.has(g)) map.set(g, [])
      map.get(g)!.push({ key, p })
    }
    for (const arr of map.values()) {
      arr.sort((a, b) => rankTask(a.p.status) - rankTask(b.p.status) || b.p.startedAt - a.p.startedAt)
    }
    return map
  }, [sessionTasks])

  // 8 工位常驻卡:员工会话（M4 主通道）按固定工位驱动；子任务（run_subagent
  // 降级通道）按角色槽位池占位；1 号总监由主循环相位驱动。
  // 会话表 800ms 节流——员工流式输出会高频换 sessions 引用，整看板跟不起。
  const sessionsThrottled = useThrottledValue(useChatStore((s) => s.sessions), 800)
  const runningSessionIds = useChatStore((s) => s.runningSessionIds)
  const workerStates = useMemo(() => {
    const map = new Map<number, { working: boolean; doing: string; sessionId: string }>()
    const projectPath = activeSession?.projectPath
    if (!projectPath) return map
    for (const s of sessionsThrottled) {
      if (!s.workerRole || !s.workerSlot || s.projectPath !== projectPath) continue
      const lastInbound = [...s.messages].reverse().find((m) => m.role === 'user')
      const doing = lastInbound
        ? summarizeTask(stripInboundHeader(lastInbound.content), 30)
        : '待命中 · 等待总监派发'
      map.set(s.workerSlot, { working: runningSessionIds.includes(s.id), doing, sessionId: s.id })
    }
    return map
  }, [sessionsThrottled, runningSessionIds, activeSession?.projectPath])

  // ── 动态增员/解雇（M4）：研发与测试各最少保留 1 名 ──────────────────────
  // 工位池是固定的（研发 4/5/6、测试 7/8），所以「已雇佣数 / 容量」要直接上屏：
  // 旧版按钮点完只在满员时弹一次 toast，而 8 张工位卡本来就在，用户看不出雇佣
  // 生效没有，于是一句「这俩按钮没用」。
  const occupiedWorkerSlots = useMemo(
    () => [...workerStates.keys()].filter((n) => DEV_SLOTS.includes(n) || TEST_SLOTS.includes(n)),
    [workerStates],
  )
  const devWorkerCount = occupiedWorkerSlots.filter((n) => DEV_SLOTS.includes(n)).length
  const testWorkerCount = occupiedWorkerSlots.filter((n) => TEST_SLOTS.includes(n)).length
  const devFull = devWorkerCount >= DEV_SLOTS.length
  const testFull = testWorkerCount >= TEST_SLOTS.length
  const staffedCount = workerStates.size + 1 // +1 = 总监（固定工位）

  const addWorkerFor = (role: WorkerKind) => {
    const projectPath = activeSession?.projectPath
    if (!projectPath) {
      useUIStore.getState().showNotification(t('office.addWorkerNoProject'), 'warning')
      return
    }
    const res = useChatStore.getState().addWorker(projectPath, role)
    if (res.ok) {
      useUIStore.getState().showNotification(t('office.addWorkerHired', { name: res.title }), 'success')
      return
    }
    if (res.reason === 'no-model') {
      useUIStore.getState().showNotification(t('office.addWorkerNoModel'), 'warning')
      useUIStore.getState().openSettings()
      return
    }
    useUIStore.getState().showNotification(t('office.addWorkerFull'), 'warning')
  }
  const removeWorkerFor = (sessionId: string) => {
    useChatStore.getState().removeWorker(sessionId)
  }

  const slotCards = useMemo<SlotCard[]>(() => {
    const assignments = computeSlotAssignments(sessionTasks.map(([key, p]) => ({ key, p })))
    const phase = phaseEntry?.phase
    const cards: SlotCard[] = OFFICE_SLOTS.map((slot) => {
      if (slot.id === 1) {
        // 1 号监管(总监):主循环运行相位驱动,不参与子任务占位
        return {
          slot,
          st: phase ? 'working' : 'idle',
          doing: phase ? `监管 Agent 调度中 · ${SUPERVISOR_PHASE_TEXT[phase] ?? '处理中'}` : '待命中 · 等待派发任务',
          selection: '监管',
          staffed: true,
        }
      }
      // 员工会话固定工位优先——降级通道子任务不与其抢位
      const w = workerStates.get(slot.id)
      if (w) {
        return {
          slot,
          st: w.working ? 'working' : 'idle',
          doing: w.doing,
          selection: SLOT_GROUP[slot.id] ?? '研发',
          workerSessionId: w.sessionId,
          staffed: true,
        }
      }
      const a = assignments[slot.id - 1]
      const task = a.key != null ? sessionTasks.find(([k]) => k === a.key)?.[1] : undefined
      return {
        slot,
        st: a.status,
        doing: task ? summarizeTask(task.task, 30) : '待命中 · 等待派发任务',
        selection: SLOT_GROUP[slot.id] ?? '研发',
        // 固定编制的工位卡一直显示，但「没雇人」和「雇了人在空闲」必须能看出来
        staffed: false,
      }
    })
    const rank: Record<SlotStatus, number> = { working: 0, error: 1, completed: 2, idle: 3 }
    return cards.sort((x, y) => rank[x.st] - rank[y.st] || x.slot.id - y.slot.id)
  }, [sessionTasks, phaseEntry, workerStates])

  // ── M4 员工活动聚合:总监派发 + 员工只读子智能体 + 总监本会话子代理 ────────
  // 工作记录时间线 / NOW 行 / 悬浮窗共用。此前只读总监会话自己的
  // subagentProgress——M4 下真正的活儿在员工会话里跑,工作记录常年空白。
  const directorActivities = useMemo(() => {
    if (!sessionId) return [] as DirectorActivity[]
    return buildDirectorActivities(
      { sessions: sessionsThrottled, progress: subagentProgress, runningSessionIds },
      sessionId,
    )
  }, [sessionsThrottled, subagentProgress, runningSessionIds, sessionId])

  // 默认选中:进入会话时优先第一个有运行中任务的组,其次第一个有任务的组。
  // 点击角色卡即钉住,会话内不再自动抢回——此前的 effect 在任务运行期间每次
  // 数据刷新(约 800ms 换引用)都重选一次,用户点击立刻被覆盖,工作记录被钉死
  // 在「研发」,角色选择形同虚设。
  const [selectedGroup, setSelectedGroup] = useState<BoardSelection>('研发')
  const prevSessionIdRef = useRef(sessionId)
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return
    prevSessionIdRef.current = sessionId
    const first =
      ROLE_GROUPS.find((g) => tasksByGroup.get(g)?.some((x) => x.p.status === 'running')) ??
      ROLE_GROUPS.find((g) => (tasksByGroup.get(g)?.length ?? 0) > 0) ??
      '研发'
    setSelectedGroup(first)
  }, [sessionId, tasksByGroup])

  // ── 团队状态角色卡悬浮窗 ─────────────────────────────────────────────────
  // 对话里的角色汇报只有一句结论；完整工作内容（任务全文、每一步工具调用与
  // 参数、错误）在悬停/点击角色卡时以悬浮窗呈现。
  const [hoveredGroup, setHoveredGroup] = useState<BoardSelection | null>(null)
  const [hoverAnchor, setHoverAnchor] = useState<{ top: number; left: number }>({ top: 0, left: 0 })
  // 卡片 → 悬浮窗之间有微小间隙：离开卡片后延迟 120ms 再关闭，给鼠标跨越间隙
  // 的时间；进入悬浮窗或另一张卡片时取消挂起的关闭。
  const hoverCloseTimer = useRef<number | null>(null)
  const clearHoverClose = () => {
    if (hoverCloseTimer.current != null) {
      window.clearTimeout(hoverCloseTimer.current)
      hoverCloseTimer.current = null
    }
  }
  const scheduleHoverClose = () => {
    clearHoverClose()
    hoverCloseTimer.current = window.setTimeout(() => {
      hoverCloseTimer.current = null
      setHoveredGroup(null)
    }, 120)
  }
  const hoveredTasks = hoveredGroup && hoveredGroup !== '监管' ? (tasksByGroup.get(hoveredGroup) ?? []) : []
  const hoveredDispatches =
    hoveredGroup && hoveredGroup !== '监管'
      ? directorActivities.filter((a) => a.group === hoveredGroup && !a.progress)
      : []

  // ── 角色组聚合状态:「在做什么」取运行中任务,无则按完成/失败/待命回落 ──
  function groupMeta(g: RoleGroup): { status: GroupStatus; doing: string } {
    const tasks = tasksByGroup.get(g) ?? []
    const running = tasks.find((x) => x.p.status === 'running')
    if (running) return { status: 'working', doing: summarizeTask(running.p.task, 30) }
    const failed = tasks.find((x) => x.p.status === 'error' || x.p.status === 'stopped')
    if (failed) return { status: 'error', doing: summarizeTask(failed.p.task, 30) }
    // M4:员工派发同样参与「在做什么」——运行中的派发算工作中,失败回报算异常
    const dispatches = directorActivities.filter((a) => a.group === g && !a.progress)
    const runningDispatch = dispatches.find((a) => a.status === 'running')
    if (runningDispatch) return { status: 'working', doing: summarizeTask(runningDispatch.task, 30) }
    const failedDispatch = dispatches.find((a) => a.status === 'failed')
    if (failedDispatch) return { status: 'error', doing: summarizeTask(failedDispatch.task, 30) }
    if (tasks.length > 0 || dispatches.length > 0) return { status: 'completed', doing: '任务已完成' }
    return { status: 'idle', doing: '待命中 · 等待派发任务' }
  }

  // ── 选中角色的工作记录(时间线) ────────────────────────────────────────────
  const workLog = useMemo(() => {
    if (selectedGroup === '监管') {
      // 1 号监管没有 subagent 进度,时间线展示经营日志(supervisor.md 真实条目)
      const supervisorLog: WorkEntry[] = log.map((e) => ({ t: e.time, kind: 'start', title: e.text }))
      return supervisorLog
    }
    const acts = directorActivities.filter((a) => a.group === selectedGroup)
    const out: WorkEntry[] = []
    for (const a of acts) {
      if (a.progress) {
        const p = a.progress
        out.push({
          t: fmtTime(p.startedAt),
          kind: 'start',
          title: '开始任务',
          desc: summarizeTask(p.task, 42),
          meta: roleLabel(p.task, p.name),
        })
        for (const step of p.steps) {
          out.push({
            t: null,
            kind: step.status === 'error' ? 'error' : step.status === 'success' ? 'done' : 'step',
            title: step.name,
            desc: summarizeArgs(step.arguments),
            meta: step.status.toUpperCase(),
          })
        }
        if (p.status === 'done') {
          out.push({ t: null, kind: 'done', title: '任务完成', desc: '产出已交回监管 Agent 验收', meta: 'DONE' })
        } else if (p.status === 'error' || p.status === 'stopped') {
          out.push({
            t: null,
            kind: 'error',
            title: p.status === 'stopped' ? '已停止' : '执行异常',
            desc: p.error || '',
            meta: p.status.toUpperCase(),
          })
        }
      } else {
        // 员工派发:员工本体的工具步骤不进时间线(粒度与左栏任务区一致),
        // 回报首行作为结果展示。
        out.push({
          t: fmtTime(a.startedAt),
          kind: 'start',
          title: '开始任务',
          desc: summarizeTask(a.task, 42),
          meta: a.label,
        })
        if (a.status === 'done') {
          out.push({ t: null, kind: 'done', title: '任务完成', desc: a.reportFirstLine || '回报已送达总监', meta: 'DONE' })
        } else if (a.status === 'failed') {
          out.push({ t: null, kind: 'error', title: '执行异常', desc: a.reportFirstLine || '', meta: 'FAILED' })
        } else if (a.status === 'pending') {
          out.push({ t: null, kind: 'step', title: '等待回报', meta: 'PENDING' })
        }
      }
    }
    // 时间线只保留最近 60 条:子任务步骤全量铺开可达上千行 DOM,看板 ~1Hz
    // 刷新时反复重建(卡顿主因之一);截断只牺牲「更早的过程」,最新进展完整。
    return out.slice(-60)
  }, [directorActivities, selectedGroup, log])

  // 选中组内正在运行的活动:驱动 NOW 实时行(子代理有真实步数进度条,
  // 纯派发只显示运行时长)。
  const runningActivity =
    selectedGroup !== '监管'
      ? directorActivities.find((a) => a.group === selectedGroup && a.status === 'running') ?? null
      : null

  // ── 汇总指标 ───────────────────────────────────────────────────────────────
  const percent = status?.percent ?? null
  const badgeRound = status?.round != null ? `R${status.round}` : null
  const runningCount = sessionTasks.filter(([, p]) => p.status === 'running').length
  const doneCount = sessionTasks.filter(([, p]) => p.status === 'done').length
  const failedCount = sessionTasks.filter(([, p]) => p.status === 'error' || p.status === 'stopped').length
  const todoCount = sessionTasks.length - runningCount - doneCount - failedCount
  const now = Date.now()

  // ── 最新状态汇报条:经营日志最新一条(真实) ─────────────────────────────────
  const latestLog = log[0] ?? null

  const headerStyle: CSSProperties = {
    padding: '10px 14px',
    borderBottom: `1px solid ${HAIRLINE}`,
    background: 'rgba(250, 250, 252, 0.6)',
  }

  return (
    <div className="h-full min-h-0 flex flex-col overflow-y-auto" style={{ background: CANVAS }}>
      {/* 顶部:当前项目看板标题（项目选择统一在左侧项目/任务栏进行） */}
      <div className="shrink-0 px-4 pt-3 pb-2 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <h1 className="text-[17px] font-bold truncate min-w-0" style={{ color: '#0d1c2d' }}>
            {(currentPath?.split(/[/\\]/).pop() || t('office.currentProject'))}
            <span style={{ color: '#c2c6d5', fontWeight: 400, margin: '0 6px' }}>·</span>
            {t('office.boardTitle')}
          </h1>
        </div>
        {/* 右侧:MCP 分配入口（员工按角色可用哪些 MCP 服务器,存 .ourcode/company.json） */}
        {currentPath && (
          <button
            className="shrink-0 rounded-md"
            style={{
              fontSize: 12, color: '#0058bc', background: '#F8F9FF',
              border: `1px solid ${HAIRLINE}`, padding: '4px 12px', cursor: 'pointer',
            }}
            onClick={() => setMcpPanelOpen(true)}
          >
            {t('office.mcpAssign')}
          </button>
        )}
      </div>

      {/* MCP 分配面板（模态覆盖层） */}
      {mcpPanelOpen && currentPath && (
        <RoleMcpSettingsCard projectPath={currentPath} onClose={() => setMcpPanelOpen(false)} />
      )}

      {/* 三栏看板(对齐设计稿 V_K 的 3:5:4 栏宽——团队状态栏最宽,容纳一排 4 个工位小方卡)。
          宽度不足时(中央列被左右栏挤窄)改为纵向堆叠:三栏并排时每栏只剩几十像素,
          标题被截成「需…」、工位卡截成两个字,属于「显示不全」的另一半原因。 */}
      <div
        ref={gridRef}
        data-testid="office-dashboard"
        className="px-4 pb-2 grid gap-3"
        style={{
          minWidth: 0,
          flex: '1 1 auto',
          // 三栏内容保底高度:看板被拖矮时整块看板滚动,而不是把三栏压成零高度
          // (压扁后栏内 overflow-y-auto 高度归零,内容既看不见也滚不到)。
          minHeight: stacked ? 0 : 200,
          gridTemplateColumns: stacked
            ? 'minmax(0, 1fr)'
            : 'minmax(0, 3fr) minmax(0, 5fr) minmax(0, 4fr)',
          // 行高必须是可收缩的确定高度(minmax(0,1fr)),不能是默认 auto:
          // auto 行按内容撑高——任一栏内容超高时整行溢出面板,被底部汇报条/
          // 面板裁掉(竖向展示不全),栏内滚动区也因无确定高度而失效。
          gridTemplateRows: stacked ? 'repeat(3, minmax(200px, 1fr))' : 'minmax(0, 1fr)',
        }}
      >
        {/* ── 栏 1:总任务进度 ── */}
        <div className="bg-white rounded-lg border flex flex-col overflow-hidden" style={{ borderColor: HAIRLINE, minWidth: 0 }}>
          <div style={headerStyle}>
            <div className="flex justify-between items-center mb-2">
              <h2 className="text-[13px] font-bold flex items-center gap-1.5" style={{ color: '#0d1c2d' }}>
                <span style={{ fontSize: 15, color: '#0058bc' }}>◧</span>
                {t('office.totalProgress')}
              </h2>
              {badgeRound && (
                <span
                  className="shrink-0"
                  style={{
                    fontFamily: MONO_FONT, fontSize: 10, color: MONO.t2,
                    background: '#F8F9FF', border: `1px solid ${HAIRLINE}`,
                    borderRadius: 4, padding: '1px 7px',
                  }}
                >
                  {badgeRound}
                </span>
              )}
            </div>
            {/* 整体进度条:渐变填充 */}
            <div className="h-2 w-full rounded-full overflow-hidden" style={{ background: '#e5efff' }}>
              <div
                className="h-full rounded-full transition-all duration-500"
                style={{
                  width: `${percent != null ? Math.min(100, Math.max(0, percent)) : 0}%`,
                  background: GRADIENT.blue,
                }}
              />
            </div>
            <div className="flex justify-between mt-1.5" style={{ fontFamily: MONO_FONT, fontSize: 10.5, color: MONO.t3 }}>
              <span>{percent != null ? `${Math.round(percent)}%` : '—'}</span>
              <span>
                {doneCount}/{sessionTasks.length} {t('office.taskCount')}
              </span>
            </div>
          </div>

          {/* 任务分组:进行中 / 已完成 / 失败 / 待办 */}
          <div className="flex-1 min-h-0 overflow-y-auto p-2.5 flex flex-col gap-2">
            {sessionTasks.length === 0 && (
              <div className="flex-1 flex items-center justify-center text-center px-4" style={{ fontSize: 12, color: MONO.t3 }}>
                {t('office.noTasks')}
              </div>
            )}
            {sessionTasks
              .slice()
              .sort((a, b) => rankTask(a[1].status) - rankTask(b[1].status) || b[1].startedAt - a[1].startedAt)
              .map(([key, p]) => {
                const tm = p.status === 'done' ? { color: '#16a34a' } : p.status === 'error' || p.status === 'stopped' ? { color: '#dc2626' } : { color: '#0058bc' }
                return (
                  <div
                    key={key}
                    className="flex items-start gap-2.5 p-2 rounded-md border"
                    style={{
                      borderColor: p.status === 'running' ? 'rgba(0,88,188,0.2)' : HAIRLINE,
                      background: p.status === 'running' ? 'rgba(232,240,255,0.25)' : '#FBFBFC',
                      position: 'relative',
                    }}
                    title={p.status === 'running' ? `${t('office.toolCalls')}: ${p.toolCallCount}` : p.error || undefined}
                  >
                    {p.status === 'running' && (
                      <span
                        className="absolute left-0 top-0 bottom-0 rounded-l-md"
                        style={{ width: 3, background: '#0058bc' }}
                      />
                    )}
                    {/* 状态指示:运行中彩虹环旋转 / 完成绿勾 / 失败红叉 */}
                    {p.status === 'running' ? (
                      <span
                        className="shrink-0 rounded-full animate-spin"
                        style={{
                          width: 15, height: 15, padding: 2, marginTop: 1,
                          background: GRADIENT.rainbow,
                          animationDuration: '2s',
                        }}
                      >
                        <span className="block w-full h-full rounded-full" style={{ background: '#fff' }} />
                      </span>
                    ) : p.status === 'done' ? (
                      <span
                        className="shrink-0 rounded-full flex items-center justify-center mt-0.5"
                        style={{ width: 15, height: 15, border: '1.5px solid #16a34a', color: '#16a34a', fontSize: 10, fontWeight: 700, background: 'rgba(22,163,74,0.08)' }}
                      >
                        ✓
                      </span>
                    ) : (
                      <span
                        className="shrink-0 rounded-full flex items-center justify-center mt-0.5"
                        style={{ width: 15, height: 15, border: '1.5px solid #dc2626', color: '#dc2626', fontSize: 10, fontWeight: 700, background: 'rgba(220,38,38,0.06)' }}
                      >
                        ✕
                      </span>
                    )}
                    <div className="flex flex-col flex-1 min-w-0">
                      <span
                        className="truncate"
                        style={{
                          fontSize: 12.5, fontWeight: 500, color: '#0d1c2d',
                          textDecoration: p.status === 'done' ? 'line-through' : undefined,
                          opacity: p.status === 'done' ? 0.55 : 1,
                        }}
                      >
                        {summarizeTask(p.task, 34)}
                      </span>
                      <span className="mt-1 flex items-center gap-1.5 min-w-0">
                        <span
                          className="shrink-0 rounded flex items-center justify-center"
                          style={{
                            width: 16, height: 16, borderRadius: 999,
                            background: roleAvatar(roleLabel(p.task, p.name)).bg,
                            color: '#fff', fontSize: 9, fontWeight: 700,
                          }}
                        >
                          {roleAvatar(roleLabel(p.task, p.name)).char}
                        </span>
                        <span className="truncate" style={{ fontFamily: MONO_FONT, fontSize: 9.5, color: MONO.t3 }}>
                          {roleLabel(p.task, p.name)}
                        </span>
                        <span className="shrink-0 ml-auto" style={{ fontFamily: MONO_FONT, fontSize: 9.5, color: tm.color, fontWeight: 600 }}>
                          {p.status === 'running'
                            ? `RUNNING ${formatDuration(now - p.startedAt)}`
                            : p.status === 'done' ? 'DONE' : 'FAILED'}
                        </span>
                      </span>
                    </div>
                  </div>
                )
              })}
            {/* 待办:暂无真实待办队列,虚线空态提示 */}
            {todoCount === 0 && sessionTasks.length > 0 && (
              <div
                className="rounded-md border border-dashed flex items-center justify-center px-3 py-2"
                style={{ borderColor: HAIRLINE, fontSize: 11, color: MONO.t3 }}
              >
                {t('office.noTodo')}
              </div>
            )}
          </div>
        </div>

        {/* ── 栏 2:团队状态(8 工位常驻) ── */}
        <div className="bg-white rounded-lg border flex flex-col overflow-hidden" style={{ borderColor: HAIRLINE, minWidth: 0 }}>
          <div style={headerStyle}>
            <h2 className="text-[13px] font-bold flex items-center gap-1.5" style={{ color: '#0d1c2d' }}>
              <span style={{ fontSize: 15, color: MONO.t2 }}>◈</span>
              {t('office.teamStatus')}
              {/* M4 动态编制：研发/测试增员。按钮上直接显示「已雇佣/容量」，
                  满员即置灰并说明，而不是点完只弹一次容易被忽略的 toast。 */}
              <span className="flex items-center gap-1 ml-2">
                <button
                  onClick={() => addWorkerFor('dev')}
                  disabled={devFull}
                  title={devFull
                    ? t('office.addWorkerFullDev', { used: devWorkerCount, cap: DEV_SLOTS.length })
                    : t('office.addDev')}
                  className={devFull ? 'rounded px-1.5' : 'rounded px-1.5 transition-colors hover:bg-black/5'}
                  style={{
                    fontSize: 10.5, fontWeight: 500,
                    color: devFull ? '#94A3B8' : '#0058bc',
                    background: devFull ? 'rgba(148,163,184,0.10)' : 'transparent',
                    border: `1px solid ${HAIRLINE}`,
                    cursor: devFull ? 'not-allowed' : 'pointer',
                  }}
                >
                  ＋{t('office.devGroup')}
                  <span style={{ marginLeft: 3, fontFamily: MONO_FONT, fontSize: 9.5, opacity: 0.75 }}>
                    {devWorkerCount}/{DEV_SLOTS.length}
                  </span>
                </button>
                <button
                  onClick={() => addWorkerFor('test')}
                  disabled={testFull}
                  title={testFull
                    ? t('office.addWorkerFullTest', { used: testWorkerCount, cap: TEST_SLOTS.length })
                    : t('office.addTest')}
                  className={testFull ? 'rounded px-1.5' : 'rounded px-1.5 transition-colors hover:bg-black/5'}
                  style={{
                    fontSize: 10.5, fontWeight: 500,
                    color: testFull ? '#94A3B8' : '#0058bc',
                    background: testFull ? 'rgba(148,163,184,0.10)' : 'transparent',
                    border: `1px solid ${HAIRLINE}`,
                    cursor: testFull ? 'not-allowed' : 'pointer',
                  }}
                >
                  ＋{t('office.testGroup')}
                  <span style={{ marginLeft: 3, fontFamily: MONO_FONT, fontSize: 9.5, opacity: 0.75 }}>
                    {testWorkerCount}/{TEST_SLOTS.length}
                  </span>
                </button>
              </span>
              <span className="shrink-0 ml-auto" style={{ fontFamily: MONO_FONT, fontSize: 9.5, fontWeight: 600, color: MONO.t3 }}>
                {t('office.staffedCount', { n: staffedCount, total: OFFICE_SLOTS.length })}
              </span>
            </h2>
          </div>
          {/* 8 工位常驻小方卡(宽面板一排 4 个、共 2 行;面板变窄自动减少每行数量,
              不把角色名截成「需…」),极简结构:状态点 + 角色名 + 状态词;
              按状态排列(工作中 → 失败 → 已完成 → 空闲中);
              点击切换右侧工作记录,悬停弹完整工作内容。
              卡片不放 overflow-hidden(会清零固有最小高度、把网格行压扁),
              配合 auto-rows-max 行高始终按内容;高度不够由容器滚动兜底。 */}
          <div
            className="flex-1 min-h-0 overflow-y-auto p-2 grid auto-rows-max content-start gap-1"
            style={{
              background: 'rgba(15,23,42,0.02)',
              // auto-fit + 最小 92px:面板约 500px 时一排 4~5 个,被挤窄时降为 3 个一行,
              // 既不把角色名截成「需…」,也不会让 8 张卡撑成需要滚动才看得全的 4 行。
              // (行距/卡片内边距同时收窄,3 行 ≈149px,常规看板高度内不用滚动。)
              gridTemplateColumns: 'repeat(auto-fit, minmax(92px, 1fr))',
            }}
          >
            {slotCards.map(({ slot, st, selection, workerSessionId, staffed }) => {
              const meta = GROUP_STATUS[st]
              const selected = selection === selectedGroup
              const working = st === 'working'
              // 解雇入口：仅员工会话且同类员工 >1 名时可移除（最少保留 1 名）
              const isDev = DEV_SLOTS.includes(slot.id)
              const removable = !!workerSessionId && (isDev ? devWorkerCount > 1 : testWorkerCount > 1)
              return (
                <button
                  key={slot.id}
                  onClick={() => setSelectedGroup(selection)}
                  onMouseEnter={(e) => {
                    clearHoverClose()
                    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                    setHoverAnchor({ top: rect.bottom + 6, left: rect.left })
                    setHoveredGroup(selection)
                  }}
                  onMouseLeave={scheduleHoverClose}
                  className="relative group flex flex-col gap-0.5 text-left transition-colors"
                  style={{
                    padding: '4px 8px',
                    borderRadius: 8,
                    // 空位：虚线 + 灰底，一眼看出「这张卡还没雇人」（增员后变实线白底）
                    background: staffed ? '#fff' : 'rgba(148,163,184,0.07)',
                    // 空位用虚线、在岗用实线；选中态在空位上也保持虚线（只换主色），
                    // 否则「选中了研发组」会把所有研发空位画成实线，又看不出空位。
                    border: staffed
                      ? selected ? '1.5px solid #0058bc' : `1px solid ${HAIRLINE}`
                      : selected ? '1.5px dashed #0058bc' : '1px dashed rgba(148,163,184,0.55)',
                    cursor: 'pointer',
                  }}
                  title={staffed
                    ? `${t('office.viewWorkLog')}: ${slot.role}`
                    : t('office.slotVacantHint')}
                >
                  {removable && (
                    <span
                      role="button"
                      title={t('office.removeWorker')}
                      onClick={(e) => {
                        e.stopPropagation()
                        removeWorkerFor(workerSessionId!)
                      }}
                      className="absolute -top-1.5 -right-1.5 z-10 flex items-center justify-center rounded-full opacity-0 group-hover:opacity-100 transition-opacity"
                      style={{
                        width: 16, height: 16, background: '#fff',
                        border: '1px solid rgba(220,38,38,0.4)', color: '#DC2626', fontSize: 11, lineHeight: 1,
                      }}
                    >
                      −
                    </span>
                  )}
                  {/* 状态点 + 角色名(运行中状态点脉冲) */}
                  <span className="flex items-center gap-1.5 min-w-0 w-full">
                    <span
                      className="shrink-0 inline-block rounded-full"
                      style={{
                        width: 6, height: 6,
                        background: staffed ? meta.dot : 'rgba(148,163,184,0.45)',
                        animation: working ? 'pulseSoft 1.6s ease-in-out infinite' : undefined,
                      }}
                    />
                    <span
                      className="truncate text-[12px] font-bold"
                      style={{
                        color: selected ? '#0058bc' : staffed ? '#0d1c2d' : '#8b94a3',
                        lineHeight: 1.25,
                      }}
                    >
                      {slot.role}
                    </span>
                  </span>
                  {/* 状态词,左缩进与角色名对齐 */}
                  <span
                    className="truncate w-full"
                    style={{
                      fontSize: 10, fontWeight: 600,
                      color: staffed ? meta.text : '#a3acba',
                      paddingLeft: 12, lineHeight: 1.25,
                    }}
                  >
                    {staffed ? t(meta.labelKey) : t('office.slotVacant')}
                  </span>
                </button>
              )
            })}
          </div>
        </div>

        {/* ── 栏 3:工作记录 · <选中角色> ── */}
        <div className="bg-white rounded-lg border flex flex-col overflow-hidden relative" style={{ borderColor: HAIRLINE, minWidth: 0 }}>
          <div style={headerStyle}>
            <h2 className="text-[13px] font-bold flex items-center gap-1.5" style={{ color: '#0d1c2d' }}>
              <span style={{ fontSize: 15, color: MONO.t2 }}>◷</span>
              {t('office.workLog')}
              <span style={{ color: '#c2c6d5', fontWeight: 400, margin: '0 2px' }}>·</span>
              {selectionName(selectedGroup)}
            </h2>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto p-4 relative">
            {/* 时间线竖线 */}
            <div
              className="absolute"
              style={{ left: 31, top: 16, bottom: 16, width: 1, background: 'rgba(15,23,42,0.08)' }}
            />
            <div className="flex flex-col gap-4 relative">
              {workLog.length === 0 && !runningActivity && (
                <div className="text-center py-8" style={{ fontSize: 12, color: MONO.t3 }}>
                  {t('office.noWorkLog')}
                </div>
              )}
              {workLog.map((e, i) => {
                const dotColor =
                  e.kind === 'done' ? '#16a34a' : e.kind === 'error' ? '#dc2626' : e.kind === 'start' ? '#0058bc' : '#c2c6d5'
                const titleColor = e.kind === 'error' ? '#dc2626' : '#0d1c2d'
                return (
                  <div key={i} className="flex gap-3">
                    <div className="w-7 text-right shrink-0 pt-0.5">
                      <span style={{ fontFamily: MONO_FONT, fontSize: 10, color: MONO.t3 }}>{e.t ?? ''}</span>
                    </div>
                    <span
                      className="shrink-0 rounded-full mt-1"
                      style={{ width: 10, height: 10, background: '#fff', border: `3px solid ${dotColor}`, zIndex: 1 }}
                    />
                    <div className="flex-1 min-w-0 pb-0.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="truncate text-[12px]" style={{ color: titleColor, fontWeight: e.kind === 'start' ? 500 : 400 }}>
                          {e.title}
                        </span>
                        {e.meta && (
                          <span className="shrink-0" style={{ fontFamily: MONO_FONT, fontSize: 9, color: MONO.t3 }}>
                            {e.meta}
                          </span>
                        )}
                      </div>
                      {e.desc && (
                        <div
                          className="truncate mt-0.5"
                          style={{
                            fontFamily: e.kind === 'step' ? MONO_FONT : undefined,
                            fontSize: e.kind === 'step' ? 10.5 : 11,
                            color: e.kind === 'step' ? '#64748b' : MONO.t2,
                          }}
                        >
                          {e.desc}
                        </div>
                      )}
                    </div>
                  </div>
                )
              })}
              {/* NOW 实时行:选中组有运行中活动时 */}
              {runningActivity && (
                <div className="flex gap-3">
                  <div className="w-7 text-right shrink-0 pt-0.5">
                    <span style={{ fontFamily: MONO_FONT, fontSize: 10, fontWeight: 700, color: '#0058bc' }}>
                      {t('office.nowLabel')}
                    </span>
                  </div>
                  <span
                    className="shrink-0 rounded-full animate-spin"
                    style={{
                      width: 14, height: 14, padding: 2, marginTop: 0,
                      background: GRADIENT.rainbow, animationDuration: '2s', zIndex: 1,
                    }}
                  >
                    <span className="block w-full h-full rounded-full" style={{ background: '#fff' }} />
                  </span>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[12px] font-medium" style={{ color: '#0058bc' }}>
                        {t('office.workInProgress')}
                      </span>
                      <span
                        className="shrink-0"
                        style={{
                          fontFamily: MONO_FONT, fontSize: 9.5, fontWeight: 600, color: '#0058bc',
                          background: '#e8f0ff', borderRadius: 4, padding: '1px 7px',
                        }}
                      >
                        RUNNING {formatDuration(now - runningActivity.startedAt)}
                      </span>
                    </div>
                    {/* 子代理才有真实步数进度;纯员工派发不画假进度条 */}
                    {runningActivity.progress && (
                      <div className="w-full h-1 rounded-full mt-2 overflow-hidden" style={{ background: '#e5efff' }}>
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${Math.min(100, Math.max(8, Math.round((runningActivity.progress.toolCallCount / 8) * 60 + 20)))}%`,
                            background: '#0058bc',
                            animation: 'pulseSoft 1.6s ease-in-out infinite',
                          }}
                        />
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 底部:最新状态汇报条(渐变描边) */}
      <div className="shrink-0 px-4 pb-3">
        <div
          className="h-10 rounded-lg flex items-center px-4 justify-between gap-3"
          style={{
            background: 'linear-gradient(white, white) padding-box, linear-gradient(90deg, #0058bc, #8b5cf6, #ec4899) border-box',
            border: '1px solid transparent',
          }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <span style={{ color: '#0058bc', fontSize: 14 }}>◉</span>
            <span className="shrink-0 text-[12px] font-bold" style={{ color: '#0d1c2d' }}>
              {t('office.latestStatus')}:
            </span>
            <span className="truncate text-[12px]" style={{ color: '#424753' }}>
              {latestLog ? latestLog.text : t('office.noLog')}
            </span>
          </div>
          {latestLog && (
            <span className="shrink-0" style={{ fontFamily: MONO_FONT, fontSize: 10.5, color: MONO.t3 }}>
              {latestLog.time}
            </span>
          )}
        </div>
      </div>

      {/* 团队状态角色卡悬浮窗：完整工作内容（任务全文 + 工具步骤 + 错误）。
          固定定位贴卡片下方，鼠标离开卡片即消失；越界时向上翻。 */}
      {hoveredGroup && (
        <div
          onMouseEnter={clearHoverClose}
          onMouseLeave={scheduleHoverClose}
          className="fixed z-[70] rounded-xl border shadow-xl"
          style={{
            top: Math.min(hoverAnchor.top, window.innerHeight - 420),
            left: hoverAnchor.left,
            width: 340,
            maxHeight: 400,
            overflowY: 'auto',
            background: '#fff',
            borderColor: HAIRLINE,
            boxShadow: '0 12px 40px rgba(15,23,42,0.16)',
          }}
        >
          <div className="sticky top-0 flex items-center justify-between px-3.5 py-2.5 border-b" style={{ borderColor: HAIRLINE, background: '#FAFAFC' }}>
            <span className="text-[12px] font-bold" style={{ color: '#0d1c2d' }}>{selectionName(hoveredGroup)} · 工作内容</span>
            <span
              className="rounded-full"
              style={{
                fontSize: 10, fontWeight: 600, padding: '2px 8px',
                color: (hoveredGroup === '监管'
                  ? GROUP_STATUS[phaseEntry ? 'working' : 'idle']
                  : GROUP_STATUS[groupMeta(hoveredGroup).status]).text,
                background: (hoveredGroup === '监管'
                  ? GROUP_STATUS[phaseEntry ? 'working' : 'idle']
                  : GROUP_STATUS[groupMeta(hoveredGroup).status]).pillBg,
              }}
            >
              {t((hoveredGroup === '监管'
                ? GROUP_STATUS[phaseEntry ? 'working' : 'idle']
                : GROUP_STATUS[groupMeta(hoveredGroup).status]).labelKey)}
            </span>
          </div>
          {hoveredGroup === '监管' ? (
            log.length === 0 ? (
              <div className="px-3.5 py-6 text-center" style={{ fontSize: 11.5, color: MONO.t3 }}>
                {t('office.noWorkLog')}
              </div>
            ) : (
              <div className="px-3.5 py-2.5 flex flex-col">
                {log.map((e, i) => (
                  <div key={i} className="flex items-start gap-2 py-1.5 border-b last:border-b-0" style={{ borderColor: HAIRLINE }}>
                    <span className="shrink-0" style={{ fontFamily: MONO_FONT, fontSize: 9.5, color: MONO.t3, width: 58 }}>
                      {e.time}
                    </span>
                    <span className="min-w-0 flex-1" style={{ fontSize: 11, color: '#424753', lineHeight: 1.5 }}>
                      {e.text}
                    </span>
                  </div>
                ))}
              </div>
            )
          ) : (
            <>
              {hoveredTasks.length === 0 && hoveredDispatches.length === 0 && (
                <div className="px-3.5 py-6 text-center" style={{ fontSize: 11.5, color: MONO.t3 }}>
                  {t('office.noWorkLog')}
                </div>
              )}
              {hoveredTasks.map(({ key, p }) => (
                <div key={key} className="px-3.5 py-3 border-b last:border-b-0" style={{ borderColor: HAIRLINE }}>
                  <div className="flex items-start gap-2">
                    <span
                      className="shrink-0 rounded-full flex items-center justify-center mt-0.5"
                      style={{ width: 16, height: 16, background: roleAvatar(roleLabel(p.task, p.name)).bg, color: '#fff', fontSize: 8.5, fontWeight: 700 }}
                    >
                      {roleAvatar(roleLabel(p.task, p.name)).char}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[12px] font-semibold" style={{ color: '#0d1c2d' }}>{roleLabel(p.task, p.name)}</span>
                        <span
                          className="shrink-0"
                          style={{
                            fontFamily: MONO_FONT, fontSize: 9, fontWeight: 600,
                            color: p.status === 'running' ? '#0058bc' : p.status === 'done' ? '#16a34a' : '#dc2626',
                          }}
                        >
                          {p.status === 'running' ? 'RUNNING' : p.status === 'done' ? 'DONE' : 'FAILED'}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[12px] leading-relaxed break-words" style={{ color: '#424753' }}>
                        {summarizeTask(p.task, 240)}
                      </div>
                      {p.steps.length > 0 && (
                        <div className="mt-1.5 flex flex-col gap-1">
                          {p.steps.map((st) => (
                            <div key={st.id} className="flex items-start gap-1.5">
                              <span
                                className="shrink-0 mt-[3px] rounded-full"
                                style={{
                                  width: 5, height: 5,
                                  background: st.status === 'success' ? '#16a34a' : st.status === 'error' ? '#dc2626' : '#0058bc',
                                }}
                              />
                              <div className="min-w-0 flex-1" style={{ fontFamily: MONO_FONT, fontSize: 10, color: '#64748b' }}>
                                <span style={{ color: '#334155', fontWeight: 500 }}>{st.name}</span>
                                <span className="block truncate" title={summarizeArgs(st.arguments)}>{summarizeArgs(st.arguments)}</span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                      {p.error && (
                        <div className="mt-1 text-[11px] leading-relaxed break-words" style={{ color: '#dc2626' }}>{p.error}</div>
                      )}
                    </div>
                  </div>
                </div>
              ))}
              {hoveredDispatches.map((a) => (
                <div key={a.key} className="px-3.5 py-3 border-b last:border-b-0" style={{ borderColor: HAIRLINE }}>
                  <div className="flex items-start gap-2">
                    <span
                      className="shrink-0 rounded-full flex items-center justify-center mt-0.5"
                      style={{ width: 16, height: 16, background: roleAvatar(a.label).bg, color: '#fff', fontSize: 8.5, fontWeight: 700 }}
                    >
                      {roleAvatar(a.label).char}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[12px] font-semibold" style={{ color: '#0d1c2d' }}>{a.label}</span>
                        <span
                          className="shrink-0"
                          style={{
                            fontFamily: MONO_FONT, fontSize: 9, fontWeight: 600,
                            color: a.status === 'running' ? '#0058bc' : a.status === 'done' ? '#16a34a' : a.status === 'failed' ? '#dc2626' : '#94a3b8',
                          }}
                        >
                          {a.status === 'running' ? 'RUNNING' : a.status === 'done' ? 'DONE' : a.status === 'failed' ? 'FAILED' : 'PENDING'}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[12px] leading-relaxed break-words" style={{ color: '#424753' }}>
                        {summarizeTask(a.task, 240)}
                      </div>
                      {a.reportFirstLine && (
                        <div className="mt-1 text-[11px] leading-relaxed break-words" style={{ color: '#64748b' }}>{a.reportFirstLine}</div>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  )
}
