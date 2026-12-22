// IPC Channel Constants

import { ModelParams, CustomPromptOverrides } from './types'
import { DEFAULT_CLIENT_SIMULATION_PRESET, getClientSimulationPreset } from './clientSimulation'

export const IPC_CHANNELS = {
  // File System
  FS_READ_FILE: 'fs:readFile',
  FS_WRITE_FILE: 'fs:writeFile',
  FS_LIST_DIR: 'fs:listDir',
  FS_AUTHORIZE: 'fs:authorize',
  FS_OPEN_PROJECT: 'fs:openProject',
  FS_WATCH: 'fs:watch',
  FS_UNWATCH: 'fs:unwatch',
  FS_CREATE_FILE: 'fs:createFile',
  FS_CREATE_DIR: 'fs:createDir',
  FS_RENAME: 'fs:rename',
  FS_DELETE: 'fs:delete',
  FS_STAT: 'fs:stat',
  FS_OPEN_IN_FINDER: 'fs:openInFinder',
  FS_COPY_PATH: 'fs:copyPath',
  FS_COPY: 'fs:copy',
  FS_MOVE: 'fs:move',
  FS_SELECT_FOLDER: 'fs:selectFolder',
  FS_FILE_CHANGED: 'fs:fileChanged',
  FS_OPEN_STREAM: 'fs:openStream',
  FS_READ_CHUNK: 'fs:readChunk',
  FS_READ_CHUNK_BATCH: 'fs:readChunkBatch',
  FS_CLOSE_STREAM: 'fs:closeStream',
  FS_OPEN_WRITE_STREAM: 'fs:openWriteStream',
  FS_WRITE_CHUNK: 'fs:writeChunk',
  FS_CLOSE_WRITE_STREAM: 'fs:closeWriteStream',
  FS_ABORT_WRITE_STREAM: 'fs:abortWriteStream',

  // Store (SQLite)
  STORE_GET_CONFIG_GROUPS: 'store:getConfigGroups',
  STORE_SAVE_CONFIG_GROUP: 'store:saveConfigGroup',
  STORE_DELETE_CONFIG_GROUP: 'store:deleteConfigGroup',
  STORE_GET_SESSIONS: 'store:getSessions',
  STORE_GET_SESSION_MESSAGES: 'store:getSessionMessages',
  STORE_SAVE_SESSION: 'store:saveSession',
  STORE_SAVE_SESSION_META: 'store:saveSessionMeta',
  STORE_DELETE_SESSION: 'store:deleteSession',
  STORE_GET_PREFERENCES: 'store:getPreferences',
  STORE_SAVE_PREFERENCES: 'store:savePreferences',

  // Usage statistics
  USAGE_RECORD: 'usage:record',
  USAGE_SUMMARY: 'usage:summary',
  USAGE_CLEAR: 'usage:clear',

  // LLM response cache
  LLM_CACHE_GET: 'llmCache:get',
  LLM_CACHE_PUT: 'llmCache:put',
  LLM_CACHE_CLEAR: 'llmCache:clear',

  // Workspace trust — answered by a native dialog the main process opens, so a
  // compromised renderer can neither grant itself access nor forge the answer.
  TRUST_REQUEST: 'trust:request',
  TRUST_REQUEST_FILE: 'trust:requestFile',
  TRUST_ARM_READ_POLICY: 'trust:armReadPolicy',
  TRUST_DISARM_READ_POLICY: 'trust:disarmReadPolicy',
  TRUST_STATUS: 'trust:status',
  TRUST_REVOKE: 'trust:revoke',

  // App
  APP_GET_PATH: 'app:getPath',
  APP_GET_PLATFORM: 'app:getPlatform',
  APP_RESOLVE_ENV_VAR: 'app:resolveEnvVar',
  APP_QUIT: 'app:quit',
  APP_GET_VERSION: 'app:getVersion',
  APP_GET_LOCALE: 'app:getLocale',

  // Window
  WINDOW_MINIMIZE: 'window:minimize',
  WINDOW_MAXIMIZE: 'window:maximize',
  WINDOW_CLOSE: 'window:close',
  WINDOW_IS_MAXIMIZED: 'window:isMaximized',
  WINDOW_OPEN_DEV_TOOLS: 'window:openDevTools',

  // Notifications (OS-level, shown when the window is not focused)
  NOTIFICATION_SHOW: 'notification:show',

  // Dialog
  DIALOG_OPEN_FILE: 'dialog:openFile',
  DIALOG_OPEN_FOLDER: 'dialog:openFolder',
  DIALOG_SAVE_FILE: 'dialog:saveFile',
  DIALOG_MESSAGE: 'dialog:message',

  // Terminal
  TERM_CREATE: 'term:create',
  TERM_WRITE: 'term:write',
  TERM_RESIZE: 'term:resize',
  TERM_DATA: 'term:data',
  TERM_EXIT: 'term:exit',
  TERM_DISPOSE: 'term:dispose',
  // Agent-owned pty runs: same layer as the integrated terminal, but the
  // assistant starts them, reads their output and can stop them.
  TERM_RUN_AGENT: 'term:runAgent',
  TERM_OUTPUT: 'term:output',
  TERM_KILL: 'term:kill',
  TERM_ATTACH: 'term:attach',
  TERM_LIST: 'term:list',

  // Search
  SEARCH_IN_FILES: 'search:inFiles',

  // Git
  GIT_EXEC: 'git:exec',
  // Git raw output — same as GIT_EXEC but stdout is returned UNTRIMMED so blob
  // content (`git show :file` / `git show HEAD:file`) is byte-exact for diffs.
  GIT_EXEC_RAW: 'git:execRaw',

  // GitHub CLI — the PR layer (list / create / read review comments). Drives the
  // local `gh` binary, so it inherits whatever account `gh auth login` set up.
  GH_EXEC: 'gh:exec',
  GH_STATUS: 'gh:status',

  // Shell
  SHELL_EXEC: 'shell:exec',
  SHELL_KILL: 'shell:kill',

  // File preview (ourcode-file:// live preview buffers)
  PREVIEW_SET: 'preview:set',
  PREVIEW_CLEAR: 'preview:clear',

  // Agent browser session — navigate / read console / screenshot / act
  BROWSER_NAVIGATE: 'browser:navigate',
  BROWSER_STATE: 'browser:state',
  BROWSER_CONSOLE: 'browser:console',
  BROWSER_PAGE_TEXT: 'browser:pageText',
  BROWSER_SCREENSHOT: 'browser:screenshot',
  BROWSER_SNAPSHOT: 'browser:snapshot',
  BROWSER_ACT: 'browser:act',
  BROWSER_HISTORY: 'browser:history',
  BROWSER_VISIBLE: 'browser:visible',
  BROWSER_CLOSE: 'browser:close',
  BROWSER_EVENT: 'browser:event',

  // Computer Use（桌面应用操控）— 见 docs/COMPUTER_USE.md 与 shared/computer.ts
  COMPUTER_STATUS: 'computer:status',
  COMPUTER_LIST_APPS: 'computer:listApps',
  COMPUTER_GET_STATE: 'computer:getState',
  COMPUTER_ACTION: 'computer:action',
  COMPUTER_SCREENSHOT: 'computer:screenshot',
  COMPUTER_RUN_STEPS: 'computer:runSteps',
  COMPUTER_STOP: 'computer:stop',
  COMPUTER_RESET: 'computer:reset',
  COMPUTER_AUDIT: 'computer:audit',
  COMPUTER_EVENT: 'computer:event',

  // Auto Update
  UPDATE_CHECK: 'update:check',
  UPDATE_DOWNLOAD: 'update:download',
  UPDATE_INSTALL: 'update:install',
  UPDATE_STATUS: 'update:status',
  UPDATE_PROGRESS: 'update:progress',
  UPDATE_SET_FEED_URL: 'update:setFeedUrl',
  // ── Claw 渠道接入 ───────────────────────────────────────────────────────
  // 每个渠道一个网关子进程，事件统一带 channel 字段；下面这组 IPC 与渠道无关
  // （channel 作为参数/字段传递），新增渠道不需要加 IPC。
  CLAW_GET_STATUS: 'claw:getStatus',
  CLAW_GET_CHANNELS: 'claw:getChannels',
  CLAW_SAVE_CHANNEL: 'claw:saveChannel',
  CLAW_SET_CHANNEL_ENABLED: 'claw:setChannelEnabled',
  CLAW_SET_ENABLED: 'claw:setEnabled',
  CLAW_START_LOGIN: 'claw:startLogin',
  CLAW_SUBMIT_VERIFY_CODE: 'claw:submitVerifyCode',
  CLAW_SEND_TEXT: 'claw:sendText',
  CLAW_LOGOUT: 'claw:logout',
  CLAW_EVENT: 'claw:event',
  CLAW_GET_AGENT_STATE: 'claw:getAgentState',
  CLAW_SAVE_AGENT_STATE: 'claw:saveAgentState',
  CLAW_GRANT_WORKSPACE: 'claw:grantWorkspace',
  CLAW_UPDATE_SESSION_MODE: 'claw:updateSessionMode',
  CLAW_GET_OFFICE_SNAPSHOT: 'claw:getOfficeSnapshot',
  CLAW_SEND_OFFICE_INSTRUCTION: 'claw:sendOfficeInstruction',
  OFFICE_PUSH_STATUS: 'office:pushStatus',
  OFFICE_CLAW_INSTRUCTION: 'office:clawInstruction',
  OFFICE_CLAW_INSTRUCTION_RESULT: 'office:clawInstructionResult',
} as const

