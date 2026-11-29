import { describe, it, expect } from 'vitest'
import { clipMatchLine, toFileMatches, SEARCH_MAX_LINE_CHARS, type SearchHit } from '../services/search-parse'

function contentHit(filePath: string, lineNumber: number, lineContent = 'x'): SearchHit {
  return { filePath, fileName: filePath.split(/[\\/]/).pop() || '', lineNumber, lineContent, matchStart: 0, matchEnd: 1 }
}

describe('toFileMatches', () => {
  it('folds per-line hits into one entry per file', () => {
    const hits = [
      contentHit('E:/p/src/a.ts', 1),
      contentHit('E:/p/src/a.ts', 9),
      contentHit('E:/p/src/b.ts', 3),
    ]
    const files = toFileMatches(hits)
    expect(files).toHaveLength(2)
    expect(files.find((f) => f.filePath === 'E:/p/src/a.ts')).toMatchObject({
      fileName: 'a.ts',
      lineNumber: 0,
      lineContent: '',
      matchCount: 2,
    })
    expect(files.find((f) => f.filePath === 'E:/p/src/b.ts')?.matchCount).toBe(1)
  })

  it('keeps pre-aggregated counts from rg files mode (-c)', () => {
    const files = toFileMatches([
      { ...contentHit('E:/p/src/a.ts', 0), matchCount: 7 },
    ])
    expect(files).toHaveLength(1)
    expect(files[0].matchCount).toBe(7)
  })

  it('handles windows and posix separators for fileName', () => {
    const files = toFileMatches([contentHit('E:\\p\\src\\a.ts', 1), contentHit('E:/p/src/b.ts', 1)])
    expect(files.map((f) => f.fileName).sort()).toEqual(['a.ts', 'b.ts'])
  })

  it('returns an empty list for no hits', () => {
    expect(toFileMatches([])).toEqual([])
  })
})

describe('clipMatchLine', () => {
  it('leaves short lines untouched', () => {
    expect(clipMatchLine('const x = 1', 6)).toBe('const x = 1')
  })

  it('windows around the match for long lines', () => {
    const line = `const head = ${'a'.repeat(1000)} NEEDLE ${'b'.repeat(1000)}`
    const at = line.indexOf('NEEDLE')
    const clipped = clipMatchLine(line, at)
    expect(clipped.length).toBeLessThanOrEqual(SEARCH_MAX_LINE_CHARS + 2) // 两个省略号
    expect(clipped).toContain('NEEDLE')
    expect(clipped.startsWith('…')).toBe(true)
    expect(clipped.endsWith('…')).toBe(true)
  })

  it('allows a custom limit', () => {
    const line = '0123456789'.repeat(20)
    expect(clipMatchLine(line, 100, 40).length).toBeLessThanOrEqual(42)
  })
})
