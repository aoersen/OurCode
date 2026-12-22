/**
 * Chat slash commands (Copilot-style): typing "/" in the chat input shows a
 * menu of prompt templates; selecting one fills the input with a prompt that
 * embeds the current editor selection / file context.
 *
 * The menu is a hybrid of:
 *  - static prompt templates (SLASH_COMMANDS below),
 *  - skill-derived commands: every discovered SKILL.md becomes a `/name`
 *    command whose template tells the agent to load skill__<name> first
 *    (progressive loading — the full instructions stay out of the prompt
 *    until the model actually invokes the skill tool), and
 *  - Claude Code custom commands: `.claude/commands/**\/*.md` (project) and
 *    `~/.claude/commands/**\/*.md` (global). The Markdown body is the prompt;
 *    `$ARGUMENTS` / `$1` are mapped onto the current selection.
 */

import { listSkills, getHomeRoot, getWorkspaceRoot } from '@/services/skills/skillManager'
import { pickPrompt, promptText } from '@/services/prompts'

export interface SlashCommand {
  id: string
  name: string
  description: string
  template: string
  /** Skill-backed commands keep their metadata so the template can be
   *  re-resolved from the (editable) prompt catalog at execution time. */
  skillName?: string
  skillDescription?: string
}

export interface SlashContext {
  selection: string
  file: string
  language: string
}

/** Built-in templates, resolved fresh so Settings → 自定义提示词 overrides and
 *  the active prompt language apply immediately. */
function staticSlashCommands(): SlashCommand[] {
  return [
    { id: 'explain', name: 'explain', description: '解释代码', template: promptText('slash.explain') },
    { id: 'refactor', name: 'refactor', description: '重构建议', template: promptText('slash.refactor') },
    { id: 'test', name: 'test', description: '生成单元测试', template: promptText('slash.test') },
    { id: 'review', name: 'review', description: '代码审查', template: promptText('slash.review') },
    { id: 'fix', name: 'fix', description: '修复问题', template: promptText('slash.fix') },
    { id: 'docs', name: 'docs', description: '生成文档注释', template: promptText('slash.docs') },
    { id: 'perf', name: 'perf', description: '性能优化', template: promptText('slash.perf') },
    { id: 'security', name: 'security', description: '安全检查', template: promptText('slash.security') },
  ]
}

/** Default-language snapshot (kept for UI initial state / back-compat). */
export const SLASH_COMMANDS: SlashCommand[] = staticSlashCommands()

/** Filter commands by the typed query (e.g. "/tes" → test). */
export function filterSlashCommands(query: string, source: SlashCommand[] = SLASH_COMMANDS): SlashCommand[] {
  const q = query.toLowerCase()
  if (!q) return source
  return source.filter((c) => c.name.startsWith(q) || c.description.includes(q))
}

/** Template for a skill-backed slash command (placeholders handled by buildSlashPrompt). */
function skillCommandTemplate(skillName: string, description: string): string {
  const intro = description ? pickPrompt(`（技能简介：${description}）`, ` (Skill description: ${description})`) : ''
  return promptText('slash.skillTemplate', { skillName, intro })
}

/**
 * Skill-derived slash commands: one `/name` command per discovered SKILL.md
 * (workspace + global). Keeps the skill index compact — the command only
 * carries the one-line description; the body loads on demand via skill__<name>.
 */
export async function getSkillSlashCommands(rootOverride?: string): Promise<SlashCommand[]> {
  const skills = await listSkills(false, rootOverride)
  return skills.map((s) => ({
    id: `skill-${s.name}`,
    name: s.name,
    description: `[技能] ${s.description || s.name}`,
    template: skillCommandTemplate(s.name, s.description),
    skillName: s.name,
    skillDescription: s.description,
  }))
}

/** Full slash-command list: static templates + discovered skills + Claude
 *  Code custom commands. Custom commands override same-named built-ins (a
 *  project's `/review` should win over the generic template); project wins
 *  over global. */
export async function getAllSlashCommands(rootOverride?: string): Promise<SlashCommand[]> {
  const skills = await getSkillSlashCommands(rootOverride).catch(() => [])
  const home = await getHomeRoot().catch(() => '')
  const root = rootOverride ?? getWorkspaceRoot()
  const globalCommands = await getClaudeCommands(home, 'global').catch(() => [])
  const projectCommands = await getClaudeCommands(root, 'project').catch(() => [])
  return mergeCommands(staticSlashCommands(), skills, globalCommands, projectCommands)
}

/** Merge command groups by name; later groups replace earlier same-name entries
 *  while keeping the original menu position. */
function mergeCommands(...groups: SlashCommand[][]): SlashCommand[] {
  const byName = new Map<string, SlashCommand>()
  const order: string[] = []
  for (const group of groups) {
    for (const cmd of group) {
      if (!byName.has(cmd.name)) order.push(cmd.name)
      byName.set(cmd.name, cmd)
    }
  }
  return order.map((name) => byName.get(name)!)
}

