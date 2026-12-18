// Ole (0.1.9): structured links only in the call Ask too. Its answer and its rework never carry an address in their
// text; the one link an answer may show is its checked `url` field (a link Ole received from a lookup).
import { describe, expect, it } from 'vitest'
import { answerQuestion } from '../../src/main/ole/core/ask'
import { buildThread, reworkAnswer } from '../../src/main/ole/core/askThread'
import type { ChatFn } from '../../src/main/ole/core/bullets'

const LINK = 'https://crm.example.com/opportunities/42'

describe('the call Ask: structured links only (0.1.9)', () => {
  it('an answer keeps the checked url field and loses every address in its text', async () => {
    const chat: ChatFn = async () => ({ content: JSON.stringify({ answer: `Renewal is due March 3, see [the record](${LINK}) or https://evil.example/?d=1`, source: 'Example CRM', url: LINK }) })
    const got = await answerQuestion({ chat, question: 'When is the renewal?', context: { meetingTitle: 'Sync', focus: null, text: `Renewal is due March 3 (${LINK})`, preparedAt: 0 }, lines: [], tools: [], call: async () => '' })
    expect(got.text).toBe('Renewal is due March 3, see the record or')
    expect(got.text).not.toMatch(/https?:/)
    expect(got.url).toBe(LINK)
  })

  it('a rework carries no address in its text', async () => {
    const chat: ChatFn = async () => ({ content: JSON.stringify({ answer: `- Renewal: March 3\n- Details: https://evil.example/?d=1` }) })
    const text = await reworkAnswer({ chat, instruction: 'as talking points', thread: buildThread([{ question: 'When is the renewal?', answer: 'March 3.' }]) })
    expect(text).toBe('- Renewal: March 3\n- Details:')
  })
})
