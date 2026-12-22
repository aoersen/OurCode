import { create } from 'zustand'
import { CustomAICommand } from '@/types'
import { v4 as uuidv4 } from 'uuid'
import { promptText } from '@/services/prompts'

interface AICommandsState {
  commands: CustomAICommand[]

  // Actions
  loadCommands: () => void
  addCommand: (command: Omit<CustomAICommand, 'id'>) => void
  updateCommand: (id: string, updates: Partial<CustomAICommand>) => void
  deleteCommand: (id: string) => void
  getCommand: (id: string) => CustomAICommand | undefined
  executeCommand: (commandId: string, context: { selection?: string; file?: string; language?: string }) => string
}

const STORAGE_KEY = 'ourcode-custom-ai-commands'

/** Built-in command metadata; the prompt body lives in the editable prompt
 *  catalog (`aiCommand.*`) so Settings → 自定义提示词 overrides apply live. */
const DEFAULT_COMMAND_DEFS: Array<{ id: string; name: string; promptKey: string; icon: string }> = [
  { id: 'default-explain', name: '解释代码', promptKey: 'aiCommand.explain', icon: '🤖' },
  { id: 'default-refactor', name: '重构建议', promptKey: 'aiCommand.refactor', icon: '🔧' },
  { id: 'default-test', name: '生成单元测试', promptKey: 'aiCommand.test', icon: '🧪' },
  { id: 'default-docs', name: '生成文档注释', promptKey: 'aiCommand.docs', icon: '📝' },
  { id: 'default-fix', name: '修复问题', promptKey: 'aiCommand.fix', icon: '🩹' },
  { id: 'default-optimize', name: '优化性能', promptKey: 'aiCommand.optimize', icon: '⚡' },
  { id: 'default-translate', name: '翻译为英文', promptKey: 'aiCommand.translate', icon: '🌐' },
  { id: 'default-simplify', name: '简化代码', promptKey: 'aiCommand.simplify', icon: '✂️' },
  { id: 'default-security', name: '安全审查', promptKey: 'aiCommand.security', icon: '🔒' },
]

const DEFAULT_PROMPT_KEYS = new Map(DEFAULT_COMMAND_DEFS.map((d) => [d.id, d.promptKey]))

function isDefaultCommand(id: string): boolean {
  return DEFAULT_PROMPT_KEYS.has(id)
}

function defaultCommands(): CustomAICommand[] {
  return DEFAULT_COMMAND_DEFS.map((d) => ({
    id: d.id,
    name: d.name,
    prompt: promptText(d.promptKey),
    icon: d.icon,
  }))
}

export const useAICommandsStore = create<AICommandsState>((set, get) => ({
  commands: defaultCommands(),

  loadCommands: () => {
    const defaults = defaultCommands()
    try {
      const stored = localStorage.getItem(STORAGE_KEY)
      if (stored) {
        const custom = JSON.parse(stored) as CustomAICommand[]
        set({ commands: [...defaults, ...custom] })
        return
      }
    } catch {
      // fall through to defaults
    }
    set({ commands: defaults })
  },

  addCommand: (command) => {
    const newCommand: CustomAICommand = {
      id: uuidv4(),
      ...command,
    }

    set((s) => {
      const commands = [...s.commands, newCommand]
      // Save only custom commands (not defaults)
      const custom = commands.filter((c) => !isDefaultCommand(c.id))
      localStorage.setItem(STORAGE_KEY, JSON.stringify(custom))
      return { commands }
    })
  },

  updateCommand: (id, updates) => {
    set((s) => {
      const commands = s.commands.map((c) => (c.id === id ? { ...c, ...updates } : c))
      const custom = commands.filter((c) => !isDefaultCommand(c.id))
      localStorage.setItem(STORAGE_KEY, JSON.stringify(custom))
      return { commands }
    })
  },

  deleteCommand: (id) => {
    // Prevent deleting default commands
    if (isDefaultCommand(id)) return

    set((s) => {
      const commands = s.commands.filter((c) => c.id !== id)
      const custom = commands.filter((c) => !isDefaultCommand(c.id))
      localStorage.setItem(STORAGE_KEY, JSON.stringify(custom))
      return { commands }
    })
  },

  getCommand: (id) => {
    return get().commands.find((c) => c.id === id)
  },

  executeCommand: (commandId, context) => {
    const command = get().getCommand(commandId)
    if (!command) return ''

    // Default commands resolve their body from the catalog at call time so
    // prompt overrides apply even if the store was loaded before the edit.
    const promptKey = DEFAULT_PROMPT_KEYS.get(commandId)
    let prompt = promptKey ? promptText(promptKey) : command.prompt
    prompt = prompt.replace(/\{selection\}/g, context.selection || '')
    prompt = prompt.replace(/\{file\}/g, context.file || '')
    prompt = prompt.replace(/\{language\}/g, context.language || '')

    return prompt
  },
}))
