import { app, BrowserWindow, ipcMain, dialog, shell, clipboard, net, session, Notification, protocol, type WebContents, type IpcMainInvokeEvent, type MessageBoxOptions } from 'electron'
import { join, resolve, dirname, relative, isAbsolute, extname, basename } from 'path'
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync, statSync, unlinkSync } from 'fs'
import { readFile } from 'fs/promises'
import { is } from '@electron-toolkit/utils'
import { exec, execFile, spawn } from 'child_process'
import type { ExecFileOptions, ChildProcess } from 'child_process'
import * as pty from 'node-pty'
import picomatch from 'picomatch'
import { AppUpdater } from './services/app-updater'
import { ClawManager } from './services/claw-manager'
import type { ClawChannelConfig, ClawChannelId, ClawGatewayEvent, ClawAgentState, OfficeSnapshot, OfficeInstructionRequest, OfficeInstructionResult, WorkspaceCheckpoint, WorkspaceRestoreResult, WorkspaceDiffEntry, AgentTerminalRun } from '../shared/types'
import { isClawChannelId, CLAW_CHANNEL_IDS } from '../shared/claw'
import { FileSystemService } from './services/file-system'
import { FileIndexService } from './services/file-index'
import { SQLiteStore } from './services/sqlite-store'
import { ChatDbWorker } from './services/chat-db-worker'
import { BackupService } from './services/backup'
import { LspServer } from './services/lsp'
import { DebugAdapterClient } from './services/debug'
import { MCPManager, extractMcpText, toMcpToolDefinition } from './services/mcp-manager'
import { scrubbedSpawnEnv } from './services/env-scrub'
import { decideNavigation, hasArbitraryNavigation, revokeArbitraryNavigation, type NavigationPolicy } from './services/navigation-guard'
import { checkVcsArgs, parseGhAuthStatus } from './services/vcs-exec'
import { decodeShellOutput, rewriteBashSeparators, classifyShellFailure } from './services/shell-compat'
import { WireLogService } from './services/wire-log'
import {
  browserAct,
  browserClose,
  browserConsole,
  browserHistory,
  browserNavigate,
  browserPageText,
  browserScreenshot,
  browserSetVisible,
  browserSnapshot,
  browserState,
  initBrowserSession,
} from './services/browser-session'
import { SpillStore } from './services/spill-store'
import { initComputerUse, registerComputerUseIpc, shutdownComputerUse } from './services/computer-use'
import { WorkspaceTrust, canonicalDir, isWithinDir } from './services/workspace-trust'
import { CheckpointRepo } from './services/checkpoint-repo'
import { detectRemoteAction, recordRemoteAction, remoteActionNote, listRemoteActions } from './services/remoteActions'
import { createGitReadCache } from './services/git-read-cache'
import { createWatchRegistry } from './services/watch-registry'
import { clipMatchLine, toFileMatches, type SearchHit } from './services/search-parse'
import { ensureWhisperServer, stopWhisperServer, whisperStatus } from './services/whisperRuntime'
import { nodeTlsFetch } from './services/node-tls-fetch'
import { fetchPage } from './services/web-safety'
import { fetchHosted, searchWeb } from './services/web-tools'
import type { HostedFetchInput, WebSearchInput } from '../shared/webTools'
import { v4 as uuidv4 } from 'uuid'
import { IPC_CHANNELS } from '../shared/constants'
import type { UsageEvent, BrowserAction, BrowserActOptions } from '../shared/types'

const DEFAULT_EXCLUDE_FOLDERS = ['node_modules', '.git', 'dist', 'build', 'out']

// Window/taskbar icon. build/ is shipped in the package (see package.json
// "build.files") and resolves to <app>/build/icon.png both in dev and when
// packaged, because __dirname is <app>/dist-electron in both cases.
const APP_ICON = join(__dirname, '..', 'build', 'icon.png')

// Files larger than this are skipped by search:inFiles (reading + splitting a
// multi-hundred-MB file to search it would block the main process)
const SEARCH_MAX_FILE_BYTES = 50 * 1024 * 1024

// ── 崩溃/异常留痕 ─────────────────────────────────────────────────────────────
// 此前主进程没有 uncaughtException 处理：任何未捕获异常都会让应用无声退出，
// 用户只看到「崩溃了」却没有任何可诊断的信息。这里把主进程异常、未处理的
// Promise 拒绝与渲染进程死亡统一追加到 userData/crash.log（保留现场供排查），
// 主进程不再因单个异常直接退出。
const CRASH_LOG_PATH = () => join(app.getPath('userData'), 'crash.log')

function appendCrashLog(kind: string, info: unknown): void {
  const line =
    `\n[${new Date().toISOString()}] ${kind}\n` +
    (info instanceof Error ? `${info.stack || info.message}` : typeof info === 'string' ? info : JSON.stringify(info)) +
    '\n'
  try {
    appendFileSync(CRASH_LOG_PATH(), line, 'utf-8')
  } catch {
    // 日志写入失败不能再抛（否则就是新的崩溃源）
  }
  console.error(`[crash:${kind}]`, info)
}

process.on('uncaughtException', (err) => appendCrashLog('uncaughtException', err))
process.on('unhandledRejection', (reason) => appendCrashLog('unhandledRejection', reason))
// 渲染进程/GPU 等子进程死亡（白屏、闪退的现场）也留痕
app.on('child-process-gone', (_event, details) => appendCrashLog('child-process-gone', details))

/**
 * Paths the renderer is allowed to touch. Populated from paths the user opened
 * in the workspace — 「打开即信任」: opening a project (native folder dialog,
 * project-list entry, session activation) is itself the trust decision, so the
 * renderer reports it via `fs:openProject`, which persists the grant and
 * registers the root here. Every fs:* handler validates against this allowlist
 * so that a compromised renderer (e.g. via the Markdown surface) cannot
 * read/write/delete arbitrary files outside what the user opened.
 */
const allowedRoots: Set<string> = new Set()

/** The workspace-trust authority, created once the SQLite store is open. */
let trust: WorkspaceTrust | null = null

function normalizePath(p: string): string {
  return canonicalDir(p)
}

/** Register a directory (and everything under it) as accessible to the renderer */
function registerRoot(p: string): void {
  if (!p) return
  allowedRoots.add(normalizePath(p))
}

/**
 * 「打开即信任」：用户在工作区里打开一个项目时，打开动作本身就是信任声明——
 * 记入持久信任表并注册根，该项目下所有读写从此免问。仅渲染层在用户发起的
 * 打开流程（项目列表进入 / 会话激活 / 启动恢复上次项目）中调用；
 * 探测类调用（技能目录扫描等）继续走 fs:authorize，不会产生信任。
 */
function grantRendererProject(p: string): boolean {
  if (!p || !isAbsolute(p)) return false
  if (!trust) return false
  // Only trust folders that really exist — a session bound to a since-deleted
  // project must not re-plant a stale grant into the trust table.
  try {
    if (!statSync(p).isDirectory()) return false
  } catch {
    return false
  }
  trust.grant(p)
  registerRoot(p)
  return true
}

/**
 * Register a path the renderer named, but only if trust for it was established
 * somewhere the renderer can't forge — a native dialog the user answered, a
 * project the user opened in the workspace (fs:openProject), or a grant
 * persisted by an earlier run. Returns false when the path is untrusted;
 * callers must then surface the trust affordance instead of pretending the
 * workspace is merely empty.
 */
function authorizeRendererPath(p: string): boolean {
  if (!p || !isAbsolute(p)) return false
  if (!trust || !trust.isTrusted(p)) return false
  registerRoot(p)
  return true
}

/**
 * Exact file paths the user allowed the chat AI to read. Populated only by
 * `trust:requestFile`, which answers through a NATIVE dialog — never on the
 * renderer's word alone (same rule as workspace trust). Grants are session
 * scoped: unlike a trusted folder they are not persisted, so the next run
 * asks again. Read-only by construction — write handlers below check
 * `isPathWritable`, which never consults this set.
 */
const readOnlyAllowed: Set<string> = new Set()

/** Directories granted read-only for the session via the "允许该文件夹" choice
 *  on the per-file dialog — everything under them becomes readable, still
 *  never writable. Session scoped, never persisted. */
const readOnlyDirs: Set<string> = new Set()

/**
 * Session-wide read policy: the user natively agreed that reads outside the
 * workspace no longer ask (armed by the 自主/完全 confirmation or the
 * "全部允许" choice on the read-permission dialog). ONLY those two native
 * dialogs may set this — the renderer's edit-mode value alone never can.
 */
let readPolicyArmed = false

/** Files whose read permission was refused this session. Remembering the
 *  answer keeps a compromised renderer (or a stuck agent) from re-spamming
 *  the same dialog for a path the user already said no to. */
const readDenied: Set<string> = new Set()

/** Marker prefix on allowlist errors so the renderer can recognize this exact
 *  failure and offer the one-time read-permission dialog before surfacing it. */
const UNTRUSTED_PATH_MARKER = 'EUNTRUSTED'

/** Check whether a path is inside any registered root.
 *  Falls back to the persistent trust store so that a renderer that restores a
 *  previously-trusted session isn't rejected before its fs:authorize call has
 *  had a chance to populate the runtime allowedRoots cache. */
function isPathWritable(p: string): boolean {
  // normalizePath already folds case on Windows, where the same folder has
  // many spellings (OS dialog vs stored session string).
  const probe = normalizePath(p)
  if (!probe) return false
  for (const root of allowedRoots) {
    if (isWithinDir(root, probe)) return true
  }
  return !!(trust && trust.isTrusted(p))
}

/** Read access is write access plus what the user granted for chat: the armed
 *  session-wide read policy, exact files, or anything under a granted folder. */
function isPathReadable(p: string): boolean {
  if (isPathWritable(p)) return true
  if (readPolicyArmed) return true
  const probe = normalizePath(p)
  if (!probe) return false
  if (readOnlyAllowed.has(probe)) return true
  for (const dir of readOnlyDirs) {
    if (isWithinDir(dir, probe)) return true
  }
  return false
}

function untrustedPathError(p: string): Error {
  return new Error(`${UNTRUSTED_PATH_MARKER}: 路径不在允许范围内: ${p}`)
}

/** 越界访问审计（C 档）。工作区外的写入不在任何快照范围内，不能假装没发生：
 *  主进程的 fs allowlist 会拒绝越界读写，这里把每次被拒的尝试记下来，供
 *  公司模式的时间线/报告展示"这次任务碰过项目外几次、碰的是哪"。
 *  环形缓冲，上限 200 条，绝不抛异常影响主流程。 */
interface OutsideAccessRecord {
  path: string
  kind: 'read' | 'write'
  at: number
}
const outsideAccessLog: OutsideAccessRecord[] = []
const OUTSIDE_ACCESS_CAP = 200

function recordOutsideAccess(p: string, kind: 'read' | 'write'): void {
  try {
    outsideAccessLog.push({ path: String(p), kind, at: Date.now() })
    while (outsideAccessLog.length > OUTSIDE_ACCESS_CAP) outsideAccessLog.shift()
  } catch {
    /* 审计失败绝不能影响文件操作本身 */
  }
}

/** Throw if the path is outside every registered root */
function assertPathWritable(p: string): void {
  if (!isPathWritable(p)) {
    recordOutsideAccess(p, 'write')
    throw untrustedPathError(p)
  }
}

/** Throw if the path is neither writable nor granted read-only */
function assertPathReadable(p: string): void {
  if (!isPathReadable(p)) {
    recordOutsideAccess(p, 'read')
    throw untrustedPathError(p)
  }
}

// ── Local file preview protocol (ourcode-file://) ──────────────────────────
// The editor's preview panes (HTML browser preview / image preview) load local
// files through this scheme so relative resources (css/js/img/fonts) resolve to
// the filesystem, and the previewed HTML document gets its own permissive CSP
// instead of inheriting the app's strict one. Only files under registered roots
// are served. An optional in-memory buffer (preview:set) lets the HTML preview
// show unsaved edits live without writing them to disk.
const PREVIEW_SCHEME = 'ourcode-file'

/** Preview buffers: path → in-memory content pushed by the renderer for live
 *  HTML preview (unsaved edits). Cleared on save/close so disk is authoritative. */
const previewBuffers = new Map<string, string>()

const PREVIEW_MIME_TYPES: Record<string, string> = {
  html: 'text/html', htm: 'text/html', xhtml: 'application/xhtml+xml',
  css: 'text/css',
  js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript',
  json: 'application/json', map: 'application/json',
  xml: 'application/xml',
  txt: 'text/plain', md: 'text/markdown',
  svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
  pdf: 'application/pdf',
}

function mimeTypeOf(path: string): string {
  const ext = extname(path).toLowerCase().replace('.', '')
  return PREVIEW_MIME_TYPES[ext] || 'application/octet-stream'
}

/** Decode an ourcode-file:// URL into an absolute filesystem path. The path
 *  rides under the fixed `local` host (see previewFileUrl) so a Windows drive
 *  letter stays in the pathname instead of being parsed as the host. */
function previewUrlToPath(urlStr: string): string | null {
  let u: URL
  try {
    u = new URL(urlStr)
  } catch {
    return null
  }
  if (u.hostname !== 'local' || !u.pathname) return null
  const decoded = decodeURIComponent(u.pathname)
  return process.platform === 'win32' ? decoded.replace(/^\//, '') : decoded
}

/** Permissive CSP for previewed HTML — the page is the user's own code running
 *  in a sandboxed iframe, so scripts/styles/external CDNs behave like a browser. */
const PREVIEW_HTML_CSP = "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; object-src 'none'"

function registerPreviewProtocol(): void {
  protocol.handle(PREVIEW_SCHEME, async (request) => {
    const filePath = previewUrlToPath(request.url)
    if (!filePath || !isPathReadable(filePath)) {
      return new Response('Not found', { status: 404 })
    }
    const headers: Record<string, string> = {
      'content-type': mimeTypeOf(filePath),
    }
    if (headers['content-type'] === 'text/html') {
      headers['content-security-policy'] = PREVIEW_HTML_CSP
    }
    // Live preview buffer wins over disk while the file has unsaved edits
    const buffer = previewBuffers.get(filePath)
    if (buffer !== undefined) {
      return new Response(buffer, { headers })
    }
    try {
      return new Response(await readFile(filePath), { headers })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })
}

/** Register the scheme as a standard, secure scheme so URL parsing matches
 *  http(s) (host + pathname) and the preview origin is stable. Must run before
 *  the app is ready. */
protocol.registerSchemesAsPrivileged([
  { scheme: PREVIEW_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
])

/** Validate an environment variable name (only plain identifiers may be resolved) */
function isSafeEnvVarName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
}

// ── Read-only git command cache ──────────────────────────────────────────────
// StatusBar / FileTree / GitPanel / chatStore each poll git on their own timer
// (10s / 15s / 30s), all issuing `git status` / `git rev-parse` / `git log`
// independently. On a big repo a single `git status --porcelain` costs 0.5–5s
// and concurrent git processes contend for `.git/index.lock`, so the main
// process dedupes and serialises these read-only calls: within a TTL window the
// first request runs git and the rest are served from cache — the cache itself
// lives in services/git-read-cache.ts (keying, TTL, single-flight, eviction).
// Mutating commands and anything with stdin input bypass the cache.
// `gitExecRaw` (byte-exact blob reads for the diff editor) is intentionally NOT
// cached so it always reflects the latest working-tree state.
const GIT_READ_ONLY_SUBCOMMANDS = new Set(['rev-parse', 'status', 'log', 'rev-list'])
const GIT_CACHE_TTL_MS = 5_000
const GIT_CACHE_MAX_ENTRIES = 256

// Transient `.git/index.lock` contention (parallel agent sessions sharing one
// repo): retry a failed git call a few times before surfacing the error.
const GIT_LOCK_RETRIES = 4
const GIT_LOCK_RETRY_DELAY_MS = 700

const gitReadCache = createGitReadCache({
  ttlMs: GIT_CACHE_TTL_MS,
  maxEntries: GIT_CACHE_MAX_ENTRIES,
})

function gitCacheKey(cwd: string, args: string[]): string {
  return `${cwd}\u0000${args.join(' ')}`
}

function isReadOnlyGit(args: string[]): boolean {
  return args.length > 0 && GIT_READ_ONLY_SUBCOMMANDS.has(args[0])
}

/** Execute a git command and return stdout */
function gitExec(cwd: string, args: string[], input?: string): Promise<string> {
  if (!input && isReadOnlyGit(args)) {
    return gitReadCache.run(gitCacheKey(cwd, args), () => runGit(cwd, args, input, true))
  }
  // A mutating git command (or one with stdin input) invalidates the cached
  // read-only results, so the next status/log/rev-parse poll reflects the just-
  // performed mutation instead of serving a snapshot from up to 5s ago.
  gitReadCache.invalidateAll()
  return runGit(cwd, args, input, true)
}

/**
 * Execute a git command and return stdout WITHOUT trimming. Used to read blob
 * content (`git show :file` / `git show HEAD:file`) where a trailing newline or
 * leading whitespace is meaningful — the trimmed variant would corrupt the
 * left side of a diff (e.g. drop the final newline and invent a phantom change).
 */
function gitExecRaw(cwd: string, args: string[], input?: string): Promise<string> {
  return runGit(cwd, args, input, false)
}

function runGit(cwd: string, args: string[], input: string | undefined, trim: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    // Parallel agent sessions share one repo; a brief index.lock hold by
    // another git process made every concurrent mutation fail hard, which
    // pushed agents into deleting `.git/index.lock` by hand (and that Remove-Item
    // failed too once the lock was gone). A short retry absorbs the contention.
    const attempt = (retriesLeft: number) => {
      execFile(
        'git',
        args,
        { cwd, timeout: 15000, maxBuffer: 5 * 1024 * 1024, input, env: scrubbedSpawnEnv() } as ExecFileOptions,
        (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
          const errText = String(stderr || '')
          if (error && /index\.lock/.test(errText) && retriesLeft > 0) {
            setTimeout(() => attempt(retriesLeft - 1), GIT_LOCK_RETRY_DELAY_MS + Math.floor(Math.random() * 300))
            return
          }
          if (error) {
            reject(new Error(errText || error.message))
          } else {
            const text = String(stdout)
            resolve(trim ? text.trim() : text)
          }
        },
      )
    }
    attempt(GIT_LOCK_RETRIES)
  })
}

/** `gh` talks to GitHub over the network, so it gets a longer budget than git.
 *  Same argv discipline as runGit: execFile, no shell, scrubbed environment —
 *  except the two token variables, which are how a user may have chosen to
 *  authenticate the CLI. Handing them to `gh` is safe (its argv is allowlisted
 *  and it only ever talks to a GitHub host); handing them to `git` or a shell
 *  command would not be, and those stay fully scrubbed. */
function runGh(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'gh',
      args,
      {
        cwd,
        timeout: 90_000,
        maxBuffer: 5 * 1024 * 1024,
        env: scrubbedSpawnEnv({ keep: ['GH_TOKEN', 'GITHUB_TOKEN'] }),
      } as ExecFileOptions,
      (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => {
        if (error) {
          // gh writes its diagnostics to BOTH streams (`gh pr view` on a repo
          // with no PRs, `gh auth status` when logged out). Returning only
          // stderr would turn "no pull request found" into an empty error.
          const text = `${String(stdout || '').trim()}\n${String(stderr || '').trim()}`.trim()
          reject(new Error(text || error.message))
        } else {
          resolve(String(stdout).trim())
        }
      },
    )
  })
}

let mainWindow: BrowserWindow | null = null
const allWindows: Set<BrowserWindow> = new Set()
/** 一人公司窗口（独立于 allWindows 单独跟踪：微信指令路由与快照归属用）。 */
const officeWindows: Set<BrowserWindow> = new Set()
/** 一人公司窗口推送的最近运行状态快照（微信侧观察用；无窗口 = null）。 */
let officeSnapshot: OfficeSnapshot | null = null
let fileSystem: FileSystemService
let fileIndex: FileIndexService
let store: SQLiteStore
/** Chat-history hot path (message hydration + session writes) off the main
 *  process event loop. Falls back to `store` if the worker cannot start. */
