import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { IPC_CHANNELS } from '../shared/constants'
import type { AgentTerminalRun, ClawChannelConfig, ClawChannelId, TerminalRunSnapshot } from '../shared/types'
import type { HostedFetchInput, HostedFetchResult, WebSearchInput, WebSearchResult } from '../shared/webTools'

// Expose protected methods that allow the renderer process to use
// ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('electronAPI', {
  // File System
  readFile: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_READ_FILE, path),
  writeFile: (path: string, content: string, encoding: string, hasBom?: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_WRITE_FILE, path, content, encoding, hasBom),
  openFileStream: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_OPEN_STREAM, path),
  readFileChunk: (id: number) => ipcRenderer.invoke(IPC_CHANNELS.FS_READ_CHUNK, id),
  readFileChunkBatch: (id: number, maxBytes?: number) => ipcRenderer.invoke(IPC_CHANNELS.FS_READ_CHUNK_BATCH, id, maxBytes),
  closeFileStream: (id: number) => ipcRenderer.invoke(IPC_CHANNELS.FS_CLOSE_STREAM, id),
  openWriteStream: (path: string, encoding: string, hasBom?: boolean) => ipcRenderer.invoke(IPC_CHANNELS.FS_OPEN_WRITE_STREAM, path, encoding, hasBom),
  writeChunk: (id: number, chunk: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_WRITE_CHUNK, id, chunk),
  closeWriteStream: (id: number) => ipcRenderer.invoke(IPC_CHANNELS.FS_CLOSE_WRITE_STREAM, id),
  abortWriteStream: (id: number) => ipcRenderer.invoke(IPC_CHANNELS.FS_ABORT_WRITE_STREAM, id),
  listDir: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_LIST_DIR, path),
  createFile: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_CREATE_FILE, path),
  createDir: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_CREATE_DIR, path),
  rename: (oldPath: string, newPath: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.FS_RENAME, oldPath, newPath),
  delete: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_DELETE, path),
  stat: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_STAT, path),
  authorize: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_AUTHORIZE, path),
  // 「打开即信任」：用户在工作区打开/激活一个项目时，渲染层调此通道把该项目
  // 注册为受信任根（持久化信任 + 会话 allowlist）。只应由用户发起的打开流程调用。
  openProject: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_OPEN_PROJECT, path),
  watch: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_WATCH, path),
  unwatch: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_UNWATCH, path),
  // Workspace trust. authorize() now reports whether the path was accepted;
  // trustRequest() is what raises the native confirmation.
  trustRequest: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.TRUST_REQUEST, path),
  // One-time READ permission for a chat attachment outside the workspace —
  // same native-dialog consent as trustRequest, but scoped to one file/folder
  // (or the session, via the dialog's own choices). `mode` is the session's
  // project edit mode and only shapes which dialog is shown.
  requestFileTrust: (path: string, mode?: string) => ipcRenderer.invoke(IPC_CHANNELS.TRUST_REQUEST_FILE, path, mode),
  // Session-wide read policy for 完全访问 — armed ONLY by a native confirmation.
  armReadPolicy: () => ipcRenderer.invoke(IPC_CHANNELS.TRUST_ARM_READ_POLICY),
  // Withdraw the session-wide read policy when the session leaves full access.
  disarmReadPolicy: () => ipcRenderer.invoke(IPC_CHANNELS.TRUST_DISARM_READ_POLICY),
  trustStatus: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.TRUST_STATUS, path),
  trustRevoke: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.TRUST_REVOKE, path),
  openInFinder: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_OPEN_IN_FINDER, path),
  copyPath: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_COPY_PATH, path),
  copy: (src: string, dest: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_COPY, src, dest),
  move: (src: string, dest: string) => ipcRenderer.invoke(IPC_CHANNELS.FS_MOVE, src, dest),

  // Hot-exit backups
  saveBackup: (filePath: string, content: string, encoding: string, hasBom?: boolean) =>
    ipcRenderer.invoke('backup:save', filePath, content, encoding, hasBom),
  listBackups: () => ipcRenderer.invoke('backup:list'),
  readBackup: (filePath: string) => ipcRenderer.invoke('backup:read', filePath),
  deleteBackup: (filePath: string) => ipcRenderer.invoke('backup:delete', filePath),
  clearBackups: () => ipcRenderer.invoke('backup:clearAll'),

  // LSP
  lspStart: (uri: string, command: string, args: string[], cwd: string, languageId: string, text: string) =>
    ipcRenderer.invoke('lsp:start', uri, command, args, cwd, languageId, text),
  lspDidChange: (uri: string, version: number, text: string) =>
    ipcRenderer.invoke('lsp:didChange', uri, version, text),
  lspStop: (uri: string) => ipcRenderer.invoke('lsp:stop', uri),
  onLspDiagnostics: (callback: (payload: { uri: string; diagnostics: Array<Record<string, unknown>> }) => void) => {
    const listener = (_event: any, payload: any) => callback(payload)
    ipcRenderer.on('lsp:diagnostics', listener)
    return () => { ipcRenderer.removeListener('lsp:diagnostics', listener) }
  },

  // Debug Adapter Protocol
  debugStart: (command: string, args: string[], cwd: string, launchConfig: Record<string, unknown>, breakpoints: Array<{ path: string; line: number }>) =>
    ipcRenderer.invoke('debug:start', command, args, cwd, launchConfig, breakpoints),
  debugSetBreakpoints: (path: string, lines: number[]) => ipcRenderer.invoke('debug:setBreakpoints', path, lines),
  debugContinue: () => ipcRenderer.invoke('debug:continue'),
  debugPause: () => ipcRenderer.invoke('debug:pause'),
  debugStepOver: () => ipcRenderer.invoke('debug:stepOver'),
  debugStepInto: () => ipcRenderer.invoke('debug:stepInto'),
  debugStepOut: () => ipcRenderer.invoke('debug:stepOut'),
  debugStop: () => ipcRenderer.invoke('debug:stop'),
  onDebugEvent: (event: 'stopped' | 'output' | 'terminated', callback: (body: Record<string, unknown>) => void) => {
    const listener = (_e: any, body: any) => callback(body)
    ipcRenderer.on(`debug:${event}`, listener)
    return () => { ipcRenderer.removeListener(`debug:${event}`, listener) }
  },
  onFileChanged: (callback: (path: string) => void) => {
    const listener = (_event: any, path: string) => callback(path)
    ipcRenderer.on(IPC_CHANNELS.FS_FILE_CHANGED, listener)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.FS_FILE_CHANGED, listener)
    }
  },

  // File preview — push live (unsaved) HTML content into the ourcode-file://
  // protocol's buffer so the preview iframe shows edits without a save
  setPreviewContent: (path: string, content: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.PREVIEW_SET, path, content),
  clearPreviewContent: (path: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.PREVIEW_CLEAR, path),

  // Store
  getConfigGroups: () => ipcRenderer.invoke(IPC_CHANNELS.STORE_GET_CONFIG_GROUPS),
  saveConfigGroup: (group: any) => ipcRenderer.invoke(IPC_CHANNELS.STORE_SAVE_CONFIG_GROUP, group),
  deleteConfigGroup: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.STORE_DELETE_CONFIG_GROUP, id),
  getSessions: (mode?: 'main' | 'office' | 'wechat', opts?: { withMessages?: boolean }) =>
    ipcRenderer.invoke(IPC_CHANNELS.STORE_GET_SESSIONS, mode, opts),
  getSessionMessages: (sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.STORE_GET_SESSION_MESSAGES, sessionId),
  saveSession: (session: any) => ipcRenderer.invoke(IPC_CHANNELS.STORE_SAVE_SESSION, session),
  saveSessionMeta: (session: any) => ipcRenderer.invoke(IPC_CHANNELS.STORE_SAVE_SESSION_META, session),
  deleteSession: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.STORE_DELETE_SESSION, id),
  getSubagentRuns: (sessionIds: string[]) => ipcRenderer.invoke('store:getSubagentRuns', sessionIds),
  saveSubagentRun: (toolCallId: string, record: any) => ipcRenderer.invoke('store:saveSubagentRun', toolCallId, record),
  getPreferences: () => ipcRenderer.invoke(IPC_CHANNELS.STORE_GET_PREFERENCES),
  savePreferences: (prefs: any) => ipcRenderer.invoke(IPC_CHANNELS.STORE_SAVE_PREFERENCES, prefs),
  resetAll: () => ipcRenderer.invoke('store:resetAll'),

  // Usage statistics
  recordUsage: (events: any[]) => ipcRenderer.invoke(IPC_CHANNELS.USAGE_RECORD, events),
  getUsageSummary: (rangeDays?: number) => ipcRenderer.invoke(IPC_CHANNELS.USAGE_SUMMARY, rangeDays),
  clearUsage: () => ipcRenderer.invoke(IPC_CHANNELS.USAGE_CLEAR),

  // LLM response cache
  llmCacheGet: (key: string) => ipcRenderer.invoke(IPC_CHANNELS.LLM_CACHE_GET, key),
  llmCachePut: (entry: { key: string; provider: string; model: string; response: string; tokensIn: number; tokensOut: number }) =>
    ipcRenderer.invoke(IPC_CHANNELS.LLM_CACHE_PUT, entry),
  llmCacheClear: () => ipcRenderer.invoke(IPC_CHANNELS.LLM_CACHE_CLEAR),

  // Crypto (Export/Import)
  encryptForExport: (text: string, password: string) => ipcRenderer.invoke('crypto:encryptForExport', text, password),
  decryptForImport: (encryptedData: string, password: string) => ipcRenderer.invoke('crypto:decryptForImport', encryptedData, password),

  // Dialog
  openFolder: () => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_OPEN_FOLDER),
  openFile: () => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_OPEN_FILE),
  saveFile: (defaultPath?: string) => ipcRenderer.invoke(IPC_CHANNELS.DIALOG_SAVE_FILE, defaultPath),

  // Drag & drop — resolve the absolute path of a file dropped from the OS
  // (renderer can't read File.path directly; webUtils must run in preload)
  getPathForFile: (file: File) => webUtils.getPathForFile(file),

  // Window
  minimize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MINIMIZE),
  maximize: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_MAXIMIZE),
  close: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_CLOSE),
  isMaximized: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_IS_MAXIMIZED),
  openDevTools: () => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_OPEN_DEV_TOOLS),
  openNewWindow: () => ipcRenderer.invoke('window:openNewWindow'),
  // 「一人公司」：打开独立办公室窗口（office 模式）。
  openOfficeWindow: () => ipcRenderer.invoke('window:openOfficeWindow'),
  // 本窗口是否为办公室模式：主进程通过 webPreferences.additionalArguments
  // 注入 '--office-mode'（沙箱 preload 可读 process.argv，同步可用）。
  isOfficeMode: process.argv.includes('--office-mode'),
  // 宿主平台（win32/darwin/linux）：与主进程给 run_command 选 shell 用的是
  // 同一个值，同步暴露，渲染层拼工具描述/提示词时不用发一次 IPC。
  platform: process.platform,
  onMaximized: (callback: (isMaximized: boolean) => void) => {
    const listener = (_event: any, isMaximized: boolean) => callback(isMaximized)
    ipcRenderer.on('window:maximized', listener)
    return () => {
      ipcRenderer.removeListener('window:maximized', listener)
    }
  },

  // OS-level notification (used for session events while the window is unfocused)
  showSystemNotification: (title: string, body: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.NOTIFICATION_SHOW, { title, body }),

  // Terminal
  termCreate: (id: string, cwd?: string) => ipcRenderer.invoke(IPC_CHANNELS.TERM_CREATE, id, cwd),
  termWrite: (id: string, data: string) => ipcRenderer.invoke(IPC_CHANNELS.TERM_WRITE, id, data),
  termResize: (id: string, cols: number, rows: number) => ipcRenderer.invoke(IPC_CHANNELS.TERM_RESIZE, id, cols, rows),
  termDispose: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.TERM_DISPOSE, id),
  // Agent-owned runs: started/inspected/stopped through the same pty layer the
  // integrated terminal uses, so a dev server survives past one tool call.
  termRunAgent: (id: string, command: string, cwd?: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.TERM_RUN_AGENT, id, command, cwd),
  termOutput: (id: string, tailChars?: number): Promise<TerminalRunSnapshot | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.TERM_OUTPUT, id, tailChars),
  termKill: (id: string) => ipcRenderer.invoke(IPC_CHANNELS.TERM_KILL, id),
  termAttach: (id: string): Promise<{ command: string; running: boolean; output: string } | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.TERM_ATTACH, id),
  termList: (): Promise<AgentTerminalRun[]> => ipcRenderer.invoke(IPC_CHANNELS.TERM_LIST),
  onTermData: (id: string, callback: (data: string) => void) => {
    const channel = `${IPC_CHANNELS.TERM_DATA}:${id}`
    const listener = (_event: any, data: string) => callback(data)
    ipcRenderer.on(channel, listener)
    return () => { ipcRenderer.removeListener(channel, listener) }
  },
  onTermExit: (id: string, callback: (code: number) => void) => {
    const channel = `${IPC_CHANNELS.TERM_EXIT}:${id}`
    const listener = (_event: any, code: number) => callback(code)
    ipcRenderer.on(channel, listener)
    return () => { ipcRenderer.removeListener(channel, listener) }
  },

  // Search
  searchInFiles: (dirPath: string, query: string, options?: { caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean; filePattern?: string; excludeFolders?: string; mode?: 'files' | 'content'; maxResults?: number; includeIgnored?: boolean }) =>
    ipcRenderer.invoke(IPC_CHANNELS.SEARCH_IN_FILES, dirPath, query, options),
  searchFiles: (dirPath: string, query: string) => ipcRenderer.invoke('search:files', dirPath, query),

  // Git
  gitExec: (cwd: string, args: string[], input?: string) => ipcRenderer.invoke(IPC_CHANNELS.GIT_EXEC, cwd, args, input),
  // Git with untrimmed stdout (byte-exact blob reads for the central diff)
  gitExecRaw: (cwd: string, args: string[], input?: string) => ipcRenderer.invoke(IPC_CHANNELS.GIT_EXEC_RAW, cwd, args, input),

  // GitHub CLI — PR workflow through the locally installed `gh` (its own
  // credentials, no account built into the app)
  ghExec: (cwd: string, args: string[]) => ipcRenderer.invoke(IPC_CHANNELS.GH_EXEC, cwd, args),
  ghStatus: (cwd: string) => ipcRenderer.invoke(IPC_CHANNELS.GH_STATUS, cwd),

  // Agent browser session — one shared http(s) page the assistant can drive
  browserNavigate: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_NAVIGATE, url),
  browserState: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_STATE),
  browserConsole: (clear?: boolean) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_CONSOLE, clear),
  browserPageText: (maxChars?: number) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_PAGE_TEXT, maxChars),
  browserScreenshot: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SCREENSHOT),
  browserSnapshot: (maxNodes?: number) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_SNAPSHOT, maxNodes),
  browserAct: (action: string, opts?: Record<string, unknown>) =>
    ipcRenderer.invoke(IPC_CHANNELS.BROWSER_ACT, action, opts),
  browserHistory: (step: 'back' | 'forward' | 'reload') => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_HISTORY, step),
  browserSetVisible: (visible: boolean) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_VISIBLE, visible),
  browserClose: () => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_CLOSE),
  onBrowserEvent: (callback: (payload: unknown) => void) => {
    const listener = (_event: any, payload: any) => callback(payload)
    ipcRenderer.on(IPC_CHANNELS.BROWSER_EVENT, listener)
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.BROWSER_EVENT, listener) }
  },

  // Computer Use（桌面应用操控）— observe/act on native windows through the
  // helper process. Every call is refused by the main process unless the user
  // turned the feature on; see docs/COMPUTER_USE.md.
  computerStatus: () => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_STATUS),
  computerListApps: (owner?: string) => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_LIST_APPS, owner),
  computerGetState: (request: Record<string, unknown>) => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_GET_STATE, request),
  computerAction: (request: Record<string, unknown>) => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_ACTION, request),
  computerScreenshot: (request: Record<string, unknown>) => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_SCREENSHOT, request),
  computerRunSteps: (request: Record<string, unknown>) => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_RUN_STEPS, request),
  computerStop: (owner?: string) => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_STOP, owner),
  computerReset: (owner?: string) => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_RESET, owner),
  computerAudit: (limit?: number) => ipcRenderer.invoke(IPC_CHANNELS.COMPUTER_AUDIT, limit),
  onComputerEvent: (callback: (payload: unknown) => void) => {
    const listener = (_event: any, payload: any) => callback(payload)
    ipcRenderer.on(IPC_CHANNELS.COMPUTER_EVENT, listener)
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.COMPUTER_EVENT, listener) }
  },

  // Shell
  shellExec: (command: string, cwd?: string, options?: { timeoutMs?: number; requestId?: string }) => ipcRenderer.invoke(IPC_CHANNELS.SHELL_EXEC, command, cwd, options),
  shellKill: (requestId: string) => ipcRenderer.invoke(IPC_CHANNELS.SHELL_KILL, requestId),

  // Tool-output spill store — oversized tool results page through read_file
  spillSave: (sessionId: string, text: string) => ipcRenderer.invoke('spill:save', sessionId, text),
  spillDeleteSession: (sessionId: string) => ipcRenderer.invoke('spill:deleteSession', sessionId),

  // Model wire log (renderer emits, main process appends)
  wireLogAppend: (sessionId: string, line: string) => ipcRenderer.invoke('log:wireAppend', sessionId, line),
  wireLogDeleteSession: (sessionId: string) => ipcRenderer.invoke('log:deleteSession', sessionId),
  wireLogOpenDir: () => ipcRenderer.invoke('log:openDir'),

  // Web tools (web_search / read_url): search providers + SSRF-checked fetch
  webFetch: (url: string, options?: { timeoutMs?: number; maxBytes?: number }) =>
    ipcRenderer.invoke('web:fetch', url, options),
  webSearch: (input: WebSearchInput): Promise<WebSearchResult> =>
    ipcRenderer.invoke('web:search', input),
  webFetchHosted: (input: HostedFetchInput): Promise<HostedFetchResult> =>
    ipcRenderer.invoke('web:fetchHosted', input),

  // LLM HTTP bridge — main-process net.fetch (no CORS), supports streaming
  llmHttp: (req: {
    id: string
    url: string
    method?: string
    headers?: Record<string, string>
    body?: string
    stream?: boolean
    timeoutMs?: number
    /** Skip TLS certificate verification for this request (unsaved draft configs). */
    skipTlsVerify?: boolean
  }) => ipcRenderer.invoke('llm:http', req),
  llmHttpAbort: (id: string) => ipcRenderer.send('llm:httpAbort', id),
  onLlmHttpHeaders: (callback: (payload: { id: string; ok: boolean; status: number; statusText: string; headers: Record<string, string> }) => void) => {
    const listener = (_event: any, payload: any) => callback(payload)
    ipcRenderer.on('llm:httpHeaders', listener)
    return () => { ipcRenderer.removeListener('llm:httpHeaders', listener) }
  },
  onLlmHttpChunk: (callback: (payload: { id: string; data: string }) => void) => {
    const listener = (_event: any, payload: any) => callback(payload)
    ipcRenderer.on('llm:httpChunk', listener)
    return () => { ipcRenderer.removeListener('llm:httpChunk', listener) }
  },
  onLlmHttpDone: (callback: (payload: { id: string }) => void) => {
    const listener = (_event: any, payload: any) => callback(payload)
    ipcRenderer.on('llm:httpDone', listener)
    return () => { ipcRenderer.removeListener('llm:httpDone', listener) }
  },
  onLlmHttpError: (callback: (payload: { id: string; message: string }) => void) => {
    const listener = (_event: any, payload: any) => callback(payload)
    ipcRenderer.on('llm:httpError', listener)
    return () => { ipcRenderer.removeListener('llm:httpError', listener) }
  },

  // Memories
  memoryList: () => ipcRenderer.invoke('memory:list'),
  memoryAdd: (content: string, scope?: string, projectPath?: string) =>
    ipcRenderer.invoke('memory:add', content, scope, projectPath),
  memoryDelete: (id: string) => ipcRenderer.invoke('memory:delete', id),

  // Workflows
  workflowList: () => ipcRenderer.invoke('workflow:list'),
  workflowAdd: (workflow: { name: string; description?: string; prompt: string }) => ipcRenderer.invoke('workflow:add', workflow),
  workflowDelete: (id: string) => ipcRenderer.invoke('workflow:delete', id),

  // Checkpoints
  checkpointList: (sessionId: string) => ipcRenderer.invoke('checkpoint:list', sessionId),
  checkpointCreate: (checkpoint: any) => ipcRenderer.invoke('checkpoint:create', checkpoint),
  checkpointFileContent: (checkpointId: string, filePath: string) =>
    ipcRenderer.invoke('checkpoint:fileContent', checkpointId, filePath),
  checkpointDelete: (sessionId: string) => ipcRenderer.invoke('checkpoint:delete', sessionId),
  checkpointRevert: (checkpointId: string) => ipcRenderer.invoke('checkpoint:revert', checkpointId),
  checkpointListReverted: (sessionId: string) => ipcRenderer.invoke('checkpoint:listReverted', sessionId),
  checkpointRestore: (sessionId: string, filePaths: string[]) => ipcRenderer.invoke('checkpoint:restore', sessionId, filePaths),
  checkpointGetRevertedRecord: (sessionId: string, filePath: string) => ipcRenderer.invoke('checkpoint:getRevertedRecord', sessionId, filePath),
  // Whole-tree checkpoints (directory deletes, command side effects, MCP writes)
  checkpointWorkspaceCreate: (input: any) => ipcRenderer.invoke('checkpoint:workspaceCreate', input),
  checkpointWorkspaceList: (sessionId: string) => ipcRenderer.invoke('checkpoint:workspaceList', sessionId),
  checkpointWorkspaceGet: (id: string) => ipcRenderer.invoke('checkpoint:workspaceGet', id),
  checkpointWorkspaceUpdate: (id: string, patch: any) => ipcRenderer.invoke('checkpoint:workspaceUpdate', id, patch),
  checkpointWorkspaceDiff: (id: string, paths?: string[]) => ipcRenderer.invoke('checkpoint:workspaceDiff', id, paths),
  checkpointWorkspaceRestore: (id: string, opts?: { paths?: string[]; force?: boolean }) => ipcRenderer.invoke('checkpoint:workspaceRestore', id, opts),
  checkpointWorkspaceRestoreBefore: (sessionId: string, toolCallId: string) => ipcRenderer.invoke('checkpoint:workspaceRestoreBefore', sessionId, toolCallId),
  checkpointWorkspaceRestoreTask: (taskId: string) => ipcRenderer.invoke('checkpoint:workspaceRestoreTask', taskId),
  checkpointWorkspaceTaskStart: (projectPath: string, sessionId: string, taskId: string) =>
    ipcRenderer.invoke('checkpoint:workspaceTaskStart', projectPath, sessionId, taskId),
  // Baseline ("回到初始状态"): one per project, never pruned.
  checkpointWorkspaceBaseline: (projectPath: string, sessionId?: string, opts?: { force?: boolean }) =>
    ipcRenderer.invoke('checkpoint:workspaceBaseline', projectPath, sessionId, opts),
  checkpointWorkspaceRestoreBaseline: (projectPath: string, opts?: { paths?: string[] }) =>
    ipcRenderer.invoke('checkpoint:workspaceRestoreBaseline', projectPath, opts),
  checkpointWorkspaceDelete: (sessionId: string) => ipcRenderer.invoke('checkpoint:workspaceDelete', sessionId),
  checkpointWorkspaceDiscard: (id: string) => ipcRenderer.invoke('checkpoint:workspaceDiscard', id),

  // 越界访问审计（C 档）：工作区外的写入不在回退范围，至少要留账可查。
  fsOutsideAccess: (opts?: { clear?: boolean }) => ipcRenderer.invoke('fs:outsideAccess', opts),

  // 远端动作审计（git push / publish / deploy）：写远端，本地回退不到。
  shellRemoteActions: (opts?: { clear?: boolean }) => ipcRenderer.invoke('shell:remoteActions', opts),

  // MCP
  mcpListTools: () => ipcRenderer.invoke('mcp:listTools'),
  mcpCallTool: (server: string, toolName: string, args: Record<string, any>) =>
    ipcRenderer.invoke('mcp:callTool', server, toolName, args),
  mcpReload: (rootPath: string) => ipcRenderer.invoke('mcp:reload', rootPath),
  mcpGetConfig: (rootPath: string) => ipcRenderer.invoke('mcp:getConfig', rootPath),
  mcpSaveConfig: (rootPath: string, config: { mcpServers: Record<string, any> }, file?: string | null) =>
    ipcRenderer.invoke('mcp:saveConfig', rootPath, config, file),
  mcpGetGlobalConfig: () => ipcRenderer.invoke('mcp:getGlobalConfig'),
  mcpSaveGlobalConfig: (config: { mcpServers: Record<string, any> }) =>
    ipcRenderer.invoke('mcp:saveGlobalConfig', config),
  mcpToolDefinitions: (rootPath?: string) => ipcRenderer.invoke('mcp:toolDefinitions', rootPath),
  mcpListResources: () => ipcRenderer.invoke('mcp:listResources'),
  mcpReadResource: (server: string, uri: string) => ipcRenderer.invoke('mcp:readResource', server, uri),
  mcpListPrompts: () => ipcRenderer.invoke('mcp:listPrompts'),
  mcpGetPrompt: (server: string, name: string, args?: Record<string, any>) =>
    ipcRenderer.invoke('mcp:getPrompt', server, name, args),
  mcpStatus: (rootPath?: string) => ipcRenderer.invoke('mcp:status', rootPath),

  // App
  getPath: (name: string) => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_PATH, name),
  ensureDefaultProject: (mode?: string) => ipcRenderer.invoke('app:ensureDefaultProject', mode),
  getPlatform: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_PLATFORM),
  resolveEnvVar: (name: string) => ipcRenderer.invoke(IPC_CHANNELS.APP_RESOLVE_ENV_VAR, name),
  getVersion: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_VERSION),
  getLocale: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_LOCALE),

  // Speech-to-text: mic audio → OpenAI-compatible /audio/transcriptions.
  // Goes through the main process so the key stays out of the sandboxed page
  // and CORS cannot block local whisper servers.
  speechTranscribe: (payload: {
    endpoint: string
    apiKey?: string
    model?: string
    language?: string
    audioBase64: string
    mime?: string
  }) => ipcRenderer.invoke('speech:transcribe', payload),

  /** 探测本地 whisper 服务：返回仍然存活的端点，保持传入顺序。 */
  speechProbe: (urls: string[]) => ipcRenderer.invoke('speech:probe', urls),

  /** 内置 whisper 引擎状态（是否随包分发、模型名、是否已启动）。不拉起进程。 */
  speechEngine: () => ipcRenderer.invoke('speech:engine'),

  // Auto Update
  checkForUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_CHECK),
  downloadUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_DOWNLOAD),
  installUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_INSTALL),
  setUpdateFeedUrl: (url: string) => ipcRenderer.invoke(IPC_CHANNELS.UPDATE_SET_FEED_URL, url),
  onUpdateStatus: (callback: (status: { state: string; source?: 'auto' | 'manual'; version?: string; releaseNotes?: string; releaseDate?: string; message?: string }) => void) => {
    const listener = (_event: any, status: any) => callback(status)
    ipcRenderer.on(IPC_CHANNELS.UPDATE_STATUS, listener)
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.UPDATE_STATUS, listener) }
  },
  onUpdateProgress: (callback: (progress: { percent: number; bytesPerSecond: number; transferred: number; total: number }) => void) => {
    const listener = (_event: any, progress: any) => callback(progress)
    ipcRenderer.on(IPC_CHANNELS.UPDATE_PROGRESS, listener)
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.UPDATE_PROGRESS, listener) }
  },

  // ── Claw 渠道接入 ────────────────────────────────────────────────────────
  // 主进程只管进程、接入控制与事件中继；渠道协议（含各平台的签名/加密）在
  // 每渠道一个的网关子进程内。
  getClawStatus: () => ipcRenderer.invoke(IPC_CHANNELS.CLAW_GET_STATUS),
  getClawChannels: () => ipcRenderer.invoke(IPC_CHANNELS.CLAW_GET_CHANNELS),
  saveClawChannel: (config: ClawChannelConfig) => ipcRenderer.invoke(IPC_CHANNELS.CLAW_SAVE_CHANNEL, config),
  setClawChannelEnabled: (id: ClawChannelId, enabled: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.CLAW_SET_CHANNEL_ENABLED, id, enabled),
  setClawMasterEnabled: (enabled: boolean) => ipcRenderer.invoke(IPC_CHANNELS.CLAW_SET_ENABLED, enabled),
  clawStartLogin: (id: ClawChannelId) => ipcRenderer.invoke(IPC_CHANNELS.CLAW_START_LOGIN, id),
  clawSubmitVerifyCode: (id: ClawChannelId, code: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.CLAW_SUBMIT_VERIFY_CODE, id, code),
  clawSendText: (id: ClawChannelId, to: string, text: string, clientMsgId?: string, contextToken?: string, final?: boolean) =>
    ipcRenderer.invoke(IPC_CHANNELS.CLAW_SEND_TEXT, id, to, text, clientMsgId, contextToken, final),
  clawLogout: (id: ClawChannelId) => ipcRenderer.invoke(IPC_CHANNELS.CLAW_LOGOUT, id),
  // Claw Agent 状态（沙盒/工作区/审批模式/模型/记忆）与工作区信任注册
  getClawAgentState: () => ipcRenderer.invoke(IPC_CHANNELS.CLAW_GET_AGENT_STATE),
  saveClawAgentState: (state: unknown) => ipcRenderer.invoke(IPC_CHANNELS.CLAW_SAVE_AGENT_STATE, state),
  clawGrantWorkspace: (path: string) => ipcRenderer.invoke(IPC_CHANNELS.CLAW_GRANT_WORKSPACE, path),
  clawUpdateSessionMode: (sessionId: string, mode: 'main' | 'office' | 'claw') =>
    ipcRenderer.invoke(IPC_CHANNELS.CLAW_UPDATE_SESSION_MODE, sessionId, mode),
  onClawEvent: (callback: (event: unknown) => void) => {
    const listener = (_event: any, payload: any) => callback(payload)
    ipcRenderer.on(IPC_CHANNELS.CLAW_EVENT, listener)
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.CLAW_EVENT, listener) }
  },
  // Claw Agent × 一人公司：观察（快照）与干预（指令）的中继
  getOfficeSnapshot: () => ipcRenderer.invoke(IPC_CHANNELS.CLAW_GET_OFFICE_SNAPSHOT),
  sendOfficeInstruction: (req: unknown) => ipcRenderer.invoke(IPC_CHANNELS.CLAW_SEND_OFFICE_INSTRUCTION, req),
  pushOfficeStatus: (snapshot: unknown) => ipcRenderer.send(IPC_CHANNELS.OFFICE_PUSH_STATUS, snapshot),
  onOfficeClawInstruction: (callback: (req: unknown) => void) => {
    const listener = (_event: any, payload: any) => callback(payload)
    ipcRenderer.on(IPC_CHANNELS.OFFICE_CLAW_INSTRUCTION, listener)
    return () => { ipcRenderer.removeListener(IPC_CHANNELS.OFFICE_CLAW_INSTRUCTION, listener) }
  },
  replyOfficeClawInstruction: (result: unknown) => ipcRenderer.send(IPC_CHANNELS.OFFICE_CLAW_INSTRUCTION_RESULT, result),
})