// Default Model Parameters
export const DEFAULT_MODEL_PARAMS: ModelParams = {
  temperature: 1.0,
  maxTokens: 0, // 0 means unlimited
  topP: 1.0,
  frequencyPenalty: 0,
  presencePenalty: 0,
  thinking: false,
  reasoningEffort: 'high',
  thinkingLevel: 'high',
}

// Default User Preferences
const DEFAULT_SIMULATION_PRESET = (() => {
  const preset = getClientSimulationPreset(DEFAULT_CLIENT_SIMULATION_PRESET)
  return {
    preset: DEFAULT_CLIENT_SIMULATION_PRESET,
    userAgent: preset?.userAgent ?? '',
    headers: { ...(preset?.headers ?? {}) },
    systemPrompt: preset?.systemPrompt ?? '',
  }
})()

export const DEFAULT_PREFERENCES = {
  theme: 'light' as const,
  fontSize: 14,
  fontFamily: "'Cascadia Code', 'Fira Code', Consolas, 'Courier New', monospace",
  tabSize: 2,
  showMinimap: true,
  showHiddenFiles: false,
  chatPosition: 'right' as const,
  language: 'system' as const,
  /** Built-in prompt language — deliberately NOT coupled to the UI language.
   *  Defaults to Chinese, the product's historical prompt language. */
  promptLanguage: 'zh-CN' as const,
  chatHistoryEditMode: false,
  aiAutoMemory: true,
  llmResponseCache: true,
  anthropicPromptCache: true,
  /** 客户端模拟（中转站兼容）：默认关闭；开启后按预设给每个模型请求附加
   *  User-Agent / 请求头，让只放行编程客户端的中转站接受本工具。 */
  clientSimulationEnabled: false,
  clientSimulationPreset: DEFAULT_SIMULATION_PRESET.preset,
  clientSimulationUserAgent: DEFAULT_SIMULATION_PRESET.userAgent,
  clientSimulationHeaders: DEFAULT_SIMULATION_PRESET.headers as Record<string, string>,
  clientSimulationSystemPrompt: DEFAULT_SIMULATION_PRESET.systemPrompt,
  /** Model wire log: append one redacted JSONL line per request event under
   *  <userData>/wire-logs/<session>.jsonl — the replayable record used to
   *  debug agent turns (request bytes → retries → response bytes). */
  wireLogEnabled: true,
  crossSessionInbound: 'accept' as const,
  /** Agent 工具调用轮数上限；0 = 无限（默认）。主流工具不设常态上限，
   *  只在用户主动配置时才加一个防死循环的安全阀。 */
  agentMaxIterations: 0,
  /** read_url 本地抓取的 SSRF 拦截总开关。默认关闭：本机代理（TUN/fake-IP）、
   *  内网知识库、内网中转站开箱可用。开启后只拦截白名单之外的私有/本地地址。 */
  webFetchBlockEnabled: false,
  /** 内网地址白名单：每行一个域名 / IP / CIDR（支持 *.example.com 通配、
   *  .example.com 后缀、198.18.0.0/15 网段），命中后跳过拦截与 DNS 校验。 */
  webFetchAllowedHosts: [] as string[],
  /** 提问自动继续（ZCode 风格）：Agent 提问默认 5 分钟倒计时，超时未回答
   *  自动继续；悬停/交互永久暂停。权限审批与计划审批永远等待。 */
  questionAutoContinue: true,
  /** 启动后延迟自动检查更新（默认开）。 */
  autoUpdateCheck: true,
  /** 发现新版本后自动静默下载（默认关）。 */
  autoUpdateDownload: false,
  /** 自定义更新源 base URL（留空 = 打包内置默认源 GitHub Releases）。 */
  updateFeedUrl: '',
  /** Claw 渠道接入总开关（默认开：启动即按渠道配置拉起已启用的网关）。 */
  clawEnabled: true,
  /** Claw 会话审批模式（默认逐条审批，可切 full_access 免审批）。 */
  clawApprovalMode: 'approve' as const,
  /** Claw 工作区根目录（留空 = 使用最近打开的项目）。 */
  clawWorkspaceDir: '',
  /** Claw 会话使用的 API 配置组（留空 = 跟随 IDE 当前组）。 */
  clawConfigGroupId: '',
  /** Claw 会话使用的模型（留空 = 组的默认模型）。 */
  clawModelId: '',
  /** Agent 执行浏览器自动化时自动显示内置浏览器窗口（默认开，不抢焦点）。 */
  browserAutoShow: true,
  /** 电脑操控（Computer Use）总开关。默认关：关闭时既不启动 helper，也不把
   *  computer_* 工具暴露给模型。 */
  computerUseEnabled: false,
  /** 追加的敏感应用黑名单（内置黑名单始终生效；按窗口名/进程名子串匹配）。 */
  computerUseAppDenylist: [] as string[],
  /** true = 只允许 computerUseAppAllowlist 里的应用（公司/演示环境用）。 */
  computerUseAllowlistMode: false,
  computerUseAppAllowlist: [] as string[],
  /** 是否允许子智能体使用电脑操控（默认禁止：子代理无人监督）。 */
  computerUseInSubagent: false,
  /** 「OurCode 正在操作」覆盖层（红框 + Esc 提示）。 */
  computerUseShowOverlay: true,
  /** 单次观察的树节点上限（默认 300）。 */
  computerUseMaxNodes: 300,
  /** 动作后等待 UI 稳定的起始毫秒数（默认 300）。 */
  computerUsePostActionMs: 300,
  /** 截图帧保留分钟数（默认 30）。 */
  computerUseKeepFramesMin: 30,
  /** 自定义提示词覆盖表（空 = 全部使用内置默认）。 */
  customPrompts: {} as CustomPromptOverrides,
}