let chatDb: ChatDbWorker
let backup: BackupService
let mcp: MCPManager
let appUpdater: AppUpdater | null = null
let claw: ClawManager | null = null
let spillStore: SpillStore
let wireLog: WireLogService
let checkpointRepo: CheckpointRepo | null = null

// Language servers by document URI (one per open file)
const lspServers = new Map<string, LspServer>()

// Active debug session (single, like VS Code's launch)
let debugClient: DebugAdapterClient | null = null

// Hosts whose TLS certificate verification is skipped (intranet / self-signed /
// private-CA certs). Populated from config groups with skipTlsVerify enabled —
// only those hosts get the bypass, everything else keeps default verification.
const tlsSkippedHosts: Set<string> = new Set()

// Hosts of in-flight requests that opted in via req.skipTlsVerify (unsaved
// draft configs being connection-tested). Removed when the request finishes.
const tlsDraftHosts: Set<string> = new Set()

/** Rebuild the TLS-bypass host set from the persisted config groups. */
function refreshTlsSkippedHosts(): void {
  tlsSkippedHosts.clear()
  try {
    for (const group of store.getConfigGroups()) {
      if (!group.skipTlsVerify) continue
      let parsed: URL
      try {
        parsed = new URL(group.baseUrl)
      } catch {
        continue
      }
      if (parsed.protocol === 'https:' && parsed.hostname) tlsSkippedHosts.add(parsed.hostname)
    }
  } catch {
    // Store not ready yet — the first refresh happens right after init
  }
}

/**
 * Accept certificates only for hosts the user explicitly opted into bypassing
 * (per-config skipTlsVerify). 0 = trust, -3 = fall back to default verification.
 * Affects main-process net.fetch (the llm:http / web:fetch bridge) as well as
 * webContents loads in the default session; Node https requests (e.g. MCP
 * transports) are unaffected.
 */
function registerTlsBypass(): void {
  session.defaultSession.setCertificateVerifyProc((request, callback) => {
    callback(tlsSkippedHosts.has(request.hostname) || tlsDraftHosts.has(request.hostname) ? 0 : -3)
  })
}

/** Broadcast a debug event to all windows. */
function emitDebugEvent(event: string, body: unknown): void {
  broadcast(`debug:${event}`, body)
}

/** Stop and clear the active debug session. */
async function stopDebugSession(): Promise<void> {
  if (!debugClient) return
  const client = debugClient
  debugClient = null
  await client.stop().catch(() => {})
}

/** Stop and remove the language server for a document (if any). */
async function lspStop(uri: string): Promise<void> {
  const server = lspServers.get(uri)
  if (server) {
    lspServers.delete(uri)
    await server.stop().catch(() => {})
  }
}

/** Stop every language server (app shutdown). */
async function stopAllLspServers(): Promise<void> {
  await Promise.all(Array.from(lspServers.keys()).map((uri) => lspStop(uri)))
}

interface TerminalSession {
  pty: pty.IPty
  webContents: WebContents
  /** 'view' = an integrated-terminal tab, killed when its tab closes.
   *  'agent' = started by the assistant, so it outlives any view. */
  owner: 'view' | 'agent'
  /** Raw pty output, oldest first, capped so a chatty watcher can't grow forever */
  chunks: string[]
  chars: number
  /** null while the process is still running */
  exitCode: number | null
  /** Command line an agent run was started with (shown as the tab title) */
  command: string
  /** ms epoch when the pty was spawned (task panel shows elapsed time) */
  startedAt: number
}
const terminals = new Map<string, TerminalSession>()

/** In-flight `shell:exec` runs keyed by the renderer's requestId, so hitting
 *  Stop can take the process down instead of only discarding its result. */
const shellRuns = new Map<string, ChildProcess>()
/** requestIds the user stopped — their exec callback reports 用户终止, not 超时 */
const shellStopped = new Set<string>()

/**
 * Kill a plain child process together with everything it launched.
 *
 * `child.kill()` only reaches the direct child: on Windows the shell is
 * powershell.exe, so `npm run build` leaves the real compiler holding the CPU
 * (and often the output files) after the agent already moved on. Ask the OS
 * for the whole tree there; SIGKILL can't be trapped on POSIX.
 */
function killChildTree(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid != null) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
    return
  }
  child.kill('SIGKILL')
}

const CAPTURE_LIMIT_CHARS = 512 * 1024
/** Finished agent runs stay readable until this many are queued up; older ones
 *  are dropped so a long conversation cannot accumulate dead pty processes. */
const MAX_FINISHED_AGENT_RUNS = 8
/** Hard ceiling on live agent processes — `stop_terminal` is cooperative, and a
 *  model that ignores it must not be able to pile up shells indefinitely. */
const MAX_LIVE_AGENT_RUNS = 12

function captureOutput(session: TerminalSession, data: string): void {
  session.chunks.push(data)
  session.chars += data.length
  if (session.chars <= CAPTURE_LIMIT_CHARS) return
  // Drop from the front down to half the cap rather than trimming to exactly
  // the limit, so a stream that sits on the ceiling doesn't re-splice per chunk.
  let drop = 0
  while (session.chars > CAPTURE_LIMIT_CHARS / 2 && drop < session.chunks.length - 1) {
    session.chars -= session.chunks[drop].length
    drop++
  }
  session.chunks.splice(0, drop)
}

/** Free capacity for a new agent run by retiring its oldest finished siblings */
function pruneAgentRuns(): void {
  const finished: [string, TerminalSession][] = []
  for (const [id, session] of terminals) {
    if (session.owner === 'agent' && session.exitCode !== null) finished.push([id, session])
  }
  while (finished.length >= MAX_FINISHED_AGENT_RUNS) {
    const [id, session] = finished.shift()!
    terminals.delete(id)
    try {
      killProcessTree(session)
    } catch {
      /* already exited */
    }
  }
}

/**
 * Take a run down including whatever it launched.
 *
 * node-pty's own kill() only terminates the shell it spawned, so a dev server
 * the assistant started with it would keep the port bound and the CPU spinning
 * after `stop_terminal` claimed success. On POSIX the shell forwards SIGHUP to
 * its jobs; on Windows there is no such convention, so ask the OS for the tree.
 */
function killProcessTree(session: TerminalSession): void {
  const pid = session.pty.pid
  if (process.platform === 'win32' && pid) {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
    return
  }
  session.pty.kill()
}

/** Broadcast a message to every open window */
function broadcast(channel: string, ...args: unknown[]): void {
  for (const win of allWindows) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, ...args)
    }
  }
}

/** Target the window that sent an IPC request (supports multiple windows) */
function windowFromEvent(event: IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender)
}

/** Per-window lifecycle: maximize state push + terminal cleanup on close */
function attachWindowLifecycle(win: BrowserWindow): void {
  // Capture eagerly — accessing win.webContents after 'closed' throws "Object has been destroyed"
  const wcId = win.webContents.id
  win.on('maximize', () => {
    if (!win.isDestroyed()) win.webContents.send('window:maximized', true)
  })
  win.on('unmaximize', () => {
    if (!win.isDestroyed()) win.webContents.send('window:maximized', false)
  })
  win.on('closed', () => {
    // Kill terminals owned by this window
    for (const [id, t] of terminals) {
      if (t.webContents.id === wcId) {
        if (t.owner === 'agent') killProcessTree(t)
        else t.pty.kill()
        terminals.delete(id)
      }
    }
    // The agent browser window is not an app window: left open, it keeps
    // `window-all-closed` from ever firing, so on Windows/Linux the process
    // would linger with no UI. Deferred one tick so the listener that removes
    // THIS window from allWindows (registered after this one) has run. On macOS
    // the app intentionally survives with no windows, and the browser session
    // keeps its cookies for when it comes back — it goes with the app instead.
    if (process.platform !== 'darwin') {
      setImmediate(() => {
        if (allWindows.size === 0) browserClose()
      })
    }
  })
}

/** Pin every app window to the app's own origins (see navigation-guard.ts). */
function installNavigationGuards(): void {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  const policy: NavigationPolicy = {
    devOrigin: devUrl ? new URL(devUrl).origin : undefined,
    rendererDir: join(__dirname, 'renderer'),
  }
  app.on('web-contents-created', (_event, contents) => {
    const arbitrary = (): boolean => hasArbitraryNavigation(contents.id)
    contents.on('will-navigate', (event, url) => {
      const decision = decideNavigation(url, policy, arbitrary())
      if (decision !== 'allow') {
        event.preventDefault()
        if (decision === 'open-external') void shell.openExternal(url).catch(() => {})
      }
    })
    // window.open() — including the popups the HTML preview iframe is allowed
    // to create. Without a handler Electron builds a window with default
    // preferences, so this is the only thing standing between previewed code
    // and an unguarded top-level page.
    contents.setWindowOpenHandler(({ url }) => {
      const decision = decideNavigation(url, policy, arbitrary())
      if (decision === 'open-external') void shell.openExternal(url).catch(() => {})
      return { action: 'deny' }
    })
    contents.on('destroyed', () => revokeArbitraryNavigation(contents.id))
  })
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#1e1e1e',
    icon: APP_ICON,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      // Renderers are sandboxed (like VS Code): the preload only uses the
      // sandbox-whitelisted electron APIs (contextBridge/ipcRenderer), so a
      // compromised renderer cannot reach Node.js primitives directly.
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  // Open devtools in development. `is.dev` is true for ANY unpackaged app —
  // including Playwright e2e runs against dist-electron/main.js — and a docked
  // DevTools window squeezes the editor layout (which the e2e specs assert on).
  // Auto-open only under the electron-vite dev server, the precise dev signal.
  if (process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.webContents.openDevTools()
  }

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, 'renderer/index.html'))
  }

  attachWindowLifecycle(mainWindow)

  allWindows.add(mainWindow!)
  mainWindow!.on('closed', () => {
    allWindows.delete(mainWindow!)
    mainWindow = null
  })
}

function createNewWindow(): void {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#1e1e1e',
    icon: APP_ICON,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, 'renderer/index.html'))
  }

  attachWindowLifecycle(win)

  allWindows.add(win)
  win.on('closed', () => {
    allWindows.delete(win)
  })
}

/**
 * 「一人公司」独立窗口：渲染进程通过 preload 暴露的 isOfficeMode 识别本窗口
 * 模式（webPreferences.additionalArguments → process.argv），从而以 3D 办公室
 * 视图为落地页，并使用独立的会话（mode='office'）/项目命名空间。与主对话
 * 窗口互不干扰。
 */
function createOfficeWindow(): void {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 600,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#1e1e1e',
    icon: APP_ICON,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: ['--office-mode'],
    },
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, 'renderer/index.html'))
  }

  attachWindowLifecycle(win)

  allWindows.add(win)
  officeWindows.add(win)
  win.on('closed', () => {
    allWindows.delete(win)
    officeWindows.delete(win)
    // 最后一个办公室窗口关闭：清掉快照，微信侧观察不再返回过期状态。
    if (officeWindows.size === 0) officeSnapshot = null
  })
}

// ── Search backends ─────────────────────────────────────────────────────────
// search:inFiles 的后端链路：ripgrep（原生、并行、不占主进程）→ 内存索引
// （rg 不可用时的兜底）→ Node 遍历（最终兜底）。调用链见 registerIpcHandlers。

type SearchInFilesOptions = {
  caseSensitive?: boolean
  wholeWord?: boolean
  regex?: boolean
  filePattern?: string
  excludeFolders?: string
  mode?: 'files' | 'content'
  maxResults?: number
  includeIgnored?: boolean
}

type SearchInFilesResult = SearchHit[]

/** 结果上限的默认值 / 硬上限。files 模式按文件数计，content 模式按行数计。 */
const SEARCH_RESULT_LIMIT = 500
const SEARCH_RESULT_HARD_LIMIT = 2000
/** rg 读取的单文件体积上限：只防御超大日志 / 数据库导出这类病态文件，
 *  正常源码、锁文件都远低于这个值（不设更低的上限，避免静默漏搜）。 */
const SEARCH_MAX_FILESIZE = '20M'

function resolveSearchLimit(n: number | undefined): number {
  if (typeof n !== 'number' || !Number.isFinite(n)) return SEARCH_RESULT_LIMIT
  return Math.min(Math.max(Math.trunc(n), 1), SEARCH_RESULT_HARD_LIMIT)
}

/** 优先用随应用分发的 ripgrep（打包后固定在 resources/tools/ripgrep/）；
 *  开发 / 未打包环境先试仓库内置的对应平台/架构二进制，再退回 PATH 上的 rg。 */
function resolveRgBinary(): string | null {
  const rgName = process.platform === 'win32' ? 'rg.exe' : 'rg'
  if (app.isPackaged) {
    const bundled = join(process.resourcesPath, 'tools', 'ripgrep', rgName)
    if (existsSync(bundled)) return bundled
  } else {
    const osDir = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : 'linux'
    const local = join(app.getAppPath(), 'tools', 'ripgrep', osDir, process.arch, rgName)
    if (existsSync(local)) return local
  }
  return 'rg'
}

/**
 * Claw 渠道网关产物路径。
 *
 * 打包版从 extraResources 取；开发版必须**探测**：`app.getAppPath()` 在不同启动
 * 方式下分别是仓库根（`electron .`）或 dist-electron（`electron dist-electron/main.js`），
 * 单一拼接会拼出 `dist-electron/out/...` 这种不存在的路径，表现成「网关文件缺失」
 * 而渠道永远连不上。与 resolveRgBinary 一样用 existsSync 逐个候选挑第一个存在的。
 */
function resolveClawGatewayPath(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'claw-gateway', 'claw-gateway.mjs')
  }
  const candidates = [
    join(__dirname, '..', 'out', 'claw-gateway', 'claw-gateway.mjs'), // __dirname = <仓库>/dist-electron
    join(app.getAppPath(), 'out', 'claw-gateway', 'claw-gateway.mjs'), // appPath = 仓库根
    join(__dirname, 'out', 'claw-gateway', 'claw-gateway.mjs'),
  ]
  const found = candidates.find((p) => existsSync(p))
  if (!found) {
    console.error('[claw] 网关产物未找到，请先运行 npm run build:claw-gateway。候选路径：', candidates.join(' | '))
    return candidates[0]
  }
  return found
}

/** ripgrep 搜索。返回 null 表示 rg 不可用（调用方回退索引 / Node 遍历）。
 *
 *  - 默认尊重 .gitignore（不再无条件 --no-ignore）：构建产物 / 依赖目录本来
 *    就不该扫。需要搜被忽略的文件时由调用方显式传 includeIgnored。
 *  - files 模式用 -c，每文件只回 path:count；content 模式才开 --json 回行内容。
 *  - --no-config 避免用户 RIPGREP_CONFIG_PATH 里的个人配置改变搜索语义。
 */
function rgSearchInFiles(
  dirPath: string,
  query: string,
  options?: SearchInFilesOptions,
): Promise<SearchInFilesResult | null> {
  return new Promise((resolve) => {
    const rgBin = resolveRgBinary()
    if (!rgBin) return resolve(null)
    if (!query) return resolve([])
    const mode = options?.mode === 'files' ? 'files' : 'content'
    const maxResults = resolveSearchLimit(options?.maxResults)
    const args = ['--no-config', '--color', 'never', '--max-filesize', SEARCH_MAX_FILESIZE]
    if (mode === 'content') {
      // --max-count 是「每个文件」的上限，避免单个大文件吃满全部结果
      args.push('--json', '--line-number', '--max-count', '50')
    } else {
      // -c 输出 path:count；--with-filename 保证只传单个文件时也带路径
      args.push('-c', '--with-filename')
    }
    if (!options?.caseSensitive) args.push('-i')
    // 非 regex / 非整词 → 固定字符串，query 里的特殊字符不解释
    if (!options?.regex && !options?.wholeWord) args.push('-F')
    if (options?.includeIgnored) args.push('--no-ignore')
    for (const d of DEFAULT_EXCLUDE_FOLDERS) args.push('-g', `!${d}`)
    if (options?.excludeFolders) {
      for (const d of options.excludeFolders.split(',').map((s) => s.trim()).filter(Boolean)) args.push('-g', `!${d}`)
    }
    if (options?.filePattern) {
      for (const p of options.filePattern.split(',').map((s) => s.trim()).filter(Boolean)) args.push('-g', p)
    }
    const finalQuery = options?.wholeWord
      ? `\\b${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`
      : query
    args.push('--', finalQuery, dirPath)

    const results: SearchInFilesResult = []
    let done = false
    let buf = ''
    const finish = (value: SearchInFilesResult | null) => {
      if (done) return
      done = true
      resolve(value)
    }
    const pushContentMatch = (obj: any) => {
      if (obj.type !== 'match') return
      const data = obj.data
      const full = String(data.lines?.text ?? '')
      const filePath = String(data.path?.text ?? '')
      const sm = data.submatches?.[0]
      if (!sm) return
      const matchText = String(sm.match?.text ?? '')
      const start = full.indexOf(matchText)
      const at = start === -1 ? 0 : start
      const leading = full.length - full.trimStart().length
      results.push({
        filePath,
        fileName: filePath.split(/[\\/]/).pop() || '',
        lineNumber: data.line_number ?? 0,
        lineContent: clipMatchLine(full.trim(), Math.max(0, at - leading)),
        matchStart: at,
        matchEnd: start === -1 ? matchText.length : start + matchText.length,
      })
    }
    const pushFileCount = (line: string) => {
      const sep = line.lastIndexOf(':')
      if (sep <= 0) return
      const count = Number.parseInt(line.slice(sep + 1), 10)
      if (!Number.isFinite(count) || count <= 0) return
      const filePath = line.slice(0, sep)
      results.push({
        filePath,
        fileName: filePath.split(/[\\/]/).pop() || '',
        lineNumber: 0,
        lineContent: '',
        matchStart: 0,
        matchEnd: 0,
        matchCount: count,
      })
    }
    const pushLine = (line: string) => {
      if (!line.trim()) return
      if (mode === 'files') return pushFileCount(line)
      try {
        pushContentMatch(JSON.parse(line))
      } catch { /* 非 JSON 行忽略 */ }
    }

    const child = spawn(rgBin, args, { windowsHide: true, env: scrubbedSpawnEnv() })
    child.stdout.on('data', (d: Buffer) => {
      if (done) return
      buf += d.toString()
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        pushLine(line)
        if (results.length >= maxResults) {
          child.kill()
          return finish(results)
        }
      }
    })
    let stderr = ''
    child.on('error', () => finish(null))
    child.on('close', (code) => {
      // exit 1 = 正常但无匹配；2 = 参数 / 正则错误（也包括 PATH 上的旧版 rg
      // 不认识新参数）。后者返回 null，让调用方回退索引 / Node 遍历，而不是
      // 把「工具跑不起来」静默表现成「没有匹配」。
      if (code === 2 && results.length === 0) {
        console.warn('[search] ripgrep 失败，回退索引/遍历:', stderr.trim().slice(0, 300))
        return finish(null)
      }
      finish(results)
    })
    child.stderr.on('data', (d: Buffer) => { if (stderr.length < 2000) stderr += d.toString() })
  })
}

