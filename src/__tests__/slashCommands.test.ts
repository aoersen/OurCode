import { describe, it, expect, beforeEach, vi } from 'vitest'
import { filterSlashCommands, buildSlashPrompt, SLASH_COMMANDS, getSkillSlashCommands, getAllSlashCommands, getClaudeCommands, parseClaudeCommand } from '@/services/commands/slashCommands'

describe('slashCommands', () => {
  it('registers a set of built-in commands', () => {
    expect(SLASH_COMMANDS.length).toBeGreaterThanOrEqual(5)
    const ids = new Set(SLASH_COMMANDS.map((c) => c.id))
    expect(ids.size).toBe(SLASH_COMMANDS.length)
  })

  it('filters by name prefix', () => {
    expect(filterSlashCommands('tes').map((c) => c.id)).toContain('test')
    expect(filterSlashCommands('explain').map((c) => c.id)).toEqual(['explain'])
  })

  it('returns all commands for an empty query', () => {
    expect(filterSlashCommands('')).toHaveLength(SLASH_COMMANDS.length)
  })

  it('filters a custom source array when provided', () => {
    const custom = [{ id: 'x', name: 'alpha', description: 'first', template: 't' }]
    expect(filterSlashCommands('', custom)).toHaveLength(1)
    expect(filterSlashCommands('alp', custom).map((c) => c.id)).toEqual(['x'])
    expect(filterSlashCommands('zzz', custom)).toHaveLength(0)
    // Defaults to the built-in list when the source is omitted
    expect(filterSlashCommands('')).toHaveLength(SLASH_COMMANDS.length)
  })

  it('builds a prompt from the template with context', () => {
    const cmd = SLASH_COMMANDS.find((c) => c.id === 'explain')!
    const prompt = buildSlashPrompt(cmd, { selection: 'const x = 1', file: '/a/b.ts', language: 'ts' })
    expect(prompt).toContain('const x = 1')
    expect(prompt).toContain('```ts')
    expect(prompt).not.toContain('{{selection}}')
    expect(prompt).not.toContain('{{language}}')
  })

  it('fills a placeholder with a hint when no selection exists', () => {
    const cmd = SLASH_COMMANDS.find((c) => c.id === 'review')!
    const prompt = buildSlashPrompt(cmd, { selection: '', file: '', language: '' })
    expect(prompt).not.toContain('{{selection}}')
  })
})

describe('skill-derived slash commands', () => {
  const root = 'C:/workspace'
  const mockApi = {
    listDir: vi.fn(async (dir: string) => {
      if (dir === `${root}/skills`) return [{ name: 'code-review', isDirectory: true, isHidden: false }]
      if (dir === `${root}/.claude/skills`) return []
      if (dir === `${root}/.ourcode/skills`) return []
      return []
    }),
    readFile: vi.fn(async (path: string) => {
      const files: Record<string, string> = {
        [`${root}/skills/code-review/SKILL.md`]: '---\nname: code-review\ndescription: 代码审查\n---\n# 正文\n步骤一\n',
      }
      return { content: files[path] || '', encoding: 'utf-8' }
    }),
    stat: vi.fn(async () => ({ size: 1, isFile: true, isDirectory: false, createdAt: 1, modifiedAt: 1000 })),
    getPath: vi.fn(async () => 'C:/userData'),
  }

  beforeEach(() => {
    vi.stubGlobal('window', { electronAPI: mockApi })
    vi.resetModules()
  })

  it('derives one /name command per discovered skill', async () => {
    const cmds = await getSkillSlashCommands(root)
    // code-review (on disk) + skill-creator (built-in).
    expect(cmds).toHaveLength(2)
    const codeReview = cmds.find((c) => c.id === 'skill-code-review')!
    expect(codeReview.name).toBe('code-review')
    expect(codeReview.description).toContain('代码审查')
    const creator = cmds.find((c) => c.id === 'skill-skill-creator')!
    expect(creator.name).toBe('skill-creator')
  })

  it('skill templates instruct loading skill__<name> before acting', async () => {
    const cmds = await getSkillSlashCommands(root)
    const cmd = cmds.find((c) => c.id === 'skill-code-review')!
    const prompt = buildSlashPrompt(cmd, { selection: '', file: '/a/b.ts', language: 'ts' })
    expect(prompt).toContain('skill__code-review')
    expect(prompt).not.toContain('{{selection}}')
    expect(prompt).not.toContain('{{file}}')
  })

  it('getAllSlashCommands merges static and skill commands without duplication', async () => {
    const all = await getAllSlashCommands(root)
    expect(all.length).toBe(SLASH_COMMANDS.length + 2)
    const ids = new Set(all.map((c) => c.id))
    expect(ids.size).toBe(all.length)
    expect(ids.has('skill-code-review')).toBe(true)
    expect(ids.has('skill-skill-creator')).toBe(true)
    expect(ids.has('explain')).toBe(true)
  })
})

describe('Claude Code custom commands', () => {
  const root = 'C:/cmd-ws'

  function stub(files: Record<string, string>, dirs: Record<string, Array<{ name: string; isDirectory: boolean }>>) {
    const api = {
      listDir: vi.fn(async (dir: string) => dirs[dir] || []),
      readFile: vi.fn(async (path: string) => {
        if (!(path in files)) throw new Error('ENOENT')
        return { content: files[path], encoding: 'utf-8' }
      }),
      stat: vi.fn(async () => ({ size: 1, isFile: true, isDirectory: false, createdAt: 1, modifiedAt: 1000 })),
      getPath: vi.fn(async (key: string) => (key === 'home' ? 'C:/home' : 'C:/userData')),
    }
    vi.stubGlobal('window', { electronAPI: api })
    return api
  }

  it('parses frontmatter description and maps $ARGUMENTS onto the selection', () => {
    const parsed = parseClaudeCommand('---\ndescription: Review staged changes\n---\nReview: $ARGUMENTS', 'review')
    expect(parsed.description).toBe('Review staged changes')
    const prompt = buildSlashPrompt(
      { id: 'x', name: 'review', description: parsed.description, template: parsed.template },
      { selection: 'diff body', file: '', language: '' },
    )
    expect(prompt).toBe('Review: diff body')
  })

  it('discovers project commands and one level of namespaces', async () => {
    stub(
      {
        [`${root}/.claude/commands/review.md`]: '---\ndescription: review code\n---\n审查 $ARGUMENTS',
        [`${root}/.claude/commands/frontend/component.md`]: '生成组件\n',
      },
      {
        [`${root}/.claude/commands`]: [
          { name: 'review.md', isDirectory: false },
          { name: 'frontend', isDirectory: true },
        ],
        [`${root}/.claude/commands/frontend`]: [{ name: 'component.md', isDirectory: false }],
      },
    )
    const cmds = await getClaudeCommands(root, 'project')
    expect(cmds.map((c) => c.name)).toEqual(['review', 'frontend:component'])
    expect(cmds[0].description).toBe('review code')
    expect(cmds[1].template).toContain('生成组件')
  })

  it('lets a project command override a same-named built-in', async () => {
    stub(
      { [`${root}/.claude/commands/review.md`]: '自定义审查流程\n' },
      { [`${root}/.claude/commands`]: [{ name: 'review.md', isDirectory: false }] },
    )
    const all = await getAllSlashCommands(root)
    const review = all.filter((c) => c.name === 'review')
    expect(review).toHaveLength(1)
    expect(review[0].id).toContain('claude-project-')
    expect(buildSlashPrompt(review[0], { selection: '', file: '', language: '' })).toContain('自定义审查流程')
  })
})