// Free model keywords
export const FREE_MODEL_KEYWORDS = ['free', 'gpt-3.5', 'llama', 'mistral', 'gemma']

// Marker on the assistant message shown when the agent loop exhausts its
// tool-call budget; the UI renders a "继续" button for messages starting with it.
export const EXHAUSTED_MARKER = '[已达到最大工具调用轮数'

// localStorage prefix for the per-project "always allow this tool" allowlist.
// Key = TOOL_ALLOWLIST_PREFIX + projectPath, value = JSON array of tool names.
export const TOOL_ALLOWLIST_PREFIX = 'ourcode-tool-allowlist:'

// localStorage prefix for the per-project "always deny this tool" denylist.
// Key = TOOL_DENYLIST_PREFIX + projectPath, value = JSON array of tool names.
// 命中即拒绝执行（不弹窗）；危险命令不受其影响（始终弹确认）。
export const TOOL_DENYLIST_PREFIX = 'ourcode-tool-denylist:'

// Agent 提问（ask_user_question / 计划模式防空转提问）的自动继续倒计时。
// 权限审批与计划审批没有超时（永远等待用户决策）。
export const QUESTION_AUTO_CONTINUE_MS = 5 * 60_000

// Known model metadata (context window, vision, function call)
export const MODEL_METADATA: Record<string, { contextWindow: number; vision: boolean; functionCall: boolean }> = {
  // OpenAI
  'gpt-4o': { contextWindow: 128000, vision: true, functionCall: true },
  'gpt-4o-mini': { contextWindow: 128000, vision: true, functionCall: true },
  'gpt-4-turbo': { contextWindow: 128000, vision: true, functionCall: true },
  'gpt-4-turbo-preview': { contextWindow: 128000, vision: false, functionCall: true },
  'gpt-4': { contextWindow: 8192, vision: false, functionCall: true },
  'gpt-3.5-turbo': { contextWindow: 16385, vision: false, functionCall: true },
  'o1': { contextWindow: 200000, vision: true, functionCall: true },
  'o1-mini': { contextWindow: 128000, vision: false, functionCall: false },
  'o3-mini': { contextWindow: 200000, vision: false, functionCall: true },
  // Anthropic
  'claude-sonnet-4-20250514': { contextWindow: 200000, vision: true, functionCall: true },
  'claude-3-7-sonnet-20250219': { contextWindow: 200000, vision: true, functionCall: true },
  'claude-3-5-sonnet-20241022': { contextWindow: 200000, vision: true, functionCall: true },
  'claude-3-5-sonnet-20240620': { contextWindow: 200000, vision: true, functionCall: true },
  'claude-3-5-haiku-20241022': { contextWindow: 200000, vision: true, functionCall: true },
  'claude-3-opus-20240229': { contextWindow: 200000, vision: true, functionCall: true },
  'claude-3-sonnet-20240229': { contextWindow: 200000, vision: true, functionCall: true },
  'claude-3-haiku-20240307': { contextWindow: 200000, vision: true, functionCall: true },
  // DeepSeek — V4 系列原生支持最高 1M token 上下文，默认按 200K 计入，
  // 避免 trimHistoryForContext 把预算压到 51K 导致 agent 中途丢上下文
  // 而反复重读文件、拉长工具调用轮数（每轮重发全量历史 → 总 token 爆炸）。
  'deepseek-chat': { contextWindow: 200000, vision: false, functionCall: true },
  'deepseek-coder': { contextWindow: 200000, vision: false, functionCall: false },
  'deepseek-reasoner': { contextWindow: 200000, vision: false, functionCall: false },
  // API 拉取的 V4 命名（deepseek-v4-flash / deepseek-v4-reasoner …）经
  // lookupModelMetadata 的前缀匹配落到这里，否则会回退默认 128K。
  'deepseek-v4': { contextWindow: 200000, vision: false, functionCall: true },
  // Gemini
  'gemini-1.5-pro': { contextWindow: 2000000, vision: true, functionCall: true },
  'gemini-1.5-flash': { contextWindow: 1000000, vision: true, functionCall: true },
  'gemini-2.0-flash': { contextWindow: 1000000, vision: true, functionCall: true },
  // Groq
  'llama3-70b-8192': { contextWindow: 8192, vision: false, functionCall: false },
  'mixtral-8x7b-32768': { contextWindow: 32768, vision: false, functionCall: false },
  'llama-3.1-70b-versatile': { contextWindow: 131072, vision: false, functionCall: true },
  'llama-3.1-8b-instant': { contextWindow: 131072, vision: false, functionCall: true },
}

