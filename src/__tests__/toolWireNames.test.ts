import { describe, it, expect, vi } from 'vitest'
import { MAX_WIRE_TOOL_NAME_LENGTH, WIRE_TOOL_NAME_RE, toWireToolDefinitions, toWireToolName } from '../services/tools/toolNames'
import { ToolExecutor } from '../services/tools/ToolExecutor'

const def = (name: string) => ({
  type: 'function' as const,
  function: { name, description: '', parameters: {} },
})

describe('toWireToolName', () => {
  it('leaves provider-legal names untouched', () => {
    expect(toWireToolName('read_file')).toBe('read_file')
    expect(toWireToolName('mcp__git__git_status')).toBe('mcp__git__git_status')
    expect(toWireToolName('skill__code-review')).toBe('skill__code-review')
  })

  it('rewrites the namespace separators skill frontmatter uses', () => {
    // The real-world 400: a Stitch skill declares `name: stitch::code-to-design`
    // and the IDE used to send `skill__stitch::code-to-design` verbatim.
    expect(toWireToolName('skill__stitch::code-to-design')).toBe('skill__stitch__code-to-design')
    expect(WIRE_TOOL_NAME_RE.test('skill__stitch::code-to-design')).toBe(false)
  })

  it('rewrites dots and other illegal characters', () => {
    expect(toWireToolName('mcp__my.server__do.thing')).toBe('mcp__my_server__do_thing')
    expect(toWireToolName('tool name/with spaces')).toBe('tool_name_with_spaces')
  })

  it('caps names at the provider limit and never returns an empty name', () => {
    const long = toWireToolName(`skill__${'x'.repeat(200)}`)
    expect(long.length).toBe(MAX_WIRE_TOOL_NAME_LENGTH)
    expect(WIRE_TOOL_NAME_RE.test(long)).toBe(true)
    expect(toWireToolName('')).toBe('tool')
    expect(toWireToolName(':::')).toBe('___')
  })
})

describe('toWireToolDefinitions', () => {
  it('returns aliases only for rewritten names', () => {
    const { defs, aliases } = toWireToolDefinitions([
      def('read_file'),
      def('skill__stitch::generate-design'),
    ])
    expect(defs.map((d) => d.function.name)).toEqual(['read_file', 'skill__stitch__generate-design'])
    expect(aliases.get('skill__stitch__generate-design')).toBe('skill__stitch::generate-design')
    expect(aliases.has('read_file')).toBe(false)
  })

  it('dedupes sanitize collisions deterministically', () => {
    const a = def('mcp__a::b')
    const b = def('mcp__a__b')
    const { defs, aliases } = toWireToolDefinitions([a, b])
    const names = defs.map((d) => d.function.name)
    expect(names[0]).toBe('mcp__a__b')
    expect(names[1]).toBe('mcp__a__b_2')
    expect(aliases.get('mcp__a__b_2')).toBe('mcp__a__b')
    // Same input → same output (provider prefix caches depend on it).
    expect(toWireToolDefinitions([a, b]).defs.map((d) => d.function.name)).toEqual(names)
  })

  it('does not mutate the input definitions', () => {
    const original = def('skill__stitch::code-to-design')
    toWireToolDefinitions([original])
    expect(original.function.name).toBe('skill__stitch::code-to-design')
  })

  it('makes every emitted name legal', () => {
    const { defs } = toWireToolDefinitions([
      def('skill__stitch::code-to-design'),
      def('mcp__my.server__do.thing'),
      def('weird:name.with/slashes'),
    ])
    for (const d of defs) expect(WIRE_TOOL_NAME_RE.test(d.function.name)).toBe(true)
  })
})

describe('ToolExecutor wire-name routing', () => {
  it('sanitizes dynamic definitions and maps calls back to the real name', () => {
    vi.stubGlobal('window', { electronAPI: {} })
    const ex = new ToolExecutor()
    ;(ex as any).skillTools = [def('skill__stitch::code-to-design')]
    ;(ex as any).dynamicTools = [def('mcp__my.server__do.thing')]

    const names = ex.getToolDefinitions().map((d) => d.function.name)
    expect(names).toContain('skill__stitch__code-to-design')
    expect(names).toContain('mcp__my_server__do_thing')
    expect(names.some((n) => !WIRE_TOOL_NAME_RE.test(n))).toBe(false)

    expect(ex.resolveToolName('skill__stitch__code-to-design')).toBe('skill__stitch::code-to-design')
    expect(ex.resolveToolName('mcp__my_server__do_thing')).toBe('mcp__my.server__do.thing')
    expect(ex.resolveToolName('read_file')).toBe('read_file')

    // Approval rules were written against the real name — resolution keeps
    // skills read-only and MCP third-party calls gated.
    expect(ex.requiresApproval('skill__stitch__code-to-design')).toBe(false)
    expect(ex.requiresApproval('mcp__my_server__do_thing')).toBe(true)
  })

  it('executes the real MCP server/tool behind a sanitized name', async () => {
    const callTool = vi.fn(async () => ({ ok: true, result: 'done' }))
    const recordUsage = vi.fn(async () => [])
    vi.stubGlobal('window', {
      electronAPI: { mcpCallTool: callTool, recordUsage },
      dispatchEvent: () => {},
    })
    const ex = new ToolExecutor()
    ;(ex as any).dynamicTools = [def('mcp__my.server__do.thing')]
    ex.getToolDefinitions()

    const result = await ex.execute({ id: 'call-1', name: 'mcp__my_server__do_thing', arguments: { x: 1 } })

    expect(callTool).toHaveBeenCalledWith('my.server', 'do.thing', { x: 1 })
    expect(result.result).toBe('done')
    expect(result.name).toBe('mcp__my.server__do.thing')
  })
})