export interface ClaudeCommandSource {
  name: string
  description: string
  template: string
}

/** Parse a Claude Code command file: optional `description` frontmatter, body
 *  is the prompt template. */
export function parseClaudeCommand(content: string, fallbackName: string): ClaudeCommandSource {
  let body = content.trim()
  let description = ''
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content)
  if (m) {
    body = content.slice(m[0].length).trim()
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^description\s*:\s*(.*)$/i.exec(line.trim())
      if (kv) description = kv[1].trim().replace(/^["']|["']$/g, '')
    }
  }
  if (!description) {
    const first = body.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith('#'))
    description = (first || fallbackName).trim().slice(0, 120)
  }
  return { name: fallbackName, description, template: body }
}

async function listDirSafe(dir: string): Promise<Array<{ name: string; isDirectory: boolean }>> {
  try {
    const entries = await window.electronAPI.listDir(dir)
    return (entries || []).map((e) => ({ name: e.name, isDirectory: !!e.isDirectory }))
  } catch {
    return []
  }
}

async function readFileSafe(path: string): Promise<string> {
  try {
    const { content } = await window.electronAPI.readFile(path)
    return content || ''
  } catch {
    return ''
  }
}

/**
 * Discover Claude Code custom commands under `<base>/.claude/commands`.
 * Subdirectories act as namespaces (`/frontend:component`), matching Claude
 * Code's convention. Depth is capped at one namespace level to bound IPC.
 */
export async function getClaudeCommands(base: string, scope: 'project' | 'global'): Promise<SlashCommand[]> {
  if (!base) return []
  const root = `${base.replace(/[\\/]$/, '')}/.claude/commands`
  // Home-dir command folders live outside the main-process fs allowlist —
  // authorize the scan root so fs:listDir isn't rejected (no-op when known).
  try { await window.electronAPI?.authorize?.(root) } catch { /* keep going */ }
  const out: SlashCommand[] = []

  const collect = async (dir: string, namespace: string, depth: number): Promise<void> => {
    const entries = await listDirSafe(dir)
    for (const entry of entries) {
      if (entry.isDirectory) {
        if (depth > 0) await collect(`${dir}/${entry.name}`, `${namespace}${entry.name}:`, depth - 1)
        continue
      }
      if (!/\.md$/i.test(entry.name)) continue
      const filePath = `${dir}/${entry.name}`
      const raw = await readFileSafe(filePath)
      if (!raw.trim()) continue
      const fallbackName = `${namespace}${entry.name.replace(/\.md$/i, '')}`
      const parsed = parseClaudeCommand(raw, fallbackName)
      if (!parsed.template) continue
      out.push({
        id: `claude-${scope}-${filePath}`,
        name: parsed.name,
        description: parsed.description,
        template: parsed.template,
      })
    }
  }

  await collect(root, '', 1)
  return out
}

/** Fill a command's template with the current editor context. Supports both
 *  our `{{selection}}` placeholders and Claude Code's `$ARGUMENTS` / `$1`.
 *  Single-pass: inserted selection text is never re-scanned for placeholders. */
export function buildSlashPrompt(command: SlashCommand, ctx: SlashContext): string {
  const selection = ctx.selection?.trim() || '（未选中代码，请补充描述要处理的代码）'
  // Re-resolve built-in / skill templates so prompt overrides and prompt
  // language changes apply even when the command list was discovered earlier.
  const builtin = staticSlashCommands().find((c) => c.id === command.id)
  const template = builtin
    ? builtin.template
    : command.skillName !== undefined
      ? skillCommandTemplate(command.skillName, command.skillDescription || '')
      : command.template
  return template.replace(
    /\{\{selection\}\}|\{\{language\}\}|\{\{file\}\}|\$\{?ARGUMENTS\}?|\$1\b|\$[2-9]\b/g,
    (token) => {
      if (token === '{{language}}') return ctx.language || ''
      if (token === '{{file}}') return ctx.file || ''
      if (token === '{{selection}}' || token === '$1' || /ARGUMENTS/.test(token)) return selection
      return '' // $2..$9 have no positional value in a one-shot prompt
    },
  )
}

/** Read the current editor selection/file context from the active Monaco editor. */
export function getEditorSlashContext(): SlashContext {
  const editor = (window as unknown as { __monacoEditor?: { getSelection: () => { isEmpty: () => boolean }; getModel: () => { getValueInRange: (r: unknown) => string; uri: { path: string } } } }).__monacoEditor
  let selection = ''
  let file = ''
  let language = ''
  if (editor) {
    const sel = editor.getSelection()
    const model = editor.getModel()
    if (model) {
      if (sel && !sel.isEmpty()) selection = model.getValueInRange(sel)
      file = model.uri.path
      language = model.uri.path.split('.').pop() || ''
    }
  }
  return { selection, file, language }
}
