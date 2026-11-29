import { basename } from 'path'
import picomatch from 'picomatch'
import { FileSystemService } from './file-system'
import { isGeneratedDir } from './generated-dirs'
import type { FileEntry } from '../../shared/types'

/**
 * FileIndexService — 方案 B：内存增量代码库索引（Cursor 式检索）。
 *
 * 对每个已监听（watched）的项目根维护一个内存索引：
 *  - 完整文件清单（任意扩展名）→ 文件名搜索（@ 引用 / search:files）毫秒级
 *  - 源码文件内容（行数组）→ 内容关键词搜索（search:inFiles）毫秒级
 *
 * 由 fs:watch（chokidar）回调增量更新：单个文件改动原地刷新该文件，事件
 * 风暴（整目录 checkout / 批量操作）去抖后整体重建。索引是 best-effort：
 * 只有 watched 的根才会用内存索引提供服务；超预算（limited）或未监听
 * 的根回退给 main.ts 里的 ripgrep / Node 遍历。内容搜索的调用链现在是
 * rg → 索引 → 遍历：rg 原生多线程且不占主进程；索引只在 rg 不可用时兜底。
 */

/** 内容索引只索引这些源码扩展名（与 renderer context.ts 的检索口径一致） */
export const SOURCE_EXTENSIONS_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cpp|h|hpp|cs|rb|php|swift|vue|svelte|html|css|scss|json|yaml|yml|sql|sh|md|toml|ini)$/

/** 索引跳过超大文件（rg / 遍历会兜底处理它们） */
const MAX_INDEX_FILE_BYTES = 5 * 1024 * 1024
/** 内容索引内存预算：达到后停止读取内容（文件清单仍是完整的，只影响内容搜索） */
const INDEX_BUDGET_BYTES = 64 * 1024 * 1024
/**
 * 索引规模上限。超过就放弃索引（后续搜索直接走 ripgrep / 遍历），而不是硬着头皮
 * 把几十万个文件全部 stat + 读取——那样的构建与 chokidar 的初始扫描叠加会吃光
 * libuv 线程池，让整个主进程几十秒无法响应。
 */
const MAX_INDEX_FILES = 20_000
const MAX_INDEX_DIRS = 4_000
/** 内容读取的并发上限（libuv 默认线程池只有 4 个线程，读文件一次排队太多会挤死它） */
const READ_CONCURRENCY = 8
/** 遍历/读取每批之后让出一次事件循环，保证 IPC、定时器、窗口消息照常处理 */
const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
/** 1 秒内超过该数量的事件视为「风暴」，整根重建而非逐文件更新 */
const BURST_THRESHOLD = 20
const BURST_WINDOW_MS = 1000
/** 风暴重建去抖窗口 */
const REBUILD_DEBOUNCE_MS = 400
/** 两次全量重建的最小间隔：解包/构建会持续几十秒不断产生新文件，
 *  400ms 一次的全树扫描会把主进程 CPU 占满、拖住所有 IPC。 */
const MIN_REBUILD_INTERVAL_MS = 3000
/** 同时保留的索引根数量上限（LRU 淘汰，防长会话里切项目把内存撑爆） */
const MAX_ROOTS = 8
/** 内容搜索每扫描多少个文件就 yield 一次事件循环，避免长搜索阻塞主进程 IPC */
const YIELD_EVERY_FILES = 50

/**
 * 路径规范化：统一分隔符为 `/`、去尾分隔符、小写。Windows 下 `\` 与 `/`
 * 混用且大小写不敏感，若 `files` 的 key 用 `entry.path.toLowerCase()` 而查询
 * 用 `root.toLowerCase()`，分隔符不一致会导致单文件内容搜索 miss。所有以路径
 * 作 Map key / 前缀比较的地方都必须过这个函数，保证存取口径一致。
 */
function normPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export interface IndexedContentHit {
  filePath: string
  fileName: string
  lineNumber: number
  lineContent: string
  matchStart: number
  matchEnd: number
}

interface IndexedFile {
  abs: string
  rel: string
  size: number
  mtimeMs: number
  /** 未超预算时填充源码文件的行；非源码 / 超大文件 / 读取失败为 null */
  lines: string[] | null
}

interface RootIndex {
  root: string
  files: Map<string, IndexedFile>
  listReady: boolean
  contentReady: boolean
  limited: boolean
  watched: boolean
  building: Promise<void> | null
  rebuildTimer: ReturnType<typeof setTimeout> | null
  burstCount: number
  burstSince: number
  lastUsed: number
  /** When the last full rebuild finished (ms epoch) — used to rate-limit the
   *  rebuild storms caused by an unzip/build creating tens of thousands of files. */
  lastBuildAt: number
  /** One rebuild is already chained behind the in-flight scan. */
  rebuildQueued: boolean
  /** Index abandoned because the tree exceeded MAX_INDEX_FILES — never rebuild. */
  disabled: boolean
}