/** Look up metadata for a model by exact ID or by prefix matching */
export function lookupModelMetadata(modelId: string): { contextWindow: number; vision: boolean; functionCall: boolean } | undefined {
  if (MODEL_METADATA[modelId]) return MODEL_METADATA[modelId]
  const parts = modelId.split('-')
  if (parts.length >= 2) {
    const prefix = parts.slice(0, 2).join('-')
    if (MODEL_METADATA[prefix]) return MODEL_METADATA[prefix]
  }
  return undefined
}

// Language map by file extension
export const LANGUAGE_MAP: Record<string, string> = {
  // JavaScript / TypeScript
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  // Python
  py: 'python',
  pyw: 'python',
  pyi: 'python',
  // Ruby
  rb: 'ruby',
  erb: 'erb',
  // Java / Kotlin / Scala
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  scala: 'scala',
  // Swift / Objective-C
  swift: 'swift',
  m: 'objective-c',
  mm: 'objective-c',
  // Go
  go: 'go',
  // Rust
  rs: 'rust',
  // C / C++
  c: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  h: 'c',
  hpp: 'cpp',
  hxx: 'cpp',
  // C#
  cs: 'csharp',
  csx: 'csharp',
  // PHP
  php: 'php',
  // Web
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'less',
  // Frontend frameworks
  vue: 'html',
  svelte: 'html',
  astro: 'html',
  // Data / Config
  json: 'json',
  jsonc: 'json',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  env: 'plaintext',
  // Documentation
  md: 'markdown',
  mdx: 'markdown',
  rst: 'restructuredtext',
  txt: 'plaintext',
  // Shell
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  fish: 'shell',
  ps1: 'powershell',
  bat: 'bat',
  cmd: 'bat',
  // SQL
  sql: 'sql',
  // Dockerfile
  dockerfile: 'dockerfile',
  // Lua
  lua: 'lua',
  // R
  r: 'r',
  // Haskell
  hs: 'haskell',
  lhs: 'haskell',
  // Elixir / Erlang
  ex: 'elixir',
  exs: 'elixir',
  erl: 'erlang',
  // Dart
  dart: 'dart',
  // Perl
  pl: 'perl',
  pm: 'perl',
  // Groovy
  groovy: 'groovy',
  gradle: 'groovy',
  // Protobuf / GraphQL
  proto: 'protobuf',
  graphql: 'graphql',
  gql: 'graphql',
  // Prisma
  prisma: 'prisma',
  // TOML / INI variants
  lock: 'plaintext',
  // Editor config
  editorconfig: 'properties',
  gitignore: 'plaintext',
  gitattributes: 'plaintext',
}

/** Default title of a brand-new session — replaced by an auto-generated title
 *  after the first message, and never overwritten once the user renames.
 *  （原定义于 chatStore，为让纯派生模块免于依赖大 store 而移至共享常量。） */
export const DEFAULT_SESSION_TITLE = '新对话'
