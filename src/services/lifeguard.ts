/**
 * Lifeguard — pre-commit AI bug checking.
 *
 * Feeds the staged/unstaged diff to the configured model and asks for a strict
 * JSON list of potential bugs. Findings are rendered in the Git panel so the
 * user can fix issues before committing.
 */
import { sendLLMRequest } from '@/services/llm/LLMClient'
import { pickPrompt, promptText } from '@/services/prompts'
import { ApiConfigGroup } from '@/types'

export interface LifeguardFinding {
  severity: 'error' | 'warning' | 'info'
  file?: string
  line?: number
  message: string
  suggestion?: string
}

/** Run a Lifeguard check on a diff. Throws on unrecoverable errors. */
export async function runLifeguardCheck(
  diff: string,
  configGroup: ApiConfigGroup,
): Promise<LifeguardFinding[]> {
  const prompt = promptText('lifeguard.template', { diff: diff.slice(0, 20000) || pickPrompt('(空 diff)', '(empty diff)') })
  const req = {
    model: configGroup.defaultModel || '',
    messages: [
      { role: 'system' as const, content: promptText('lifeguard.system') },
      { role: 'user' as const, content: prompt },
    ],
    stream: false,
    temperature: 0.2,
    maxTokens: 3000,
    topP: 1,
    frequencyPenalty: 0,
    presencePenalty: 0,
  }

  let raw = ''
  for await (const chunk of sendLLMRequest(req, configGroup)) {
    if (chunk.content) raw += chunk.content
    if (chunk.done) break
  }

  return parseFindings(raw)
}

/** Robustly parse a findings JSON array (tolerates fenced output / prose) */
export function parseFindings(raw: string): LifeguardFinding[] {
  // Strip markdown fences if present
  let text = raw.trim().replace(/^```[\w-]*\n?/, '').replace(/\n?```$/, '').trim()
  // Fall back to the first balanced [ ... ] block if the model wrapped prose around it
  const start = text.indexOf('[')
  const end = text.lastIndexOf(']')
  if (start !== -1 && end > start) {
    text = text.slice(start, end + 1)
  }
  try {
    const parsed = JSON.parse(text)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((f: any) => f && typeof f.message === 'string')
      .map((f: any) => ({
        severity: (['error', 'warning', 'info'].includes(f.severity) ? f.severity : 'info') as LifeguardFinding['severity'],
        file: typeof f.file === 'string' ? f.file : undefined,
        line: typeof f.line === 'number' ? f.line : undefined,
        message: f.message,
        suggestion: typeof f.suggestion === 'string' ? f.suggestion : undefined,
      }))
  } catch {
    return []
  }
}
