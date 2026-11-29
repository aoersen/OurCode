import { describe, it, expect, vi } from 'vitest'
import { retrieveRelevantContext, hasExplicitReference } from '../services/tools/context'

// Skill discovery touches the real filesystem; retrieval tests don't need it.
vi.mock('@/services/skills/skillManager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/skills/skillManager')>()),
  listSkills: vi.fn(async () => []),
  buildSkillIndex: vi.fn(async () => ''),
}))

function stubWorkspace(files: Record<string, string>, nameHits: string[]) {
  vi.stubGlobal('window', {
    electronAPI: {
      searchFiles: async () => nameHits,
      searchInFiles: async () => [],
      readFile: async (p: string) => {
        if (!(p in files)) throw new Error(`ENOENT: ${p}`)
        return { content: files[p] }
      },
    },
  })
}

describe('retrieved_context binary filtering', () => {
  it('never injects decoded image bytes into the prompt', async () => {
    stubWorkspace(
      {
        'E:/proj/disguise_icon_1.png': '\u0000\u0000PNG\r\n\u001a\n\u0089PNG\u0000\u0000\u0000\rIHDR',
        'E:/proj/main.ts': 'export const iconSize = 32\n',
      },
      ['E:/proj/disguise_icon_1.png', 'E:/proj/main.ts'],
    )

    const text = await retrieveRelevantContext('check icon handling in main.ts', [], 'E:/proj')

    expect(text).toContain('main.ts')
    expect(text).not.toContain('disguise_icon_1.png')
    expect(text).not.toContain('\u0000')
    expect(text).not.toContain('IHDR')
  })

  it('drops an extensionless binary discovered by content sniffing', async () => {
    stubWorkspace(
      {
        'E:/proj2/blob': '\u0000\u0001\u0002binary payload\u0000',
        'E:/proj2/util.ts': 'export const x = 1\n',
      },
      ['E:/proj2/blob', 'E:/proj2/util.ts'],
    )

    const text = await retrieveRelevantContext('look at util.ts blob', [], 'E:/proj2')

    expect(text).toContain('util.ts')
    expect(text).not.toContain('- E:/proj2/blob')
    expect(text).not.toContain('binary payload')
  })

  it('keeps an explicitly attached text file', async () => {
    stubWorkspace(
      { 'E:/proj3/notes.ts': 'const answer = 42\n' },
      [],
    )

    const text = await retrieveRelevantContext('解释一下', ['E:/proj3/notes.ts'], 'E:/proj3')

    expect(text).toContain('E:/proj3/notes.ts')
    expect(text).toContain('const answer = 42')
  })
})

describe('auto retrieval trigger', () => {
  function stubSpySearch() {
    const searchFiles = vi.fn(async () => [] as string[])
    const searchInFiles = vi.fn(async () => [] as any[])
    vi.stubGlobal('window', {
      electronAPI: {
        searchFiles,
        searchInFiles,
        readFile: async () => ({ content: '' }),
      },
    })
    return { searchFiles, searchInFiles }
  }

  it('does not scan the project for plain prose', async () => {
    const { searchFiles, searchInFiles } = stubSpySearch()

    const text = await retrieveRelevantContext('why is the search slow?', [], 'E:/proj4')

    expect(text).toBe('')
    expect(searchFiles).not.toHaveBeenCalled()
    expect(searchInFiles).not.toHaveBeenCalled()
  })

  it('still scans on code-like references', async () => {
    const { searchFiles, searchInFiles } = stubSpySearch()

    await retrieveRelevantContext('看下 processView 的实现', [], 'E:/proj5')

    expect(searchFiles).toHaveBeenCalledTimes(1)
    expect(searchInFiles).toHaveBeenCalledTimes(1)
  })
})

describe('hasExplicitReference', () => {
  it('only reacts to code-like references', () => {
    expect(hasExplicitReference('继续优化一下')).toBe(false)
    expect(hasExplicitReference('why is the search slow?')).toBe(false)
    expect(hasExplicitReference('update the API docs')).toBe(false)
    expect(hasExplicitReference('看下 processView')).toBe(true)
    expect(hasExplicitReference('check search_in_files')).toBe(true)
    expect(hasExplicitReference('check src/main.ts')).toBe(true)
  })
})
