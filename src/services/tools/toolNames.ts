/**
 * Provider-facing tool names.
 *
 * OpenAI / DeepSeek / Anthropic and every compatible gateway restrict function
 * names to `^[a-zA-Z0-9_-]+$` (max 64 chars). Dynamic tool names are built
 * from third-party input — skill frontmatter can read
 * `name: stitch::code-to-design`, MCP servers can expose dots — so a single
 * ':' or '.' makes the provider reject the ENTIRE request with HTTP 400
 * ("Invalid 'tools[N].function.name'"), not just that one tool.
 *
 * Every name that crosses the wire goes through here. Callers keep the alias
 * map so the model's (rewritten) call still routes to the real tool.
 */

export const WIRE_TOOL_NAME_RE = /^[a-zA-Z0-9_-]+$/

/** Provider limit (OpenAI / Anthropic both cap function names at 64). */
export const MAX_WIRE_TOOL_NAME_LENGTH = 64

/** Rewrite one tool name into the provider-safe alphabet. Deterministic, so
 *  the same real name always produces the same wire name (provider prefix
 *  caches and stored tool_calls stay stable across turns). */
export function toWireToolName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, MAX_WIRE_TOOL_NAME_LENGTH)
  return cleaned || 'tool'
}

interface WireNamedDefinition {
  function: { name: string }
}

/**
 * Rewrite a definition list so every wire name is provider-legal. Returns the
 * aliases (wire → real) needed to route a model call back to the real tool.
 *
 * Collisions after sanitizing (`a::b` vs `a__b`) get a numeric suffix in input
 * order — deterministic, so the tool array stays byte-identical for identical
 * tool sets.
 */
export function toWireToolDefinitions<T extends WireNamedDefinition>(
  defs: T[],
): { defs: T[]; aliases: Map<string, string> } {
  const used = new Set<string>()
  const aliases = new Map<string, string>()
  const out: T[] = []

  for (const def of defs) {
    const real = def.function.name
    const base = toWireToolName(real)
    let wire = base
    for (let n = 2; used.has(wire); n++) {
      const suffix = `_${n}`
      wire = toWireToolName(base.slice(0, MAX_WIRE_TOOL_NAME_LENGTH - suffix.length)) + suffix
    }
    used.add(wire)
    if (wire !== real) aliases.set(wire, real)
    out.push(wire === real ? def : { ...def, function: { ...def.function, name: wire } })
  }

  return { defs: out, aliases }
}