/** ripgrep 文件名搜索（@ 引用）。返回 null 表示 rg 不可用。 */
function rgSearchFiles(dirPath: string, query: string, maxResults = 50): Promise<string[] | null> {
  return new Promise((resolve) => {
    const rgBin = resolveRgBinary()
    if (!rgBin) return resolve(null)
    if (!query) return resolve([])
    // 尊重 .gitignore（与内容搜索一致）：@ 引用找的是工作区里的源文件，
    // 构建产物 / 依赖目录里的同名文件只会制造噪声。
    const args = ['--no-config', '--files']
    for (const d of DEFAULT_EXCLUDE_FOLDERS) args.push('-g', `!${d}`)
    // glob 元字符（* ? [] 等）→ 真 glob：rg 的 --iglob 按相对路径匹配且 `*`
    // 不跨 `/`，故加 `**/` 前缀以匹配任意层级（与索引层 basename 匹配对齐）。
    // 否则转义后按字面子串包裹 `*`（保持 @ 引用按片段命中的行为）。
    const hasGlob = /[*?[\]{}()!]/.test(query)
    if (hasGlob) {
      args.push('--iglob', `**/${query}`, '--', dirPath)
    } else {
      const escaped = query.replace(/[\\*?[\]{}()!]/g, '\\$&')
      args.push('--iglob', `*${escaped}*`, '--', dirPath)
    }
    const results: string[] = []
    let done = false
    let buf = ''
    const child = spawn(rgBin, args, { windowsHide: true, env: scrubbedSpawnEnv() })
    child.stdout.on('data', (d: Buffer) => {
      if (done) return
      buf += d.toString()
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        const p = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (p) {
          results.push(p)
          if (results.length >= maxResults) {
            done = true
            child.kill()
            return resolve(results)
          }
        }
      }
    })
    let stderr = ''
    child.on('error', () => { if (!done) { done = true; resolve(null) } })
    child.on('close', (code) => {
      if (done) return
      done = true
      // 同内容搜索：rg 参数错误 / 旧版 rg → 回退 Node 遍历，而不是空结果短路。
      if (code === 2 && results.length === 0) {
        console.warn('[search] ripgrep 文件名搜索失败，回退遍历:', stderr.trim().slice(0, 300))
        return resolve(null)
      }
      resolve(results)
    })
    child.stderr.on('data', (d: Buffer) => { if (stderr.length < 2000) stderr += d.toString() })
  })
}

/** Node 遍历兜底 — 原 search:inFiles 实现（rg 不存在 / 失败时保持可用）。 */
async function nodeWalkSearchInFiles(
  dirPath: string,
  query: string,
  options?: SearchInFilesOptions,
): Promise<SearchInFilesResult> {
  const results: SearchInFilesResult = []
  const maxResults = resolveSearchLimit(options?.maxResults)

  const userExcludes = options?.excludeFolders
    ? options.excludeFolders.split(',').map((s) => s.trim()).filter(Boolean)
    : []
  const excludeSet = new Set([...DEFAULT_EXCLUDE_FOLDERS, ...userExcludes])

  const filePatterns = options?.filePattern
    ? options.filePattern.split(',').map((s) => s.trim()).filter(Boolean)
    : null
  const fileMatcher = filePatterns ? picomatch(filePatterns) : null

  const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  const searchInFile = async (filePath: string) => {
    try {
      const { content } = await fileSystem.readFile(filePath)
      const lines = content.split('\n')
      const fileName = filePath.split(/[\\/]/).pop() || ''

      for (let i = 0; i < lines.length && results.length < maxResults; i++) {
        const line = lines[i]
        let match: RegExpExecArray | null = null

        if (options?.regex) {
          try {
            const flags = options?.caseSensitive ? 'g' : 'gi'
            const re = new RegExp(query, flags)
            match = re.exec(line)
          } catch { /* invalid regex */ }
        } else {
          const escaped = escapeRegExp(query)
          const pattern = options?.wholeWord ? `\\b${escaped}\\b` : escaped
          const flags = options?.caseSensitive ? 'g' : 'gi'
          const re = new RegExp(pattern, flags)
          match = re.exec(line)
        }

        if (match) {
          results.push({
            filePath,
            fileName,
            lineNumber: i + 1,
            lineContent: line.trim(),
            matchStart: match.index,
            matchEnd: match.index + match[0].length,
          })
        }
      }
    } catch { /* skip unreadable files */ }
  }

  const walkDir = async (dir: string) => {
    if (results.length >= maxResults) return
    try {
      const entries = await fileSystem.listDir(dir)
      for (const entry of entries) {
        if (results.length >= maxResults) return
        if (entry.isHidden) continue
        if (entry.isDirectory) {
          // Skip excluded folder names
          const dirName = entry.name || entry.path.split(/[\\/]/).pop() || ''
          if (excludeSet.has(dirName)) continue
          await walkDir(entry.path)
        } else {
          // Apply file pattern filter
          if (fileMatcher && !fileMatcher(entry.name || '')) continue
          // Skip huge files — reading + splitting them to search would freeze
          // the main process
          if ((entry.size ?? 0) > SEARCH_MAX_FILE_BYTES) continue
          await searchInFile(entry.path)
        }
      }
    } catch { /* skip inaccessible dirs */ }
  }

  // dirPath 可能是单个文件（search_in_files 的 path 也接受文件）：直接搜该
  // 文件，而不是当目录递归——listDir 对文件会失败并静默返回空，导致本应命中
  // 的搜索变成 "No matches found"。
  try {
    const stat = await fileSystem.stat(dirPath)
    if (stat.isFile) {
      const fileName = dirPath.split(/[\\/]/).pop() || ''
      if (stat.size <= SEARCH_MAX_FILE_BYTES && (!fileMatcher || fileMatcher(fileName))) {
        await searchInFile(dirPath)
      }
      return results
    }
  } catch { /* stat 失败（路径不存在等）按目录处理，保持原有行为 */ }

  await walkDir(dirPath)
  return results
}

/** Node 遍历兜底 — 原 search:files 实现（rg 不存在 / 失败时保持可用）。 */
async function nodeWalkSearchFiles(dirPath: string, query: string): Promise<string[]> {
  const results: string[] = []
  const maxResults = 50
  const lowerQuery = (query || '').toLowerCase()

  if (!lowerQuery) return results

  // glob 元字符 → 按文件名（basename）glob 匹配；否则字面子串（与索引层对齐）
  const hasGlob = /[*?[\]{}()!]/.test(query)
  const matcher = hasGlob ? picomatch(query, { dot: true }) : null
  const nameHit = (name: string) =>
    hasGlob ? matcher!(name) : name.toLowerCase().includes(lowerQuery)

  const walkDir = async (dir: string) => {
    if (results.length >= maxResults) return
    try {
      const entries = await fileSystem.listDir(dir)
      for (const entry of entries) {
        if (results.length >= maxResults) return
        if (entry.isHidden) continue
        if (entry.isDirectory) {
          const dirName = entry.name || entry.path.split(/[\\/]/).pop() || ''
          if (DEFAULT_EXCLUDE_FOLDERS.includes(dirName)) continue
          await walkDir(entry.path)
        } else {
          if (nameHit(entry.name || '')) {
            results.push(entry.path)
          }
        }
      }
    } catch { /* skip inaccessible dirs */ }
  }

  // 同上：dirPath 可能是单个文件，直接按文件名匹配
  try {
    const stat = await fileSystem.stat(dirPath)
    if (stat.isFile) {
      const fileName = dirPath.split(/[\\/]/).pop() || ''
      if (nameHit(fileName)) results.push(dirPath)
      return results
    }
  } catch { /* 按目录处理 */ }

  await walkDir(dirPath)
  return results
}

