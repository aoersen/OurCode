/**
 * 搜索结果的后处理 —— 与 rg 调用解耦的纯函数，便于单测。
 *
 * content 模式给出逐行结果，files 模式给出「文件 + 命中数」。agent 的
 * search_in_files 默认走 files 形态（结果体量小一个数量级），搜索面板 /
 * 自动检索需要行内容时再走 content。
 */

export interface SearchHit {
  filePath: string
  fileName: string
  lineNumber: number
  lineContent: string
  matchStart: number
  matchEnd: number
  /** files 模式：该文件的命中次数（content 模式不填）。 */
  matchCount?: number
}

/** content 结果里单行展示长度的上限。只裁剪展示文本，matchStart 仍按原始行
 *  计算，搜索面板的 replace 位置不受影响。 */
export const SEARCH_MAX_LINE_CHARS = 500

/**
 * 把逐行结果折叠成「每个文件一条」。
 *
 * rg 的 files 模式已经是一条/文件（count 来自 -c）；索引 / Node 遍历给出的是
 * 逐行结果，按行数聚合。两类结果可以混着传，已带 matchCount 的按它计。
 */
export function toFileMatches(results: SearchHit[]): SearchHit[] {
  const counts = new Map<string, number>()
  for (const hit of results) {
    const n = typeof hit.matchCount === 'number' ? hit.matchCount : 1
    counts.set(hit.filePath, (counts.get(hit.filePath) ?? 0) + n)
  }
  return Array.from(counts, ([filePath, matchCount]) => ({
    filePath,
    fileName: filePath.split(/[\\/]/).pop() || '',
    lineNumber: 0,
    lineContent: '',
    matchStart: 0,
    matchEnd: 0,
    matchCount,
  }))
}

/** 长行只展示匹配点附近的一段，避免一条压缩行把结果撑爆 */
export function clipMatchLine(text: string, at: number, max = SEARCH_MAX_LINE_CHARS): string {
  if (text.length <= max) return text
  const half = Math.floor(max / 2)
  const start = Math.max(0, Math.min(at - half, text.length - max))
  const end = start + max
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}
