import { describe, it, expect } from 'vitest'
import {
  countRequestTurns,
  hasTurnLimitCode,
  isExactTurnLimitNotice,
  isLongEnoughForTurnLimit,
  isSessionTurnLimitError,
  TURN_LIMIT_CODE,
} from '@/services/llm/turnLimit'

/**
 * Turn-limit detection tests. The detector must be narrow: only the gateway's
 * exact bilingual notice (or its structured param) may match, so a normal
 * model answering about the sentence is never mistaken for the gateway.
 */

const EN_NOTICE =
  'This conversation has reached 100 model turns. Run /compact to continue with a summarized context, or /new to start a new session.'
const ZH_NOTICE =
  '当前会话模型已回复 100 轮，达到上限。Codex 请输入 /compact 压缩上下文后继续，或输入 /new 新开会话；其他客户端请新建对话。'
const BILINGUAL = `${ZH_NOTICE}${EN_NOTICE}`

describe('isExactTurnLimitNotice', () => {
  it('matches the exact English / Chinese / bilingual gateway notice', () => {
    expect(isExactTurnLimitNotice(EN_NOTICE)).toBe(true)
    expect(isExactTurnLimitNotice(ZH_NOTICE)).toBe(true)
    expect(isExactTurnLimitNotice(BILINGUAL)).toBe(true)
  })

  it('matches the adapter status prefix and JSON error bodies', () => {
    expect(isExactTurnLimitNotice(`API 请求失败 (400): ${EN_NOTICE}`)).toBe(true)
    expect(isExactTurnLimitNotice(`status_code=400, ${ZH_NOTICE}`)).toBe(true)
    expect(
      isExactTurnLimitNotice(JSON.stringify({ error: { message: EN_NOTICE, param: TURN_LIMIT_CODE } })),
    ).toBe(true)
  })

  it('does not match an answer that merely mentions the sentence', () => {
    expect(isExactTurnLimitNotice(`The provider said: ${EN_NOTICE}`)).toBe(false)
    expect(isExactTurnLimitNotice('This conversation has reached a new level of quality.')).toBe(false)
    expect(isExactTurnLimitNotice(`${EN_NOTICE} Please retry later.`)).toBe(false)
    expect(isExactTurnLimitNotice(`${EN_NOTICE}\n\n${'more detail '.repeat(100)}`)).toBe(false)
  })

  it('requires both /compact and /new', () => {
    expect(isExactTurnLimitNotice('This conversation has reached 100 model turns. Run /compact to continue.')).toBe(false)
    expect(isExactTurnLimitNotice('当前会话模型已回复 100 轮，达到上限。请输入 /new。')).toBe(false)
  })
})

describe('isSessionTurnLimitError', () => {
  it('trusts the structured param anywhere in the error text', () => {
    const body = `{"error":{"param":"${TURN_LIMIT_CODE}"}}`
    expect(hasTurnLimitCode(body)).toBe(true)
    expect(isSessionTurnLimitError(body)).toBe(true)
  })

  it('recognizes the exact notice without the code', () => {
    expect(isSessionTurnLimitError(`API 请求失败 (400): ${BILINGUAL}`)).toBe(true)
  })

  it('leaves unrelated errors alone', () => {
    expect(isSessionTurnLimitError('API 请求失败 (400): prompt is too long')).toBe(false)
    expect(isSessionTurnLimitError('API 请求失败 (429): too many requests')).toBe(false)
  })
})

describe('countRequestTurns', () => {
  it('counts user turns and assistant replies, including tool-call declarations', () => {
    const counts = countRequestTurns([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1', toolCalls: [{}, {}] },
      { role: 'tool', content: 't1' },
      { role: 'assistant', content: 'a2' },
      { role: 'user', content: 'u2' },
    ])
    // 1 assistant + 2 tool calls + 1 assistant = 4 model turns; 2 user turns.
    expect(counts).toEqual({ userTurns: 2, modelTurns: 4 })
  })

  it('ignores system messages and tool results', () => {
    expect(
      countRequestTurns([
        { role: 'system', content: 'sys' },
        { role: 'tool', content: 't' },
      ]),
    ).toEqual({ userTurns: 0, modelTurns: 0 })
  })
})

describe('isLongEnoughForTurnLimit', () => {
  it('requires a genuinely long history', () => {
    expect(isLongEnoughForTurnLimit({ userTurns: 3, modelTurns: 10 })).toBe(false)
    expect(isLongEnoughForTurnLimit({ userTurns: 10, modelTurns: 1 })).toBe(true)
    expect(isLongEnoughForTurnLimit({ userTurns: 1, modelTurns: 30 })).toBe(true)
  })
})
