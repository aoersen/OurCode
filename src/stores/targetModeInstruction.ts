/**
 * Target-mode instruction injected into the system prompt when a session has
 * target mode enabled (agent mode only).
 *
 * It embeds the full operating spec (same source as the on-disk
 * `.ourcode/targemode/SPEC.md` — see services/targetMode/spec.ts) plus the
 * agent-specific rules that tie the spec to this app's tooling. The current
 * state summary (`<target_mode_status>`) is appended separately by
 * chatStore.runAgentLoop after reading implementationStatus.md.
 *
 * Both the instruction and the spec are catalog prompts (Settings → 自定义提示词):
 * `targetModeInstruction()` resolves overrides + the active prompt language at
 * call time. `TARGET_MODE_INSTRUCTION` remains a default-language snapshot for
 * compatibility/tests.
 */

import { promptText } from '@/services/prompts'

/** Resolve the target-mode system instruction for the current prompts. */
export function targetModeInstruction(): string {
  return '\n\n' + promptText('system.targetMode', { spec: promptText('system.targetModeSpec') })
}

/** Back-compat snapshot (default Chinese, no overrides). */
export const TARGET_MODE_INSTRUCTION = targetModeInstruction()