export class FileIndexService {
  private readonly indexes = new Map<string, RootIndex>()

  constructor(private readonly fs: FileSystemService) {}

  private key(root: string): string {
    return normPath(root)
  }

  private isUnder(root: string, p: string): boolean {
    const r = normPath(root)
    const path = normPath(p)
    return path === r || path.startsWith(r + '/')
  }

  /**
   * 标记根已监听（fs:watch 时调用）。
   *
   * 这里刻意 **不** 立刻构建索引：打开一个带构建产物的工程时，全树 walk +
   * 逐文件读取会和 chokidar 的初始扫描一起吃光 libuv 的 fs 线程池（默认只有
   * 4 个线程），主进程处理不了任何 fs IPC，窗口直接「未响应」。索引改为第一次
   * 真正用到时再后台构建（见 kickBackgroundBuild），打开项目本身不再有额外开销。
   */
  markWatched(root: string): void {
    const idx = this.getOrCreate(root)
    idx.watched = true
  }

  ensureIndex(root: string): Promise<void> {
    const idx = this.getOrCreate(root)
    idx.lastUsed = Date.now()
    if (idx.building) return idx.building
    if (idx.listReady || idx.disabled) return Promise.resolve()
    idx.building = this.build(idx).finally(() => { idx!.building = null })
    this.prune()
    return idx.building
  }

  /**
   * 懒构建：第一次查询落到内存索引上时在后台建一次，本次查询仍返回 null
   * （调用方回退 ripgrep / 遍历），下一次查询就能命中索引。
   */
  private kickBackgroundBuild(idx: RootIndex | undefined): void {
    if (!idx || !idx.watched || idx.disabled || idx.listReady || idx.building) return
    void this.ensureIndex(idx.root).catch(() => { /* 索引失败不阻塞搜索 */ })
  }

  private getOrCreate(root: string): RootIndex {
    const k = this.key(root)
    const existing = this.indexes.get(k)
    if (existing) return existing
    const idx: RootIndex = {
      root,
      files: new Map(),
      listReady: false,
      contentReady: false,
      limited: false,
      watched: false,
      building: null,
      rebuildTimer: null,
      burstCount: 0,
      burstSince: 0,
      lastUsed: 0,
      lastBuildAt: 0,
      rebuildQueued: false,
      disabled: false,
    }
    this.indexes.set(k, idx)
    return idx
  }

