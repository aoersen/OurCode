/**
 * Tool helper functions - actual implementations called by tools
 * These use window.electronAPI to communicate with the main process
 */
import { loadIgnorePatterns, isIgnoredPath } from './context'
import { readFileWithTrust, isUntrustedError } from '@/utils/fileTrust'
import { BINARY_FILE_RE, looksBinaryText } from './binary'
import { pickPrompt } from '@/services/prompts'
import { getActiveToolContext } from './ToolExecutor'
import { registerShellRun, unregisterShellRun } from './shellRuns'
import { v4 as uuidv4 } from 'uuid'
import { useUIStore } from '@/stores/uiStore'
import type { ToolImageResult } from './types'
import type { WebSearchInput } from '@shared/webTools'
import type { BrowserActOptions } from '@shared/types'
import { parseImageDataUrl } from '@/utils/imageAttach'
import {
  branchPushState,
  buildPrBody,
  commentPullRequest,
  createPullRequest,
  fetchGhAvailability,
  formatPullRequestForModel,
  listPullRequests,
  viewPullRequest,
} from '@/services/github'
import {
  DEFAULT_TAIL_CHARS,
  formatRunOutput,
  latestAgentRun,
  listAgentRuns,
  readAgentRun,
  startAgentRun,
  stopAgentRun,
} from '@/services/terminalRuns'

const EXCLUDED_DIRS = ['node_modules', '.git', 'dist', 'build', 'out', '.next', '__pycache__', 'vendor', '.vscode', '.idea']

/** Current workspace root — the in-flight tool call's project takes precedence
 *  (session-bound, matches the agent's own view; the browsed tree may show a
 *  different folder), then the file tree's data attribute when mounted,
 *  falling back to the selected project (the tree only mounts in tree view). */
function workspaceRoot(): string {
  return getActiveToolContext()?.projectPath
    || document.getElementById('file-tree-root')?.getAttribute('data-root-path')
    || useUIStore.getState().rootPath
    || ''
}

/** Load .ourcodeignore patterns once per workspace root */
async function ensureIgnoreLoaded(): Promise<void> {
  const rootPath = workspaceRoot()
  if (rootPath) {
    try { await loadIgnorePatterns(rootPath) } catch { /* ignore */ }
  }
}

// The read_file tool advertises "Max 2000 lines, 50KB" — enforce both so a
// huge file can't flood the model's context window with the full content.
const READ_FILE_MAX_LINES = 2000
const READ_FILE_MAX_BYTES = 50 * 1024

/** Reading is still a whole-file operation underneath (decode + IPC), so a
 *  large file blocks the main process even though the model only sees 50 KB.
 *  Above this size the tool points the model at search/command-line tools
 *  instead — a 291 MB APK read this way used to freeze the whole window. */
const MAX_TOOL_READ_BYTES = 8 * 1024 * 1024

/** Reject reads that would block the main process or can only produce garbage
 *  (binary). Returns an error string for the model, or null when the read is
 *  acceptable. */
async function rejectUnreadableTextFile(path: string): Promise<string | null> {
  if (BINARY_FILE_RE.test(path)) {
    return (
      `Error: 无法按文本读取二进制文件：${path}\n` +
      '请用对应的工具处理：归档先用 unzip/apktool/7z 解包，内容用 grep/search_in_files 检索，字节用 Format-Hex/xxd 查看。'
    )
  }
  const api = window.electronAPI as unknown as {
    stat?: (p: string) => Promise<{ size: number; isFile: boolean } | null>
    requestFileTrust?: (p: string, mode?: string) => Promise<boolean>
  }
  if (typeof api.stat !== 'function') return null

  const check = async (): Promise<string | null> => {
    const st = await api.stat!(path)
    if (!st) return null
    if (!st.isFile) return `Error: 不是文件：${path}`
    if (st.size > MAX_TOOL_READ_BYTES) {
      const mb = (st.size / 1024 / 1024).toFixed(1)
      return (
        `Error: 文件过大（${mb} MB），read_file 不会整文件读取超过 ${MAX_TOOL_READ_BYTES / 1024 / 1024} MB 的文件。\n` +
        '请用 grep 或 search_in_files 定位关键内容，或用 run_command 分段查看。'
      )
    }
    return null
  }

  try {
    return await check()
  } catch (error) {
    // Outside the workspace the read will raise the one-time trust prompt;
    // request it now so the size check also applies to the approved file.
    if (!isUntrustedError(error)) return null
    const granted = await api.requestFileTrust?.(path, sessionEditMode()).catch(() => false)
    if (!granted) return null
    try {
      return await check()
    } catch {
      return null
    }
  }
}

/** The current run's project edit mode (defaults to 手动确认). Resolved from
 *  the executor's in-flight context (set per tool call), so each parallel
 *  agent loop reads its own session's mode; outside a run the per-file dialog
 *  applies. The mode only shapes the native permission dialog — it never
 *  grants anything itself. */
function sessionEditMode(): string {
  const mode = getActiveToolContext()?.projectEditMode
  return mode === 'auto_edit' || mode === 'plan' || mode === 'guarded' || mode === 'yolo'
    ? mode
    : 'confirm_before_change'
}

/** Read a file with line numbers */
export async function readFile(path: string, startLine?: number, endLine?: number): Promise<string> {
  const rejected = await rejectUnreadableTextFile(path)
  if (rejected) return rejected
  const content = await readFileWithTrust(path, sessionEditMode())
  if (looksBinaryText(content)) {
    return (
      `Error: 无法按文本读取（疑似二进制文件）：${path}\n` +
      '请用对应的工具处理：归档先用 unzip/apktool/7z 解包，内容用 grep/search_in_files 检索，字节用 Format-Hex/xxd 查看。'
    )
  }
  const lines = content.split('\n')
  // Apply the tool's advertised cap when the caller didn't pick an explicit
  // window: start at 1, cap the end at 2000 lines and ~50KB of text.
  const start = Math.max(1, startLine || 1) - 1
  const effectiveEnd = endLine ?? Math.min(lines.length, start + READ_FILE_MAX_LINES)
  const end = Math.min(lines.length, effectiveEnd)
  const selected = lines.slice(start, end)
  let out = selected.map((line, i) => `${start + i + 1}: ${line}`).join('\n')
  if (out.length > READ_FILE_MAX_BYTES) {
    out = out.slice(0, READ_FILE_MAX_BYTES) + '\n...(truncated)'
  }
  return out
}

/** Combined cap for read_multiple_files — wide batches must not flood the
 *  model's context window even though each file is already capped at 50KB. */
const READ_MULTI_MAX_TOTAL_BYTES = 200 * 1024

