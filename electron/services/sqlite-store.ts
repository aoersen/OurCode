import Database from 'better-sqlite3'
import { join } from 'path'
import { existsSync, mkdirSync } from 'fs'
import { v4 as uuidv4 } from 'uuid'
import { CryptoService } from './crypto'
import { ApiConfigGroup, ChatSession, ChatMessage, ChatBranch, UserPreferences, Memory, Checkpoint, RevertedFileRecord, TodoItem, Workflow, AgentRun, SubAgentProgress, UsageEvent, UsageSummary, UsageRankRow, ClawAgentState, ClawChannelConfig, WorkspaceCheckpoint } from '../../shared/types'
import { isClawChannelId } from '../../shared/claw'
import { DEFAULT_PREFERENCES } from '../../shared/constants'

/** 每个会话保留的子任务记录条数上限（一人公司任务流的回看深度）。 */
const MAX_SUBAGENT_RUNS_PER_SESSION = 60

/** Parse a JSON column safely ('' / null / invalid → fallback) */
function parseJsonField<T>(value: string | null | undefined, fallback: T): T {
  if (value === undefined || value === null || value === '') return fallback
  try {
    return JSON.parse(value) as T
  } catch {
    return fallback
  }
}

/** custom_headers 必须是对象：坏 JSON / null / 数组一律退回空表，避免一条脏
 *  数据把整条配置（乃至整张配置表）的读取带崩。 */
function parseHeaders(value: string | null | undefined): Record<string, string> {
  const parsed = parseJsonField<unknown>(value, {})
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  return parsed as Record<string, string>
}

/** Minimal message shape the tool-call backfill needs. */
interface ToolPairingMessage {
  role: string
  toolCalls?: Array<{ id: string }>
  toolCallId?: string
}

/**
 * Older builds never persisted `tool_call_id`, so standalone tool messages load
 * without an id. `sanitizeToolPairing` then cannot answer the assistant's
 * tool_calls and strips the entire tool history from the outgoing request — the
 * model silently loses every file it read/edited once the app is restarted
 * (and the context percentage looks like it shrank).
 *
 * The pairing is recoverable: the agent loop appends an assistant tool_calls
 * message followed by its tool responses in call order. Assign each round's ids
 * in order; messages that already carry an id are left untouched, so this is
 * idempotent and safe to run on every load.
 */
export function backfillMessageToolCallIds<T extends ToolPairingMessage>(messages: T[]): T[] {
  let pending: string[] = []
  for (const m of messages) {
    if (m.role === 'assistant') {
      pending = (m.toolCalls ?? []).map((tc) => tc.id).filter((id) => !!id)
      continue
    }
    if (m.role === 'tool') {
      if (m.toolCallId) {
        // Already paired (new-version row): consume its id so the remaining
        // legacy rows in the same round keep their own order.
        const at = pending.indexOf(m.toolCallId)
        if (at >= 0) pending.splice(at, 1)
      } else if (pending.length > 0) {
        m.toolCallId = pending.shift()
      }
      continue
    }
    // A user/system turn ends the round: leftover ids belonged to calls whose
    // responses never landed (interrupted run) — they stay unpaired and get
    // stripped by the request sanitizer, which is the correct degradation.
    pending = []
  }
  return messages
}

/** Map one `chat_messages` row to the renderer's ChatMessage shape. Shared by
 *  the session list (legacy/full load) and the per-session lazy hydration path
 *  so both produce byte-identical objects. */
function mapMessageRow(msg: any): ChatMessage {
  const toolResults = parseJsonField<ChatMessage['toolResults']>(msg.tool_results, undefined)
  const toolCalls = parseJsonField<ChatMessage['toolCalls']>(msg.tool_calls, undefined)
  const attachments = parseJsonField<ChatMessage['attachments']>(
    msg.attachments ? msg.attachments : '', undefined,
  )
  const thinkingBlocks = parseJsonField<ChatMessage['thinkingBlocks']>(
    msg.thinking_blocks ? msg.thinking_blocks : '', undefined,
  )
  return {
    id: msg.id,
    role: msg.role,
    content: msg.content,
    sortOrder: msg.sort_order,
    contextFiles: parseJsonField<string[]>(msg.context_files, []),
    tokenCount: msg.token_count,
    attachments: attachments?.length ? attachments : undefined,
    thinking: msg.thinking ? msg.thinking : undefined,
    thinkingBlocks: thinkingBlocks?.length ? thinkingBlocks : undefined,
    editedAt: msg.edited_at || undefined,
    toolCalls: toolCalls?.length ? toolCalls : undefined,
    toolResults: toolResults?.length ? toolResults : undefined,
    toolCallId: msg.tool_call_id || (toolResults?.[0]?.toolCallId) || undefined,
    requestStartedAt: msg.request_started_at || undefined,
    requestDurationMs: msg.request_duration_ms || undefined,
    ttftMs: msg.ttft_ms || undefined,
    requestTokensIn: msg.request_tokens_in || undefined,
    requestTokensOut: msg.request_tokens_out || undefined,
    createdAt: msg.created_at,
  }
}

export interface SQLiteStoreOptions {
  /** The worker thread opens the DB after the main process has already run the
   *  schema setup/migrations — re-running them from a second connection would
   *  race the ALTER TABLE/data migrations. */
  skipMigrations?: boolean
  /** SQLite lock wait for the second connection (the main thread also writes
   *  config/usage/checkpoints while the worker persists chat messages). */
  busyTimeoutMs?: number
}

export class SQLiteStore {
  private db: Database.Database
  private crypto: CryptoService

  constructor(userDataPath: string, opts: SQLiteStoreOptions = {}) {
    const dbDir = join(userDataPath, 'data')
    if (!existsSync(dbDir)) {
      mkdirSync(dbDir, { recursive: true })
    }

    const dbPath = join(dbDir, 'ourcode.db')
    this.db = new Database(dbPath)
    // Two connections (main + chat worker) can briefly write different tables;
    // wait for the other writer instead of throwing SQLITE_BUSY.
    this.db.pragma(`busy_timeout = ${Math.max(0, opts.busyTimeoutMs ?? 5000)}`)
    // WAL: better concurrency for the frequent session saves (agent runs write
    // on every round / tool result) and lighter write amplification than the
    // default rollback journal.
    this.db.pragma('journal_mode = WAL')
    this.crypto = new CryptoService()

    if (!opts.skipMigrations) {
      this.initTables()
      this.migrateTables()
    }
  }

  getCrypto(): CryptoService {
    return this.crypto
  }

