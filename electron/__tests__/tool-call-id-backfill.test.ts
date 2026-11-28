import { describe, it, expect } from 'vitest'
import { backfillMessageToolCallIds } from '../services/sqlite-store'

interface M {
  role: string
  toolCalls?: Array<{ id: string }>
  toolCallId?: string
}

const assistant = (ids: string[]): M => ({ role: 'assistant', toolCalls: ids.map((id) => ({ id })) })
const tool = (extra: Partial<M> = {}): M => ({ role: 'tool', ...extra })

describe('backfillMessageToolCallIds', () => {
  it('pairs legacy tool messages with their round ids in call order', () => {
    const messages = [assistant(['c1', 'c2']), tool(), tool(), assistant(['c3']), tool()]
    backfillMessageToolCallIds(messages)
    expect(messages.map((m) => m.toolCallId)).toEqual([undefined, 'c1', 'c2', undefined, 'c3'])
  })

  it('keeps persisted ids and only fills the gaps', () => {
    const messages = [assistant(['c1', 'c2']), tool({ toolCallId: 'c1' }), tool()]
    backfillMessageToolCallIds(messages)
    expect(messages[1].toolCallId).toBe('c1')
    expect(messages[2].toolCallId).toBe('c2')
  })

  it('leaves orphaned tool messages unpaired', () => {
    const messages = [tool(), { role: 'user' } as M, assistant(['c1']), tool(), tool()]
    backfillMessageToolCallIds(messages)
    // No pending round before the first one; the extra trailing response has no
    // call left to answer. Both stay undefined so the request sanitizer drops
    // them instead of inventing a pairing.
    expect(messages[0].toolCallId).toBeUndefined()
    expect(messages[3].toolCallId).toBe('c1')
    expect(messages[4].toolCallId).toBeUndefined()
  })

  it('clears pending ids at a user turn (interrupted round)', () => {
    const messages = [assistant(['c1', 'c2']), tool(), { role: 'user' } as M, tool()]
    backfillMessageToolCallIds(messages)
    expect(messages[1].toolCallId).toBe('c1')
    expect(messages[3].toolCallId).toBeUndefined()
  })

  it('is idempotent', () => {
    const messages = [assistant(['c1']), tool()]
    backfillMessageToolCallIds(messages)
    backfillMessageToolCallIds(messages)
    expect(messages[1].toolCallId).toBe('c1')
  })
})