/** Read several files at once. Each file is capped independently at the same
 *  2000 lines / 50KB as read_file; the combined output is capped too, and the
 *  remaining files are named when the cap is hit so the model can decide. A
 *  failing file is reported inline without interrupting the others. */
export async function readMultipleFiles(paths: string[]): Promise<string> {
  const clean = Array.from(new Set((Array.isArray(paths) ? paths : []).map((p) => String(p || '').trim()).filter(Boolean)))
  if (clean.length === 0) return 'Error: paths 不能为空'

  const sections: string[] = []
  let totalBytes = 0
  let shown = 0
  for (const p of clean) {
    const header = `===== ${p} =====`
    let body = ''
    try {
      const rejected = await rejectUnreadableTextFile(p)
      if (rejected) {
        body = rejected
      } else {
        const content = await readFileWithTrust(p, sessionEditMode())
        if (looksBinaryText(content)) {
          body = '(疑似二进制文件，未按文本展示)'
        } else {
          const lines = content.split('\n')
          const end = Math.min(lines.length, READ_FILE_MAX_LINES)
          body = lines.slice(0, end).map((line, i) => `${i + 1}: ${line}`).join('\n')
          if (body.length > READ_FILE_MAX_BYTES) {
            body = body.slice(0, READ_FILE_MAX_BYTES) + '\n...(truncated)'
          }
        }
      }
    } catch (error: any) {
      body = `(读取失败: ${error?.message || String(error)})`
    }
    if (totalBytes + header.length + body.length > READ_MULTI_MAX_TOTAL_BYTES && sections.length > 0) {
      sections.push(`...(总输出已达上限，剩余 ${clean.length - shown} 个文件未展示：${clean.slice(shown).join(', ')})`)
      break
    }
    sections.push(`${header}\n${body}`)
    totalBytes += header.length + body.length
    shown++
  }
  return sections.join('\n\n')
}

/** List directory contents (recursive up to maxDepth) */
export async function listDirectory(path: string, maxDepth: number = 1): Promise<string> {
  await ensureIgnoreLoaded()
  const lines: string[] = []
  await walkListing(path, '', 0, Math.min(maxDepth, 5), lines)
  return lines.join('\n')
}

async function walkListing(dirPath: string, prefix: string, depth: number, maxDepth: number, lines: string[]): Promise<void> {
  if (depth > maxDepth) return
  const entries: any[] = await window.electronAPI.listDir(dirPath)
  if (!entries || entries.length === 0) {
    if (depth === 0) lines.push('(empty directory)')
    return
  }

  for (const entry of entries) {
    if (EXCLUDED_DIRS.includes(entry.name)) continue
    if (isIgnoredPath(entry.path)) continue
    const icon = entry.isDirectory ? '[DIR]' : '[FILE]'
    const size = entry.size != null ? ` (${formatSize(entry.size)})` : ''
    lines.push(`${prefix}${icon} ${entry.name}${size}`)
    if (entry.isDirectory && depth < maxDepth) {
      await walkListing(entry.path, prefix + '  ', depth + 1, maxDepth, lines)
    }
  }
}

/** Get directory tree structure */
export async function getDirectoryTree(rootPath: string, maxDepth: number = 3): Promise<string> {
  await ensureIgnoreLoaded()
  const lines: string[] = []
  await walkTree(rootPath, '', 0, maxDepth, lines)
  return lines.join('\n')
}

async function walkTree(dirPath: string, prefix: string, depth: number, maxDepth: number, lines: string[]): Promise<void> {
  if (depth >= maxDepth) return
  const entries: any[] = await window.electronAPI.listDir(dirPath)
  if (!entries) return

  const filtered = entries.filter((e) => !EXCLUDED_DIRS.includes(e.name) && !isIgnoredPath(e.path))
  for (let i = 0; i < filtered.length; i++) {
    const entry = filtered[i]
    const isLast = i === filtered.length - 1
    const connector = isLast ? '└── ' : '├── '
    const childPrefix = isLast ? '    ' : '│   '
    lines.push(`${prefix}${connector}${entry.name}`)
    if (entry.isDirectory) {
      await walkTree(entry.path, prefix + childPrefix, depth + 1, maxDepth, lines)
    }
  }
}

/** Search files by name pattern */
export async function searchFiles(rootPath: string, pattern: string): Promise<string> {
  await ensureIgnoreLoaded()
  const results: string[] = await window.electronAPI.searchFiles(rootPath, pattern)
  if (!results || results.length === 0) return 'No files found'
  return results.filter((p) => !isIgnoredPath(p)).slice(0, 50).join('\n')
}

export interface SearchInFilesParams {
  filePattern?: string
  regex?: boolean
  mode?: 'files' | 'content'
  /** 默认跳过 .gitignore 命中的文件；true 时也搜构建产物 / 依赖目录。 */
  includeIgnored?: boolean
}

/**
 * Search text content in files (literal substring by default; regex when opts.regex).
 *
 * `mode` 控制输出形态，和 ripgrep 后端保持一致：
 *  - 'files'（默认）：每个文件一行「路径 + 命中数」。定位符号/文件足够用，
 *    结果体量比逐行输出小一个数量级（省 token，也少一次跨 IPC 的大数组）。
 *  - 'content'：匹配行 + 行号，需要看具体上下文时由模型显式请求。
 */
export async function searchInFiles(
  rootPath: string,
  query: string,
  opts: SearchInFilesParams = {},
): Promise<string> {
  await ensureIgnoreLoaded()
  const mode = opts.mode === 'content' ? 'content' : 'files'
  const maxResults = mode === 'files' ? 100 : 50
  const options: any = {
    caseSensitive: false,
    mode,
    maxResults,
    includeIgnored: opts.includeIgnored === true,
  }
  if (opts.regex) options.regex = true
  if (opts.filePattern) options.filePattern = opts.filePattern
  const results: any[] = await window.electronAPI.searchInFiles(rootPath, query, options)
  const visible = (results || []).filter((r) => !isIgnoredPath(r.filePath))
  if (visible.length === 0) return 'No matches found'
  if (mode === 'files') {
    return visible
      .slice(0, maxResults)
      .map((r: any) => `${r.filePath} (${r.matchCount ?? 1} matches)`)
      .join('\n')
  }
  return visible
    .slice(0, maxResults)
    .map((r: any) => `${r.filePath}:${r.lineNumber}: ${r.lineContent}`)
    .join('\n')
}

/** Write content to a file */
export async function writeFile(path: string, content: string): Promise<string> {
  await window.electronAPI.writeFile(path, content, 'utf-8')
  return `File written: ${path}`
}