  private migrateTables(): void {
    // Add color column if missing
    const columns = this.db.prepare("PRAGMA table_info(api_config_groups)").all() as any[]
    const hasColor = columns.some((c: any) => c.name === 'color')
    if (!hasColor) {
      this.db.exec("ALTER TABLE api_config_groups ADD COLUMN color TEXT DEFAULT ''")
    }
    // Add sort_order column if missing (for drag-reorder persistence)
    if (!columns.some((c: any) => c.name === 'sort_order')) {
      this.db.exec("ALTER TABLE api_config_groups ADD COLUMN sort_order INTEGER DEFAULT 0")
    }
    // Add skip_tls_verify column if missing (per-group intranet cert bypass)
    if (!columns.some((c: any) => c.name === 'skip_tls_verify')) {
      this.db.exec("ALTER TABLE api_config_groups ADD COLUMN skip_tls_verify INTEGER DEFAULT 0")
    }
    // Add api_format column if missing — the settings editor lets a group
    // override its wire format, and dropping it on save silently reset custom
    // gateways back to the provider's native format.
    if (!columns.some((c: any) => c.name === 'api_format')) {
      this.db.exec("ALTER TABLE api_config_groups ADD COLUMN api_format TEXT DEFAULT 'auto'")
    }
    // Add enabled column if missing (per-group master switch; old rows default on)
    if (!columns.some((c: any) => c.name === 'enabled')) {
      this.db.exec('ALTER TABLE api_config_groups ADD COLUMN enabled INTEGER DEFAULT 1')
    }
    // Add edited_at column to chat_messages if missing
    const msgColumns = this.db.prepare("PRAGMA table_info(chat_messages)").all() as any[]
    const hasEditedAt = msgColumns.some((c: any) => c.name === 'edited_at')
    if (!hasEditedAt) {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN edited_at INTEGER DEFAULT 0")
    }
    // Add branch_id column to chat_messages if missing
    const hasBranchId = msgColumns.some((c: any) => c.name === 'branch_id')
    if (!hasBranchId) {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN branch_id TEXT DEFAULT ''")
    }
    // Add tool_calls / tool_results columns to chat_messages if missing
    if (!msgColumns.some((c: any) => c.name === 'tool_calls')) {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN tool_calls TEXT DEFAULT '[]'")
    }
    if (!msgColumns.some((c: any) => c.name === 'tool_results')) {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN tool_results TEXT DEFAULT '[]'")
    }
    // Standalone tool messages need their id back after a reload: without it the
    // request builder can't pair them with the assistant's tool_calls and
    // sanitizeToolPairing silently drops the whole tool history (the model
    // "forgets" every file it read after an app restart).
    if (!msgColumns.some((c: any) => c.name === 'tool_call_id')) {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN tool_call_id TEXT DEFAULT ''")
    }
    // Add per-round LLM request timing/usage columns if missing (trajectory view:
    // one assistant message = one LLM round; these persist the round's wall-clock
    // timing and provider-reported tokens so the trace tab doesn't re-derive them)
    if (!msgColumns.some((c: any) => c.name === 'request_started_at')) {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN request_started_at INTEGER DEFAULT 0")
    }
    if (!msgColumns.some((c: any) => c.name === 'request_duration_ms')) {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN request_duration_ms INTEGER DEFAULT 0")
    }
    if (!msgColumns.some((c: any) => c.name === 'request_tokens_in')) {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN request_tokens_in INTEGER DEFAULT 0")
    }
    if (!msgColumns.some((c: any) => c.name === 'request_tokens_out')) {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN request_tokens_out INTEGER DEFAULT 0")
    }
    if (!msgColumns.some((c: any) => c.name === 'ttft_ms')) {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN ttft_ms INTEGER DEFAULT 0")
    }
    // Image attachments (base64) on user messages. Stored on the message rather
    // than as a side table so a session load picks them up with the rows they
    // belong to; the renderer only ships the payload once (see
    // stripDurableAttachments in chatStore) and the UPSERT below keeps the
    // stored copy when a later save arrives without it.
    if (!msgColumns.some((c: any) => c.name === 'attachments')) {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN attachments TEXT DEFAULT '[]'")
    }
    // Raw signed thinking blocks (Anthropic tool-use turns must replay them
    // verbatim; losing the signature on restart makes the next request a 400).
    if (!msgColumns.some((c: any) => c.name === 'thinking_blocks')) {
      this.db.exec("ALTER TABLE chat_messages ADD COLUMN thinking_blocks TEXT DEFAULT ''")
    }
    // Reverted files carry the AI-written forward snapshot (restore_content /
    // restore_existed) and the source message id so a revert can be undone
    // (恢复) and the re-created checkpoint re-attaches to its message.
    // Legacy rows (reverted before this feature) get has_snapshot = 0 and are
    // never restored — there is no content to restore.
    const revertedColumns = this.db.prepare("PRAGMA table_info(reverted_files)").all() as any[]
    if (!revertedColumns.some((c: any) => c.name === 'restore_content')) {
      this.db.exec("ALTER TABLE reverted_files ADD COLUMN restore_content TEXT DEFAULT ''")
    }
    if (!revertedColumns.some((c: any) => c.name === 'restore_existed')) {
      this.db.exec("ALTER TABLE reverted_files ADD COLUMN restore_existed INTEGER DEFAULT 1")
    }
    if (!revertedColumns.some((c: any) => c.name === 'message_id')) {
      this.db.exec("ALTER TABLE reverted_files ADD COLUMN message_id TEXT DEFAULT ''")
    }
    if (!revertedColumns.some((c: any) => c.name === 'has_snapshot')) {
      this.db.exec("ALTER TABLE reverted_files ADD COLUMN has_snapshot INTEGER DEFAULT 0")
    }
    // Add branch/pin/archive columns to chat_sessions if missing
    const sessColumns = this.db.prepare("PRAGMA table_info(chat_sessions)").all() as any[]
    if (!sessColumns.some((c: any) => c.name === 'active_branch_id')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN active_branch_id TEXT DEFAULT ''")
    }
    if (!sessColumns.some((c: any) => c.name === 'branches')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN branches TEXT DEFAULT '[]'")
    }
    if (!sessColumns.some((c: any) => c.name === 'pinned_at')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN pinned_at INTEGER DEFAULT 0")
    }
    if (!sessColumns.some((c: any) => c.name === 'archived_at')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN archived_at INTEGER DEFAULT 0")
    }
    // Add agent-mode / todo / plan columns to chat_sessions if missing
    if (!sessColumns.some((c: any) => c.name === 'agent_mode')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN agent_mode TEXT DEFAULT 'chat'")
    }
    if (!sessColumns.some((c: any) => c.name === 'todos')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN todos TEXT DEFAULT '[]'")
    }
    if (!sessColumns.some((c: any) => c.name === 'plan_content')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN plan_content TEXT DEFAULT ''")
    }
    if (!sessColumns.some((c: any) => c.name === 'plan_status')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN plan_status TEXT DEFAULT 'none'")
    }
    // Add agent_runs column to chat_sessions if missing (persisted agent task records)
    if (!sessColumns.some((c: any) => c.name === 'agent_runs')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN agent_runs TEXT DEFAULT '[]'")
    }
    // Add project_path column to chat_sessions if missing (session ↔ workspace association)
    if (!sessColumns.some((c: any) => c.name === 'project_path')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN project_path TEXT DEFAULT ''")
    }
    // Add context-compaction columns to chat_sessions if missing (LLM summary
    // of the pre-boundary history — a request-time view; original messages are
    // never deleted)
    if (!sessColumns.some((c: any) => c.name === 'summary')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN summary TEXT DEFAULT ''")
    }
    if (!sessColumns.some((c: any) => c.name === 'summary_message_count')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN summary_message_count INTEGER DEFAULT 0")
    }
    // Add per-session project edit mode (手动确认/完全访问/自动编辑/计划) if
    // missing — persisting it lets a restored session (new window / restart)
    // keep the mode the user last chose, matching agent_mode persistence.
    if (!sessColumns.some((c: any) => c.name === 'project_edit_mode')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN project_edit_mode TEXT DEFAULT 'confirm_before_change'")
    }
    // Add the "last user message time" sort anchor if missing. The session list
    // sorts by this (not updatedAt, which agent activity refreshes constantly);
    // persisting it keeps the anchor correct even if history is later trimmed.
    if (!sessColumns.some((c: any) => c.name === 'last_user_message_at')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN last_user_message_at INTEGER DEFAULT 0")
    }
    // Durable compaction lock: 1 while an LLM summarizer is mid-flight for this
    // session. Persisted so a crash mid-compaction is detectable on the next
    // load (the lock is cleared then — the old summary stays valid, so nothing
    // is lost; the lock only prevents a half-finished compaction from being
    // treated as complete).
    if (!sessColumns.some((c: any) => c.name === 'compaction_in_progress')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN compaction_in_progress INTEGER DEFAULT 0")
    }
    // Add the session window "mode" column if missing. 'main' = 对话窗口（默认），
    // 'office' = 一人公司独立窗口 —— 两个窗口的会话完全隔离，互不显示。
    if (!sessColumns.some((c: any) => c.name === 'mode')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN mode TEXT DEFAULT 'main'")
    }
    // Persist the per-session target-mode flag（一人公司会话跨重启保持目标模式）。
    // 此前 targetMode 只在内存里，重启后所有办公室会话回退成普通 agent 对话——
    // 在办公室切到项目看到的又是「普通 agent 模式的对话」。
    if (!sessColumns.some((c: any) => c.name === 'target_mode')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN target_mode INTEGER DEFAULT 0")
      // 一次性回填：既有 office 会话本来就是目标模式跑出来的（监管+子 Agent 派发），
      // 升级后应保持公司形态，而不是退化成普通对话。
      this.db.exec("UPDATE chat_sessions SET target_mode = 1 WHERE mode = 'office'")
    }
    // M4 角色员工会话：worker_role = 角色类型（tm-developer 等）、worker_slot =
    // 1~8 工位号、hidden = 对用户隐藏（只出现在派发协议 / list_agents 里）。
    if (!sessColumns.some((c: any) => c.name === 'worker_role')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN worker_role TEXT DEFAULT ''")
    }
    if (!sessColumns.some((c: any) => c.name === 'worker_slot')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN worker_slot INTEGER DEFAULT 0")
    }
    if (!sessColumns.some((c: any) => c.name === 'hidden')) {
      this.db.exec("ALTER TABLE chat_sessions ADD COLUMN hidden INTEGER DEFAULT 0")
    }
    // Add project_path column to memories if missing (project-scoped memories)
    const memColumns = this.db.prepare("PRAGMA table_info(memories)").all() as any[]
    if (!memColumns.some((c: any) => c.name === 'project_path')) {
      this.db.exec("ALTER TABLE memories ADD COLUMN project_path TEXT DEFAULT ''")
    }
    // Add last_accessed_at column to llm_response_cache if missing (LRU eviction)
    const cacheColumns = this.db.prepare("PRAGMA table_info(llm_response_cache)").all() as any[]
    if (!cacheColumns.some((c: any) => c.name === 'last_accessed_at')) {
      this.db.exec("ALTER TABLE llm_response_cache ADD COLUMN last_accessed_at INTEGER DEFAULT 0")
      // Populate existing rows with created_at so they have a usable access time
      this.db.exec("UPDATE llm_response_cache SET last_accessed_at = created_at WHERE last_accessed_at = 0")
    }
    // Always ensure the LRU index exists. Must run AFTER the column above is
    // guaranteed present (old DBs lack it, and CREATE INDEX would otherwise
    // throw "no such column" before this migration ever runs).
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_cache_last_accessed ON llm_response_cache(last_accessed_at)")

    // ── 微信接入 → Claw 多渠道接入（0.5.0）────────────────────────────────
    // 单渠道（微信）升级为多渠道（微信/企业微信/QQ/飞书/Telegram）：状态表与
    // 会话 mode 值一起改名。老库照常可用——先建新表再把旧行搬过去，旧的空表
    // 保留不动（删表没有必要，且万一用户回退版本还能读回旧数据）。
    const legacyTables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'wechat_agent_state'")
      .all() as Array<{ name: string }>
    if (legacyTables.length > 0) {
      this.db.exec(`
        INSERT INTO claw_agent_state (id, state, updated_at)
          SELECT id, state, updated_at FROM wechat_agent_state WHERE id = 1
          ON CONFLICT(id) DO NOTHING
      `)
    }
    this.db.exec("UPDATE chat_sessions SET mode = 'claw' WHERE mode = 'wechat'")
  }