// Register IPC handlers
function registerIpcHandlers(): void {
  // File System handlers
  ipcMain.handle('fs:readFile', async (_event, path: string) => {
    assertPathReadable(path)
    return fileSystem.readFile(path)
  })

  ipcMain.handle('fs:writeFile', async (_event, path: string, content: string, encoding: string, hasBom?: boolean) => {
    assertPathWritable(path)
    await fileSystem.writeFile(path, content, encoding, hasBom)
    // A successful write moves the file past its reverted state — any stale
    // 「已回退 → 恢复」forward snapshot for this path is now outdated and must
    // not be able to restore old AI content over the new one.
    store.deleteRevertedFileByPath(path)
  })

  ipcMain.handle('fs:openStream', async (_event, path: string) => {
    assertPathReadable(path)
    return fileSystem.openStream(path)
  })

  ipcMain.handle('fs:readChunk', async (_event, id: number) => {
    return fileSystem.readNext(id)
  })

  ipcMain.handle('fs:readChunkBatch', async (_event, id: number, maxBytes?: number) => {
    return fileSystem.readBatch(id, maxBytes)
  })

  ipcMain.handle('fs:closeStream', async (_event, id: number) => {
    return fileSystem.closeStream(id)
  })

  ipcMain.handle('fs:openWriteStream', async (_event, path: string, encoding: string, hasBom?: boolean) => {
    assertPathWritable(path)
    return fileSystem.openWriteStream(path, encoding, hasBom)
  })

  ipcMain.handle('fs:writeChunk', async (_event, id: number, chunk: string) => {
    return fileSystem.writeChunk(id, chunk)
  })

  ipcMain.handle('fs:closeWriteStream', async (_event, id: number) => {
    const finalPath = await fileSystem.closeWriteStream(id)
    // Streamed saves (user Ctrl+S) also supersede any pending restore of the
    // written path — same reasoning as fs:writeFile.
    if (finalPath) store.deleteRevertedFileByPath(finalPath)
    return finalPath
  })

  ipcMain.handle('fs:abortWriteStream', async (_event, id: number) => {
    return fileSystem.abortWriteStream(id)
  })

  // File preview buffers — the renderer pushes live (unsaved) HTML content here
  // so the ourcode-file:// protocol serves it to the preview iframe without
  // writing to disk. Unauthorized paths are silently ignored (the protocol
  // handler refuses to serve them anyway) rather than throwing to the renderer.
  ipcMain.handle(IPC_CHANNELS.PREVIEW_SET, (_event, path: string, content: string) => {
    if (!isPathReadable(path)) return
    previewBuffers.set(path, content)
  })

  ipcMain.handle(IPC_CHANNELS.PREVIEW_CLEAR, (_event, path: string) => {
    if (!isPathReadable(path)) return
    previewBuffers.delete(path)
  })

  ipcMain.handle('fs:listDir', async (_event, path: string) => {
    assertPathReadable(path)
    return fileSystem.listDir(path)
  })

  ipcMain.handle('fs:createFile', async (_event, path: string) => {
    assertPathWritable(path)
    return fileSystem.createFile(path)
  })

  ipcMain.handle('fs:createDir', async (_event, path: string) => {
    assertPathWritable(path)
    return fileSystem.createDir(path)
  })

  ipcMain.handle('fs:rename', async (_event, oldPath: string, newPath: string) => {
    assertPathWritable(oldPath)
    assertPathWritable(newPath)
    return fileSystem.rename(oldPath, newPath)
  })

  ipcMain.handle('fs:delete', async (_event, path: string) => {
    assertPathWritable(path)
    await fileSystem.delete(path)
    // Deleting the file supersedes any pending restore of it (same reasoning
    // as fs:writeFile above).
    store.deleteRevertedFileByPath(path)
  })

  ipcMain.handle('fs:stat', async (_event, path: string) => {
    assertPathReadable(path)
    try {
      return await fileSystem.stat(path)
    } catch (error) {
      // A missing file is a normal probe result (e.g. <userData>/skills.json
      // before any global skill config exists, or rules.json probes) — resolve
      // with null instead of rejecting, which would log an error per probe.
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    }
  })

  // ── Workspace watching: one chokidar watcher per root, reference counted ──
  // `fs:watch` / `fs:unwatch` come from the renderer's file-tree component, and
  // that component comes and goes (sidebar tab switches, project list ↔ tree,
  // collapsing the sidebar, a second window). Registering on every mount meant
  // a full recursive scan of the workspace on each of those interactions. The
  // registry below turns the pair into a count per root: the chokidar scan (and
  // the search-index warm-up) happen on the first reference, teardown only on
  // the last. The per-root event batch (coalescing bursts into one
  // fs:fileChanged flush) lives with the watcher, so it is created/cleared
  // exactly once per root as well. MCP servers are NOT tied to the count — they
  // follow the active workspace and are re-pointed by the handler below.
  const watchBatches = new Map<string, { pending: Set<string>; timer: NodeJS.Timeout | null }>()

  const startWatchingRoot = async (root: string): Promise<void> => {
    let batch = watchBatches.get(root)
    if (!batch) {
      const pending: Set<string> = new Set()
      batch = { pending, timer: null }
      watchBatches.set(root, batch)
    }
    const current = batch
    // One IPC message per changed path is fine for a normal edit, but a build /
    // unzip / checkout can create thousands of files per tick. Sending each path
    // synchronously saturates the renderer's event loop (and the file-index
    // callbacks behind it) until the window stops painting. Above the cap, send
    // one "the tree changed" signal instead — the renderer refreshes the root.
    const MAX_FILE_EVENTS_PER_FLUSH = 200
    const flush = (): void => {
      current.timer = null
      const changed = Array.from(current.pending)
      current.pending.clear()
      if (changed.length > MAX_FILE_EVENTS_PER_FLUSH) {
        broadcast('fs:fileChanged', root)
        // Root is a directory, so the index debounces this into one rebuild.
        fileIndex.onFileChanged(root)
        return
      }
      for (const changedPath of changed) {
        broadcast('fs:fileChanged', changedPath)
        // Keep the in-memory codebase index fresh (single-file edits update in
        // place; event bursts debounce into a full rebuild)
        fileIndex.onFileChanged(changedPath)
      }
    }
    // A burst (build, install, git op) emits hundreds of change events; one IPC
    // per event floods the renderer and forces a full file-tree refresh each
    // time. Coalesce within a short window and flush once.
    fileSystem.watch(root, (changedPath) => {
      current.pending.add(changedPath)
      if (current.timer === null) current.timer = setTimeout(flush, 150)
    })
    // Mark the root as watched; the index itself builds lazily on the first
    // search (see FileIndexService.markWatched) — warming the whole tree here
    // used to saturate libuv's fs threadpool and freeze the main process.
    fileIndex.markWatched(root)
  }

  const stopWatchingRoot = (root: string): void => {
    const batch = watchBatches.get(root)
    if (batch?.timer) clearTimeout(batch.timer)
    watchBatches.delete(root)
    fileSystem.unwatch(root)
  }

  const watchRegistry = createWatchRegistry({
    // Renderer paths are absolute; resolve() collapses trailing separators /
    // `..` so two spellings of one workspace share a single watcher.
    keyOf: (root) => resolve(root),
    start: startWatchingRoot,
    stop: stopWatchingRoot,
  })

  ipcMain.handle('fs:watch', async (_event, path: string) => {
    // Watching is also what starts a workspace's MCP servers, so this is the
    // one call that turns an untrusted folder into code execution. Untrusted
    // roots register nothing at all and say so.
    if (!authorizeRendererPath(path)) return { ok: false, untrusted: true }
    try {
      await watchRegistry.acquire(path)
    } catch {
      /* watcher failed to start — the renderer still lists the tree */
    }
    // MCP servers follow the ACTIVE workspace, not the watcher: re-entering a
    // project whose watcher never stopped (registry hit, no re-scan) must still
    // re-point them, or the agent keeps the previous project's tools.
    await syncMcpToRoot(path)
    return { ok: true }
  })

  ipcMain.handle('fs:unwatch', async (_event, path: string) => {
    // Only the last reference actually stops watching (see watch-registry.ts).
    watchRegistry.release(path)
  })

  // Authorize a path (and everything under it) without starting a watcher or
  // loading MCP config, but ONLY when trust already exists (persisted grant or
  // an earlier fs:openProject). The renderer probes paths at startup (restoring
  // the last project) when the allowlist is still empty, and the skill scanners
  // probe home/config dirs — probing must never grant trust on its own;
  // fs:openProject is the only renderer channel that does. Registration is
  // refused unless trust exists; the renderer reports back and offers
  // trust:request.
  ipcMain.handle('fs:authorize', async (_event, path: string) => {
    return authorizeRendererPath(path)
  })

  // 越界访问审计回读（公司模式：外部写不在快照里，至少要留账）。
  ipcMain.handle('fs:outsideAccess', async (_event, opts?: { clear?: boolean }) => {
    const rows = outsideAccessLog.slice()
    if (opts?.clear) outsideAccessLog.length = 0
    return rows
  })

  // 远端动作审计回读（git push / publish / deploy 等：写远端，本地回退不到）。
  ipcMain.handle('shell:remoteActions', async (_event, opts?: { clear?: boolean }) => {
    return listRemoteActions({ clear: opts?.clear })
  })

  // 「打开即信任」——the renderer reports that the user opened/activated a
  // project in the workspace. The open action is the trust decision: the grant
  // is persisted and the root registered, no extra dialog. Only user-initiated
  // open flows may call this; probing callers use fs:authorize above.
  ipcMain.handle('fs:openProject', async (_event, path: string) => {
    return grantRendererProject(path)
  })

  // Ask the user to trust a workspace. The confirmation is a NATIVE dialog that
  // only the main process opens — a renderer that got past the fs allowlist
  // must not also be able to answer the trust prompt on the user's behalf.
  // `path` must be an existing directory (trust:requestFile routes directories
  // here too); files go through the read-only grant below.
  const promptDirTrust = async (event: IpcMainInvokeEvent, path: string): Promise<boolean> => {
    if (authorizeRendererPath(path)) return true
    // A prompt the user can't read isn't a consent. The renderer's i18n lives
    // behind the allowlist we are about to open, so the wording comes from the
    // OS locale here.
    const zh = app.getLocale().toLowerCase().startsWith('zh')
    const options: MessageBoxOptions = zh
      ? {
          type: 'warning',
          title: '信任该文件夹？',
          message: `是否允许 OurCode 使用「${basename(path)}」？`,
          detail:
            `${path}\n\n` +
            '信任后 IDE 才能读写该文件夹，并且会启动它自带的 MCP 服务——即 ' +
            'mcp_config.json / .mcp.json 里声明的进程。只信任来源可靠的文件夹。',
          buttons: ['信任并继续', '不信任'],
        }
      : {
          type: 'warning',
          title: 'Trust this folder?',
          message: `Allow OurCode to work in "${basename(path)}"?`,
          detail:
            `${path}\n\n` +
            'Only after you trust it can the IDE read and write the folder, and it will start ' +
            'the folder\u2019s own MCP servers \u2014 the processes declared in mcp_config.json / ' +
            '.mcp.json. Trust folders you know where they came from.',
          buttons: ['Trust', "Don't trust"],
        }
    Object.assign(options, { defaultId: 1, cancelId: 1, noLink: true })
    const win = windowFromEvent(event) ?? mainWindow
    const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
    if (response !== 0) return false
    trust?.grant(path)
    registerRoot(path)
    return true
  }

  ipcMain.handle('trust:request', async (event, path: string) => {
    if (!path || !isAbsolute(path)) return false
    let isDir = false
    try {
      isDir = statSync(path).isDirectory()
    } catch {
      return false
    }
    if (!isDir) return false
    return promptDirTrust(event, path)
  })

  // One-time READ permission for a file the user attached to a chat message
  // (drag-drop / pasted path) that lives outside the trusted workspace. Same
  // trust anchor as trust:request — a native dialog the user answers — but the
  // grant only lets fs:readFile / fs:stat / fs:listDir touch that file (or its
  // folder, or everything, depending on the choice below); every fs:* write
  // keeps requiring full workspace trust.
  //
  // `mode` is the session's project edit mode. It is advisory only: it picks
  // which dialog shape to show (per-file vs. with a session-wide option), and
  // a compromised renderer forging it still lands on a native dialog whose
  // buttons are the real consent. Only a native "全部允许" / 自主·完全
  // confirmation may arm the session-wide read policy.
  ipcMain.handle('trust:requestFile', async (event, path: string, mode?: string) => {
    if (!path || !isAbsolute(path)) return false
    // Already readable (in-workspace, granted earlier, or policy armed) — no prompt.
    if (isPathReadable(path)) return true
    const canonical = normalizePath(path)
    if (!canonical || readDenied.has(canonical)) return false
    let isDir = false
    try {
      isDir = statSync(path).isDirectory()
    } catch {
      return false
    }
    // A dropped directory goes through the full workspace-trust flow (it can
    // start MCP servers); only files get the lightweight read-only grant.
    if (isDir) {
      const granted = await promptDirTrust(event, path)
      if (!granted) readDenied.add(canonical)
      return granted
    }
    // 手动确认 keeps the minimal per-file dialog; the other edit modes offer
    // the session-wide read option up front (the plan phase / auto-editing /
    // autonomous & full-access runs read a lot and expect no per-file friction).
    const offerSessionWide = mode === 'auto_edit' || mode === 'plan' || mode === 'guarded' || mode === 'yolo'
    const zh = app.getLocale().toLowerCase().startsWith('zh')
    const options: MessageBoxOptions = zh
      ? {
          type: 'question',
          title: '允许读取该文件？',
          message: `是否允许聊天中的 AI 读取「${basename(path)}」？`,
          detail:
            `${path}\n\n` +
            '该文件位于工作区之外。允许后 AI 可以读取（只读，不会修改它），本次会话有效。' +
            '「允许该文件夹」则同目录下的文件都不再询问。只允许来源可靠的文件。',
          buttons: offerSessionWide
            ? ['全部允许（本次会话）', '允许该文件夹', '仅此文件', '拒绝']
            : ['允许读取', '允许该文件夹（本次会话）', '拒绝'],
        }
      : {
          type: 'question',
          title: 'Allow reading this file?',
          message: `Allow the chat AI to read "${basename(path)}"?`,
          detail:
            `${path}\n\n` +
            'This file is outside your workspace. After you allow it, the AI can read ' +
            '(read-only \u2014 the file is never modified) for this session. "Allow folder" ' +
            'stops asking for other files in the same folder. Only allow files you trust.',
          buttons: offerSessionWide
            ? ['Allow all (this session)', 'Allow folder', 'This file only', 'Deny']
            : ['Allow', 'Allow folder (this session)', 'Deny'],
        }
    // Deny is always the default: pressing Enter must never grant anything.
    Object.assign(options, { defaultId: options.buttons!.length - 1, cancelId: options.buttons!.length - 1, noLink: true })
    const win = windowFromEvent(event) ?? mainWindow
    const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
    if (offerSessionWide) {
      if (response === 0) {
        readPolicyArmed = true
        readOnlyAllowed.add(canonical)
        return true
      }
      if (response === 1) {
        readOnlyDirs.add(normalizePath(dirname(path)))
        return true
      }
      if (response === 2) {
        readOnlyAllowed.add(canonical)
        return true
      }
    } else {
      if (response === 0) {
        readOnlyAllowed.add(canonical)
        return true
      }
      if (response === 1) {
        readOnlyDirs.add(normalizePath(dirname(path)))
        return true
      }
    }
    readDenied.add(canonical)
    return false
  })

  // Session-wide read policy, armed only through this native confirmation —
  // called when the user switches a session to 完全访问. Renderer state alone
  // can never arm it: the answer comes from the dialog below.
  ipcMain.handle('trust:armReadPolicy', async (event) => {
    if (readPolicyArmed) return true
    const zh = app.getLocale().toLowerCase().startsWith('zh')
    const options: MessageBoxOptions = zh
      ? {
          type: 'warning',
          title: '自主/完全：允许读取工作区外的文件？',
          message: '自主或完全访问模式下，AI 将可读取工作区外的文件',
          detail:
            '允许后，本次会话中 AI 读取工作区外的文件时不再逐个询问（仅读取，' +
            '不会修改工作区外的文件；修改仍然只发生在工作区内）。只对可信项目启用。',
          buttons: ['启用', '取消'],
        }
      : {
          type: 'warning',
          title: 'Autonomous/Full access: allow reading files outside the workspace?',
          message: 'In autonomous or full-access mode the AI may read files outside your workspace',
          detail:
            'After you allow this, the AI no longer asks before reading files outside the ' +
            'workspace for this session (read-only \u2014 files outside the workspace are ' +
            'never modified; edits still happen inside the workspace only). Enable for ' +
            'trusted projects only.',
          buttons: ['Enable', 'Cancel'],
        }
    Object.assign(options, { defaultId: 1, cancelId: 1, noLink: true })
    const win = windowFromEvent(event) ?? mainWindow
    const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
    if (response !== 0) return false
    readPolicyArmed = true
    return true
  })

  // Switching the session OUT of 自主/完全 withdraws the session-wide read
  // policy so 手动确认 truly asks again. Disarming is always the safe
  // direction — no dialog, and a compromised renderer can only make itself
  // MORE restricted by calling it.
  ipcMain.handle('trust:disarmReadPolicy', async () => {
    readPolicyArmed = false
    return true
  })

  ipcMain.handle('trust:status', async (_event, path: string) => {
    return { trusted: !!path && !!trust?.isTrusted(path) }
  })

  // Withdraw trust: forget the durable grant, drop it from the session
  // allowlist, stop watching it, and take down the MCP servers it started.
  ipcMain.handle('trust:revoke', async (_event, path: string) => {
    if (!path || !isAbsolute(path)) return false
    trust?.revoke(path)
    const canonical = normalizePath(path)
    allowedRoots.delete(canonical)
    try {
      // Forget every reference, not just the current one — a revoked workspace
      // must not stay watched because a view still holds it, and the next
      // fs:watch after a fresh grant has to start a real watcher again.
      watchRegistry.forget(path)
    } catch {
      /* not watched — nothing to stop */
    }
    if (mcp && normalizePath(mcp.loadedRoot || '') === canonical) mcp.stopAll()
    return true
  })

  ipcMain.handle('fs:openInFinder', async (_event, path: string) => {
    assertPathReadable(path)
    shell.showItemInFolder(path)
  })

  ipcMain.handle('fs:copyPath', async (_event, path: string) => {
    clipboard.writeText(path)
  })

  ipcMain.handle('fs:copy', async (_event, src: string, dest: string) => {
    assertPathWritable(src)
    assertPathWritable(dest)
    return fileSystem.copy(src, dest)
  })

  ipcMain.handle('fs:move', async (_event, src: string, dest: string) => {
    assertPathWritable(src)
    assertPathWritable(dest)
    return fileSystem.move(src, dest)
  })

  // Hot-exit backups (unsaved dirty buffers mirrored off the real file)
  ipcMain.handle('backup:save', async (_event, filePath: string, content: string, encoding: string, hasBom?: boolean) => {
    return backup.save(filePath, content, encoding, Boolean(hasBom))
  })

  ipcMain.handle('backup:list', async () => {
    return backup.list()
  })

  ipcMain.handle('backup:read', async (_event, filePath: string) => {
    return backup.read(filePath)
  })

  ipcMain.handle('backup:delete', async (_event, filePath: string) => {
    return backup.delete(filePath)
  })

  ipcMain.handle('backup:clearAll', async () => {
    return backup.clearAll()
  })

  // LSP: start a language server for a document, push diagnostics back
  ipcMain.handle('lsp:start', async (_event, uri: string, command: string, args: string[], cwd: string, languageId: string, text: string) => {
    await lspStop(uri)
    if (cwd) assertPathWritable(cwd)
    const server = new LspServer()
    server.onDiagnostics = (params) => {
      broadcast('lsp:diagnostics', { uri: params.uri, diagnostics: params.diagnostics })
    }
    server.onStderr = (line) => {
      if (is.dev) console.debug(`[lsp:${languageId}]`, line.trimEnd())
    }
    try {
      await server.start({ command, args, cwd })
      server.didOpen(uri, languageId, text)
      lspServers.set(uri, server)
      return { ok: true as const }
    } catch (error) {
      await server.stop().catch(() => {})
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('lsp:didChange', async (_event, uri: string, version: number, text: string) => {
    lspServers.get(uri)?.didChange(uri, text, version)
  })

  ipcMain.handle('lsp:stop', async (_event, uri: string) => {
    await lspStop(uri)
  })

  // DAP: single debug session
  ipcMain.handle('debug:start', async (_event, command: string, args: string[], cwd: string, launchConfig: Record<string, unknown>, breakpoints: Array<{ path: string; line: number }>) => {
    await stopDebugSession()
    if (cwd) assertPathWritable(cwd)
    const client = new DebugAdapterClient()
    client.onStopped = (body) => emitDebugEvent('stopped', body)
    client.onOutput = (body) => emitDebugEvent('output', body)
    client.onTerminated = (body) => {
      emitDebugEvent('terminated', body)
      void stopDebugSession()
    }
    client.onStderr = (line) => {
      if (is.dev) console.debug('[dap]', line.trimEnd())
    }
    try {
      await client.start(command, args, cwd)
      debugClient = client
      // Group breakpoints by file
      const byFile = new Map<string, number[]>()
      for (const bp of breakpoints) {
        const list = byFile.get(bp.path) ?? []
        list.push(bp.line)
        byFile.set(bp.path, list)
      }
      for (const [path, lines] of byFile) {
        await client.setBreakpoints(path, lines)
      }
      await client.launch(launchConfig)
      await client.configurationDone()
      await client.continueReq()
      return { ok: true as const }
    } catch (error) {
      await client.stop().catch(() => {})
      debugClient = null
      return { ok: false as const, error: error instanceof Error ? error.message : String(error) }
    }
  })

  ipcMain.handle('debug:setBreakpoints', async (_event, path: string, lines: number[]) => {
    if (!debugClient) return
    await debugClient.setBreakpoints(path, lines)
  })

  ipcMain.handle('debug:continue', async () => {
    await debugClient?.continueReq()
  })

  ipcMain.handle('debug:pause', async () => {
    await debugClient?.pause()
  })

  ipcMain.handle('debug:stepOver', async () => {
    await debugClient?.stepOver()
  })

  ipcMain.handle('debug:stepInto', async () => {
    await debugClient?.stepInto()
  })

  ipcMain.handle('debug:stepOut', async () => {
    await debugClient?.stepOut()
  })

  ipcMain.handle('debug:stop', async () => {
    await stopDebugSession()
  })

  // Store handlers
  ipcMain.handle('store:getConfigGroups', async () => {
    return store.getConfigGroups()
  })

  ipcMain.handle('store:saveConfigGroup', async (_event, group) => {
    const saved = store.saveConfigGroup(group)
    refreshTlsSkippedHosts()
    return saved
  })

  ipcMain.handle('store:deleteConfigGroup', async (_event, id: string) => {
    store.deleteConfigGroup(id)
    refreshTlsSkippedHosts()
  })

  ipcMain.handle('crypto:encryptForExport', async (_event, text: string, password: string) => {
    return store.getCrypto().encryptForExport(text, password)
  })

  ipcMain.handle('crypto:decryptForImport', async (_event, encryptedData: string, password: string) => {
    return store.getCrypto().decryptForImport(encryptedData, password)
  })

  ipcMain.handle('store:getSessions', async (_event, mode?: 'main' | 'office' | 'claw', opts?: { withMessages?: boolean }) => {
    return store.getSessions(mode, opts)
  })

  // Message bodies are fetched per session on activation — the list query stays
  // metadata-only so startup does not parse every historical tool result.
  // The read + JSON parse run on the chat worker; a dead worker falls back to
  // the main-thread store so history still loads (just slower).
  ipcMain.handle('store:getSessionMessages', async (_event, sessionId: string) => {
    if (typeof sessionId !== 'string' || !sessionId) return []
    try {
      return await chatDb.getSessionMessages(sessionId)
    } catch (error) {
      console.error('chatDb.getSessionMessages failed, falling back:', error)
      return store.getSessionMessages(sessionId)
    }
  })

  ipcMain.handle('store:saveSession', async (_event, session) => {
    try {
      return await chatDb.saveSession(session)
    } catch (error) {
      console.error('chatDb.saveSession failed, falling back:', error)
      return store.saveSession(session)
    }
  })

  // Metadata-only write for sessions whose message body was never hydrated
  // (title/model/pin/archive changes must not be dropped just because the
  // renderer is holding a list-only copy).
  ipcMain.handle('store:saveSessionMeta', async (_event, session) => {
    try {
      return await chatDb.saveSessionMeta(session)
    } catch (error) {
      console.error('chatDb.saveSessionMeta failed, falling back:', error)
      return store.saveSessionMeta(session)
    }
  })

  ipcMain.handle('store:deleteSession', async (_event, id: string) => {
    try {
      return await chatDb.deleteSession(id)
    } catch (error) {
      console.error('chatDb.deleteSession failed, falling back:', error)
      return store.deleteSession(id)
    }
  })

  // Sub-agent run records (durable twin of the renderer's subagentProgress)
  ipcMain.handle('store:getSubagentRuns', async (_event, sessionIds: string[]) => {
    if (!Array.isArray(sessionIds)) return []
    return store.getSubagentRuns(sessionIds.filter((x) => typeof x === 'string' && !!x).slice(0, 2000))
  })

  ipcMain.handle('store:saveSubagentRun', async (_event, toolCallId: string, record: any) => {
    if (typeof toolCallId !== 'string' || !toolCallId || !record || typeof record !== 'object') return false
    return store.saveSubagentRun(toolCallId, record)
  })

  ipcMain.handle('store:getPreferences', async () => {
    return store.getPreferences()
  })

  ipcMain.handle('store:savePreferences', async (_event, prefs) => {
    return store.savePreferences(prefs)
  })

  ipcMain.handle('store:resetAll', async () => {
    // Let queued chat writes land before wiping the DB on the main connection,
    // otherwise an in-flight save could re-insert into a reset database.
    await chatDb.whenIdle().catch(() => {})
    store.resetAll()
  })

  // LLM response cache
  ipcMain.handle(IPC_CHANNELS.LLM_CACHE_GET, async (_event, key: string) => {
    return store.getResponseCache(key)
  })

  ipcMain.handle(IPC_CHANNELS.LLM_CACHE_PUT, async (_event, entry: { key: string; provider: string; model: string; response: string; tokensIn: number; tokensOut: number }) => {
    store.putResponseCache(entry.key, entry.provider, entry.model, entry.response, entry.tokensIn, entry.tokensOut)
  })

  ipcMain.handle(IPC_CHANNELS.LLM_CACHE_CLEAR, async () => {
    store.clearResponseCache()
  })

  // Dialog handlers — a path the user picked here is trusted by definition, and
  // remembering it is what lets the next run restore the same workspace without
  // asking again.
  ipcMain.handle('dialog:openFolder', async (event) => {
    const result = await dialog.showOpenDialog(windowFromEvent(event) ?? mainWindow!, {
      properties: ['openDirectory'],
    })
    const selected = result.canceled ? null : result.filePaths[0]
    if (selected) {
      trust?.grant(selected)
      registerRoot(selected)
    }
    return selected
  })

  ipcMain.handle('dialog:openFile', async (event) => {
    const result = await dialog.showOpenDialog(windowFromEvent(event) ?? mainWindow!, {
      properties: ['openFile'],
    })
    const selected = result.canceled ? null : result.filePaths[0]
    if (selected) {
      const parent = dirname(selected)
      trust?.grant(parent)
      registerRoot(parent)
    }
    return selected
  })

  ipcMain.handle('dialog:saveFile', async (event, defaultPath?: string) => {
    const result = await dialog.showSaveDialog(windowFromEvent(event) ?? mainWindow!, {
      defaultPath,
    })
    const selected = result.canceled ? null : result.filePath
    if (selected) {
      const parent = dirname(selected)
      trust?.grant(parent)
      registerRoot(parent)
    }
    return selected
  })

  // Window handlers (target the window that sent the request)
  ipcMain.handle('window:minimize', (event) => {
    windowFromEvent(event)?.minimize()
  })

  ipcMain.handle('window:maximize', (event) => {
    const win = windowFromEvent(event)
    if (win?.isMaximized()) {
      win.unmaximize()
    } else {
      win?.maximize()
    }
  })

  ipcMain.handle('window:close', (event) => {
    windowFromEvent(event)?.close()
  })

  ipcMain.handle('window:isMaximized', (event) => {
    return windowFromEvent(event)?.isMaximized() ?? false
  })

  ipcMain.handle('window:openDevTools', (event) => {
    windowFromEvent(event)?.webContents.openDevTools()
  })

  // OS-level notification (session events fired while the window is not
  // focused — the renderer shows its own in-app toast when focused). Clicking
  // the notification focuses/restores the main window.
  ipcMain.handle('notification:show', (_event, { title, body }: { title: string; body: string }) => {
    if (!Notification.isSupported()) return
    const notification = new Notification({ title: title || 'OurCode AI', body: body || '', silent: true })
    notification.on('click', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore()
        mainWindow.show()
        mainWindow.focus()
      }
    })
    notification.show()
  })

  ipcMain.handle('window:openNewWindow', () => {
    createNewWindow()
  })

  // 「一人公司」：独立窗口（office 模式），见 createOfficeWindow。
  ipcMain.handle('window:openOfficeWindow', () => {
    createOfficeWindow()
  })

  // Terminal handlers (each terminal belongs to the window that created it)
  ipcMain.handle('term:create', (event, id: string, cwd?: string) => {
    if (cwd) assertPathWritable(cwd)
    const wc = event.sender
    const shellName = process.platform === 'win32' ? 'powershell.exe' : 'bash'
    const term = pty.spawn(shellName, [], {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: cwd || process.cwd(),
      env: { ...process.env } as Record<string, string>,
    })

    const session: TerminalSession = {
      pty: term,
      webContents: wc,
      owner: 'view',
      chunks: [],
      chars: 0,
      exitCode: null,
      command: '',
      startedAt: Date.now(),
    }

    term.onData((data) => {
      captureOutput(session, data)
      if (!wc.isDestroyed()) wc.send(`term:data:${id}`, data)
    })

    term.onExit(({ exitCode }) => {
      session.exitCode = exitCode
      if (!wc.isDestroyed()) wc.send(`term:exit:${id}`, exitCode)
      terminals.delete(id)
    })

    terminals.set(id, session)
  })

  ipcMain.handle('term:write', (_event, id: string, data: string) => {
    terminals.get(id)?.pty.write(data)
  })

  ipcMain.handle('term:resize', (_event, id: string, cols: number, rows: number) => {
    terminals.get(id)?.pty.resize(cols, rows)
  })

  ipcMain.handle('term:dispose', (_event, id: string) => {
    const t = terminals.get(id)
    // An agent run is not the view's to kill: the terminal tab that shows it is
    // just a window onto a process the assistant started (and may still read).
    if (!t || t.owner === 'agent') return
    t.pty.kill()
    terminals.delete(id)
  })

  // ── Agent-run terminal sessions ──────────────────────────────────────────
  // Long-running commands (dev servers, watchers, `npm install` with a prompt)
  // can't go through shell:exec — that waits for exit and kills at its timeout.
  // These run in the same pty layer as the integrated terminal, and their output
  // is captured in the main process so the assistant can poll it whether or not
  // a terminal tab is showing the session.
  ipcMain.handle('term:runAgent', (event, id: string, command: string, cwd?: string) => {
    if (!id || typeof command !== 'string' || !command.trim()) throw new Error('终端运行参数不完整')
    if (terminals.has(id)) throw new Error(`终端会话 ${id} 已存在`)
    if (cwd) assertPathWritable(cwd)
    pruneAgentRuns()
    let live = 0
    for (const session of terminals.values()) {
      if (session.owner === 'agent' && session.exitCode === null) live++
    }
    if (live >= MAX_LIVE_AGENT_RUNS) {
      throw new Error(`已有 ${live} 个后台命令在运行，先用 stop_terminal 停掉不再需要的`)
    }
    const wc = event.sender
    const isWindows = process.platform === 'win32'
    // Hand the command to the shell as an argument instead of typing it into an
    // interactive session: the pty's own exit is then the command's exit, so
    // `running` / `exitCode` mean what the assistant needs them to (an
    // interactive shell would sit at a prompt forever after finishing).
    // A login shell (-lc) so the user's rc files put the same tools on PATH as
    // in their own terminal.
    const shellArgs = isWindows ? ['-NoLogo', '-Command', command] : ['-lc', command]
    const term = pty.spawn(isWindows ? 'powershell.exe' : 'bash', shellArgs, {
      name: 'xterm-256color',
      cols: 120,
      rows: 30,
      cwd: cwd || process.cwd(),
      // This is the assistant's command, not the user's shell — keep the
      // credential scrub shell:exec applies, or anything the model runs could
      // read the API keys sitting in the app's environment.
      env: scrubbedSpawnEnv() as Record<string, string>,
    })
    const session: TerminalSession = {
      pty: term,
      webContents: wc,
      owner: 'agent',
      chunks: [],
      chars: 0,
      exitCode: null,
      command,
      startedAt: Date.now(),
    }
    term.onData((data) => {
      captureOutput(session, data)
      if (!wc.isDestroyed()) wc.send(`term:data:${id}`, data)
    })
    term.onExit(({ exitCode }) => {
      session.exitCode = exitCode
      if (!wc.isDestroyed()) wc.send(`term:exit:${id}`, exitCode)
    })
    terminals.set(id, session)
  })

  /** null when the session is unknown (retired, or never existed) or it is a
   *  tab the user typed into — that scrollback is theirs, not the model's. */
  ipcMain.handle('term:output', (_event, id: string, tailChars?: number) => {
    const session = terminals.get(id)
    if (!session || session.owner !== 'agent') return null
    const full = session.chunks.join('')
    const output = tailChars && tailChars > 0 ? full.slice(-tailChars) : full
    return {
      output,
      truncated: output !== full,
      running: session.exitCode === null,
      exitCode: session.exitCode,
      command: session.command,
    }
  })

  ipcMain.handle('term:kill', (_event, id: string) => {
    const session = terminals.get(id)
    if (!session || session.owner !== 'agent') return false
    killProcessTree(session)
    return true
  })

  /** Agent runs in start order — the renderer treats this as the truth, so the
   *  list survives a window reload (the processes live here, not there). */
  ipcMain.handle('term:list', () => {
    const listed: AgentTerminalRun[] = []
    for (const [id, session] of terminals) {
      if (session.owner !== 'agent') continue
      listed.push({
        id,
        command: session.command,
        running: session.exitCode === null,
        exitCode: session.exitCode,
        startedAt: session.startedAt,
      })
    }
    return listed
  })

  /** Point an agent run's stream at the requesting window's view. Only agent
   *  sessions are attachable — a tab the user typed into is theirs, not shareable. */
  ipcMain.handle('term:attach', (event, id: string) => {
    const session = terminals.get(id)
    if (!session || session.owner !== 'agent') return null
    session.webContents = event.sender
    return { command: session.command, running: session.exitCode === null, output: session.chunks.join('') }
  })

  // Search in files handler — ripgrep 优先：原生多线程扫描且不占主进程事件循环。
  // rg 不可用时才退回内存索引 / Node 遍历。输出有两种形态：
  //  - files：每文件一条（路径 + 命中数），agent 搜索的默认形态，结果小一个数量级
  //  - content：匹配行（搜索面板 / 需要行号与 replace 时）
  ipcMain.handle('search:inFiles', async (_event, dirPath: string, query: string, options?: SearchInFilesOptions) => {
    assertPathReadable(dirPath)
    const mode: 'files' | 'content' = options?.mode === 'files' ? 'files' : 'content'
    const normalized: SearchInFilesOptions = { ...options, mode, maxResults: resolveSearchLimit(options?.maxResults) }
    if (!query) return []
    // 1) ripgrep：默认尊重 .gitignore，跳过构建产物 / 依赖目录
    const fromRg = await rgSearchInFiles(dirPath, query, normalized)
    if (fromRg) return mode === 'files' ? toFileMatches(fromRg) : fromRg
    // 2) 内存索引：只在 rg 不可用时兜底 —— 它在主进程逐行扫，大工程反而更慢，
    //    还会和 IPC / 窗口消息抢事件循环。
    try {
      const fromIndex = await fileIndex.searchContent(dirPath, query, normalized)
      if (fromIndex) return mode === 'files' ? toFileMatches(fromIndex) : fromIndex
    } catch { /* 索引异常走 Node 遍历 */ }
    // 3) 纯 Node 遍历兜底（rg 不存在或失败时保持可用）
    const walked = await nodeWalkSearchInFiles(dirPath, query, normalized)
    return mode === 'files' ? toFileMatches(walked) : walked
  })

  // Search files by name (used by @-references in the chat input)
  ipcMain.handle('search:files', async (_event, dirPath: string, query: string) => {
    assertPathReadable(dirPath)
    try {
      const fromIndex = await fileIndex.searchFiles(dirPath, query, 50)
      // 空数组不能短路：索引返回空可能只是它答不上（如部分 glob 语义），仍要
      // 回退 rg/遍历以得到一致结果，否则 `*.ts` 这类查询会被静默吞掉。
      if (fromIndex && fromIndex.length > 0) return fromIndex
    } catch { /* 索引异常走 rg/遍历 */ }
    const fromRg = await rgSearchFiles(dirPath, query, 50)
    if (fromRg) return fromRg
    return nodeWalkSearchFiles(dirPath, query)
  })

  // Environment variable resolver
  ipcMain.handle('app:resolveEnvVar', (_event, name: string) => {
    if (!isSafeEnvVarName(name)) return ''
    return process.env[name] || ''
  })

  // Local whisper servers (whisper.cpp / faster-whisper / asr-webservice) run on
  // the user's machine with arbitrary CORS behaviour, so the renderer cannot
  // probe them. A 2xx/4xx answer means something is listening; only network
  // errors and 5xx count as "not there".
  ipcMain.handle('speech:probe', async (_event, urls: unknown) => {
    const list = Array.isArray(urls) ? urls.filter((u): u is string => typeof u === 'string') : []
    const hits: string[] = []
    await Promise.all(
      list.map(async (url) => {
        let parsed: URL
        try {
          parsed = new URL(url)
        } catch {
          return
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return
        try {
          const res = await net.fetch(parsed.toString(), {
            method: 'GET',
            signal: AbortSignal.timeout(1500),
          })
          if (res.status < 500) hits.push(url)
        } catch { /* 端口没人监听 —— 正常情况 */ }
      }),
    )
    // 端口顺序即优先级（8080 是 whisper.cpp 的默认端口）
    return hits.sort((a, b) => list.indexOf(a) - list.indexOf(b))
  })

  // ───────────────────── Speech-to-text (mic → text) ─────────────────────
  // Whisper endpoints cap uploads around 25MB; anything larger is a runaway
  // recording, not a sentence the user meant to dictate.
  const MAX_STT_BYTES = 25 * 1024 * 1024

  /** multipart 上传 + 统一解析 {text} / {result} / 纯文本三种返回。 */
  const postSpeechForm = async (
    url: string,
    headers: Record<string, string>,
    form: FormData,
    timeoutMs: number,
  ): Promise<{ ok: boolean; text?: string; error?: string }> => {
    try {
      const res = await net.fetch(url, {
        method: 'POST',
        headers,
        body: form,
        signal: AbortSignal.timeout(timeoutMs),
      })
      const raw = await res.text()
      if (!res.ok) {
        return { ok: false, error: `转写失败 HTTP ${res.status}: ${raw.slice(0, 300)}` }
      }
      let transcript = raw
      try {
        const json = JSON.parse(raw) as { text?: unknown; result?: unknown }
        transcript = String(json.text ?? json.result ?? '')
      } catch { /* 纯文本端点 */ }
      return { ok: true, text: transcript }
    } catch (error: unknown) {
      const err = error as { name?: string; message?: string }
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        return { ok: false, error: `转写请求超时（${Math.round(timeoutMs / 1000)}s）` }
      }
      return { ok: false, error: err?.message || '转写请求失败' }
    }
  }

  // Renderer 先用它决定端点链（内置引擎存在就直接用，不必问客户任何事）。
  // 只读文件系统，不拉起进程 —— 点击前调用不会产生开销。
  ipcMain.handle('speech:engine', () => whisperStatus())

  // The renderer records with MediaRecorder and posts the base64 audio here;
  // this process forwards it either to the bundled whisper.cpp server or to an
  // OpenAI-compatible /audio/transcriptions endpoint. It cannot be a
  // renderer-side fetch for two reasons: CORS (local whisper servers rarely send
  // permissive headers) and the API key, which must never reach the sandboxed page.
  ipcMain.handle(
    'speech:transcribe',
    async (
      _event,
      payload: {
        engine?: 'builtin' | 'endpoint'
        endpoint?: string
        apiKey?: string
        model?: string
        language?: string
        audioBase64?: string
        mime?: string
      },
    ) => {
      const bytes = Buffer.from(String(payload?.audioBase64 || ''), 'base64')
      if (bytes.length === 0) return { ok: false, error: '没有录到音频' }
      if (bytes.length > MAX_STT_BYTES) {
        return { ok: false, error: `录音超过 ${Math.round(MAX_STT_BYTES / 1024 / 1024)}MB 上限` }
      }

      // Whisper 端点按扩展名/Content-Type 判格式，别把 webm 写成 .wav。
      const mime = String(payload?.mime || 'audio/webm')
      const ext = mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : mime.includes('wav') ? 'wav' : 'webm'
      const language = String(payload?.language || '').trim()

      // ① 内置引擎：本机 whisper.cpp server。它的端点是 /inference（不是
      //    OpenAI 兼容路径），字段也不带 model —— 模型在启动时就指定了。
      if (payload?.engine === 'builtin') {
        const rt = await ensureWhisperServer()
        if (!rt) {
          const why = whisperStatus().error
          return { ok: false, error: why || '内置语音引擎不可用' }
        }
        const form = new FormData()
        form.append('file', new Blob([bytes], { type: mime }), `speech.${ext}`)
        form.append('response_format', 'json')
        if (language) form.append('language', language)
        // 首次请求含模型加载（small 约 1~3s），给足时间
        return await postSpeechForm(rt.inferenceUrl, {}, form, 180_000)
      }

      // ② 客户自己配的 / 从 LLM 配置推导出来的 OpenAI 兼容端点
      let parsed: URL
      try {
        parsed = new URL(String(payload?.endpoint || ''))
      } catch {
        return { ok: false, error: 'STT 端点无效（需要完整的 http/https URL）' }
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return { ok: false, error: 'STT 端点仅支持 http/https' }
      }

      const form = new FormData()
      form.append('file', new Blob([bytes], { type: mime }), `speech.${ext}`)
      form.append('model', String(payload?.model || 'whisper-1'))
      form.append('response_format', 'json')
      if (language) form.append('language', language)

      const headers: Record<string, string> = {}
      const apiKey = String(payload?.apiKey || '').trim()
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`

      return await postSpeechForm(parsed.toString(), headers, form, 120_000)
    },
  )

  // ───────────────────── Web tools (web_search / read_url) ─────────────────────
  // Network work lives in the main process: no CORS, one place for keys, and a
  // single SSRF-checked fetch path. `fetchPage` only allows http(s), re-checks
  // every redirect hop, refuses private/link-local hosts and caps the body.
  ipcMain.handle('web:fetch', async (_event, url: string, options?: { timeoutMs?: number; maxBytes?: number }) => {
    if (typeof url !== 'string' || !url) return { ok: false, error: '无效的 URL' }
    const timeoutMs = Math.min(Math.max(Number(options?.timeoutMs) || 15_000, 1_000), 60_000)
    const maxBytes = Math.min(Math.max(Number(options?.maxBytes) || 2 * 1024 * 1024, 64 * 1024), 8 * 1024 * 1024)
    // Address interception is a persisted user preference, never a
    // renderer-supplied flag: a compromised renderer must not be able to point
    // read_url at localhost or the cloud metadata endpoint.
    const prefs = store.getPreferences()
    const allowPrivate = prefs.webFetchAllowPrivate === true
    const allowedHosts = Array.isArray(prefs.webFetchAllowedHosts)
      ? prefs.webFetchAllowedHosts.filter((entry): entry is string => typeof entry === 'string')
      : []
    const result = await fetchPage(url, {
      timeoutMs,
      maxBytes,
      allowPrivate,
      // 拦截开关默认关闭（代理 fake-IP / 内网地址开箱可用）；历史开关
      // 「允许访问内网地址」仍等价于关闭拦截。
      blockPrivate: !allowPrivate && prefs.webFetchBlockEnabled === true,
      allowedHosts,
    })
    return {
      ok: result.ok,
      status: result.status,
      contentType: result.contentType,
      finalUrl: result.finalUrl,
      text: result.text,
      error: result.error,
    }
  })

  ipcMain.handle('web:search', async (_event, input: WebSearchInput) => {
    if (!input || typeof input !== 'object') {
      return { ok: false, provider: null, results: [], warnings: [], error: '无效的搜索请求' }
    }
    return searchWeb(input)
  })

  ipcMain.handle('web:fetchHosted', async (_event, input: HostedFetchInput) => {
    if (!input || typeof input !== 'object') return { ok: false, error: '无效的抓取请求' }
    // Allowlist comes from persisted preferences, never from the renderer.
    const prefs = store.getPreferences()
    const allowedHosts = Array.isArray(prefs.webFetchAllowedHosts)
      ? prefs.webFetchAllowedHosts.filter((entry): entry is string => typeof entry === 'string')
      : []
    return fetchHosted({ ...input, allowedHosts })
  })

  // ───────────────────── LLM HTTP bridge (chat / model lists) ─────────────────────
  // The renderer is sandboxed, so its fetch() is subject to CORS. Third-party
  // OpenAI-compatible relays (longcat, one-api, new-api, ...) often omit CORS
  // headers, which makes renderer-side LLM calls fail with a cryptic
  // "Failed to fetch". Route LLM requests through net.fetch (main process, no
  // CORS) — same pattern as web:fetch above. Streaming responses are forwarded
  // chunk-by-chunk over IPC so the renderer's SSE parsing stays untouched.
  const llmControllers = new Map<string, AbortController>()

  ipcMain.on('llm:httpAbort', (_event, id: string) => {
    llmControllers.get(id)?.abort()
  })

  ipcMain.handle('llm:http', async (event, req: {
    id: string
    url: string
    method?: string
    headers?: Record<string, string>
    body?: string
    stream?: boolean
    timeoutMs?: number
    skipTlsVerify?: boolean
  }) => {
    if (!req.id) return { ok: false, error: '缺少请求 id' }
    let parsed: URL
    try {
      parsed = new URL(req.url)
    } catch {
      return { ok: false, error: '无效的 URL' }
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, error: '仅支持 http/https URL' }
    }

    // Per-request TLS bypass: honor skipTlsVerify from the (possibly unsaved)
    // config group the renderer is testing, without touching the persisted set.
    const draftBypass = parsed.protocol === 'https:' && !!req.skipTlsVerify && !!parsed.hostname
    if (draftBypass) tlsDraftHosts.add(parsed.hostname)

    const controller = new AbortController()
    llmControllers.set(req.id, controller)
    // IDLE timeout, re-armed on every streamed chunk below: a long reasoning
    // stream must never be killed by a wall-clock deadline while data is still
    // flowing. Only a connection silent for timeoutMs gets aborted. Non-stream
    // requests keep the total-duration semantics (no chunks to reset on).
    let timer = setTimeout(() => controller.abort(), req.timeoutMs || 30_000)

    const headers: Record<string, string> = { ...req.headers }
    // Case-insensitive check: the renderer usually sends 'Content-Type' already;
    // appending a lowercased twin would produce a duplicate header that some
    // gateways (Spring Boot) reject with 415 Unsupported Media Type.
    const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')
    if (req.body && !hasContentType) headers['content-type'] = 'application/json'

    // TLS-bypass requests run on the Node stack, NOT net.fetch. Chromium caches a
    // failed certificate verification per host inside the network service and no
    // Electron API flushes it — once a host has failed once, the verify proc is
    // never consulted again for it in this session, so «跳过证书校验» could not
    // recover without an app restart. Node re-handshakes per request, so
    // rejectUnauthorized:false always takes effect.
    if (draftBypass) {
      // nodeTlsFetch owns the idle timeout (re-armed per chunk) — the wall-clock
      // timer created above would kill a long healthy stream.
      clearTimeout(timer)
      try {
        const result = await nodeTlsFetch({
          url: parsed.toString(),
          method: req.method,
          headers,
          body: req.body,
          stream: !!req.stream,
          timeoutMs: req.timeoutMs || 120_000,
          rejectUnauthorized: false,
          signal: controller.signal,
          onHeaders: (head) => {
            if (req.stream && !event.sender.isDestroyed()) {
              event.sender.send('llm:httpHeaders', { id: req.id, ok: head.status >= 200 && head.status < 300, ...head })
            }
          },
          onChunk: (chunk) => {
            if (!event.sender.isDestroyed()) {
              event.sender.send('llm:httpChunk', { id: req.id, data: Buffer.from(chunk).toString('base64') })
            }
          },
        })
        if (req.stream) {
          if (!event.sender.isDestroyed()) event.sender.send('llm:httpDone', { id: req.id })
          return { ok: result.ok }
        }
        return { ok: result.ok, status: result.status, statusText: result.statusText, headers: result.headers, text: result.text }
      } catch (error: any) {
        const aborted = controller.signal.aborted
        const message = aborted ? '请求超时或已取消' : (error?.message || '网络请求失败')
        if (req.stream && !event.sender.isDestroyed()) {
          event.sender.send('llm:httpError', { id: req.id, message })
        }
        return { ok: false, error: message }
      } finally {
        clearTimeout(timer)
        llmControllers.delete(req.id)
        tlsDraftHosts.delete(parsed.hostname)
      }
    }

    try {
      const res = await net.fetch(parsed.toString(), {
        method: req.method || 'GET',
        headers,
        body: req.body,
        signal: controller.signal,
        redirect: 'follow',
      })

      const responseHeaders: Record<string, string> = {}
      res.headers.forEach((value, key) => { responseHeaders[key] = value })

      if (!req.stream) {
        const text = await res.text()
        return {
          ok: res.ok,
          status: res.status,
          statusText: res.statusText,
          headers: responseHeaders,
          text,
        }
      }

      // Streaming: forward status/headers first, then body chunks as base64
      event.sender.send('llm:httpHeaders', {
        id: req.id,
        ok: res.ok,
        status: res.status,
        statusText: res.statusText,
        headers: responseHeaders,
      })

      if (!res.body) {
        // Empty body (e.g. 204) — signal end of stream right away
        if (!event.sender.isDestroyed()) {
          event.sender.send('llm:httpDone', { id: req.id })
        }
        return { ok: true }
      }

      const reader = res.body.getReader()
      const armTimeout = () => {
        clearTimeout(timer)
        timer = setTimeout(() => controller.abort(), req.timeoutMs || 30_000)
      }
      try {
        for (;;) {
          const { done, value } = await reader.read()
          // Any byte (or EOF) extends the deadline — an actively streaming
          // response is never cut off at 120s while data keeps arriving.
          armTimeout()
          if (done) break
          if (event.sender.isDestroyed()) break
          event.sender.send('llm:httpChunk', { id: req.id, data: Buffer.from(value).toString('base64') })
        }
      } finally {
        reader.releaseLock()
      }
      if (!event.sender.isDestroyed()) {
        event.sender.send('llm:httpDone', { id: req.id })
      }
      return { ok: true }
    } catch (error: any) {
      const aborted = controller.signal.aborted
      const message = aborted ? '请求超时或已取消' : (error.message || '网络请求失败')
      if (req.stream && !event.sender.isDestroyed()) {
        event.sender.send('llm:httpError', { id: req.id, message })
      }
      return { ok: false, error: message }
    } finally {
      clearTimeout(timer)
      llmControllers.delete(req.id)
      if (draftBypass) tlsDraftHosts.delete(parsed.hostname)
    }
  })

  // ───────────────────── Memories ─────────────────────
  ipcMain.handle('memory:list', async () => {
    return store.getMemories()
  })

  ipcMain.handle('memory:add', async (_event, content: string, scope: string, projectPath?: string) => {
    const trimmed = (content || '').trim()
    if (!trimmed) throw new Error('记忆内容不能为空')
    return store.addMemory(trimmed, scope === 'project' ? 'project' : 'global', projectPath || undefined)
  })

  ipcMain.handle('memory:delete', async (_event, id: string) => {
    store.deleteMemory(id)
  })

  // ───────────────────── Workflows ─────────────────────
  ipcMain.handle('workflow:list', async () => {
    return store.getWorkflows()
  })

  ipcMain.handle('workflow:add', async (_event, workflow: { name: string; description?: string; prompt: string }) => {
    if (!workflow?.prompt?.trim()) throw new Error('工作流内容不能为空')
    return store.addWorkflow(workflow)
  })

  ipcMain.handle('workflow:delete', async (_event, id: string) => {
    store.deleteWorkflow(id)
  })

  // ───────────────────── Checkpoints (AI edit snapshots) ─────────────────────
  /** Only ENOENT means "the file did not exist". Any other read failure leaves
   *  the pre-image UNKNOWN — recording it as "did not exist" would make a
   *  revert delete an existing file. */
  const isMissingFileError = (error: unknown): boolean => {
    const e = error as { code?: string; message?: string } | null
    return e?.code === 'ENOENT' || /ENOENT|no such file or directory/i.test(String(e?.message ?? error))
  }

  ipcMain.handle('checkpoint:list', async (_event, sessionId: string) => {
    // Metadata only: pre-image contents are fetched on demand (see
    // checkpoint:fileContent). A long-lived profile stores hundreds of MB of
    // them, and shipping the whole list on every session switch froze the UI.
    return store.getCheckpointSummaries(sessionId)
  })

  ipcMain.handle('checkpoint:fileContent', async (_event, checkpointId: string, filePath: string) => {
    if (typeof checkpointId !== 'string' || typeof filePath !== 'string') return null
    return store.getCheckpointFileContent(checkpointId, filePath)
  })

  ipcMain.handle('checkpoint:create', async (_event, checkpoint: any) => {
    if (!checkpoint?.id || !checkpoint?.sessionId) throw new Error('检查点参数不完整')
    // The snapshot's file paths are later written/deleted on revert — refuse
    // to persist paths the renderer isn't allowed to touch, so a compromised
    // renderer can't stage an arbitrary-path revert.
    for (const f of checkpoint.files || []) {
      if (f?.path) assertPathWritable(f.path)
    }
    store.addCheckpoint(checkpoint)
    // Echo only an acknowledgement — returning the stored checkpoint would ship
    // the whole pre-image back to the renderer a second time.
    return { ok: true }
  })

  ipcMain.handle('checkpoint:delete', async (_event, sessionId: string) => {
    const wsRows = store.getWorkspaceCheckpoints(sessionId)
    // The project baseline is project-scoped, not conversation-scoped: deleting
    // a chat must not remove the only "回到初始状态" anchor. (New baselines are
    // stored under the synthetic session id below; this also protects legacy
    // rows created with a real session id.)
    const deletable = wsRows.filter((cp) => cp.kind !== 'baseline')
    store.deleteCheckpoints(sessionId)
    store.deleteRevertedFiles(sessionId)
    for (const cp of deletable) store.deleteWorkspaceCheckpoint(cp.id)
    if (checkpointRepo) {
      for (const cp of deletable) {
        try { await checkpointRepo.deleteRef(cp.projectPath, cp.id) } catch { /* best-effort */ }
      }
    }
  })

  ipcMain.handle('checkpoint:listReverted', async (_event, sessionId: string) => {
    return store.getRevertedFiles(sessionId)
  })

  // Revert a checkpoint: restore every snapshotted file (or delete it if it
  // didn't exist at snapshot time), then broadcast so open editors reload.
  // Before restoring each snapshot the CURRENT (AI-written) state is captured
  // into the reverted-files record, so the revert can be undone later via
  // checkpoint:restore (恢复).
  ipcMain.handle('checkpoint:revert', async (_event, checkpointId: string) => {
    // Direct id lookup — the old path loaded every session (and every message
    // of every session) just to find one checkpoint row.
    const target = store.getCheckpoint(checkpointId)
    if (!target) return { ok: false, error: '检查点不存在' }

    let restored = 0
    let skipped = 0
    // Only files that were ACTUALLY reverted get a forward record — a file whose
    // revert failed keeps its AI content on disk, so restoring it would be a
    // no-op and must not show up as「已回退」.
    const forward: Array<{ path: string; content: string; existed: boolean }> = []
    for (const file of target.files) {
      try {
        // Defense in depth: re-validate each path at revert time (the snapshot
        // may predate an allowlist change, or be from an older version).
        if (!file?.path) continue
        // The pre-image was unreadable when the write happened ("existed" is
        // unknown, not false). Writing an empty pre-image or deleting the file
        // would destroy it — skip instead.
        if (file.snapshotFailed) {
          skipped++
          continue
        }
        assertPathWritable(file.path)
        // Capture the current (AI-written) state BEFORE the revert writes the
        // pre-edit snapshot back — this is what checkpoint:restore replays.
        let current: { content: string; existed: boolean } | null = null
        try {
          current = { content: (await fileSystem.readFile(file.path)).content, existed: true }
        } catch (error) {
          if (isMissingFileError(error)) current = { content: '', existed: false }
          // Unknown state (locked / EIO / permission): the revert still runs,
          // but it must NOT be recorded as undoable — replaying "existed:false"
          // would delete the file.
        }
        if (file.existed) {
          await fileSystem.writeFile(file.path, file.content, 'utf-8', false)
        } else if (existsSync(file.path)) {
          await fileSystem.delete(file.path)
        }
        if (current) forward.push({ path: file.path, ...current })
        restored++
      } catch (error: any) {
        console.error(`回滚 ${file.path} 失败:`, error.message)
      }
    }
    // Drop the snapshot from the DB FIRST — a reverted checkpoint must never
    // survive, or it would come back on restart / session re-entry and show as
    // "not reverted" even though the file on disk was already restored. The
    // file-change notification below is best-effort and must not be able to
    // skip this deletion: a broadcast over a closing window previously threw,
    // leaving the file reverted but the checkpoint alive.
    store.deleteCheckpoint(target.id)
    // Record the reverted files WITH their AI-written forward snapshot so the
    // summary can show them as「已回退」and offer「恢复」(survives restart).
    store.addRevertedFiles(target.sessionId, forward.map((f) => ({ ...f, messageId: target.messageId })))
    // Notify open editors to reload the changed files (best-effort).
    try {
      for (const file of target.files) {
        broadcast('fs:fileChanged', file.path)
      }
    } catch {
      // Ignore notification failures — the revert itself is already complete.
    }
    return { ok: true, restored, skipped }
  })

  // Restore (undo a revert): write the captured AI version of each file back
  // (or delete it when the AI version didn't exist), snapshot the current
  // state into a fresh checkpoint attached to the original message — so the
  // file can be reverted AGAIN — and drop the reverted-files record.
  ipcMain.handle('checkpoint:restore', async (_event, sessionId: string, filePaths: string[]) => {
    const wanted = new Set((Array.isArray(filePaths) ? filePaths : []).map(String).filter(Boolean))
    const records = store.getRevertedFileRecords(sessionId).filter((r) => wanted.has(r.path))
    const failed: string[] = []
    let restored = 0
    for (const rec of records) {
      try {
        assertPathWritable(rec.path)
        // Legacy rows (reverted before forward snapshots existed) have no
        // content to restore — refuse instead of writing an empty file over
        // whatever is on disk now.
        if (!rec.hasSnapshot) {
          failed.push(rec.path)
          console.warn(`无法恢复 ${rec.path}：该回退记录产生于旧版本，未保存可恢复的内容`)
          continue
        }
        // Snapshot the state that will be overwritten so the restored file
        // stays revertable (回退/恢复 become a round-trip instead of a dead end).
        let current: { content: string; existed: boolean; snapshotFailed?: boolean }
        try {
          current = { content: (await fileSystem.readFile(rec.path)).content, existed: true }
        } catch (error) {
          if (isMissingFileError(error)) {
            current = { content: '', existed: false }
          } else {
            // Unknown current state — keep the restore undoable? No: a later
            // revert would delete the file. Mark it so revert skips it.
            current = { content: '', existed: false, snapshotFailed: true }
          }
        }
        if (rec.existed) {
          await fileSystem.writeFile(rec.path, rec.content, 'utf-8', false)
        } else if (existsSync(rec.path)) {
          await fileSystem.delete(rec.path)
        }
        store.addCheckpoint({
          id: uuidv4(),
          sessionId,
          createdAt: Date.now(),
          label: `恢复 → ${rec.path.split(/[/\\]/).pop() || rec.path}`,
          messageId: rec.messageId || undefined,
          files: [{ path: rec.path, ...current }],
        })
        store.deleteRevertedFile(sessionId, rec.path)
        restored++
      } catch (error: any) {
        failed.push(rec.path)
        console.error(`恢复 ${rec.path} 失败:`, error.message)
      }
    }
    try {
      for (const rec of records) {
        broadcast('fs:fileChanged', rec.path)
      }
    } catch {
      // Ignore notification failures — the restore itself is already complete.
    }
    return { ok: failed.length === 0, restored, failed }
  })

  // Forward snapshot of one reverted file — used by the file-changes panel to
  // diff「AI 版本 vs 回退后版本」after a revert.
  ipcMain.handle('checkpoint:getRevertedRecord', async (_event, sessionId: string, filePath: string) => {
    const rec = store.getRevertedFileRecords(sessionId).find((r) => r.path === filePath)
    return rec ?? null
  })

  // ── Workspace checkpoints (shadow git snapshots) ──────────────────────
  // One command/dir/MCP operation = one whole-tree snapshot. Restores are
  // themselves snapshotted first (restore-safety) so a rollback can be undone.
  const requireCheckpointRepo = (): CheckpointRepo => {
    if (!checkpointRepo) throw new Error('checkpoint repo 未初始化')
    return checkpointRepo
  }

  const restoreWorkspaceCheckpoint = async (
    cp: WorkspaceCheckpoint,
    opts: { paths?: string[]; force?: boolean } = {},
  ): Promise<WorkspaceRestoreResult> => {
    assertPathWritable(cp.projectPath)
    const repo = requireCheckpointRepo()
    const scoped = (opts.paths && opts.paths.length > 0)
      ? opts.paths
      : (cp.paths.length > 0 ? cp.paths : undefined)

    // Safety snapshot first: the restore itself must be undoable. Always
    // snapshot the whole tree — targeted snapshots fail when the operation
    // deleted some of the paths we would scope to.
    const safetyId = uuidv4()
    let safetyCheckpointId: string | undefined
    try {
      const safety = await repo.snapshot(cp.projectPath, { id: safetyId, collectEmptyDirs: false })
      store.addWorkspaceCheckpoint({
        id: safetyId,
        sessionId: cp.sessionId,
        projectPath: cp.projectPath,
        taskId: cp.taskId,
        toolCallId: cp.toolCallId,
        messageId: cp.messageId,
        label: `恢复前备份 · ${cp.label}`,
        commit: safety.commit,
        paths: scoped || [],
        emptyDirs: safety.emptyDirs,
        createdDirs: [],
        kind: 'restore-safety',
      })
      safetyCheckpointId = safetyId
    } catch (error) {
      // If the pre-restore snapshot fails, do NOT restore: an unrecoverable
      // restore is exactly what this feature must never do.
      return { ok: false, restored: 0, deleted: 0, skipped: 0, error: `恢复前备份失败：${(error as Error).message}` }
    }

    const changedBefore = await repo.diff(cp.projectPath, cp.commit, scoped)
    const result = await repo.restore(cp.projectPath, cp.commit, {
      paths: scoped,
      emptyDirs: cp.emptyDirs,
      createdDirs: cp.createdDirs,
      conflicts: opts.force ? [] : undefined,
      // Directory deletes were snapshotted with -f and no excludes; restore
      // must stage the same full subtree (including nested generated dirs).
      includeGenerated: cp.kind === 'dir-delete',
    })
    try {
      for (const entry of changedBefore) broadcast('fs:fileChanged', entry.path)
    } catch {
      // A closing window must not turn a completed restore into a failure.
    }
    return {
      ok: result.skipped === 0,
      restored: result.restored,
      deleted: result.deleted,
      skipped: result.skipped,
      conflicts: result.conflicts,
      safetyCheckpointId,
    }
  }

  ipcMain.handle('checkpoint:workspaceCreate', async (_event, input: any) => {
    if (!input?.sessionId || !input?.projectPath) throw new Error('检查点参数不完整')
    assertPathWritable(input.projectPath)
    const repo = requireCheckpointRepo()
    // Never accept an id from the renderer: it becomes a git ref path.
    const id = uuidv4()
    const scopePaths = (Array.isArray(input.paths) ? input.paths : []).map(String).filter(Boolean)
    // A mkdir target does not exist yet, so it cannot be a git pathspec — take
    // a full snapshot and keep the directory in createdDirs for restore.
    const snapshotPaths = input.kind === 'mkdir' ? [] : scopePaths
    const snapshot = await repo.snapshot(input.projectPath, {
      id,
      paths: snapshotPaths,
      includeGenerated: !!input.includeGenerated,
      collectEmptyDirs: !!input.collectEmptyDirs,
    })
    return store.addWorkspaceCheckpoint({
      id,
      sessionId: String(input.sessionId),
      projectPath: String(input.projectPath),
      taskId: typeof input.taskId === 'string' ? input.taskId : undefined,
      toolCallId: typeof input.toolCallId === 'string' ? input.toolCallId : undefined,
      messageId: typeof input.messageId === 'string' ? input.messageId : undefined,
      label: typeof input.label === 'string' ? input.label : '工作区快照',
      commit: snapshot.commit,
      paths: scopePaths,
      emptyDirs: snapshot.emptyDirs,
      createdDirs: (Array.isArray(input.createdDirs) ? input.createdDirs : []).map(String).filter(Boolean),
      kind: input.kind === 'command' || input.kind === 'mkdir' || input.kind === 'restore-safety' ||
        input.kind === 'dir-delete' || input.kind === 'task-start'
        ? input.kind
        : 'files',
    })
  })

  ipcMain.handle('checkpoint:workspaceList', async (_event, sessionId: string) => {
    return store.getWorkspaceCheckpoints(sessionId)
  })

  ipcMain.handle('checkpoint:workspaceGet', async (_event, id: string) => {
    return store.getWorkspaceCheckpoint(id)
  })

  ipcMain.handle('checkpoint:workspaceUpdate', async (_event, id: string, patch: any) => {
    const safe: Record<string, unknown> = {}
    for (const key of ['paths', 'emptyDirs', 'createdDirs', 'label', 'taskId', 'messageId']) {
      if (patch && key in patch) safe[key] = patch[key]
    }
    store.updateWorkspaceCheckpoint(id, safe as any)
    return store.getWorkspaceCheckpoint(id)
  })

  ipcMain.handle('checkpoint:workspaceDiff', async (_event, id: string, paths?: string[]): Promise<WorkspaceDiffEntry[]> => {
    const cp = store.getWorkspaceCheckpoint(id)
    if (!cp) throw new Error('检查点不存在')
    assertPathWritable(cp.projectPath)
    const repo = requireCheckpointRepo()
    const requested = Array.isArray(paths) ? paths.map(String) : []
    const scoped = requested.length > 0 ? requested : (cp.paths.length > 0 ? cp.paths : undefined)
    return repo.diff(cp.projectPath, cp.commit, scoped)
  })

  ipcMain.handle('checkpoint:workspaceRestore', async (_event, id: string, opts?: { paths?: string[]; force?: boolean }) => {
    const cp = store.getWorkspaceCheckpoint(id)
    if (!cp) return { ok: false, restored: 0, deleted: 0, skipped: 0, error: '检查点不存在' }
    const safeOpts = {
      paths: Array.isArray(opts?.paths) ? opts!.paths!.map(String) : undefined,
      force: opts?.force === true,
    }
    return restoreWorkspaceCheckpoint(cp, safeOpts)
  })

  ipcMain.handle('checkpoint:workspaceRestoreBefore', async (_event, sessionId: string, toolCallId: string) => {
    const cp = store.getWorkspaceCheckpointByToolCall(sessionId, toolCallId)
    if (!cp) return { ok: false, restored: 0, deleted: 0, skipped: 0, error: '该操作没有工作区快照' }
    return restoreWorkspaceCheckpoint(cp)
  })

  ipcMain.handle('checkpoint:workspaceRestoreTask', async (_event, taskId: string) => {
    const all = store.getWorkspaceCheckpointsByTask(taskId).filter(
      (c) => c.kind !== 'restore-safety' && c.kind !== 'baseline',
    )
    if (all.length === 0) return { ok: false, restored: 0, deleted: 0, skipped: 0, error: '任务没有可恢复的快照' }
    // Task-start is the true "whole task" anchor: it covers every per-file
    // write/edit inside the task, not just the paths a command happened to
    // touch. Fall back to the old union-of-paths behavior for old tasks.
    const start = all.find((c) => c.kind === 'task-start')
    if (start) return restoreWorkspaceCheckpoint(start, { paths: undefined })
    const earliest = all[0]
    const anyFull = all.some((c) => c.paths.length === 0)
    const scoped = anyFull ? undefined : Array.from(new Set(all.flatMap((c) => c.paths)))
    return restoreWorkspaceCheckpoint(earliest, { paths: scoped })
  })

  // ── Baseline anchor: "回到初始状态" ───────────────────────────────────────
  // The baseline is the project exactly as it was before the company started
  // touching it. Taken once per project, kept forever (never pruned), and it
  // is the target of the office "回到初始状态" action. Empty `paths` means
  // "whole tree", so restoring it rolls back every path the company changed.
  const BASELINE_LABEL = '项目基线（回到初始状态的目标）'

  const takeBaseline = async (projectPath: string, _sessionId: string): Promise<WorkspaceCheckpoint> => {
    const repo = requireCheckpointRepo()
    const id = uuidv4()
    const snapshot = await repo.snapshot(projectPath, { id, collectEmptyDirs: true })
    return store.addWorkspaceCheckpoint({
      id,
      // Project-scoped, not conversation-scoped: deleting a chat must never
      // remove the baseline (and no session's "restore last" can pick it).
      sessionId: '__baseline__',
      projectPath,
      label: BASELINE_LABEL,
      commit: snapshot.commit,
      paths: [],
      emptyDirs: snapshot.emptyDirs,
      createdDirs: [],
      kind: 'baseline',
    })
  }

  ipcMain.handle(
    'checkpoint:workspaceBaseline',
    async (_event, projectPath: string, sessionId?: string, opts?: { force?: boolean }) => {
      if (!projectPath) throw new Error('缺少项目路径')
      assertPathWritable(projectPath)
      if (opts?.force) {
        const previous = store.getBaselineCheckpoint(projectPath)
        if (previous) {
          store.deleteWorkspaceCheckpoint(previous.id)
          try {
            await requireCheckpointRepo().deleteRef(projectPath, previous.id)
          } catch {
            /* best-effort: a stale ref only wastes disk */
          }
        }
      } else {
        const existing = store.getBaselineCheckpoint(projectPath)
        if (existing) return existing
      }
      return takeBaseline(projectPath, sessionId || '__baseline__')
    },
  )

  // Task-start anchor: one whole-tree snapshot per task, taken before the
  // task's first tool call. "恢复整个任务" restores this, so per-file
  // write/edit changes (which carry no taskId) are rolled back too.
  ipcMain.handle(
    'checkpoint:workspaceTaskStart',
    async (_event, projectPath: string, _sessionId: string, taskId: string) => {
      if (!projectPath || !taskId) throw new Error('缺少项目路径或任务 id')
      assertPathWritable(projectPath)
      const existing = store.getWorkspaceCheckpointsByTask(taskId).find((c) => c.kind === 'task-start')
      if (existing) return existing
      const repo = requireCheckpointRepo()
      const id = uuidv4()
      const snapshot = await repo.snapshot(projectPath, { id, collectEmptyDirs: true })
      return store.addWorkspaceCheckpoint({
        id,
        // Owned by the task/director, not by whichever worker happened to be
        // first: deleting a single worker must not remove the task anchor.
        sessionId: taskId,
        projectPath,
        taskId,
        label: '任务开始快照（恢复整个任务的目标）',
        commit: snapshot.commit,
        paths: [],
        emptyDirs: snapshot.emptyDirs,
        createdDirs: [],
        kind: 'task-start',
      })
    },
  )

  ipcMain.handle(
    'checkpoint:workspaceRestoreBaseline',
    async (_event, projectPath: string, opts?: { paths?: string[] }) => {
      if (!projectPath) return { ok: false, restored: 0, deleted: 0, skipped: 0, error: '缺少项目路径' }
      const baseline = store.getBaselineCheckpoint(projectPath)
      if (!baseline) {
        return { ok: false, restored: 0, deleted: 0, skipped: 0, error: '该项目还没有基线快照；先创建基线再回退。' }
      }
      const paths = Array.isArray(opts?.paths) ? opts!.paths!.map(String).filter(Boolean) : undefined
      // Empty scope inside the baseline means "whole tree".
      return restoreWorkspaceCheckpoint(baseline, { paths: paths && paths.length > 0 ? paths : undefined })
    },
  )

  ipcMain.handle('checkpoint:workspaceDelete', async (_event, sessionId: string) => {
    const rows = store.getWorkspaceCheckpoints(sessionId)
    // Baseline is project-scoped and never pruned.
    const deletable = rows.filter((cp) => cp.kind !== 'baseline')
    for (const cp of deletable) store.deleteWorkspaceCheckpoint(cp.id)
    const repo = requireCheckpointRepo()
    for (const cp of deletable) {
      try { await repo.deleteRef(cp.projectPath, cp.id) } catch { /* best-effort */ }
    }
    try {
      const project = deletable[0]?.projectPath
      if (project) await repo.gc(project)
    } catch { /* best-effort */ }
  })

  // Drop a checkpoint that turned out to have no changes (e.g. a read-only
  // command). Keeping it would make "restore" scope to the whole workspace.
  ipcMain.handle('checkpoint:workspaceDiscard', async (_event, id: string) => {
    const cp = store.getWorkspaceCheckpoint(id)
    if (!cp) return
    store.deleteWorkspaceCheckpoint(id)
    try { await requireCheckpointRepo().deleteRef(cp.projectPath, id) } catch { /* best-effort */ }
  })

  // ───────────────────── MCP (Model Context Protocol) ─────────────────────
  ipcMain.handle('mcp:listTools', async () => {
    return mcp.listTools()
  })

  ipcMain.handle('mcp:callTool', async (_event, server: string, toolName: string, args: Record<string, any>) => {
    try {
      const result = await mcp.callTool(server, toolName, args || {})
      return { ok: true, result: extractMcpText(result) }
    } catch (error: any) {
      return { ok: false, error: error.message }
    }
  })

  ipcMain.handle('mcp:reload', async (_event, rootPath: string) => {
    try {
      if (rootPath) assertPathWritable(rootPath)
      await mcp.loadConfig(rootPath)
      return { ok: true }
    } catch (error: any) {
      return { ok: false, error: error.message }
    }
  })

  // Read the workspace's MCP server config for the Settings UI
  ipcMain.handle('mcp:getConfig', (_event, rootPath: string) => {
    try {
      if (!rootPath) return { ok: true, config: { mcpServers: {} }, file: null }
      assertPathWritable(rootPath)
      const candidates = [join(rootPath, 'mcp_config.json'), join(rootPath, '.mcp.json')]
      let raw = ''
      let file: string | null = null
      for (const candidate of candidates) {
        if (existsSync(candidate)) {
          raw = readFileSync(candidate, 'utf-8')
          file = candidate
          break
        }
      }
      if (!raw) return { ok: true, config: { mcpServers: {} }, file: join(rootPath, 'mcp_config.json') }
      const parsed = JSON.parse(raw)
      return {
        ok: true,
        config: { mcpServers: parsed.mcpServers || parsed.servers || {} },
        file,
      }
    } catch (error: any) {
      return { ok: false, error: error.message }
    }
  })

  // Persist the MCP server config (back to the file it was loaded from,
  // defaulting to <root>/mcp_config.json) and reload
  ipcMain.handle('mcp:saveConfig', async (_event, rootPath: string, config: { mcpServers: Record<string, any> }, file?: string | null) => {
    try {
      if (!rootPath) throw new Error('未打开项目，无法保存 MCP 配置')
      // Only write inside the workspace — resolve the target and verify it
      // doesn't escape the project root (blocks ../ traversal and arbitrary paths).
      assertPathWritable(rootPath)
      const target = file ? resolve(rootPath, file) : join(rootPath, 'mcp_config.json')
      const rootResolved = resolve(rootPath)
      const rel = relative(rootResolved, target)
      if (rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error('MCP 配置文件路径无效')
      }
      mkdirSync(rootPath, { recursive: true })
      writeFileSync(target, JSON.stringify({ mcpServers: config?.mcpServers || {} }, null, 2), 'utf-8')
      await mcp.loadConfig(rootPath)
      return { ok: true, file: target }
    } catch (error: any) {
      return { ok: false, error: error.message }
    }
  })

  // ───────────────────── 全局 MCP 配置（所有项目可用）─────────────────────
  // Lives in <userData>/mcp_config.json — outside any workspace, so no
  // path-trust assertion applies. A project entry with the same name overrides
  // the global one (the manager merges the two tiers).

  const globalMcpConfigPath = () => join(app.getPath('userData'), 'mcp_config.json')

  ipcMain.handle('mcp:getGlobalConfig', () => {
    try {
      const file = globalMcpConfigPath()
      let raw = ''
      if (existsSync(file)) raw = readFileSync(file, 'utf-8')
      if (!raw) return { ok: true, config: { mcpServers: {} }, file }
      const parsed = JSON.parse(raw)
      return { ok: true, config: { mcpServers: parsed.mcpServers || parsed.servers || {} }, file }
    } catch (error: any) {
      return { ok: false, error: error.message }
    }
  })

  ipcMain.handle('mcp:saveGlobalConfig', async (_event, config: { mcpServers: Record<string, any> }) => {
    try {
      const file = globalMcpConfigPath()
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, JSON.stringify({ mcpServers: config?.mcpServers || {} }, null, 2), 'utf-8')
      await mcp.loadGlobalConfig()
      return { ok: true, file }
    } catch (error: any) {
      return { ok: false, error: error.message }
    }
  })

  // Used by the renderer to build tool definitions for the LLM
  ipcMain.handle('mcp:toolDefinitions', async (_event, rootPath?: string) => {
    // Stale tools (from a disconnected server's last-known list) are filtered —
    // the model must never be offered a tool that would fail with "未连接".
    await syncMcpToRoot(rootPath)
    const tools = (await mcp.listTools()).filter((t) => !t.stale)
    return tools.map((t) => toMcpToolDefinition(t))
  })

  // MCP resources (context injection on demand)
  ipcMain.handle('mcp:listResources', async () => {
    return mcp.listResources()
  })

  ipcMain.handle('mcp:readResource', async (_event, server: string, uri: string) => {
    try {
      const result = await mcp.readResource(server, uri)
      return { ok: true, result: extractMcpText(result) }
    } catch (error: any) {
      return { ok: false, error: error.message }
    }
  })

  // MCP prompts (reusable prompt templates)
  ipcMain.handle('mcp:listPrompts', async () => {
    return mcp.listPrompts()
  })

  ipcMain.handle('mcp:getPrompt', async (_event, server: string, name: string, args?: Record<string, any>) => {
    try {
      const result = await mcp.getPrompt(server, name, args)
      return { ok: true, result }
    } catch (error: any) {
      return { ok: false, error: error.message }
    }
  })

  // Per-server connection state for the MCP management UI (MCP 管理中心)
  // Per-server connection state for the management UI (MCP 管理中心)
  ipcMain.handle('mcp:status', async (_event, rootPath?: string) => {
    await syncMcpToRoot(rootPath)
    return mcp.getStatus()
  })

  /**
   * Keep the MCP manager on the ACTIVE project. The manager normally loads a
   * workspace's servers on fs:watch (file-tree mount), which can lag behind —
   * or never match — the project the active conversation belongs to. Callers
   * that know their project (MCP 面板、每轮发送前的工具刷新) pass it here;
   * when it differs from the loaded root, reload before answering. Failed
   * servers are retried by the reload (see MCPManager.applyEffectiveConfig),
   * so this doubles as the panel's manual "启动/重试" trigger.
   */
  const syncMcpToRoot = async (rootPath?: string) => {
    if (!rootPath) return
    if (normalizePath(mcp.loadedRoot || '') === normalizePath(rootPath)) return
    try {
      assertPathWritable(rootPath)
      await mcp.loadConfig(rootPath)
    } catch {
      // Untrusted or unloadable path — answer with whatever is loaded; the
      // panel surfaces its own error via mcp:getConfig.
    }
  }

  // ───────────────────── Usage statistics ─────────────────────
  ipcMain.handle(IPC_CHANNELS.USAGE_RECORD, (_event, events: UsageEvent[]) => {
    try {
      store.recordUsageEvents(Array.isArray(events) ? events : [])
      return { ok: true }
    } catch (error: any) {
      return { ok: false, error: error.message }
    }
  })

  ipcMain.handle(IPC_CHANNELS.USAGE_SUMMARY, (_event, rangeDays?: number) => {
    return store.getUsageSummary(rangeDays)
  })

  ipcMain.handle(IPC_CHANNELS.USAGE_CLEAR, () => {
    store.clearUsageEvents()
    return { ok: true }
  })

  // Git handler — argv goes through checkVcsArgs: the renderer (and the model
  // through it) must not be able to reach `git -c core.pager=…`, `--exec-path`,
  // `ext::` transports or `--output`, all of which are command execution or file
  // writes dressed up as git arguments. `input` stays supported: the central diff
  // editor applies per-hunk patches through stdin.
  const gatedGit = async (
    cwd: string,
    args: unknown,
    input?: string,
    raw = false,
  ): Promise<{ success: boolean; output: string; error?: string }> => {
    const checked = checkVcsArgs('git', args)
    if (!checked.ok) return { success: false, output: '', error: checked.error }
    try {
      if (cwd) assertPathWritable(cwd)
      const result = raw
        ? await gitExecRaw(cwd, checked.args, input)
        : await gitExec(cwd, checked.args, input)
      return { success: true, output: result }
    } catch (error: any) {
      return { success: false, output: '', error: error.message }
    }
  }

  ipcMain.handle('git:exec', (_event, cwd: string, args: unknown, input?: string) => gatedGit(cwd, args, input))

  // Git handler returning untrimmed stdout (byte-exact blob reads)
  ipcMain.handle('git:execRaw', (_event, cwd: string, args: unknown, input?: string) =>
    gatedGit(cwd, args, input, true))

  // GitHub CLI — the hosting layer (PR list / create / review comments).
  // Same shape and same argv gate as git:exec.
  ipcMain.handle('gh:exec', async (_event, cwd: string, args: unknown) => {
    const checked = checkVcsArgs('gh', args)
    if (!checked.ok) return { success: false, output: '', error: checked.error }
    try {
      if (cwd) assertPathWritable(cwd)
      return { success: true, output: await runGh(cwd, checked.args) }
    } catch (error: any) {
      return { success: false, output: '', error: error.message }
    }
  })

  // Is `gh` installed and authenticated for this repo's host? Probed here (not in
  // the renderer) because both answers come from process exit codes + stderr.
  ipcMain.handle('gh:status', async (_event, cwd: string) => {
    try {
      if (cwd) assertPathWritable(cwd)
    } catch (error: any) {
      return { installed: false, authed: false, error: error.message }
    }
    let installed = false
    try {
      await runGh(cwd || process.cwd(), ['--version'])
      installed = true
    } catch (error: any) {
      // `--version` is not in the subcommand allowlist — execFile still ran, so
      // anything other than ENOENT means the binary exists.
      installed = !/ENOENT/.test(String(error?.message || ''))
    }
    if (!installed) return { installed: false, authed: false }
    let text = ''
    try {
      text = await runGh(cwd || process.cwd(), ['auth', 'status'])
    } catch (error: any) {
      text = String(error?.message || '')
    }
    return { installed: true, ...parseGhAuthStatus(text), raw: text.slice(0, 2000) }
  })

  // ── Agent browser session ────────────────────────────────────────────────
  // One hidden http(s)-only page that the assistant drives through tools. The
  // tools (browser_navigate / browser_read_console / browser_screenshot /
  // browser_act) call the same IPC from the renderer. When the user enabled
  // "show during automation", navigation/interaction surfaces the window
  // without stealing focus.
  initBrowserSession({
    broadcast: (payload) => broadcast(IPC_CHANNELS.BROWSER_EVENT, payload),
  })
  const autoShowBrowser = (): void => {
    if (store.getPreferences().browserAutoShow === false) return
    try { browserSetVisible(true, { focus: false }) } catch { /* window teardown */ }
  }
  ipcMain.handle(IPC_CHANNELS.BROWSER_NAVIGATE, (_event, url: string) => {
    autoShowBrowser()
    return browserNavigate(String(url ?? ''))
  })
  ipcMain.handle(IPC_CHANNELS.BROWSER_STATE, () => browserState())
  ipcMain.handle(IPC_CHANNELS.BROWSER_CONSOLE, (_event, clear?: boolean) => browserConsole(clear === true))
  ipcMain.handle(IPC_CHANNELS.BROWSER_PAGE_TEXT, (_event, maxChars?: number) => browserPageText(maxChars))
  ipcMain.handle(IPC_CHANNELS.BROWSER_SCREENSHOT, () => browserScreenshot())
  ipcMain.handle(IPC_CHANNELS.BROWSER_SNAPSHOT, (_event, maxNodes?: number) => browserSnapshot(maxNodes))
  ipcMain.handle(IPC_CHANNELS.BROWSER_ACT, (_event, action: BrowserAction, opts?: BrowserActOptions) => {
    autoShowBrowser()
    return browserAct(action, opts)
  })
  ipcMain.handle(IPC_CHANNELS.BROWSER_HISTORY, (_event, step: 'back' | 'forward' | 'reload') => browserHistory(step))
  ipcMain.handle(IPC_CHANNELS.BROWSER_VISIBLE, (_event, visible: boolean) => browserSetVisible(visible === true))
  ipcMain.handle(IPC_CHANNELS.BROWSER_CLOSE, () => browserClose())

  // ── Computer Use（桌面应用操控）─────────────────────────────────────────
  // Helper 进程 + 观察/动作语义层；未开启时服务自身拒绝一切调用（工具面也已被
  // chatStore 过滤），见 docs/COMPUTER_USE.md。
  initComputerUse({
    broadcast: (channel, payload) => broadcast(channel, payload),
    getPreferences: () => store.getPreferences(),
  })
  registerComputerUseIpc()

  // Shell exec handler (for run_command tool)
  ipcMain.handle(IPC_CHANNELS.SHELL_EXEC, async (_event, command: string, cwd?: string, options?: { timeoutMs?: number; requestId?: string }) => {
    return new Promise((resolve) => {
      try {
        if (cwd) assertPathWritable(cwd)
      } catch (error: any) {
        resolve({ success: false, output: '', error: error.message })
        return
      }
      // 默认 30s 超时，允许 run_command 的 timeoutMs 覆盖（构建/测试等长命令
      // 传更大值）；上限 10 分钟防失控。
      const timeoutMs = Math.max(1000, Math.min(Math.floor(options?.timeoutMs || 30000), 600_000))
      // requestId lets the renderer cancel THIS run via shell:kill. Without it
      // a stop could only drop the result while the build kept burning CPU.
      const requestId = typeof options?.requestId === 'string' && options.requestId ? options.requestId : uuidv4()
      // Windows PowerShell 5.1 不支持 && / ||（那是 PowerShell 7 的语法），而模型
      // 习惯写 bash 链（cd x && npm run typecheck）——直接执行会 ParserError，且
      // 报错是 GBK 乱码、模型读不懂，于是原样重试直到熔断。执行前把顶层 && / ||
      // 重写为 ;（顺序执行），并在输出里注明，让模型一次就学会本机方言。
      // macOS / Linux 的 bash 原生支持这些运算符，不做改写（会改变短路语义）。
      const rewritten = process.platform === 'win32' ? rewriteBashSeparators(command) : { command }
      // 远端动作记录（C 档）：写远端的命令不在任何本地回退范围内，执行前先
      // 记一笔并把提示拼进输出，让模型和用户当场知道"这一步离开本机了"。
      // 只记录，不拦截——公司模式的门是"能回退"，不是"不许推送"。
      const remote = detectRemoteAction(rewritten.command)
      if (remote) {
        recordRemoteAction({ ...remote, command: rewritten.command, cwd, at: Date.now() })
      }
      const remoteNote = remote ? `${remoteActionNote(remote)}\n` : ''
      const child = exec(rewritten.command, {
        cwd: cwd || undefined,
        timeout: timeoutMs,
        maxBuffer: 5 * 1024 * 1024,
        // Buffer 模式：中文 Windows 下 powershell.exe 输出是 GBK（cp936），按
        // UTF-8 解码会把中文报错变成 �——模型看不懂就只会原样重试。拿到原始
        // 字节后按编码探测解码（见 decodeShellOutput）。
        encoding: 'buffer',
        shell: process.platform === 'win32' ? 'powershell.exe' : 'bash',
        env: scrubbedSpawnEnv(),
      }, (error: any, stdout: string | Buffer, stderr: string | Buffer) => {
        shellRuns.delete(requestId)
        const stoppedByUser = shellStopped.delete(requestId)
        const outText = decodeShellOutput(stdout)
        const errText = decodeShellOutput(stderr)
        const note = rewritten.note ? `${rewritten.note}\n` : ''
        if (error) {
          // 失败分类：渲染层的连续失败熔断只认「命令没跑成」的标记（超时/终止/
          // 语法错误/无法执行），不把 [命令报错]——命令执行了、如实报告了非零
          // 退出码（typecheck/测试报红、git 报错等）——当成卡死信号。worker 的
          // 编辑-验证循环里这类红是正常迭代，之前被熔断误杀成「任务卡死」。
          // 超时单独标注：否则 agent 无法区分「命令超时」与「命令本身失败」，
          // 会把超时误判成环境/参数问题，陷入反复换姿势重试（曾见 build 超时被
          // 当成构建环境坏了，多烧 6 分钟调试）。用户终止同理：它既不是超时也
          // 不是失败，重试反而不是用户要的。
          const timedOut = !stoppedByUser && (error.killed === true || error.signal === 'SIGTERM')
          const spawnFailed = /ENOENT/.test(String(error.message || '')) || String(error.code || '').includes('ENOENT')
          const msg = classifyShellFailure({
            stoppedByUser,
            timedOut,
            spawnFailed,
            errText,
            errorMessage: String(error.message || ''),
            timeoutMs,
          })
          resolve({ success: false, output: remoteNote + note + (outText || ''), error: msg })
        } else {
          resolve({ success: true, output: remoteNote + note + outText.trim() })
        }
      })
      shellRuns.set(requestId, child)
    })
  })

  // Cancel an in-flight shell:exec (the user hit Stop). Returns false when the
  // command already finished — the renderer's abort listener may fire late.
  ipcMain.handle(IPC_CHANNELS.SHELL_KILL, (_event, requestId: string) => {
    if (typeof requestId !== 'string' || !requestId) return false
    const child = shellRuns.get(requestId)
    if (!child) return false
    shellRuns.delete(requestId)
    shellStopped.add(requestId)
    killChildTree(child)
    return true
  })

  // Tool-output spill store — oversized tool results page through read_file
  ipcMain.handle('spill:save', async (_event, sessionId: string, text: string) => {
    if (typeof sessionId !== 'string' || typeof text !== 'string') return null
    return spillStore.save(sessionId, text)
  })
  ipcMain.handle('spill:deleteSession', async (_event, sessionId: string) => {
    if (typeof sessionId !== 'string') return
    await spillStore.deleteSession(sessionId)
  })

  // Model wire log — the renderer emits one JSON line per request event; the
  // main process appends it to <userData>/wire-logs/<session>.jsonl. Best-
  // effort by design: a logging failure never affects the request path.
  ipcMain.handle('log:wireAppend', async (_event, sessionId: string, line: string) => {
    if (typeof sessionId !== 'string' || typeof line !== 'string') return false
    return wireLog.append(sessionId, line)
  })
  ipcMain.handle('log:deleteSession', async (_event, sessionId: string) => {
    if (typeof sessionId !== 'string') return
    await wireLog.deleteSession(sessionId)
  })
  ipcMain.handle('log:openDir', async () => {
    const dir = wireLog.root
    try {
      await mkdirSync(dir, { recursive: true })
    } catch { /* the open below still targets the same path */ }
    const err = await shell.openPath(dir)
    return err === ''
  })

  // App handlers
  ipcMain.handle('app:getPath', (_event, name: string) => {
    return app.getPath(name as any)
  })

  // The default empty project — a workspace the app owns so users can start an
  // agent conversation before opening any real folder. Created lazily under the
  // user's Documents directory (idempotent); reusing an existing folder of the
  // same name is harmless.
  // 按窗口模式分目录：对话窗口与一人公司窗口各自独立的默认项目，两边项目列表
  // 互不「一致」——一人公司项目/工作区与对话模式彻底分开。
  ipcMain.handle('app:ensureDefaultProject', async (_event, mode?: string) => {
    const base = (() => {
      try { return app.getPath('documents') } catch { /* ignore */ }
    })()
    const dir = join(base || app.getPath('home'), mode === 'office' ? 'OurCode-office' : 'OurCode')
    try { mkdirSync(dir, { recursive: true }) } catch { /* ignore */ }
    return dir
  })

  ipcMain.handle('app:getPlatform', () => {
    return process.platform
  })

  // System locale, used by the renderer to pick the default UI language
  // (the preference defaults to 'system' and resolves against this).
  ipcMain.handle('app:getLocale', () => {
    return app.getLocale()
  })

  // Auto Update handlers — the updater logic lives in AppUpdater
  // (services/app-updater.ts) so it stays unit-testable; here we only bridge
  // IPC. Non-null within these closures: registerIpcHandlers runs once, after
  // `store` exists, and `appUpdater` is assigned just above.
  appUpdater = new AppUpdater({
    isDev: is.dev,
    getPreferences: () => store.getPreferences(),
    broadcast,
  })
  appUpdater.init()
  const updater = appUpdater

  ipcMain.handle(IPC_CHANNELS.UPDATE_CHECK, async () => {
    return updater.check('manual')
  })

  ipcMain.handle(IPC_CHANNELS.UPDATE_DOWNLOAD, async () => {
    return updater.download()
  })

  ipcMain.handle(IPC_CHANNELS.UPDATE_INSTALL, () => {
    updater.install()
  })

  // Custom feed URL from Settings; empty restores the packaged default.
  ipcMain.handle(IPC_CHANNELS.UPDATE_SET_FEED_URL, async (_event, url: string) => {
    if (typeof url !== 'string') return { ok: false }
    updater.applyFeed(url)
    return { ok: true }
  })

  // App version handler
  ipcMain.handle('app:getVersion', () => {
    return app.getVersion()
  })

  // ── Claw 渠道接入 ────────────────────────────────────────────────────────
  // 每个启用渠道一个网关子进程（bundled claw-gateway.mjs）；其 stdio 事件经
  // 'gatewayEvent' 交给 ClawManager——**接入控制（白名单/黑名单、群聊 @、
  // 频率、免打扰）在这一层强制执行**，放行的事件才广播给所有窗口
  // （IPC_CHANNELS.CLAW_EVENT）。渠道协议、凭据与同步缓冲都在网关内部，
  // 这里只做进程管理、策略强制与事件中继。
  claw = new ClawManager({
    store,
    gatewayPath: resolveClawGatewayPath(),
    stateRoot: join(app.getPath('userData'), 'claw'),
    broadcast: (ev: ClawGatewayEvent) => broadcast(IPC_CHANNELS.CLAW_EVENT, ev),
    enabled: () => store.getPreferences().clawEnabled !== false,
    log: (line: string) => {
      if (is.dev) console.log(`[claw-gw] ${line}`)
    },
  })
  claw.load()
  const clawService = claw
  clawService.startEnabled()

  ipcMain.handle(IPC_CHANNELS.CLAW_GET_STATUS, () => {
    return clawService.getStatus()
  })
  ipcMain.handle(IPC_CHANNELS.CLAW_GET_CHANNELS, () => {
    // 设置页要编辑完整配置（含凭据）：与 API 配置组同样的处理方式——解密后交给
    // 渲染层；持久化在 SQLite 里是加密的。
    return CLAW_CHANNEL_IDS.map((id: ClawChannelId) => clawService.getConfig(id))
  })
  ipcMain.handle(IPC_CHANNELS.CLAW_SAVE_CHANNEL, (_event, config: ClawChannelConfig) => {
    if (!config || !isClawChannelId(config.id)) return { ok: false, error: '参数无效' }
    const res = clawService.saveChannel(config)
    // 配置变更对其他窗口不可见：广播一条「去重拉」，否则一人公司窗口会一直
    // 停留在打开时的旧配置（开关、策略、凭据全都不变）。
    broadcast(IPC_CHANNELS.CLAW_EVENT, { event: 'configChanged' } satisfies ClawGatewayEvent)
    return res
  })
  ipcMain.handle(IPC_CHANNELS.CLAW_SET_CHANNEL_ENABLED, (_event, id: ClawChannelId, enabled: boolean) => {
    if (!isClawChannelId(id)) return { ok: false }
    const res = clawService.setChannelEnabled(id, Boolean(enabled))
    broadcast(IPC_CHANNELS.CLAW_EVENT, { event: 'configChanged' } satisfies ClawGatewayEvent)
    return res
  })
  // 总开关：只启停进程，**不动**各渠道自己的开关状态——关掉再打开时按各渠道
  // 原设置恢复，而不是把所有渠道重置为关闭。
  ipcMain.handle(IPC_CHANNELS.CLAW_SET_ENABLED, (_event, enabled: boolean) => {
    void clawService.setMasterEnabled(Boolean(enabled))
    broadcast(IPC_CHANNELS.CLAW_EVENT, { event: 'configChanged' } satisfies ClawGatewayEvent)
    return { ok: true }
  })
  ipcMain.handle(IPC_CHANNELS.CLAW_START_LOGIN, (_event, id: ClawChannelId) => {
    if (!isClawChannelId(id)) return { ok: false, error: '参数无效' }
    return clawService.startLogin(id)
  })
  ipcMain.handle(IPC_CHANNELS.CLAW_SUBMIT_VERIFY_CODE, (_event, id: ClawChannelId, code: string) => {
    if (!isClawChannelId(id)) return { ok: false }
    return clawService.submitVerifyCode(id, code)
  })
  ipcMain.handle(
    IPC_CHANNELS.CLAW_SEND_TEXT,
    (_event, id: ClawChannelId, to: string, text: string, clientMsgId?: string, contextToken?: string, final?: boolean) => {
      if (!isClawChannelId(id) || typeof to !== 'string' || typeof text !== 'string' || !text) {
        return { event: 'sent', channel: isClawChannelId(id) ? id : undefined, clientMsgId, ok: false, error: '参数无效' }
      }
      return clawService.sendText(id, to, text, clientMsgId, contextToken, Boolean(final))
    },
  )
  ipcMain.handle(IPC_CHANNELS.CLAW_LOGOUT, (_event, id: ClawChannelId) => {
    if (!isClawChannelId(id)) return { ok: false }
    return clawService.logout(id)
  })
}

// OURCODE_USER_DATA lets tests / multi-instance runs point the app at a
// throwaway data dir instead of the real userData. Redirect the FULL Chromium
// profile too (localStorage — editor session, recent projects, UI state —
// lives there, not in the app's own stores), so the isolation is complete.
// Must happen before the app is ready / Chromium initializes the profile.
//
// It must also happen BEFORE the single-instance lock below: Electron keys that
// lock on the userData path, so acquiring it first makes every launch — sandboxed
// or not — contend for the REAL profile's lock. An isolated instance would then
// quit on startup whenever any other instance was alive (a stray test process, or
// the developer's own app), which is exactly what broke rapid e2e relaunches.
if (process.env.OURCODE_USER_DATA) {
  app.setPath('userData', process.env.OURCODE_USER_DATA)
}

// Only one instance may run at a time. A second launch (double-click while the
// dev server is up, or a stray `npm run dev`) would fight for the same GPU/disk
// cache in userData — Chromium logs "Unable to move the cache" / "Unable to
// create cache" (ERROR_ACCESS_DENIED, 0x5). Refuse the second instance and
// focus the existing window instead.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })
}

// App lifecycle

app.whenReady().then(() => {
  // Local file preview protocol (ourcode-file://) — must be registered after
  // the app is ready (scheme privileges were declared above, before ready)
  registerPreviewProtocol()

  // Initialize services
  const userDataPath = process.env.OURCODE_USER_DATA || app.getPath('userData')
  // The renderer's skill/agent scanners discover global dirs in userData via
  // fs:listDir / fs:stat, so register them alongside user-opened workspaces.
  // Create them so first-run (and the fs:listDir bridge) doesn't hit ENOENT.
  mkdirSync(join(userDataPath, 'skills'), { recursive: true })
  mkdirSync(join(userDataPath, 'agents'), { recursive: true })
  // The userData root itself: global skills config (skills.json) and other
  // app-owned data live directly under userData — grant the whole dir.
  registerRoot(userDataPath)
  registerRoot(join(userDataPath, 'skills'))
  registerRoot(join(userDataPath, 'agents'))
  fileSystem = new FileSystemService()
  fileIndex = new FileIndexService(fileSystem)
  store = new SQLiteStore(userDataPath)
  // Spawn after the main connection finished schema setup/migrations. Warm it
  // in the background so the first conversation switch doesn't pay the startup
  // cost; IPC falls back to the synchronous store if it can't start.
  chatDb = new ChatDbWorker(userDataPath)
  setTimeout(() => chatDb.warmup(), 1500)
  checkpointRepo = new CheckpointRepo(join(userDataPath, 'checkpoints'))
  // Trust needs the store for its durable grants, so it can only exist here.
  // The userData dir is the app's own and never needs asking about.
  trust = new WorkspaceTrust({
    load: () => store.listTrustedWorkspaces(),
    add: (p) => store.trustWorkspace(p),
    remove: (p) => store.untrustWorkspace(p),
  })
  trust.addAppOwned(userDataPath)

  // ── 微信 Agent：沙盒工作区与状态初始化 ──────────────────────────────────
  // 沙盒 = WeChat Agent 的默认工作区。安装目录优先（打包版 = exe 所在目录，
  // 开发版 = 项目根目录），不可写时回退 userData；选定后写入 AgentState 固定，
  // 下次启动沿用（避免路径漂移）。沙盒是应用自建目录，注册为 app-owned 免信任。
  const installDir = app.isPackaged ? dirname(app.getPath('exe')) : app.getAppPath()
  const userDataSandbox = join(userDataPath, 'claw', 'sandbox')
  const installSandbox = join(installDir, 'claw', 'sandbox')

  const probeWritableDir = (dir: string): boolean => {
    try {
      mkdirSync(dir, { recursive: true })
      const probe = join(dir, `.probe-${Date.now()}`)
      writeFileSync(probe, 'ok')
      unlinkSync(probe)
      return true
    } catch {
      return false
    }
  }

  const pickSandboxPath = (): string => {
    // 上次选定的沙盒仍在且可写 → 沿用（安装目录更换后也不漂移）。
    const saved = store.getClawAgentState()
    if (saved?.sandboxPath && probeWritableDir(saved.sandboxPath)) return saved.sandboxPath
    if (probeWritableDir(installSandbox)) return installSandbox
    return userDataSandbox
  }

  // Claw 接入总开关关闭时不建沙盒、不初始化状态（避免给不用的用户留下空目录）。
  const clawAgentEnabled = store.getPreferences().clawEnabled !== false

  const sandboxPath = clawAgentEnabled ? pickSandboxPath() : userDataSandbox
  if (clawAgentEnabled) {
    mkdirSync(sandboxPath, { recursive: true })
    trust.addAppOwned(sandboxPath)
    registerRoot(sandboxPath)
  }

  const ensureClawAgentState = (): ClawAgentState | null => {
    if (!clawAgentEnabled) return null
    const saved = store.getClawAgentState()
    if (saved) {
      if (saved.sandboxPath !== sandboxPath) {
        const merged: ClawAgentState = { ...saved, sandboxPath, updatedAt: Date.now() }
        store.saveClawAgentState(merged)
        return merged
      }
      return saved
    }
    const prefs = store.getPreferences()
    const state: ClawAgentState = {
      sandboxPath,
      currentWorkspace: null,
      approvalMode: prefs.clawApprovalMode === 'full_access' ? 'full_access' : 'approve',
      configGroupId: prefs.clawConfigGroupId ?? '',
      modelId: prefs.clawModelId ?? null,
      memory: [],
      updatedAt: Date.now(),
    }
    store.saveClawAgentState(state)
    return state
  }
  ensureClawAgentState()

  // Claw Agent 状态 IPC：状态读写 / 工作区信任注册 / 会话 mode 迁移。
  ipcMain.handle(IPC_CHANNELS.CLAW_GET_AGENT_STATE, () => {
    return store.getClawAgentState()
  })
  ipcMain.handle(IPC_CHANNELS.CLAW_SAVE_AGENT_STATE, (_event, state: ClawAgentState) => {
    if (!state || typeof state !== 'object' || typeof state.sandboxPath !== 'string') return { ok: false }
    store.saveClawAgentState({ ...state, updatedAt: Date.now() })
    return { ok: true }
  })
  ipcMain.handle(IPC_CHANNELS.CLAW_GRANT_WORKSPACE, (_event, path: string) => {
    // Claw 侧「批准」确认后由桥接调用；与 fs:openProject 走同一条信任注册路径
    // （存在性校验 + 持久化 grant + 注册根目录）。
    return { ok: grantRendererProject(String(path ?? '')) }
  })
  ipcMain.handle(IPC_CHANNELS.CLAW_UPDATE_SESSION_MODE, async (_event, sessionId: string, mode: 'main' | 'office' | 'claw') => {
    if (typeof sessionId !== 'string' || !['main', 'office', 'claw'].includes(mode)) return { ok: false }
    try {
      await chatDb.updateSessionMode(sessionId, mode)
    } catch (error) {
      console.error('chatDb.updateSessionMode failed, falling back:', error)
      store.updateSessionMode(sessionId, mode)
    }
    return { ok: true }
  })

  // ── Claw Agent × 一人公司：观察与干预的中继 ────────────────────────────
  // 一人公司窗口把运行状态快照节流推上来缓存；Claw 侧读快照（观察）或经确认后
  // 向总监会话注入指令（干预），指令结果由 office 窗口回执后原路返回。
  const pendingOfficeInstructions = new Map<string, (result: OfficeInstructionResult) => void>()

  ipcMain.on(IPC_CHANNELS.OFFICE_PUSH_STATUS, (event, snapshot: OfficeSnapshot) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || !officeWindows.has(win)) return
    officeSnapshot = snapshot
  })

  ipcMain.on(IPC_CHANNELS.OFFICE_CLAW_INSTRUCTION_RESULT, (event, result: OfficeInstructionResult) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || !officeWindows.has(win)) return
    const resolve = pendingOfficeInstructions.get(result?.instructionId ?? '')
    if (resolve) {
      pendingOfficeInstructions.delete(result.instructionId)
      resolve(result)
    }
  })

  ipcMain.handle(IPC_CHANNELS.CLAW_GET_OFFICE_SNAPSHOT, () => {
    return officeSnapshot
  })

  ipcMain.handle(IPC_CHANNELS.CLAW_SEND_OFFICE_INSTRUCTION, async (_event, req: OfficeInstructionRequest) => {
    if (!req || typeof req.instructionId !== 'string' || typeof req.text !== 'string' || !req.text.trim()) {
      return { instructionId: req?.instructionId ?? '', ok: false, status: 'failed', message: '参数无效' }
    }
    const target = [...officeWindows].find((w) => !w.isDestroyed())
    if (!target) {
      return { instructionId: req.instructionId, ok: false, status: 'failed', message: '办公室窗口未打开' }
    }
    return new Promise<OfficeInstructionResult>((resolve) => {
      const timer = setTimeout(() => {
        pendingOfficeInstructions.delete(req.instructionId)
        resolve({ instructionId: req.instructionId, ok: false, status: 'failed', message: '办公室无响应（超时）' })
      }, 10_000)
      pendingOfficeInstructions.set(req.instructionId, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      target.webContents.send(IPC_CHANNELS.OFFICE_CLAW_INSTRUCTION, req)
    })
  })
  backup = new BackupService(join(userDataPath, 'backups'))
  // Tool-output spill store: full outputs of oversized tool results live under
  // userData/spill/<session>/ (read_file can page them back). Sweep the TTL on
  // every startup — spills are cache, not user data.
  spillStore = new SpillStore(join(userDataPath, 'spill'))
  void spillStore.sweep()
  // Model wire log: replayable request/response lines under userData/wire-logs
  // (swept on startup like spills — logs are diagnostics, not user data).
  wireLog = new WireLogService(join(userDataPath, 'wire-logs'))
  void wireLog.sweep()
  // Bundled MCP servers (e.g. the git-server) ship inside the package via
  // extraResources → <resources>/mcp-servers (outside app.asar, so a plain
  // Node child can read them); in dev they live in the repo root.
  // 开发版同样要**探测**：app.getAppPath() 在 `electron dist-electron/main.js` 下
  // 是 dist-electron（不是仓库根），单向拼接会指向不存在的 dist-electron/mcp-servers，
  // 表现成「内置 MCP 服务器全都加载不出来」。与 resolveClawGatewayPath 同一处理。
  const bundledMcpDir = app.isPackaged
    ? join(process.resourcesPath, 'mcp-servers')
    : ([
        join(__dirname, '..', 'mcp-servers'), // __dirname = <仓库>/dist-electron
        join(app.getAppPath(), 'mcp-servers'),
        join(__dirname, 'mcp-servers'),
      ].find((p) => existsSync(p)) ?? join(app.getAppPath(), 'mcp-servers'))
  mcp = new MCPManager({ bundledNodeDir: bundledMcpDir, globalConfigPath: join(userDataPath, 'mcp_config.json') })
  // 全局 MCP 服务器在启动时即加载——它们不依赖任何已打开的项目。
  void mcp.loadGlobalConfig()

  // Per-group TLS bypass for intranet / self-signed certificates
  refreshTlsSkippedHosts()
  registerTlsBypass()

  // Track MCP server lifecycle for the usage dashboard (ready / failure counts,
  // mirroring Windsurf's McpServerState tracking)
  mcp.on('ready', ({ server, restarted }: { server: string; restarted?: boolean }) => {
    store.recordUsageEvents([{
      id: uuidv4(),
      category: 'mcp',
      name: `${server}__server`,
      sub: server,
      startedAt: Date.now(),
      ok: true,
      payload: { event: restarted ? 'restarted' : 'ready' },
    }])
  })
  mcp.on('error', (error: Error) => {
    const match = /MCP 服务器 "([^"]+)"/.exec(error.message)
    const server = match ? match[1] : 'unknown'
    store.recordUsageEvents([{
      id: uuidv4(),
      category: 'mcp',
      name: `${server}__server`,
      sub: server,
      startedAt: Date.now(),
      ok: false,
      error: error.message,
      payload: { event: 'error' },
    }])
  })

  registerIpcHandlers()
  installNavigationGuards()
  createWindow()

  // Startup auto-check (delayed ~10s): silent by design — an offline launch or
  // an up-to-date build stays quiet, only a found update surfaces in the UI.
  appUpdater?.scheduleStartupCheck()

  app.on('activate', () => {
    // allWindows, not BrowserWindow.getAllWindows(): the hidden browser session
    // is a real window and would otherwise make the dock icon do nothing.
    if (allWindows.size === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', async () => {
  mcp?.stopAll()
  void stopAllLspServers()
  void stopDebugSession()
  // Close the SQLite store only when the app is actually quitting. On macOS the
  // app stays alive with zero windows (activate re-creates one), so closing the
  // store here made every later store:* IPC throw "database is not open".
  if (process.platform !== 'darwin') {
    // Drain queued chat writes before closing (the worker owns its connection).
    await chatDb?.whenIdle().catch(() => {})
    chatDb?.dispose()
    store.close()
    app.quit()
  }
})

app.on('will-quit', () => {
  stopWhisperServer()
  void shutdownComputerUse()
  browserClose()
  claw?.shutdownNow()
  chatDb?.dispose()
  store.close()
})