/* ═══════════════ Text-match engine (anchor self-healing) ═══════════════
 * The edit tools are exact-text find/replace, but LLMs routinely emit oldText
 * that no longer byte-matches the file (trailing whitespace, CRLF, smart
 * quotes/dashes/NBSP, or a block that drifted). Instead of just failing:
 *   - a normalized (fuzzy) match is applied only when UNIQUE, and reported;
 *   - an ambiguous oldText (several matches, no context/replaceAll) is refused
 *     with every occurrence listed — never a silent "first hit wins";
 *   - a total miss reports the closest lines (near-miss hints) so the model
 *     can retry with a corrected oldText without re-reading the whole file.
 * multi_edit_file stays all-or-nothing: nothing is written unless every edit
 * resolves (exact or unique fuzzy).
 */

/** Punctuation/whitespace variants folded during fuzzy matching: NBSP and
 *  friends become plain spaces, smart quotes/dashes/ellipsis become ASCII. */
const NORMALIZE_PUNCT: Record<string, string> = {
  '\u00a0': ' ',
  '\u2007': ' ',
  '\u202f': ' ',
  '\u3000': ' ',
  '\u2018': "'",
  '\u2019': "'",
  '\u201c': '"',
  '\u201d': '"',
  '\u2013': '-',
  '\u2014': '-',
  '\u2015': '-',
  '\u2026': '...',
}

/** Dominant line ending of `content` ('\n' for no-newline files). */
function detectLineEnding(content: string): '\n' | '\r\n' {
  const totalLf = content.split('\n').length - 1
  if (totalLf === 0) return '\n'
  const crlf = (content.match(/\r\n/g) || []).length
  return crlf * 2 >= totalLf ? '\r\n' : '\n'
}

/** Re-write `text`'s line endings to match the file's dominant style, so
 *  replacing inside a CRLF file never leaves mixed endings. No-op when the
 *  file is LF or `text` has no newlines. */
function adaptLineEnding(content: string, text: string): string {
  if (!text.includes('\n')) return text
  return detectLineEnding(content) === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text
}

/** Single-pass normalization with a position map: the i-th normalized char
 *  originates from original index map[i]. Per line: CRLF→LF, the leading
 *  whitespace run is kept verbatim (indentation is significant), other runs
 *  collapse to one space, trailing whitespace drops, punctuation variants are
 *  substituted. The map lets a match found in the normalized text be spliced
 *  back into the original file exactly. */
function normalizeWithMap(s: string): { text: string; map: number[] } {
  const chars: string[] = []
  const map: number[] = []
  const n = s.length
  let i = 0
  let atLineStart = true
  while (i < n) {
    const ch = s[i]
    if (ch === '\r' && s[i + 1] === '\n') { i += 1; continue } // CR of a CRLF pair (LF below)
    if (ch === '\n') {
      chars.push('\n'); map.push(i); i += 1; atLineStart = true; continue
    }
    if (ch === ' ' || ch === '\t') {
      let run = i
      while (run < n && (s[run] === ' ' || s[run] === '\t')) run += 1
      if (atLineStart) {
        // Leading indentation — keep exactly as-is.
        for (let k = i; k < run; k++) { chars.push(s[k]); map.push(k) }
      } else if (run < n && s[run] !== '\n') {
        // Interior run → one space; a trailing run before '\n' drops.
        chars.push(' '); map.push(i)
      }
      i = run
      continue
    }
    const sub = NORMALIZE_PUNCT[ch]
    if (sub !== undefined) {
      for (let k = 0; k < sub.length; k++) { chars.push(sub[k]); map.push(i) }
    } else {
      chars.push(ch); map.push(i)
    }
    atLineStart = false
    i += 1
  }
  return { text: chars.join(''), map }
}

/** Offsets of each line's start in `content` (for 1-based line lookups). */
function buildLineStarts(content: string): number[] {
  const starts = [0]
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') starts.push(i + 1)
  }
  return starts
}