  /**
   * 遍历 + 读取内容建索引（幂等，可安全地重复调用触发重建）。
   *
   * 两阶段、全程有界：先只收集文件清单（每批条目让出事件循环），再以
   * READ_CONCURRENCY 并发读取源码内容（每批让出一次）。超过 MAX_INDEX_FILES /
   * MAX_INDEX_DIRS 直接放弃索引——继续硬走只会拖死主进程，搜索交给 rg 兜底。
   */
  private async build(idx: RootIndex): Promise<void> {
    const files = new Map<string, IndexedFile>()
    const rootPrefix = idx.root.replace(/[\\/]+$/, '')
    let dirs = 0
    let aborted = false

    try {
      const walk = async (dir: string): Promise<void> => {
        if (aborted) return
        if (++dirs > MAX_INDEX_DIRS) { aborted = true; return }
        let entries: FileEntry[]
        try {
          entries = await this.fs.listDir(dir)
        } catch {
          return
        }
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i]
          if (entry.isHidden) continue
          if (entry.isDirectory) {
            if (isGeneratedDir(entry.name || '')) continue
            await walk(entry.path)
            if (aborted) return
            continue
          }
          if (files.size >= MAX_INDEX_FILES) { aborted = true; return }
          files.set(normPath(entry.path), {
            abs: entry.path,
            rel: entry.path.slice(rootPrefix.length),
            size: entry.size ?? 0,
            mtimeMs: entry.modifiedAt ?? 0,
            lines: null,
          })
          // 大目录（几千条）里每 128 个条目让出一次，主进程的 IPC / 窗口消息
          // 才不会被一次遍历按住。
          if ((i & 127) === 127) await yieldToLoop()
        }
        await yieldToLoop()
      }
      await walk(idx.root)
    } catch {
      aborted = true
    }

    if (aborted) {
      idx.files = new Map()
      idx.listReady = false
      idx.contentReady = false
      idx.limited = true
      idx.disabled = true
      idx.lastUsed = Date.now()
      idx.lastBuildAt = Date.now()
      console.warn(
        `[file-index] ${idx.root} 文件数量超过索引上限（${MAX_INDEX_FILES} 个 / ${MAX_INDEX_DIRS} 个目录），` +
        '搜索改用 ripgrep',
      )
      return
    }

    // 阶段二：预算内按有界并发读取源码内容。
    let contentBytes = 0
    let limited = false
    const all = Array.from(files.values())
    for (let i = 0; i < all.length && !limited; i += READ_CONCURRENCY) {
      const batch = all.slice(i, i + READ_CONCURRENCY)
      await Promise.all(batch.map(async (file) => {
        if (limited) return
        if (!SOURCE_EXTENSIONS_RE.test(basename(file.abs))) return
        if (file.size > MAX_INDEX_FILE_BYTES) return
        if (contentBytes > INDEX_BUDGET_BYTES) { limited = true; return }
        contentBytes += file.size
        try {
          const { content } = await this.fs.readFile(file.abs)
          file.lines = content.split('\n')
        } catch {
          file.lines = null
        }
      }))
      await yieldToLoop()
    }

    idx.files = files
    idx.listReady = true
    idx.contentReady = !limited
    idx.limited = limited
    idx.lastUsed = Date.now()
    idx.lastBuildAt = Date.now()
  }

  /** 内容搜索。仅当「已监听 + 内容索引就绪 + 简单子串查询」时用内存索引；
   *  否则返回 null，让 main.ts 回退到 ripgrep / Node 遍历。 */
  async searchContent(
    root: string,
    query: string,
    opts: {
      filePattern?: string
      caseSensitive?: boolean
      wholeWord?: boolean
      regex?: boolean
      maxResults?: number
    } = {},
  ): Promise<IndexedContentHit[] | null> {
    // regex / wholeWord 语义不在内存索引里实现（交给 rg/遍历）
    if (opts.regex || opts.wholeWord) return null
    const maxResults = opts.maxResults ?? 500
    const lowerQuery = opts.caseSensitive ? query : query.toLowerCase()
    if (!lowerQuery) return []

    // 与 Node 遍历版一致：filePattern 按 basename 匹配（picomatch）
    const matcher = opts.filePattern
      ? picomatch(opts.filePattern.split(',').map((s) => s.trim()).filter(Boolean))
      : null

    // root 可能是单个文件（search_in_files 的 path 支持文件）：从包含它的已
    // 监听根索引里搜该文件；文件不在任何索引根下则返回 null 交给 rg/遍历。
    const idx = this.indexes.get(this.key(root))
    if (!idx) {
      const host = this.hostIndexOf(root)
      if (host && !host.listReady) this.kickBackgroundBuild(host)
      const file = host && host.watched && host.listReady ? host.files.get(normPath(root)) : undefined
      if (host && file && file.lines) {
        host.lastUsed = Date.now()
        if (matcher && !matcher(basename(file.abs))) return []
        return this.matchLines(file.abs, file.lines, opts.caseSensitive, lowerQuery, lowerQuery.length, maxResults)
      }
      return null
    }
    if (!idx.listReady || !idx.contentReady || !idx.watched) {
      // 索引还没建（打开项目不再预热）：后台建一次，本次交给 rg/遍历。
      this.kickBackgroundBuild(idx)
      return null
    }
    idx.lastUsed = Date.now()

    const hits: IndexedContentHit[] = []
    let filesSinceYield = 0
    for (const file of idx.files.values()) {
      if (!file.lines) continue
      if (matcher && !matcher(basename(file.abs))) continue
      hits.push(...this.matchLines(file.abs, file.lines, opts.caseSensitive, lowerQuery, lowerQuery.length, maxResults - hits.length))
      if (hits.length >= maxResults) break
      // Yield to the event loop every N files so a large content search doesn't
      // monopolise the main process (blocking all IPC) for seconds at a time.
      if (++filesSinceYield >= YIELD_EVERY_FILES) {
        filesSinceYield = 0
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
    return hits
  }

  /** 对单个文件的行数组做子串匹配（小写化口径与目录模式一致） */
  private matchLines(
    filePath: string,
    lines: string[],
    caseSensitive: boolean | undefined,
    lowerQuery: string,
    qlen: number,
    maxResults: number,
  ): IndexedContentHit[] {
    const hits: IndexedContentHit[] = []
    for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
      const raw = lines[i]
      const hay = caseSensitive ? raw : raw.toLowerCase()
      const at = hay.indexOf(lowerQuery)
      if (at === -1) continue
      hits.push({
        filePath,
        fileName: basename(filePath),
        lineNumber: i + 1,
        lineContent: raw.trim(),
        matchStart: at,
        matchEnd: at + qlen,
      })
    }
    return hits
  }

  /** 找到包含指定路径（可能是文件）的索引根，用于单文件内容搜索 */
  private hostIndexOf(p: string): RootIndex | undefined {
    for (const idx of this.indexes.values()) {
      if (this.isUnder(idx.root, p)) return idx
    }
    return undefined
  }

  /** 文件名搜索。同样只在已监听的根用内存清单，否则返回 null。 */
  async searchFiles(root: string, query: string, maxResults = 50): Promise<string[] | null> {
    const idx = this.indexes.get(this.key(root))
    if (!idx) return null
    if (!idx.listReady || !idx.watched) {
      // 懒构建（见 markWatched）：第一次搜索先回退 rg/遍历，索引随后就绪。
      this.kickBackgroundBuild(idx)
      return null
    }
    if (!query) return []
    idx.lastUsed = Date.now()

    // `*`/`?`/`[]` 等 glob 元字符 → 按文件名（basename）做 glob 匹配（如 *.ts）；
    // 否则按字面子串匹配完整路径（保持 @ 引用按目录名/文件名片段命中的行为）。
    const hasGlob = /[*?[\]{}()!]/.test(query)
    const matcher = hasGlob ? picomatch(query, { dot: true }) : null
    const lower = query.toLowerCase()

    const results: string[] = []
    for (const file of idx.files.values()) {
      const hit = hasGlob
        ? matcher!(basename(file.abs))
        : file.abs.toLowerCase().includes(lower)
      if (hit) {
        results.push(file.abs)
        if (results.length >= maxResults) break
      }
    }
    return results
  }

  /** fs:watch 回调转发 —— 单个文件改动原地更新，事件风暴去抖重建 */
  onFileChanged(path: string): void {
    for (const idx of this.indexes.values()) {
      if (!this.isUnder(idx.root, path)) continue
      // 索引还没建（懒构建）或被判定「太大、放弃索引」：没有任何需要维护的
      // 状态。以前这里会对每个改动文件 stat + read，项目里一次构建能触发几千次，
      // 全是白做的 IO。
      if (!idx.listReady || idx.disabled) continue
      const now = Date.now()
      if (now - idx.burstSince > BURST_WINDOW_MS) {
        idx.burstCount = 0
        idx.burstSince = now
      }
      idx.burstCount++
      if (idx.burstCount > BURST_THRESHOLD) {
        this.scheduleRebuild(idx)
        continue
      }
      void this.updateFile(idx, path)
    }
  }

  private async updateFile(idx: RootIndex, path: string): Promise<void> {
    let stat
    try {
      stat = await this.fs.stat(path)
    } catch {
      // 文件被删除
      idx.files.delete(normPath(path))
      return
    }
    if (stat.isDirectory) {
      // 目录级变化（新建/删除子目录）→ 重建
      this.scheduleRebuild(idx)
      return
    }
    const entry: IndexedFile = {
      abs: path,
      rel: '',
      size: stat.size,
      mtimeMs: stat.modifiedAt,
      lines: null,
    }
    if (SOURCE_EXTENSIONS_RE.test(basename(path)) && stat.size <= MAX_INDEX_FILE_BYTES) {
      try {
        const { content } = await this.fs.readFile(path)
        entry.lines = content.split('\n')
      } catch {
        entry.lines = null
      }
    }
    idx.files.set(normPath(path), entry)
  }

  private scheduleRebuild(idx: RootIndex): void {
    // 超过规模上限、已放弃索引的根不再重建（搜索走 rg）。
    if (idx.disabled) return
    // Coalesce: a burst arriving while a rebuild is already queued must not
    // keep sliding the timer forward.
    if (idx.rebuildTimer) return
    // A scan from the warm-up (or a previous rebuild) is still running. Queue
    // exactly one rebuild after it instead of scanning the same tree twice
    // concurrently — an unzip storm used to stack several full walks.
    if (idx.building) {
      if (idx.rebuildQueued) return
      idx.rebuildQueued = true
      const current = idx.building
      void current.finally(() => {
        idx.rebuildQueued = false
        if (this.indexes.get(this.key(idx.root)) !== idx) return
        this.scheduleRebuild(idx)
      })
      return
    }
    const waitForCooldown = idx.lastBuildAt + MIN_REBUILD_INTERVAL_MS - Date.now()
    const delay = Math.max(REBUILD_DEBOUNCE_MS, waitForCooldown)
    idx.rebuildTimer = setTimeout(() => {
      idx.rebuildTimer = null
      idx.listReady = false
      idx.contentReady = false
      idx.building = this.build(idx).finally(() => { idx.building = null })
    }, delay)
  }

  /** 释放不用的根索引（LRU），防止长时间切项目后内存膨胀 */
  private prune(): void {
    if (this.indexes.size <= MAX_ROOTS) return
    const sorted = [...this.indexes.values()].sort((a, b) => a.lastUsed - b.lastUsed)
    const excess = sorted.slice(0, this.indexes.size - MAX_ROOTS)
    for (const idx of excess) {
      if (idx.rebuildTimer) clearTimeout(idx.rebuildTimer)
      this.indexes.delete(this.key(idx.root))
    }
  }
}