  private initTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS api_config_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        api_key_encrypted BLOB NOT NULL,
        system_prompt TEXT DEFAULT '',
        default_model TEXT DEFAULT '',
        provider TEXT DEFAULT 'openai',
        custom_headers TEXT DEFAULT '{}',
        color TEXT DEFAULT '',
        sort_order INTEGER DEFAULT 0,
        api_format TEXT DEFAULT 'auto',
        enabled INTEGER DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '新对话',
        config_group_id TEXT NOT NULL,
        model TEXT DEFAULT '',
        model_params TEXT DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (config_group_id) REFERENCES api_config_groups(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS chat_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        sort_order INTEGER NOT NULL,
        context_files TEXT DEFAULT '[]',
        token_count INTEGER DEFAULT 0,
        thinking TEXT DEFAULT '',
        thinking_blocks TEXT DEFAULT '',
        tool_calls TEXT DEFAULT '[]',
        tool_results TEXT DEFAULT '[]',
        tool_call_id TEXT DEFAULT '',
        attachments TEXT DEFAULT '[]',
        created_at INTEGER NOT NULL,
        FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS user_preferences (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        scope TEXT DEFAULT 'global',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        label TEXT DEFAULT '',
        message_id TEXT DEFAULT '',
        files TEXT DEFAULT '[]',
        FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
      );

      -- Lightweight record of files whose changes were reverted, so the file-
      -- changes summary can still show them as「已回退」after the checkpoint
      -- snapshot itself is deleted (and after restart / session re-entry).
      -- restore_content / restore_existed keep the AI-written state captured at
      -- revert time so the revert can be undone (恢复), and message_id points
      -- back at the source assistant message to rebuild a re-revertable
      -- checkpoint on restore. has_snapshot marks records that really carry a
      -- forward snapshot — legacy rows (reverted before this feature) don't,
      -- and restoring them must be refused instead of writing empty content.
      CREATE TABLE IF NOT EXISTS reverted_files (
        session_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        reverted_at INTEGER NOT NULL,
        restore_content TEXT DEFAULT '',
        restore_existed INTEGER DEFAULT 1,
        message_id TEXT DEFAULT '',
        has_snapshot INTEGER DEFAULT 0,
        PRIMARY KEY (session_id, file_path)
      );

      -- Whole-tree snapshots backed by the shadow git repo under userData.
      -- Per-file checkpoints above handle write tools; these cover directory
      -- deletes, run_command side effects, MCP/plugin writes and non-git
      -- projects (see electron/services/checkpoint-repo.ts).
      CREATE TABLE IF NOT EXISTS workspace_checkpoints (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_path TEXT NOT NULL,
        task_id TEXT DEFAULT '',
        tool_call_id TEXT DEFAULT '',
        message_id TEXT DEFAULT '',
        label TEXT DEFAULT '',
        created_at INTEGER NOT NULL,
        commit_hash TEXT NOT NULL,
        paths TEXT DEFAULT '[]',
        empty_dirs TEXT DEFAULT '[]',
        created_dirs TEXT DEFAULT '[]',
        kind TEXT NOT NULL DEFAULT 'files'
      );

      -- Terminal record of one run_subagent dispatch, keyed by the PARENT tool
      -- call id (the same key the live chatStore.subagentProgress table uses).
      -- The live table is renderer-only and dies with the window, so without
      -- this the office 任务流 / 代码变更 / 终端 tabs go blank after a restart
      -- even though the conversation itself is intact.
      CREATE TABLE IF NOT EXISTS subagent_runs (
        tool_call_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER DEFAULT 0,
        record TEXT DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT DEFAULT '',
        prompt TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS usage_events (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        name TEXT NOT NULL,
        sub TEXT DEFAULT '',
        session_id TEXT DEFAULT '',
        project_path TEXT DEFAULT '',
        started_at INTEGER NOT NULL,
        finished_at INTEGER DEFAULT 0,
        duration_ms INTEGER DEFAULT 0,
        tokens_in INTEGER DEFAULT 0,
        tokens_out INTEGER DEFAULT 0,
        ok INTEGER DEFAULT 1,
        error TEXT DEFAULT '',
        payload TEXT DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS llm_response_cache (
        key TEXT PRIMARY KEY,
        provider TEXT DEFAULT '',
        model TEXT DEFAULT '',
        response TEXT NOT NULL,
        tokens_in INTEGER DEFAULT 0,
        tokens_out INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_accessed_at INTEGER DEFAULT 0,
        hits INTEGER DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS workspace_trust (
        path TEXT PRIMARY KEY,
        trusted_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS claw_agent_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        state TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS claw_channels (
        id TEXT PRIMARY KEY,
        config BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session ON chat_messages(session_id, sort_order);
      CREATE INDEX IF NOT EXISTS idx_sessions_config ON chat_sessions(config_group_id);
      CREATE INDEX IF NOT EXISTS idx_checkpoints_session ON checkpoints(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_workspace_checkpoints_session ON workspace_checkpoints(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_workspace_checkpoints_task ON workspace_checkpoints(task_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_reverted_files_session ON reverted_files(session_id, reverted_at);
      CREATE INDEX IF NOT EXISTS idx_subagent_runs_session ON subagent_runs(session_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_usage_category_time ON usage_events(category, started_at);
      CREATE INDEX IF NOT EXISTS idx_usage_name ON usage_events(name);
      CREATE INDEX IF NOT EXISTS idx_usage_started ON usage_events(started_at);
      CREATE INDEX IF NOT EXISTS idx_cache_created ON llm_response_cache(created_at);
    `)
  }

  // Config Groups
  getConfigGroups(): ApiConfigGroup[] {
    const rows = this.db.prepare('SELECT * FROM api_config_groups ORDER BY sort_order ASC, created_at DESC').all() as any[]

    return rows.map(row => {
      // 一把解不开的密钥不能连坐整张配置表：以前这里直接 throw，会让
      // store:getConfigGroups 整个 IPC 失败，渲染层只剩空列表——看起来就像
      // 「API 配置全丢了」。真实场景是 userData 从另一台电脑拷来、重装系统后
      // MachineGuid 变了，密文永远解不开；组本身（地址/模型/请求头）仍然可用，
      // 标记出来让设置页提示重新填写即可。
      let apiKey = ''
      let keyUnreadable = false
      try {
        apiKey = this.crypto.decrypt(row.api_key_encrypted)
      } catch {
        keyUnreadable = true
        console.warn(
          `[config] 配置「${row.name}」(${row.id}) 的 API 密钥无法在当前电脑解密（可能来自另一台电脑或系统已重装），需要重新填写`,
        )
      }
      return {
        id: row.id,
        name: row.name,
        baseUrl: row.base_url,
        apiKey,
        keyUnreadable: keyUnreadable || undefined,
        systemPrompt: row.system_prompt,
        defaultModel: row.default_model,
        provider: row.provider,
        apiFormat: row.api_format || undefined,
        // 同样按行隔离：一个坏掉的 JSON 字段不能把整条配置（乃至整张表）藏起来。
        customHeaders: parseHeaders(row.custom_headers),
        color: row.color || undefined,
        sortOrder: row.sort_order || 0,
        skipTlsVerify: !!row.skip_tls_verify,
        // Old rows (and rows created before the switch existed) are enabled.
        enabled: row.enabled === 0 || row.enabled === '0' ? false : true,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }
    })
  }

  saveConfigGroup(group: Omit<ApiConfigGroup, 'createdAt' | 'updatedAt'> & { id?: string }): ApiConfigGroup {
    const id = group.id || uuidv4()
    const now = Date.now()

    const existing = this.db.prepare(
      'SELECT id, api_key_encrypted, created_at FROM api_config_groups WHERE id = ?',
    ).get(id) as { id: string; api_key_encrypted: Buffer; created_at: number } | undefined

    // 只改名字/地址时，渲染层带回来的是空 key。如果库里已有的密文在当前电脑
    // 解不开，重新加密空串会把唯一一份密文覆盖掉——换回原电脑也救不回来。
    // 判定不看调用方是否带 keyUnreadable 标记，而是直接试解一次：解不开且没有
    // 新 key → 保留原密文；用户真填了新 key 才替换。
    let storedKeyReadable = true
    if (existing) {
      try {
        this.crypto.decrypt(existing.api_key_encrypted)
      } catch {
        storedKeyReadable = false
      }
    }
    const keepStoredKey = existing !== undefined && !storedKeyReadable && !(group.apiKey ?? '').trim()
    const encryptedKey = keepStoredKey && existing !== undefined
      ? existing.api_key_encrypted
      : this.crypto.encrypt(group.apiKey ?? '')

    if (existing) {
      this.db.prepare(`
        UPDATE api_config_groups
        SET name = ?, base_url = ?, api_key_encrypted = ?, system_prompt = ?,
            default_model = ?, provider = ?, custom_headers = ?, color = ?, sort_order = ?,
            skip_tls_verify = ?, api_format = ?, enabled = ?, updated_at = ?
        WHERE id = ?
      `).run(
        group.name,
        group.baseUrl,
        encryptedKey,
        group.systemPrompt,
        group.defaultModel,
        group.provider,
        JSON.stringify(group.customHeaders || {}),
        group.color || '',
        group.sortOrder || 0,
        group.skipTlsVerify ? 1 : 0,
        group.apiFormat || 'auto',
        group.enabled === false ? 0 : 1,
        now,
        id
      )
    } else {
      this.db.prepare(`
        INSERT INTO api_config_groups (id, name, base_url, api_key_encrypted, system_prompt,
          default_model, provider, custom_headers, color, sort_order, skip_tls_verify,
          api_format, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        group.name,
        group.baseUrl,
        encryptedKey,
        group.systemPrompt,
        group.defaultModel,
        group.provider,
        JSON.stringify(group.customHeaders || {}),
        group.color || '',
        group.sortOrder || 0,
        group.skipTlsVerify ? 1 : 0,
        group.apiFormat || 'auto',
        group.enabled === false ? 0 : 1,
        now,
        now
      )
    }

    return {
      ...group,
      id,
      apiKey: group.apiKey ?? '',
      // 只有「保留了无法解密的旧密文」时才继续报告不可读；一旦用户填了新 key，
      // 组就恢复为正常状态。
      keyUnreadable: keepStoredKey || undefined,
      enabled: group.enabled !== false,
      createdAt: existing ? existing.created_at : now,
      updatedAt: now,
    }
  }

  deleteConfigGroup(id: string): void {
    this.db.prepare('DELETE FROM api_config_groups WHERE id = ?').run(id)
  }

  // Chat Sessions
  getSessions(
    mode?: 'main' | 'office' | 'claw',
    opts?: { withMessages?: boolean },
  ): ChatSession[] {
    // `withMessages: false` returns list-only sessions (messages: []) plus a
    // message_count column — startup no longer parses every historical tool
    // result, and bodies are hydrated per activated session via
    // getSessionMessages. Default stays true for existing callers/tests.
    const withMessages = opts?.withMessages !== false
    const countColumn = '(SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) AS message_count'
    // Legacy rows (written before last_user_message_at existed) have 0 there.
    // The renderer used to backfill the sort anchor from the loaded messages;
    // with metadata-only lists that body is gone, so derive the same anchor in
    // SQL (newest user message) to keep session ordering stable.
    const lastUserTsColumn = `(SELECT MAX(m.created_at) FROM chat_messages m
       WHERE m.session_id = s.id AND m.role = 'user') AS last_user_ts`
    // 一人公司与对话模式完全隔离:office 窗口只看到 mode='office' 的会话,
    // main 窗口只看到 mode='main' / 无模式(升级前的旧会话)的会话。
    // Claw 渠道会话（mode='claw'，来自微信/企业微信/QQ/飞书/Telegram）不进主
    // 界面：由 Claw 桥接单独按 mode='claw' 拉取。
    // 开公司不会把普通 agent 模式的对话带过来;反之 main 窗口也看不到公司会话。
    const sessions = !mode
      ? (this.db.prepare(
          `SELECT s.*, ${countColumn}, ${lastUserTsColumn} FROM chat_sessions s ORDER BY s.updated_at DESC`,
        ).all() as any[])
      : mode === 'office'
        ? (this.db.prepare(
            `SELECT s.*, ${countColumn}, ${lastUserTsColumn} FROM chat_sessions s
               WHERE s.mode = 'office'
               ORDER BY s.updated_at DESC`,
          ).all() as any[])
        : mode === 'claw'
          ? (this.db.prepare(
              `SELECT s.*, ${countColumn}, ${lastUserTsColumn} FROM chat_sessions s
                 WHERE s.mode = 'claw'
                 ORDER BY s.updated_at DESC`,
            ).all() as any[])
          : (this.db.prepare(
              `SELECT s.*, ${countColumn}, ${lastUserTsColumn} FROM chat_sessions s
                 WHERE s.mode = 'main' OR s.mode IS NULL OR s.mode = ''
                 ORDER BY s.updated_at DESC`,
            ).all() as any[])

    // Load only the messages of the sessions being returned. The old query read
    // EVERY message in the database and parsed the rows of the other window's
    // sessions too — a long-lived profile grows office/worker histories to tens
    // of thousands of rows, so the main window paid seconds of SQLite + JSON
    // parsing on startup and then shipped a ~200 MB object through IPC.
    // Chunked IN list: SQLite builds with the legacy parameter cap allow 999
    // bind values, and a profile can accumulate more sessions than that.
    const sessionIds = sessions.map((s) => s.id)
    const allMessages: any[] = []
    if (withMessages) {
      const MESSAGE_ID_BATCH = 500
      for (let i = 0; i < sessionIds.length; i += MESSAGE_ID_BATCH) {
        const batch = sessionIds.slice(i, i + MESSAGE_ID_BATCH)
        const placeholders = batch.map(() => '?').join(',')
        allMessages.push(
          ...(this.db.prepare(
            `SELECT * FROM chat_messages WHERE session_id IN (${placeholders}) ORDER BY session_id, sort_order ASC`
          ).all(...batch) as any[])
        )
      }
    }
    const messagesBySession = new Map<string, any[]>()
    for (const msg of allMessages) {
      const bucket = messagesBySession.get(msg.session_id)
      if (bucket) bucket.push(msg)
      else messagesBySession.set(msg.session_id, [msg])
    }

    return sessions.map(session => {
      const messages = messagesBySession.get(session.id) || []

      // Parse branches JSON, decrypting message content in each branch
      let branches: ChatBranch[] = []
      try {
        const rawBranches = JSON.parse(session.branches || '[]')
        branches = rawBranches.map((b: any) => ({
          id: b.id,
          name: b.name,
          forkedFromMessageId: b.forkedFromMessageId || '',
          createdAt: b.createdAt,
          messages: (b.messages || []).map((msg: any) => ({
            id: msg.id,
            role: msg.role,
            content: msg.content,
            sortOrder: msg.sortOrder,
            contextFiles: msg.contextFiles || [],
            tokenCount: msg.tokenCount || 0,
            thinking: msg.thinking ? msg.thinking : undefined,
            thinkingBlocks: msg.thinkingBlocks?.length ? msg.thinkingBlocks : undefined,
            editedAt: msg.editedAt || undefined,
            toolCalls: msg.toolCalls?.length ? msg.toolCalls : undefined,
            toolResults: msg.toolResults?.length ? msg.toolResults : undefined,
            toolCallId: msg.toolCallId || undefined,
            createdAt: msg.createdAt,
          })),
        }))
      } catch { branches = [] }

    // Crash recovery: a durable lock left at 1 means the app died while the
    // summarizer was running. The pre-crash summary (if any) is still valid —
    // clear the lock so a future run can compact again. (Sessions are never
    // saved while the lock is held with a half-written summary — summary only
    // lands after the summarizer returns.)
    if (session.compaction_in_progress) {
      this.db.prepare('UPDATE chat_sessions SET compaction_in_progress = 0 WHERE id = ?').run(session.id)
    }

    return {
      id: session.id,
      title: session.title,
      configGroupId: session.config_group_id,
      model: session.model,
      modelParams: JSON.parse(session.model_params || '{}'),
      compactionInProgress: false,
        messages: withMessages ? backfillMessageToolCallIds(messages.map(mapMessageRow)) : [],
        messageCount: session.message_count ?? messages.length,
        messagesLoaded: withMessages,
        createdAt: session.created_at,
        updatedAt: session.updated_at,
        activeBranchId: session.active_branch_id || undefined,
        branches: branches.length > 0 ? branches : undefined,
        pinnedAt: session.pinned_at || undefined,
        archivedAt: session.archived_at || undefined,
        // Legacy 'plan' mode was merged into 'agent' — map old sessions on load
        agentMode: (session.agent_mode === 'plan' ? 'agent' : session.agent_mode || 'chat') as 'chat' | 'agent',
        // Per-session edit mode (手动/自动/计划/自主/完全) — persisted so a
        // restored session keeps the user's choice across windows/restarts.
        // Legacy 'full_access' (旧「完全访问」= 免审批+危险命令确认) migrates to
        // 'guarded' — NEVER to 'yolo', which would silently drop the brake.
        projectEditMode: (
          session.project_edit_mode === 'full_access'
            ? 'guarded'
            : ['confirm_before_change', 'auto_edit', 'plan', 'guarded', 'yolo'].includes(session.project_edit_mode)
              ? session.project_edit_mode
              : undefined
        ) as ChatSession['projectEditMode'],
        // Sort anchor: last time the user sent a message. 0 = unset (renderer
        // backfills from messages / falls back to updatedAt).
        lastUserMessageAt:
          session.last_user_message_at > 0
            ? session.last_user_message_at
            : session.last_user_ts > 0
              ? session.last_user_ts
              : undefined,
        todos: parseJsonField<TodoItem[]>(session.todos, []),
        planContent: session.plan_content || undefined,
        planStatus: (session.plan_status || 'none') as 'none' | 'pending_approval' | 'approved' | 'canceled',
        projectPath: session.project_path || undefined,
        agentRuns: (() => {
          const runs = parseJsonField<AgentRun[]>(session.agent_runs, [])
          return runs.length ? runs : undefined
        })(),
        summary: session.summary || undefined,
        summaryMessageCount: session.summary_message_count || undefined,
        mode: (session.mode === 'office' ? 'office' : 'main') as 'main' | 'office',
        targetMode: session.target_mode ? true : undefined,
        workerRole: session.worker_role || undefined,
        workerSlot: session.worker_slot > 0 ? session.worker_slot : undefined,
        hidden: session.hidden === 1 ? true : undefined,
      }
    })
  }

  /** Hydrate one session's message bodies — the lazy-load pair of the
   *  `withMessages: false` list query. */
  getSessionMessages(sessionId: string): ChatMessage[] {
    const rows = this.db.prepare(
      'SELECT * FROM chat_messages WHERE session_id = ? ORDER BY sort_order ASC',
    ).all(sessionId) as any[]
    return backfillMessageToolCallIds(rows.map(mapMessageRow))
  }

  saveSession(
    session: Omit<ChatSession, 'createdAt' | 'updatedAt'> & { id?: string },
    opts?: { skipMessages?: boolean },
  ): ChatSession {
    const id = session.id || uuidv4()
    const now = Date.now()

    const existing = this.db.prepare('SELECT id FROM chat_sessions WHERE id = ?').get(id)

    if (existing) {
      this.db.prepare(`
        UPDATE chat_sessions
        SET title = ?, config_group_id = ?, model = ?, model_params = ?, updated_at = ?,
            active_branch_id = ?, branches = ?, pinned_at = ?, archived_at = ?,
            agent_mode = ?, todos = ?, plan_content = ?, plan_status = ?, agent_runs = ?, project_path = ?,
            summary = ?, summary_message_count = ?, project_edit_mode = ?, last_user_message_at = ?,
            compaction_in_progress = ?, mode = ?, target_mode = ?, worker_role = ?, worker_slot = ?, hidden = ?
        WHERE id = ?
      `).run(
        session.title,
        session.configGroupId,
        session.model,
        JSON.stringify(session.modelParams),
        now,
        (session as any).activeBranchId || '',
        JSON.stringify((session as any).branches || []),
        (session as any).pinnedAt || 0,
        (session as any).archivedAt || 0,
        (session as any).agentMode || 'chat',
        JSON.stringify((session as any).todos || []),
        (session as any).planContent || '',
        (session as any).planStatus || 'none',
        JSON.stringify((session as any).agentRuns || []),
        (session as any).projectPath || '',
        (session as any).summary || '',
        (session as any).summaryMessageCount || 0,
        (session as any).projectEditMode || 'confirm_before_change',
        (session as any).lastUserMessageAt || 0,
        (session as any).compactionInProgress ? 1 : 0,
        (session as any).mode === 'office' ? 'office' : 'main',
        (session as any).targetMode ? 1 : 0,
        (session as any).workerRole || '',
        (session as any).workerSlot || 0,
        (session as any).hidden ? 1 : 0,
        id
      )
    } else {
      this.db.prepare(`
        INSERT INTO chat_sessions (id, title, config_group_id, model, model_params, created_at, updated_at,
          active_branch_id, branches, pinned_at, archived_at, agent_mode, todos, plan_content, plan_status, agent_runs, project_path,
          summary, summary_message_count, project_edit_mode, last_user_message_at, compaction_in_progress, mode, target_mode,
          worker_role, worker_slot, hidden)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        session.title,
        session.configGroupId,
        session.model,
        JSON.stringify(session.modelParams),
        now,
        now,
        (session as any).activeBranchId || '',
        JSON.stringify((session as any).branches || []),
        (session as any).pinnedAt || 0,
        (session as any).archivedAt || 0,
        (session as any).agentMode || 'chat',
        JSON.stringify((session as any).todos || []),
        (session as any).planContent || '',
        (session as any).planStatus || 'none',
        JSON.stringify((session as any).agentRuns || []),
        (session as any).projectPath || '',
        (session as any).summary || '',
        (session as any).summaryMessageCount || 0,
        (session as any).projectEditMode || 'confirm_before_change',
        (session as any).lastUserMessageAt || 0,
        (session as any).compactionInProgress ? 1 : 0,
        (session as any).mode === 'office' ? 'office' : 'main',
        (session as any).targetMode ? 1 : 0,
        (session as any).workerRole || '',
        (session as any).workerSlot || 0,
        (session as any).hidden ? 1 : 0
      )
    }

    // Metadata-only save (list-only session in the renderer): the message body
    // was never hydrated, so touching chat_messages would wipe the history.
    if (opts?.skipMessages === true) {
      return {
        ...session,
        id,
        createdAt: existing ? (this.db.prepare('SELECT created_at FROM chat_sessions WHERE id = ?').get(id) as any).created_at : now,
        updatedAt: now,
      }
    }

    // Upsert messages in place instead of DELETE-all + re-INSERT-all. Agent runs
    // persist the whole session on every round / tool result; the old path
    // rewrote the entire message table each time (O(messages) DELETE + INSERT
    // with index and WAL churn), so long sessions got progressively slower to
    // save. Upserting keeps unchanged rows intact and only deletes rows that
    // disappeared from the incoming list (message deleted / history edited).
    const upsertMsg = this.db.prepare(`
      INSERT INTO chat_messages (id, session_id, role, content, sort_order, context_files, token_count, thinking, thinking_blocks, tool_calls, tool_results, tool_call_id, attachments, edited_at, request_started_at, request_duration_ms, request_tokens_in, request_tokens_out, ttft_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        session_id = excluded.session_id,
        role = excluded.role,
        content = excluded.content,
        sort_order = excluded.sort_order,
        context_files = excluded.context_files,
        token_count = excluded.token_count,
        thinking = excluded.thinking,
        thinking_blocks = excluded.thinking_blocks,
        tool_calls = excluded.tool_calls,
        tool_results = excluded.tool_results,
        -- A save that carries no id (message loaded by an old renderer) must not
        -- wipe an id already stored by this or a newer version.
        tool_call_id = COALESCE(NULLIF(excluded.tool_call_id, ''), tool_call_id),
        -- NULL means "this save carries no attachment payload" (the renderer
        -- strips base64 once it is durable) — keep the stored copy then.
        attachments = COALESCE(excluded.attachments, attachments),
        edited_at = excluded.edited_at,
        request_started_at = excluded.request_started_at,
        request_duration_ms = excluded.request_duration_ms,
        request_tokens_in = excluded.request_tokens_in,
        request_tokens_out = excluded.request_tokens_out,
        ttft_ms = excluded.ttft_ms
    `)

    const replaceMessages = this.db.transaction(
      (messages: ChatMessage[], deletedMessageIds: string[] | null) => {
        for (const msg of messages) {
          upsertMsg.run(
            msg.id,
            id,
            msg.role,
            msg.content,
            msg.sortOrder,
            JSON.stringify(msg.contextFiles),
            msg.tokenCount,
            msg.thinking ? msg.thinking : '',
            msg.thinkingBlocks?.length ? JSON.stringify(msg.thinkingBlocks) : '',
            JSON.stringify(msg.toolCalls || []),
            JSON.stringify(msg.toolResults || []),
            msg.toolCallId || '',
            msg.attachments?.length ? JSON.stringify(msg.attachments) : null,
            msg.editedAt || 0,
            msg.requestStartedAt || 0,
            msg.requestDurationMs || 0,
            msg.requestTokensIn || 0,
            msg.requestTokensOut || 0,
            msg.ttftMs || 0,
            msg.createdAt
          )
        }
        if (deletedMessageIds) {
          // Incremental save: `messages` carries only rows that changed, so the
          // full-table diff below must NOT run (it would delete the untouched
          // history). The renderer sends the exact ids it removed instead.
          const delStmt = this.db.prepare('DELETE FROM chat_messages WHERE id = ? AND session_id = ?')
          for (const msgId of deletedMessageIds) delStmt.run(msgId, id)
          return
        }
        // Legacy/full save: drop rows no longer present in the incoming list.
        // Diffed in JS against the current rows so very long sessions don't hit
        // SQLite's 999-parameter limit (a `NOT IN (...)` list of message ids).
        const kept = new Set(messages.map((m) => m.id))
        const existingIds = this.db.prepare('SELECT id FROM chat_messages WHERE session_id = ?').all(id) as any[]
        const delStmt = this.db.prepare('DELETE FROM chat_messages WHERE id = ?')
        for (const row of existingIds) {
          if (!kept.has(row.id)) delStmt.run(row.id)
        }
      },
    )

    const deletedMessageIds = Array.isArray((session as any).deletedMessageIds)
      ? ((session as any).deletedMessageIds as string[])
      : null
    replaceMessages(session.messages, deletedMessageIds)

    return {
      ...session,
      id,
      createdAt: existing ? (this.db.prepare('SELECT created_at FROM chat_sessions WHERE id = ?').get(id) as any).created_at : now,
      updatedAt: now,
    }
  }

  /** Metadata-only write for a list-only renderer session. */
  saveSessionMeta(session: Omit<ChatSession, 'createdAt' | 'updatedAt'> & { id?: string }): ChatSession {
    return this.saveSession(session, { skipMessages: true })
  }

  deleteSession(id: string): void {
    this.db.prepare('DELETE FROM chat_sessions WHERE id = ?').run(id)
    this.db.prepare('DELETE FROM subagent_runs WHERE session_id = ?').run(id)
  }

  // Sub-agent run records — the durable twin of chatStore.subagentProgress
  getSubagentRuns(sessionIds: string[]): Array<{ toolCallId: string; record: SubAgentProgress }> {
    const ids = Array.from(new Set(sessionIds.filter((x) => typeof x === 'string' && !!x)))
    const out: Array<{ toolCallId: string; record: SubAgentProgress }> = []
    // Chunked bind: SQLite caps host parameters (999 by default), and a window
    // with many sessions must still read its whole history. The statement is
    // prepared per chunk because better-sqlite3 requires the bound argument
    // count to match the placeholders exactly.
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400)
      const rows = this.db.prepare(
        `SELECT tool_call_id, record FROM subagent_runs WHERE session_id IN (${chunk.map(() => '?').join(',')})`,
      ).all(...chunk) as any[]
      for (const row of rows) {
        const record = parseJsonField<SubAgentProgress | null>(row.record, null)
        if (record && Array.isArray(record.steps)) out.push({ toolCallId: row.tool_call_id, record })
      }
    }
    return out
  }

  saveSubagentRun(toolCallId: string, record: SubAgentProgress): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO subagent_runs (tool_call_id, session_id, status, started_at, ended_at, record)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(toolCallId, record.sessionId, record.status, Number(record.startedAt) || 0, Date.now(), JSON.stringify(record))
    this.db.prepare(`
      DELETE FROM subagent_runs WHERE session_id = ? AND tool_call_id NOT IN (
        SELECT tool_call_id FROM subagent_runs WHERE session_id = ?
        ORDER BY started_at DESC LIMIT ?
      )
    `).run(record.sessionId, record.sessionId, MAX_SUBAGENT_RUNS_PER_SESSION)
  }

  // User Preferences
  getPreferences(): UserPreferences {
    const rows = this.db.prepare('SELECT * FROM user_preferences').all() as any[]
    const prefs: any = { ...DEFAULT_PREFERENCES }

    for (const row of rows) {
      try {
        prefs[row.key] = JSON.parse(row.value)
      } catch {
        prefs[row.key] = row.value
      }
    }

    return prefs as UserPreferences
  }

  savePreferences(prefs: Partial<UserPreferences>): void {
    const upsert = this.db.prepare(`
      INSERT OR REPLACE INTO user_preferences (key, value) VALUES (?, ?)
    `)

    const saveMany = this.db.transaction((entries: [string, any][]) => {
      for (const [key, value] of entries) {
        upsert.run(key, JSON.stringify(value))
      }
    })

    saveMany(Object.entries(prefs))
  }

  // ── Claw Agent 状态（ClawAgentState）────────────────────────────────────
  // 与用户偏好分离：Claw agent 的运行期状态（当前工作区/审批模式/模型/记忆）
  // 由对话命令调整，经 claw:saveAgentState IPC 写回；偏好只作初始值。
  // 微信 agent 的表名（wechat_agent_state）在迁移里改名过来，老库无损升级。
  getClawAgentState(): ClawAgentState | null {
    const row = this.db.prepare('SELECT state FROM claw_agent_state WHERE id = 1').get() as
      | { state: string }
      | undefined
    if (!row) return null
    try {
      return JSON.parse(row.state) as ClawAgentState
    } catch {
      return null
    }
  }

  saveClawAgentState(state: ClawAgentState): void {
    this.db.prepare(`
      INSERT INTO claw_agent_state (id, state, updated_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at
    `).run(JSON.stringify(state), state.updatedAt ?? Date.now())
  }

  // ── Claw 渠道配置（每渠道一行：凭据 + 启停 + 接入策略）─────────────────
  // 凭据（AppSecret / Bot Token / EncodingAESKey …）按 API key 同等标准加密落盘
  // （CryptoService，机器绑定密钥）：数据库文件被拷走也读不出渠道凭据。
  getClawChannels(): ClawChannelConfig[] {
    const rows = this.db
      .prepare('SELECT config FROM claw_channels ORDER BY id ASC')
      .all() as Array<{ config: Buffer }>
    const out: ClawChannelConfig[] = []
    for (const row of rows) {
      try {
        const parsed = JSON.parse(this.crypto.decrypt(row.config)) as ClawChannelConfig
        if (parsed && typeof parsed === 'object' && isClawChannelId(parsed.id)) out.push(parsed)
      } catch {
        // 坏行跳过：主进程会按渠道目录补默认配置
      }
    }
    return out
  }

  saveClawChannel(config: ClawChannelConfig): void {
    this.db.prepare(`
      INSERT INTO claw_channels (id, config, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at
    `).run(config.id, this.crypto.encrypt(JSON.stringify(config)), config.updatedAt ?? Date.now())
  }

  /** 会话 mode 迁移/调整（Claw 桥接把历史会话标记为 'claw' 隔离出主界面）。 */
  updateSessionMode(sessionId: string, mode: 'main' | 'office' | 'claw'): void {
    this.db.prepare('UPDATE chat_sessions SET mode = ? WHERE id = ?').run(mode, sessionId)
  }

  // ── Workspace trust ──────────────────────────────────────────────────────
  // Deliberately NOT exposed through any generic preferences IPC: the renderer
  // must not be able to write its own allowlist. Only the main process reads or
  // extends this table, and only after the user answered a native dialog.
  listTrustedWorkspaces(): string[] {
    const rows = this.db.prepare('SELECT path FROM workspace_trust ORDER BY trusted_at ASC').all() as Array<{ path: string }>
    return rows.map((r) => r.path)
  }

  trustWorkspace(path: string): void {
    this.db
      .prepare('INSERT OR REPLACE INTO workspace_trust (path, trusted_at) VALUES (?, ?)')
      .run(path, Date.now())
  }

  untrustWorkspace(path: string): void {
    this.db.prepare('DELETE FROM workspace_trust WHERE path = ?').run(path)
  }

  // ───────────────────── Memories (persistent user context) ─────────────────────
  getMemories(): Memory[] {
    const rows = this.db.prepare('SELECT * FROM memories ORDER BY updated_at DESC').all() as any[]
    return rows.map((row) => ({
      id: row.id,
      content: row.content,
      scope: (row.scope || 'global') as Memory['scope'],
      projectPath: row.project_path || undefined,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

  addMemory(content: string, scope: Memory['scope'], projectPath?: string): Memory {
    const id = uuidv4()
    const now = Date.now()
    this.db.prepare('INSERT INTO memories (id, content, scope, project_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, content, scope || 'global', projectPath || '', now, now)
    return { id, content, scope: scope || 'global', projectPath, createdAt: now, updatedAt: now }
  }

  deleteMemory(id: string): void {
    this.db.prepare('DELETE FROM memories WHERE id = ?').run(id)
  }

  // ───────────────────── Checkpoints (AI edit snapshots) ─────────────────────
  getCheckpoints(sessionId: string): Checkpoint[] {
    const rows = this.db.prepare(
      'SELECT * FROM checkpoints WHERE session_id = ? ORDER BY created_at ASC'
    ).all(sessionId) as any[]
    return rows.map((row) => this.checkpointFromRow(row))
  }

  private checkpointFromRow(row: any): Checkpoint {
    return {
      id: row.id,
      sessionId: row.session_id,
      createdAt: row.created_at,
      label: row.label || '',
      messageId: row.message_id || undefined,
      files: parseJsonField<Checkpoint['files']>(row.files, []),
    }
  }

  /**
   * Renderer-facing checkpoint list. The stored file *contents* are the bulk of
   * a checkpoint (a binary pre-image can be tens of MB) and the UI only needs
   * them when the user opens a diff — shipping every pre-image over IPC on each
   * session switch froze the window on long-lived profiles. Contents are
   * fetched one file at a time through `getCheckpointFileContent`.
   */
  getCheckpointSummaries(sessionId: string): Checkpoint[] {
    return this.getCheckpoints(sessionId).map((cp) => ({
      ...cp,
      files: cp.files.map((f) => ({
        path: f.path,
        content: '',
        existed: f.existed,
        ...(f.snapshotFailed ? { snapshotFailed: true } : {}),
      })),
    }))
  }

  getCheckpoint(id: string): Checkpoint | null {
    const row = this.db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id) as any
    return row ? this.checkpointFromRow(row) : null
  }

  /** One pre-image's content, for the diff preview ('' when the file did not
   *  exist or the snapshot has no readable content). */
  getCheckpointFileContent(checkpointId: string, filePath: string): string | null {
    const row = this.db.prepare('SELECT files FROM checkpoints WHERE id = ?').get(checkpointId) as any
    if (!row) return null
    const files = parseJsonField<Checkpoint['files']>(row.files, [])
    const found = files.find((f) => f.path === filePath)
    return found ? found.content : null
  }

  addCheckpoint(checkpoint: Omit<Checkpoint, 'createdAt'> & { createdAt?: number }): Checkpoint {
    const now = checkpoint.createdAt || Date.now()
    this.db.prepare(`
      INSERT INTO checkpoints (id, session_id, created_at, label, message_id, files)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      checkpoint.id,
      checkpoint.sessionId,
      now,
      checkpoint.label || '',
      checkpoint.messageId || '',
      JSON.stringify(checkpoint.files || [])
    )
    return { ...checkpoint, createdAt: now }
  }

  deleteCheckpoints(sessionId: string): void {
    this.db.prepare('DELETE FROM checkpoints WHERE session_id = ?').run(sessionId)
  }

  deleteCheckpoint(id: string): void {
    this.db.prepare('DELETE FROM checkpoints WHERE id = ?').run(id)
  }

  // ─────────────── Workspace checkpoints (whole-tree snapshots) ─────────────
  private workspaceCheckpointFromRow(row: any): WorkspaceCheckpoint {
    return {
      id: row.id,
      sessionId: row.session_id,
      projectPath: row.project_path,
      taskId: row.task_id || undefined,
      toolCallId: row.tool_call_id || undefined,
      messageId: row.message_id || undefined,
      label: row.label || '',
      createdAt: row.created_at,
      commit: row.commit_hash,
      paths: parseJsonField<string[]>(row.paths, []),
      emptyDirs: parseJsonField<string[]>(row.empty_dirs, []),
      createdDirs: parseJsonField<string[]>(row.created_dirs, []),
      kind: row.kind || 'files',
    }
  }

  getWorkspaceCheckpoints(sessionId: string): WorkspaceCheckpoint[] {
    const rows = this.db.prepare(
      'SELECT * FROM workspace_checkpoints WHERE session_id = ? ORDER BY created_at ASC'
    ).all(sessionId) as any[]
    return rows.map((row) => this.workspaceCheckpointFromRow(row))
  }

  getWorkspaceCheckpoint(id: string): WorkspaceCheckpoint | null {
    const row = this.db.prepare('SELECT * FROM workspace_checkpoints WHERE id = ?').get(id) as any
    return row ? this.workspaceCheckpointFromRow(row) : null
  }

  getWorkspaceCheckpointsByTask(taskId: string): WorkspaceCheckpoint[] {
    if (!taskId) return []
    const rows = this.db.prepare(
      'SELECT * FROM workspace_checkpoints WHERE task_id = ? ORDER BY created_at ASC'
    ).all(taskId) as any[]
    return rows.map((row) => this.workspaceCheckpointFromRow(row))
  }

  /** The project's baseline ("initial state") snapshot, if one was taken. */
  getBaselineCheckpoint(projectPath: string): WorkspaceCheckpoint | null {
    if (!projectPath) return null
    const row = this.db
      .prepare(
        `SELECT * FROM workspace_checkpoints
          WHERE kind = 'baseline' AND lower(project_path) = lower(?)
          ORDER BY created_at DESC LIMIT 1`,
      )
      .get(projectPath) as any
    return row ? this.workspaceCheckpointFromRow(row) : null
  }

  getWorkspaceCheckpointByToolCall(sessionId: string, toolCallId: string): WorkspaceCheckpoint | null {
    if (!toolCallId) return null
    const row = this.db.prepare(
      'SELECT * FROM workspace_checkpoints WHERE session_id = ? AND tool_call_id = ? ORDER BY created_at DESC LIMIT 1'
    ).get(sessionId, toolCallId) as any
    return row ? this.workspaceCheckpointFromRow(row) : null
  }

  addWorkspaceCheckpoint(
    checkpoint: Omit<WorkspaceCheckpoint, 'createdAt'> & { createdAt?: number },
  ): WorkspaceCheckpoint {
    const now = checkpoint.createdAt || Date.now()
    this.db.prepare(`
      INSERT INTO workspace_checkpoints
        (id, session_id, project_path, task_id, tool_call_id, message_id, label, created_at,
         commit_hash, paths, empty_dirs, created_dirs, kind)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      checkpoint.id,
      checkpoint.sessionId,
      checkpoint.projectPath,
      checkpoint.taskId || '',
      checkpoint.toolCallId || '',
      checkpoint.messageId || '',
      checkpoint.label || '',
      now,
      checkpoint.commit,
      JSON.stringify(checkpoint.paths || []),
      JSON.stringify(checkpoint.emptyDirs || []),
      JSON.stringify(checkpoint.createdDirs || []),
      checkpoint.kind || 'files',
    )
    return { ...checkpoint, createdAt: now }
  }

  updateWorkspaceCheckpoint(
    id: string,
    patch: Partial<Pick<WorkspaceCheckpoint, 'paths' | 'emptyDirs' | 'createdDirs' | 'label' | 'taskId' | 'messageId'>>,
  ): void {
    const current = this.getWorkspaceCheckpoint(id)
    if (!current) return
    const next = { ...current, ...patch }
    this.db.prepare(`
      UPDATE workspace_checkpoints
         SET task_id = ?, message_id = ?, label = ?, paths = ?, empty_dirs = ?, created_dirs = ?
       WHERE id = ?
    `).run(
      next.taskId || '',
      next.messageId || '',
      next.label || '',
      JSON.stringify(next.paths || []),
      JSON.stringify(next.emptyDirs || []),
      JSON.stringify(next.createdDirs || []),
      id,
    )
  }

  deleteWorkspaceCheckpoints(sessionId: string): void {
    this.db.prepare('DELETE FROM workspace_checkpoints WHERE session_id = ?').run(sessionId)
  }

  deleteWorkspaceCheckpoint(id: string): void {
    this.db.prepare('DELETE FROM workspace_checkpoints WHERE id = ?').run(id)
  }


  // ─────────────── Reverted files (display-only, survives checkpoint delete) ─
  getRevertedFiles(sessionId: string): string[] {
    return this.getRevertedFileRecords(sessionId).map((r) => r.path)
  }

  /** Full forward-snapshot records of a session's reverted files — used to
   *  restore (undo a revert) and to show the AI-written content in diffs. */
  getRevertedFileRecords(sessionId: string): RevertedFileRecord[] {
    const rows = this.db.prepare(
      'SELECT file_path, restore_content, restore_existed, reverted_at, message_id, has_snapshot FROM reverted_files WHERE session_id = ? ORDER BY reverted_at ASC'
    ).all(sessionId) as any[]
    return rows.map((r) => ({
      path: r.file_path,
      content: r.restore_content || '',
      existed: r.restore_existed !== 0,
      revertedAt: r.reverted_at,
      messageId: r.message_id || undefined,
      hasSnapshot: r.has_snapshot !== 0,
    }))
  }

  addRevertedFiles(
    sessionId: string,
    records: Array<{ path: string; content?: string; existed?: boolean; messageId?: string }>,
  ): void {
    const now = Date.now()
    const insert = this.db.prepare(`
      INSERT OR REPLACE INTO reverted_files
        (session_id, file_path, reverted_at, restore_content, restore_existed, message_id, has_snapshot)
      VALUES (?, ?, ?, ?, ?, ?, 1)
    `)
    for (const r of records) {
      if (!r?.path) continue
      insert.run(sessionId, r.path, now, r.content || '', r.existed === false ? 0 : 1, r.messageId || '')
    }
  }

  deleteRevertedFile(sessionId: string, filePath: string): void {
    this.db.prepare('DELETE FROM reverted_files WHERE session_id = ? AND file_path = ?').run(sessionId, filePath)
  }

  /** Drop every reverted record for a path (any session) — called after a
   *  successful write/delete so a stale forward snapshot can't restore outdated
   *  AI content over the file's newer state. */
  deleteRevertedFileByPath(filePath: string): void {
    this.db.prepare('DELETE FROM reverted_files WHERE file_path = ?').run(filePath)
  }

  deleteRevertedFiles(sessionId: string): void {
    this.db.prepare('DELETE FROM reverted_files WHERE session_id = ?').run(sessionId)
  }

  // ───────────────────── Workflows (reusable prompt templates) ─────────────────────
  getWorkflows(): Workflow[] {
    const rows = this.db.prepare('SELECT * FROM workflows ORDER BY updated_at DESC').all() as any[]
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description || '',
      prompt: row.prompt,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }))
  }

  addWorkflow(input: { name: string; description?: string; prompt: string }): Workflow {
    const id = uuidv4()
    const now = Date.now()
    this.db.prepare('INSERT INTO workflows (id, name, description, prompt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, input.name || '未命名工作流', input.description || '', input.prompt, now, now)
    return { id, name: input.name || '未命名工作流', description: input.description || '', prompt: input.prompt, createdAt: now, updatedAt: now }
  }

  deleteWorkflow(id: string): void {
    this.db.prepare('DELETE FROM workflows WHERE id = ?').run(id)
  }

  // ───────────────────── Usage statistics (LLM / skills / subagents / MCP) ─────────────────────
  /** Batch-insert usage events (idempotent per id — INSERT OR REPLACE) */
  recordUsageEvents(events: UsageEvent[]): void {
    if (!events || events.length === 0) return
    const insert = this.db.prepare(`
      INSERT OR REPLACE INTO usage_events
        (id, category, name, sub, session_id, project_path, started_at, finished_at,
         duration_ms, tokens_in, tokens_out, ok, error, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertMany = this.db.transaction((rows: UsageEvent[]) => {
      for (const e of rows) {
        insert.run(
          e.id,
          e.category,
          e.name,
          e.sub || '',
          e.sessionId || '',
          e.projectPath || '',
          e.startedAt,
          e.finishedAt || 0,
          e.durationMs || 0,
          e.tokensIn || 0,
          e.tokensOut || 0,
          e.ok === false ? 0 : 1,
          e.error || '',
          JSON.stringify(e.payload || {})
        )
      }
    })
    insertMany(events)
  }

  /** Aggregate one ranking group (byModel / skills / subagents / mcp) */
  private usageRank(category: string, cutoff: number): UsageRankRow[] {
    const sql = `
      SELECT name, sub, COUNT(*) AS count,
             IFNULL(SUM(tokens_in), 0) AS tokensIn,
             IFNULL(SUM(tokens_out), 0) AS tokensOut,
             IFNULL(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS errors,
             MAX(started_at) AS lastUsed
      FROM usage_events
      WHERE category = ?${cutoff > 0 ? ' AND started_at >= ?' : ''}
      GROUP BY name, sub
      ORDER BY count DESC, lastUsed DESC
    `
    const rows = cutoff > 0
      ? this.db.prepare(sql).all(category, cutoff)
      : this.db.prepare(sql).all(category)
    return (rows as any[]).map((r) => ({
      name: r.name,
      sub: r.sub || '',
      count: r.count,
      tokensIn: r.tokensIn,
      tokensOut: r.tokensOut,
      errors: r.errors,
      lastUsed: r.lastUsed,
    }))
  }

  /** Dashboard payload for a time range (rangeDays; 0/undefined = all time) */
  getUsageSummary(rangeDays?: number): UsageSummary {
    const cutoff = rangeDays && rangeDays > 0 ? Date.now() - rangeDays * 86400000 : 0
    const where = cutoff > 0 ? 'WHERE started_at >= ?' : ''
    const params = cutoff > 0 ? [cutoff] : []

    const totals = this.db.prepare(`
      SELECT COUNT(*) AS requests,
             IFNULL(SUM(tokens_in), 0) AS tokensIn,
             IFNULL(SUM(tokens_out), 0) AS tokensOut,
             IFNULL(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS errors
      FROM usage_events ${where}
    `).get(...params) as any

    const daily = this.db.prepare(`
      SELECT date(started_at / 1000, 'unixepoch', 'localtime') AS day,
             IFNULL(SUM(tokens_in), 0) AS tokensIn,
             IFNULL(SUM(tokens_out), 0) AS tokensOut,
             COUNT(*) AS requests
      FROM usage_events ${where}
      GROUP BY day ORDER BY day ASC
    `).all(...params) as any[]

    const recent = this.db.prepare(`
      SELECT id, category, name, sub, session_id, started_at, duration_ms, tokens_in, tokens_out, ok, error
      FROM usage_events ORDER BY started_at DESC LIMIT 50
    `).all() as any[]

    return {
      totals: {
        requests: totals.requests,
        tokensIn: totals.tokensIn,
        tokensOut: totals.tokensOut,
        errors: totals.errors,
      },
      daily: daily.map((d) => ({ day: d.day, tokensIn: d.tokensIn, tokensOut: d.tokensOut, requests: d.requests })),
      byModel: this.usageRank('llm', cutoff),
      skills: this.usageRank('skill', cutoff),
      subagents: this.usageRank('subagent', cutoff),
      mcp: this.usageRank('mcp', cutoff),
      recent: recent.map((r) => ({
        id: r.id,
        category: r.category,
        name: r.name,
        sub: r.sub || '',
        sessionId: r.session_id,
        startedAt: r.started_at,
        durationMs: r.duration_ms,
        tokensIn: r.tokens_in,
        tokensOut: r.tokens_out,
        ok: r.ok !== 0,
        error: r.error || '',
      })),
    }
  }

  clearUsageEvents(): void {
    this.db.exec('DELETE FROM usage_events')
  }

  // ───────────────────── LLM response cache ─────────────────────
  /** Max entries kept in the cache; the least-recently-accessed are evicted on insert beyond this. */
  private static readonly CACHE_MAX_ENTRIES = 5000

  getResponseCache(key: string): { response: string; tokensIn: number; tokensOut: number } | null {
    const row = this.db.prepare(
      'SELECT response, tokens_in, tokens_out FROM llm_response_cache WHERE key = ?'
    ).get(key) as any
    if (!row) return null
    this.db.prepare('UPDATE llm_response_cache SET hits = hits + 1, last_accessed_at = ? WHERE key = ?').run(Date.now(), key)
    return {
      response: row.response,
      tokensIn: row.tokens_in || 0,
      tokensOut: row.tokens_out || 0,
    }
  }

  /** Insert (or refresh) a cache entry; evict the least-recently-accessed when over capacity. */
  putResponseCache(key: string, provider: string, model: string, response: string, tokensIn: number, tokensOut: number): void {
    const now = Date.now()
    this.db.prepare(`
      INSERT INTO llm_response_cache (key, provider, model, response, tokens_in, tokens_out, created_at, last_accessed_at, hits)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(key) DO UPDATE SET
        response = excluded.response,
        tokens_in = excluded.tokens_in,
        tokens_out = excluded.tokens_out,
        created_at = excluded.created_at,
        last_accessed_at = excluded.last_accessed_at
    `).run(key, provider, model, response, tokensIn, tokensOut, now, now)

    const count = (this.db.prepare('SELECT COUNT(*) AS c FROM llm_response_cache').get() as any).c as number
    if (count > SQLiteStore.CACHE_MAX_ENTRIES) {
      const excess = count - SQLiteStore.CACHE_MAX_ENTRIES
      this.db.prepare(
        'DELETE FROM llm_response_cache WHERE key IN (SELECT key FROM llm_response_cache ORDER BY last_accessed_at ASC LIMIT ?)'
      ).run(excess)
    }
  }

  clearResponseCache(): void {
    this.db.exec('DELETE FROM llm_response_cache')
  }

  resetAll(): void {
    this.db.exec('DELETE FROM chat_messages')
    this.db.exec('DELETE FROM chat_sessions')
    this.db.exec('DELETE FROM api_config_groups')
    this.db.exec('DELETE FROM user_preferences')
    this.db.exec('DELETE FROM memories')
    this.db.exec('DELETE FROM checkpoints')
    this.db.exec('DELETE FROM reverted_files')
    this.db.exec('DELETE FROM workflows')
    this.db.exec('DELETE FROM usage_events')
    // A reset means "start over" — every workspace has to be re-trusted.
    this.db.exec('DELETE FROM workspace_trust')
  }

  private closed = false

  close(): void {
    // Idempotent — close() is called from both window-all-closed and will-quit
    // on some platforms; better-sqlite3 throws on a double close.
    if (this.closed) return
    this.closed = true
    this.db.close()
  }
}