/** 1-based line number of the line containing `offset`. */
function lineAt(lineStarts: number[], offset: number): number {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

/** Trimmed, capped line text for error messages. */
function lineSnippet(content: string, lineStarts: number[], line: number): string {
  const start = lineStarts[line - 1]
  const end = lineStarts[line] ?? content.length
  return content.slice(start, end).trim().slice(0, 80)
}

interface MatchCandidate {
  /** Start index of the match in the ORIGINAL content. */
  index: number
  /** Position of the match in the searched haystack (normalized space for fuzzy). */
  norm: number
  /** 1-based line number in the original file. */
  line: number
  snippet: string
}

/** All non-overlapping occurrences of `needle` in `haystack`. With `map`
 *  (normalized→original), `index` is translated back to the original file;
 *  `snippetSource` is always the original content for readable excerpts. */
function findOccurrences(
  haystack: string,
  needle: string,
  snippetSource: string,
  lineStarts: number[],
  map?: number[],
): MatchCandidate[] {
  const out: MatchCandidate[] = []
  if (!needle) return out
  let from = 0
  let at = haystack.indexOf(needle, from)
  while (at !== -1) {
    const orig = map ? map[at] : at
    const line = lineAt(lineStarts, orig)
    out.push({ index: orig, norm: at, line, snippet: lineSnippet(snippetSource, lineStarts, line) })
    from = at + Math.max(1, needle.length)
    at = haystack.indexOf(needle, from)
  }
  return out
}

/** True when `context` immediately follows `start` in `haystack` (exact or
 *  normalized text). Comparison is leading-whitespace-insensitive so a context
 *  of "= 2" still matches file text " = 2" — the model usually omits the space. */
function contextFollows(haystack: string, start: number, context: string): boolean {
  const normCtx = normalizeWithMap(context).text.trim()
  if (!normCtx) return true
  const window = normalizeWithMap(haystack.slice(start, start + normCtx.length + 64)).text
  return window.trimStart().startsWith(normCtx)
}

type EditOutcome =
  | { kind: 'ok'; index: number; length: number; fuzzy: boolean }
  | { kind: 'ok_all'; occurrences: MatchCandidate[] }
  | { kind: 'ambiguous'; fuzzy: boolean; contextMiss: boolean; candidates: MatchCandidate[]; total: number }
  | { kind: 'notfound'; nearMisses: Array<{ line: number; snippet: string }> }

/** Resolve one exact-text edit against `content`: returns where to splice, or
 *  a structured reason the caller renders into a self-healing error message. */
function resolveMatch(opts: {
  content: string
  oldText: string
  context?: string
  replaceAll: boolean
}): EditOutcome {
  const { content, oldText, context, replaceAll } = opts
  const lineStarts = buildLineStarts(content)

  // ── Exact pass ──
  const exact = findOccurrences(content, oldText, content, lineStarts)
  const exactCtx = context ? exact.filter((c) => contextFollows(content, c.index + oldText.length, context)) : exact
  if (exactCtx.length > 0) {
    if (exactCtx.length === 1) return { kind: 'ok', index: exactCtx[0].index, length: oldText.length, fuzzy: false }
    if (replaceAll) return { kind: 'ok_all', occurrences: exactCtx }
    return { kind: 'ambiguous', fuzzy: false, contextMiss: false, candidates: exactCtx, total: exactCtx.length }
  }
  if (context && exact.length > 0) {
    // oldText exists but context follows none of them — the model should fix context.
    return { kind: 'ambiguous', fuzzy: false, contextMiss: true, candidates: exact, total: exact.length }
  }

  // ── Normalized (fuzzy) pass — applied only when unique ──
  const { text: normText, map } = normalizeWithMap(content)
  const normNeedle = normalizeWithMap(oldText).text
  if (!normNeedle) return { kind: 'notfound', nearMisses: [] }
  const fuzzy = findOccurrences(normText, normNeedle, content, lineStarts, map)
  const fuzzyCtx = context
    ? fuzzy.filter((c) => contextFollows(normText, c.norm + normNeedle.length, context))
    : fuzzy
  if (fuzzyCtx.length > 0) {
    if (fuzzyCtx.length === 1) {
      const c = fuzzyCtx[0]
      const spanStart = c.index
      const spanEnd = map[c.norm + normNeedle.length - 1] + 1
      // Fail-safe: only splice when the span really re-normalizes to the needle.
      if (normalizeWithMap(content.slice(spanStart, spanEnd)).text === normNeedle) {
        return { kind: 'ok', index: spanStart, length: spanEnd - spanStart, fuzzy: true }
      }
      return { kind: 'notfound', nearMisses: findNearMisses(content, lineStarts, oldText) }
    }
    return { kind: 'ambiguous', fuzzy: true, contextMiss: false, candidates: fuzzyCtx, total: fuzzyCtx.length }
  }
  if (context && fuzzy.length > 0) {
    return { kind: 'ambiguous', fuzzy: true, contextMiss: true, candidates: fuzzy, total: fuzzy.length }
  }
  return { kind: 'notfound', nearMisses: findNearMisses(content, lineStarts, oldText) }
}

/** Up to 3 lines whose normalized text contains the needle's most distinctive
 *  fragment — hints for the model when the oldText drifted or changed. */
function findNearMisses(content: string, lineStarts: number[], oldText: string): Array<{ line: number; snippet: string }> {
  const needleLines = normalizeWithMap(oldText).text.split('\n').map((l) => l.trim())
  const first = needleLines.find((l) => l.length > 0)
  if (!first) return []
  const words = first.split(/[^A-Za-z0-9_$]+/).filter((w) => w.length >= 4)
  const firstWords = words.slice(0, 2).join(' ')
  const anchors = Array.from(new Set([first, firstWords, words[0] ?? ''].filter((a) => a && a.length >= 4)))
  const normLines = normalizeWithMap(content).text.split('\n')
  const hits: Array<{ line: number; snippet: string }> = []
  for (const anchor of anchors) {
    for (let i = 0; i < normLines.length && hits.length < 3; i++) {
      if (normLines[i].includes(anchor)) {
        const line = i + 1
        hits.push({ line, snippet: lineSnippet(content, lineStarts, line) })
      }
    }
    if (hits.length > 0) return hits
  }
  return hits
}

/** Multi-line detail for an ambiguous / context-missed edit failure. */
function buildAmbiguousDetail(path: string, o: Extract<EditOutcome, { kind: 'ambiguous' }>, bullet = '- '): string {
  const reason = o.contextMiss
    ? `匹配到 ${o.total} 处，但提供的 context 未紧跟任何一处；请修正 context 以锁定目标`
    : `匹配到 ${o.total} 处（replaceAll=false 且未提供可消歧的 context）；请补充 context（紧跟 oldText 的文本）或改用 replaceAll`
  const fuzzyNote = o.fuzzy ? '（该文本经空白/标点归一化后仍匹配多处）' : ''
  const lines = o.candidates.slice(0, 10).map((c) => `    line ${c.line}: ${c.snippet}`)
  const more = o.candidates.length > 10 ? `\n    …等 ${o.candidates.length} 处` : ''
  return `${bullet}${path}: ${reason}${fuzzyNote}：\n${lines.join('\n')}${more}`
}

/** Multi-line detail for a not-found edit failure, with near-miss hints. */
function buildNotFoundDetail(path: string, o: Extract<EditOutcome, { kind: 'notfound' }>, bullet = '- '): string {
  if (o.nearMisses.length === 0) {
    return `${bullet}${path}: 未找到 oldText。请用 read_file 查看文件当前内容后以新的 oldText 重试。`
  }
  return (
    `${bullet}${path}: 未找到精确文本。相近位置（文本可能已变化）：\n` +
    o.nearMisses.map((n) => `    line ${n.line}: ${n.snippet}`).join('\n') +
    `\n  请用 read_file 确认实际内容后，以新的 oldText（可带 context）重试。`
  )
}

/** Edit a file by replacing exact text — first occurrence by default, all
 *  occurrences when replaceAll is true (split/join, never a regex, so the
 *  replacement text can't be misinterpreted as a pattern). `context` (text
 *  immediately following oldText) disambiguates when oldText appears several
 *  times; on a miss the error reports the closest lines instead of leaving
 *  the model to re-read the whole file. */
export async function editFile(path: string, oldText: string, newText: string, replaceAll = false, context?: string): Promise<string> {
  if (!oldText) return 'Error: edit_file 的 oldText 不能为空'
  const { content } = await window.electronAPI.readFile(path)
  const replacement = adaptLineEnding(content, newText)
  const outcome = resolveMatch({ content, oldText, context: context || undefined, replaceAll })
  if (outcome.kind === 'ok') {
    const next = content.slice(0, outcome.index) + replacement + content.slice(outcome.index + outcome.length)
    await window.electronAPI.writeFile(path, next, 'utf-8')
    return `File edited: ${path}${outcome.fuzzy ? ' (fuzzy match: 空白/标点归一化后唯一命中)' : ''}`
  }
  if (outcome.kind === 'ok_all') {
    let out = ''
    let last = 0
    for (const c of outcome.occurrences) {
      out += content.slice(last, c.index) + replacement
      last = c.index + oldText.length
    }
    await window.electronAPI.writeFile(path, out + content.slice(last), 'utf-8')
    return `File edited: ${path} (all ${outcome.occurrences.length} occurrences)`
  }
  if (outcome.kind === 'ambiguous' && !outcome.contextMiss && !outcome.fuzzy && !context) {
    // Backward-compatible default: no context given + several matches → first hit.
    const first = outcome.candidates[0]
    const next = content.slice(0, first.index) + replacement + content.slice(first.index + oldText.length)
    await window.electronAPI.writeFile(path, next, 'utf-8')
    return `File edited: ${path} (first occurrence)`
  }
  if (outcome.kind === 'ambiguous') {
    return `Error: ${buildAmbiguousDetail(path, outcome, '')}`
  }
  return `Error: ${buildNotFoundDetail(path, outcome, '')}`
}

interface EditSpec {
  path?: string
  oldText?: string
  newText?: string
  replaceAll?: boolean
  /** Optional text immediately following oldText, used to disambiguate when
   *  oldText appears multiple times. */
  context?: string
}

/** Apply exact-text edits across multiple files in one call. Two-phase:
 *  1) read every target, then validate + apply each edit against in-memory
 *     buffers — edits to the same file validate against the result of the
 *     previous edits (sequential), edits to different files stay independent;
 *  2) only if ALL edits validate, persist every buffer to disk.
 *  A failing edit therefore writes nothing — no half-applied refactor. Failing
 *  edits are reported with their line numbers (and near-miss hints) so the
 *  model can self-heal without re-reading. A write error reports exactly how
 *  many files landed. */
export async function multiEditFile(edits: EditSpec[]): Promise<string> {
  const specs = (Array.isArray(edits) ? edits : [])
    .map((e) => ({
      path: String(e?.path || '').trim(),
      oldText: String(e?.oldText ?? ''),
      newText: String(e?.newText ?? ''),
      replaceAll: !!e?.replaceAll,
      context: e?.context ? String(e.context) : undefined,
    }))
    .filter((e) => e.path && e.oldText)
  if (specs.length === 0) return 'Error: multi_edit_file 需要非空的 edits 数组'

  // Phase 1 — read + resolve + buffer-apply everything before touching disk
  const contents = new Map<string, string>()
  const failures: string[] = []
  let fuzzyCount = 0
  for (const e of specs) {
    if (!contents.has(e.path)) {
      try {
        const { content } = await window.electronAPI.readFile(e.path)
        contents.set(e.path, content)
      } catch (error: any) {
        failures.push(`- ${e.path}: 无法读取文件 (${error?.message || String(error)})`)
        continue
      }
    }
    const content = contents.get(e.path)!
    const outcome = resolveMatch({ content, oldText: e.oldText, context: e.context, replaceAll: e.replaceAll })
    const replacement = adaptLineEnding(content, e.newText)
    if (outcome.kind === 'ok') {
      contents.set(e.path, content.slice(0, outcome.index) + replacement + content.slice(outcome.index + outcome.length))
      if (outcome.fuzzy) fuzzyCount += 1
    } else if (outcome.kind === 'ok_all') {
      let out = ''
      let last = 0
      for (const c of outcome.occurrences) {
        out += content.slice(last, c.index) + replacement
        last = c.index + e.oldText.length
      }
      contents.set(e.path, out + content.slice(last))
    } else if (outcome.kind === 'ambiguous') {
      failures.push(buildAmbiguousDetail(e.path, outcome))
    } else {
      failures.push(buildNotFoundDetail(e.path, outcome))
    }
  }
  if (failures.length > 0) {
    return `Error: multi_edit_file 校验失败，未写入任何文件（${failures.length} 处不匹配）：\n${failures.join('\n')}`
  }

  // Phase 2 — persist the validated buffers
  const written: string[] = []
  for (const [path, content] of contents) {
    try {
      await window.electronAPI.writeFile(path, content, 'utf-8')
      written.push(path)
    } catch (error: any) {
      return `Error: multi_edit_file 写入 ${path} 失败 (${error?.message || String(error)})；已完成 ${written.length}/${contents.size} 个文件，其余未写入。`
    }
  }
  const fuzzyNote = fuzzyCount > 0 ? `；其中 ${fuzzyCount} 处为模糊匹配（空白/标点归一化后唯一命中）` : ''
  return `已批量编辑 ${specs.length} 处（${contents.size} 个文件）${fuzzyNote}。`
}

/** Create a directory */
export async function createDirectory(path: string): Promise<string> {
  await window.electronAPI.createDir(path)
  return `Directory created: ${path}`
}

/** Delete a file or directory */
export async function deleteFileOrDir(path: string): Promise<string> {
  await window.electronAPI.delete(path)
  return `Deleted: ${path}`
}

/** Run a shell command. timeoutMs 可选（默认主进程 30s）——构建/测试等长命令
 *  传更大值（如 120000），避免被默认超时中断后误判成命令失败。 */
export async function runCommand(
  command: string,
  cwd?: string,
  timeoutMs?: number,
  signal?: AbortSignal,
  toolCallId?: string,
): Promise<string> {
  const rootPath = workspaceRoot()
  const workDir = cwd || rootPath
  // 主进程是等子进程退出才回话的：只让渲染层提前结算，`npm run build` 会带着
  // 没人读的输出一路烧到底。给 shell:exec 一个可取消的 id，停止时真的杀进程树。
  const requestId = uuidv4()
  const onAbort = (): void => {
    void window.electronAPI.shellKill(requestId).catch(() => { /* 命令可能已经自己结束了 */ })
  }
  if (signal) {
    if (signal.aborted) return 'Error: [已终止] 任务已停止，这条命令没有执行；不要重试它。'
    signal.addEventListener('abort', onAbort, { once: true })
  }
  // 登记存活命令：工具胶囊在运行期间据此提供单条命令的「结束」按钮（走
  // shell:kill 杀掉整棵子进程树），不必中止整轮 agent。结算后立即注销。
  if (toolCallId) registerShellRun(toolCallId, { requestId, command, startedAt: Date.now() })
  try {
    const result = await window.electronAPI.shellExec(command, workDir, { timeoutMs, requestId })
    if (result.success) {
      return result.output
    }
    return `Error: ${result.error}${result.output ? '\n' + result.output : ''}`
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (toolCallId) unregisterShellRun(toolCallId)
  }
}

/**
 * 后台命令：在集成终端的 pty 层里启动，工具立即返回 terminalId。
 *
 * 前台 run_command 会等进程退出、并在超时后把它杀掉——dev server、watch、需要
 * 交互输入的 Installer 必须走这里。进程由主进程持有，终端标签关掉也不影响它。
 */
export async function runCommandBackground(command: string, cwd?: string): Promise<string> {
  const workDir = cwd || workspaceRoot()
  try {
    const run = await startAgentRun(command, workDir || undefined)
    return (
      `已在集成终端后台启动：${command}\n` +
      `terminalId = ${run.id}\n` +
      '进程仍在运行——用 read_terminal_output 读取输出，用 stop_terminal 结束它。'
    )
  } catch (error) {
    return `Error: 后台命令启动失败：${error instanceof Error ? error.message : String(error)}`
  }
}

/** 读取某个后台终端会话最近的输出（不传 id 时取最近启动的那个）。 */
export async function readTerminalOutput(terminalId?: string, maxLines = 200): Promise<string> {
  const wanted = String(terminalId ?? '').trim()
  const id = wanted || (await latestAgentRun())?.id
  if (!id) return 'Error: 没有后台终端会话。先用 run_command 的 background=true 启动一个。'
  const snapshot = await readAgentRun(id, DEFAULT_TAIL_CHARS)
  if (!snapshot) {
    const known = (await listAgentRuns()).map((run) => run.id)
    return `Error: 找不到终端会话 ${id}（进程可能已被回收，或 id 写错）。当前后台会话：${known.join('、') || '(无)'}`
  }
  return formatRunOutput({ id, command: snapshot.command }, snapshot, { maxLines })
}

/** 结束一个后台终端会话——只限助手自己启动的，用户手动开的终端不受影响。 */
export async function stopTerminal(terminalId?: string): Promise<string> {
  const id = String(terminalId ?? '').trim() || (await latestAgentRun())?.id
  if (!id) return 'Error: 没有可结束的后台终端会话。'
  const killed = await stopAgentRun(id)
  if (!killed) {
    return `Error: ${id} 不是由助手启动的终端会话，无法停止（用户自己打开的终端不受本工具影响）。`
  }
  return `已结束后台终端会话 ${id}`
}

/**
 * Run a git command in the given repo root (defaults to the workspace root).
 * 走主进程 git:exec：已带路径白名单校验 + 15s 超时 + 5MB 上限。cwd 优先用
 * agent 会话的项目根（context.projectPath），与 agent 视角一致——浏览侧
 * workspaceRoot() 只是兜底。
 */
export async function runGit(args: string[], cwd?: string): Promise<string> {
  const workDir = cwd || workspaceRoot()
  if (!workDir) return 'Error: 未打开项目，无法执行 git 命令'
  const result = await window.electronAPI.gitExec(workDir, args)
  if (result.success) {
    return result.output || '(无输出)'
  }
  return `Error: ${result.error || 'git 命令失败'}`
}

/**
 * Web search through the configured provider chain (DeepSeek → SearXNG →
 * DuckDuckGo). Network work is in the main process; this only resolves
 * settings and formats the normalized result for the model.
 */
export async function webSearch(args: {
  query: string
  count?: number
  question?: string
  site?: string
  lang?: string
  after?: string
  before?: string
}): Promise<string> {
  const query = String(args.query || '').trim()
  if (!query) return 'Web search failed: query 不能为空'
  const [{ resolveWebToolsConfig }, { formatWebSearchResult }] = await Promise.all([
    import('@/services/web/config'),
    import('@/services/web/format'),
  ])
  const cfg = resolveWebToolsConfig()
  const input: WebSearchInput = {
    query,
    count: args.count,
    question: args.question,
    site: args.site,
    lang: args.lang,
    after: args.after,
    before: args.before,
    provider: cfg.searchProvider,
    deepseek: cfg.deepseek,
    searxng: cfg.searxng,
  }
  try {
    const result = await window.electronAPI.webSearch(input)
    return formatWebSearchResult(query, result)
  } catch (error: any) {
    return `Web search failed: ${error?.message || 'unknown error'}`
  }
}

const MAX_PAGE_CHARS = 12_000

interface LocalPage {
  ok: boolean
  title: string
  text: string
  error?: string
}

/** Local fetch + readable extraction. The main process enforces SSRF rules
 *  (and the persisted private-network opt-in) on its own. */
async function fetchLocalPage(url: string): Promise<LocalPage> {
  const res = await window.electronAPI.webFetch(url, {
    timeoutMs: 20_000,
    maxBytes: 2 * 1024 * 1024,
  })
  if (!res.ok || !res.text) {
    return { ok: false, title: '', text: '', error: res.error || `HTTP ${res.status ?? '未知'}` }
  }
  const { extractReadable } = await import('@/services/web/extract')
  const page = extractReadable(res.text, res.finalUrl || url, res.contentType || '')
  return { ok: true, title: page.title, text: page.text }
}

/**
 * Fetch a URL as readable text/Markdown.
 *
 * `auto` prefers the local extractor (free, fast) and upgrades to DeepSeek
 * Fetch when the page is a JS shell, blocked, or extraction returns almost
 * nothing. With an optional `prompt`, the page is answered by an LLM instead
 * (bounded input/output); on any failure it degrades to the raw text so
 * read_url never breaks on a missing key.
 *
 * `sessionId` 用于把配置组/模型解析到「发起调用的那个会话」——用全局活动组
 * 会把会话组 B 的模型名发到活动组 A 的端点 → 400 "Unsupported model"。
 */
export async function readUrl(url: string, prompt?: string, sessionId?: string): Promise<string> {
  const target = String(url || '').trim()
  if (!target) return 'Failed to fetch: URL 不能为空'
  const { resolveWebToolsConfig } = await import('@/services/web/config')
  const cfg = resolveWebToolsConfig()

  if (cfg.fetchProvider === 'deepseek' && !cfg.deepseek.apiKey) {
    return `Failed to fetch ${target}: 未配置 DeepSeek API Key，无法使用托管抓取`
  }

  // "仅 DeepSeek" should not fetch the page twice; auto/local go local-first.
  const local: LocalPage = cfg.fetchProvider === 'deepseek'
    ? { ok: false, title: '', text: '' }
    : await fetchLocalPage(target)
  let title = local.title
  let text = local.text
  let source: 'local' | 'deepseek' = 'local'
  let hostedError = ''

  const shouldTryHosted = cfg.fetchProvider === 'deepseek'
    || (cfg.fetchProvider === 'auto' && !!cfg.deepseek.apiKey && (!local.ok || text.length < 800))

  if (shouldTryHosted && cfg.deepseek.apiKey) {
    try {
      const hosted = await window.electronAPI.webFetchHosted({
        url: target,
        apiKey: cfg.deepseek.apiKey,
        baseUrl: cfg.deepseek.baseUrl,
      })
      if (hosted.ok && hosted.content?.trim()) {
        const hostedText = hosted.content.trim()
        // Explicit DeepSeek wins; auto only upgrades a weak local result.
        if (cfg.fetchProvider === 'deepseek' || !local.ok || hostedText.length > text.length * 0.5) {
          title = hosted.title || title
          text = hostedText
          source = 'deepseek'
        }
      } else {
        hostedError = hosted.error || 'DeepSeek Fetch 失败'
      }
    } catch (error: any) {
      hostedError = error?.message || 'DeepSeek Fetch 失败'
    }
  }

  if (source === 'local' && !local.ok) {
    const hostedNote = hostedError ? `（DeepSeek: ${hostedError}）` : ''
    return `Failed to fetch ${target}: ${local.error || hostedError || 'unknown error'}${local.error ? hostedNote : ''}`
  }

  const clean = text.trim()
  if (!clean) {
    return `Failed to fetch ${target}: 页面没有可提取的正文${hostedError ? `（DeepSeek: ${hostedError}）` : ''}`
  }
  if (!prompt) {
    const suffix = source === 'deepseek' ? ' (via DeepSeek Fetch)' : ''
    return `Content of ${target}${title ? ` — ${title}` : ''}${suffix}:\n\n${clean.slice(0, MAX_PAGE_CHARS)}`
  }
  return extractWithLLM(target, prompt, clean.slice(0, 15 * 1024), sessionId)
}

/** LLM extraction for read_url with a prompt — same non-streaming pattern as
 *  memory condensation. Pure client-side call: it cannot re-enter the agent
 *  loop, so there is no recursion risk. */
async function extractWithLLM(url: string, prompt: string, pageText: string, sessionId?: string): Promise<string> {
  // No page text — nothing to extract from; skip the LLM call entirely rather
  // than risk a hallucinated answer from an empty source.
  if (!pageText.trim()) {
    return `Content of ${url}:\n\n${pageText}`
  }
  const { sendLLMRequest } = await import('@/services/llm/LLMClient')
  const { useConfigStore } = await import('@/stores/configStore')
  // 组与模型同一来源：有会话时取会话绑定的配置组与其模型（tools 调用必然
  // 属于某个 agent/子智能体循环）；无会话上下文时才回退到全局活动组。
  let group = useConfigStore.getState().getActiveConfigGroup()
  let model = (group?.defaultModel || '').trim()
  if (sessionId) {
    const { useChatStore } = await import('@/stores/chatStore')
    const session = useChatStore.getState().sessions.find((s) => s.id === sessionId)
    const own = useConfigStore.getState().getConfigGroupFor(session?.configGroupId)
    if (own) {
      group = own
      model = (session?.model || own.defaultModel || '').trim()
    }
  }
  if (!group || !model) {
    return `Content of ${url}:\n\n${pageText.slice(0, 8000)}`
  }

  const INPUT_MAX = 15 * 1024
  const system = pickPrompt(
    '你是网页内容提取助手。只根据提供的网页原文回答用户的具体问题，不要编造原文中没有的信息；' +
      '原文中找不到答案时如实说明。用中文回答，保持简洁。',
    'You extract content from web pages. Answer the user\'s specific question using only the provided page text; never invent information that is not there, and say so honestly when the answer is missing. Reply in the language of the question, and keep it concise.',
  )
  const userContent = pickPrompt(
    `网页 URL: ${url}\n问题: ${prompt}\n\n网页原文（前 ${INPUT_MAX} 字符）:\n${pageText.slice(0, INPUT_MAX)}`,
    `Page URL: ${url}\nQuestion: ${prompt}\n\nPage text (first ${INPUT_MAX} characters):\n${pageText.slice(0, INPUT_MAX)}`,
  )
  let extracted = ''
  try {
    for await (const chunk of sendLLMRequest(
      {
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: userContent },
        ],
        stream: false,
        temperature: 0,
        maxTokens: 600,
        topP: 1,
        frequencyPenalty: 0,
        presencePenalty: 0,
      },
      group,
      60_000,
    )) {
      if (chunk.content) extracted += chunk.content
      if (chunk.done) break
    }
  } catch {
    // fall through to the raw-text fallback below
  }
  const answer = extracted.trim()
  if (!answer) {
    return `Content of ${url}:\n\n${pageText.slice(0, 8000)}`
  }
  return pickPrompt(`回答（由 AI 从 ${url} 提取）:\n\n${answer}`, `Answer (extracted by AI from ${url}):\n\n${answer}`)
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`
}

// ── 浏览器会话（对标 Cursor 的 integrated browser）────────────────────────────
// 主进程持有一个隐藏 http(s) 页面，助手通过这四个工具完成「改完代码 → 打开页面
// → 看控制台/截图 → 再改」的闭环。终端只能证明进程活着，证明不了页面渲染对了。

/** 打开（或跳转）页面并回读关键信息——省掉一次「navigate 后再读控制台」的往返。 */
export async function browserNavigateTool(url: string): Promise<string> {
  const res = await window.electronAPI.browserNavigate(String(url ?? ''))
  const s = res.state
  const head = `URL: ${s.url || '(未知)'}\n标题: ${s.title || '(无)'}${s.loading ? '\n（加载超时，可能仍在加载）' : ''}`
  if (!res.ok) return `Error: ${res.error || '导航失败'}\n${head}`
  return `${head}\n下一步用 browser_read_console 看有没有报错，必要时 browser_screenshot 看图。`
}

/** 控制台/页面错误。默认只读不清空——反复轮询不该把错误记录抹掉。 */
export async function browserReadConsoleTool(opts: { clear?: boolean; includePageText?: boolean } = {}): Promise<string> {
  const dump = await window.electronAPI.browserConsole(opts.clear === true)
  const parts = [dump.entries.length ? dump.text : '(控制台无输出)']
  if (opts.includePageText) {
    const page = await window.electronAPI.browserPageText()
    parts.push(page.ok ? `页面可见文本:\n${page.text}` : `读取页面文本失败：${page.error}`)
  }
  return parts.join('\n')
}

/** 截图——图片走 ToolImageResult，由 chatStore 作为紧随其后的 user 图片消息交给模型。
 *  同时带回视口几何：模型据此把 PNG 像素换算成 browser_act 需要的 CSS 像素。 */
export async function browserScreenshotTool(): Promise<string | ToolImageResult> {
  const res = await window.electronAPI.browserScreenshot()
  if (!res.ok || !res.dataUrl) return `Error: ${res.error || '截图失败'}`
  const image = parseImageDataUrl(res.dataUrl, res.mimeType || 'image/png')
  const viewport = res.viewport
  const geometry = viewport
    ? `页面视口 ${viewport.width}×${viewport.height} CSS 像素（DPR ${viewport.devicePixelRatio}）${
        res.image ? `；PNG ${res.image.width}×${res.image.height} 像素` : ''
      }。坐标操作请使用 CSS 像素（图像坐标 × 视口尺寸 / 图像尺寸）。`
    : '（未能读取视口尺寸；坐标以页面 CSS 像素为准。）'
  return {
    text: `已截取当前页面（${res.url || '未知地址'}）。${geometry}`,
    images: [image],
  }
}

/** 页面交互：点击 / 输入 / 按键 / 滚动 / 悬停 / 拖拽 / 等待。
 *  `ref`（来自 browser_snapshot）优先于 selector；canvas 等无节点目标用 x/y（CSS 像素）。
 *  主进程默认走 CDP 真实输入事件（pointer/mouse/key/wheel 都是 trusted），失败才降级 DOM。 */
export async function browserActTool(action: string, opts: BrowserActOptions = {}): Promise<string> {
  const allowed = ['click', 'type', 'press', 'scroll', 'hover', 'drag', 'wait']
  if (!allowed.includes(action)) return `Error: 不支持的 action：${action}（可用：${allowed.join('、')}）`
  const hasRef = String(opts.ref ?? '').trim() !== ''
  const hasSelector = String(opts.selector ?? '').trim() !== ''
  const hasPoint = Number.isFinite(Number(opts.x)) && Number.isFinite(Number(opts.y))
  const hasTarget = hasRef || hasSelector
  if ((action === 'click' || action === 'hover') && !hasTarget && !hasPoint) {
    return `Error: ${action} 需要 ref（推荐，来自 browser_snapshot）、selector 或 x/y 坐标`
  }
  if (action === 'type' && !hasTarget) return 'Error: type 需要 ref 或 selector'
  if (action === 'type' && opts.text === undefined) return 'Error: type 需要 text'
  if (action === 'press' && !String(opts.key ?? '').trim()) return 'Error: press 需要 key，例如 Enter / Tab / Control+a'
  if (action === 'drag') {
    if (!hasTarget && !hasPoint) return 'Error: drag 需要起点 ref/selector 或 x/y 坐标'
    if (!Number.isFinite(Number(opts.toX)) || !Number.isFinite(Number(opts.toY))) {
      return 'Error: drag 需要终点 toX/toY（CSS 像素）'
    }
  }
  const res = await window.electronAPI.browserAct(action as never, opts)
  if (!res.ok) return `Error: ${res.error || '操作失败'}`
  const loaded = res.state.loading ? '（页面仍在加载，稍后用 browser_read_console 确认结果）' : ''
  const how = res.strategy === 'cdp' ? '真实输入事件' : res.strategy === 'dom' ? 'DOM 合成事件' : ''
  const where = res.point ? ` @ (${res.point.x}, ${res.point.y})` : ''
  return `${res.detail || '已执行'}${how ? `（${how}${where}）` : ''}\nURL: ${res.state.url}${loaded}`
}

/** 可访问性快照（CDP AX 树）：返回带 ref 的紧凑树，供 browser_act {ref} 定位。 */
export async function browserSnapshotTool(maxNodes?: number): Promise<string> {
  const res = await window.electronAPI.browserSnapshot(maxNodes)
  if (!res.ok || !res.text) return `Error: ${res.error || '快照失败'}`
  return [
    `页面：${res.title || '(无标题)'} — ${res.url || ''}`,
    `快照 ${res.snapshotId || '?'} · ${res.nodes ?? 0} 节点`,
    res.text,
    '提示：优先用 browser_act { action:"click", ref:"e12" }；canvas/iframe 内容用 x/y（CSS 视口坐标，来自 browser_screenshot 的 viewport）。ref 只对本次快照有效。',
  ].join('\n')
}

// ── GitHub PR（gh CLI）───────────────────────────────────────────────────────

/** One tool for the whole PR lifecycle, action-switched — the model needs the
 *  verbs, not five tool slots. */
export async function githubPrTool(
  action: string,
  args: { number?: number; title?: string; body?: string; base?: string; draft?: boolean; comment?: string },
): Promise<string> {
  const availability = await fetchGhAvailability()
  if (!availability.installed) {
    return 'Error: 未安装 GitHub CLI（gh）。PR 功能依赖本机的 gh，安装后重试；不要用 run_command 猜其它命令。'
  }
  if (!availability.authed) {
    return 'Error: gh 未登录。请让用户在终端执行 gh auth login（交互式，助手无法代做）。'
  }
  switch (action) {
    case 'list': {
      const list = await listPullRequests(15)
      if (!list.ok) return `Error: ${list.error}`
      if (!list.data.length) return '该仓库没有打开中的 PR'
      return list.data
        .map((pr) => `#${pr.number} [${pr.isDraft ? 'draft' : pr.state}] ${pr.title} (${pr.headRefName} → ${pr.baseRefName}) ${pr.url}`)
        .join('\n')
    }
    case 'view': {
      const viewed = await viewPullRequest(args.number)
      if (!viewed.ok) return viewed.notFound ? `当前分支没有 PR。可用 create 建一个（先用 git_push 推送分支）。` : `Error: ${viewed.error}`
      return formatPullRequestForModel(viewed.data)
    }
    case 'create': {
      if (!String(args.title ?? '').trim()) return 'Error: create 需要 title'
      // Upstream state is only a hint: `git push origin x` (no -u) leaves no
      // upstream while the branch IS on the remote, and gh would then be
      // refused a create it could have done. gh's own error is the authority.
      const push = await branchPushState()
      const pushHint = push.hasUpstream
        ? (push.ahead > 0 ? `（提醒：${push.branch} 还有 ${push.ahead} 个提交未推送）` : '')
        : `（提醒：${push.branch} 没有跟踪上游，若远端没有该分支需先 git_push）`
      let body = String(args.body ?? '').trim()
      if (!body) {
        // Same default the panel uses: the branch's own commit subjects, so a
        // model that skips writing a description still opens a reviewable PR.
        const subjects = await runGit(['log', '-8', '--format=%s'])
        const stat = await runGit(['diff', 'HEAD', '--stat'])
        body = buildPrBody(subjects.split('\n').filter(Boolean), stat.startsWith('Error') ? '' : stat)
      }
      const created = await createPullRequest({
        title: args.title!.trim(),
        body,
        base: args.base,
        draft: args.draft === true,
      })
      return created.ok ? `PR 已创建：${created.data.url}${pushHint}` : `Error: ${created.error}${pushHint}`
    }
    case 'comment': {
      if (!args.number) return 'Error: comment 需要 number'
      const comment = String(args.comment ?? '').trim()
      if (!comment) return 'Error: comment 需要 comment 文本'
      const res = await commentPullRequest(args.number, comment)
      return res.ok ? `已在 PR #${args.number} 发表评论` : `Error: ${res.error}`
    }
    default:
      return `Error: 不支持的 action：${action}（可用：list、view、create、comment）`
  }
}
