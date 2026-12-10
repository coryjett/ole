// The Live tab's call in a nutshell (#198 part 2) comes from the running summary's one call: decisions kept the way
// commitments are, questions answered since, key statements by who said them; read back from disk, corrected like
// the rest of the record, and carried into the prompts and the notes.
import { describe, expect, it, vi } from 'vitest'
import { EMPTY_MEMORY, SUMMARY_SYSTEM, STATEMENTS_MAX, callMemoryText, createCallSummarizer, fromOleNotes, isEmptyMemory, parseCallMemory, savedCallMemory } from '../../src/main/ole/core/callSummary'
import { correctMemory } from '../../src/main/ole/core/corrections'
import type { OleCallMemory } from '../../src/main/ole/core/types'

const reply = (o: object) => JSON.stringify({ summary: 's', openQuestions: [], commitments: [], ...o })

describe('the summary prompt asks for the nutshell in the same reply', () => {
  it('names decisions, answered questions and key statements with who', () => {
    for (const k of ['"decisions"', '"answeredQuestions"', '"keyStatements"', '"who"']) expect(SUMMARY_SYSTEM).toContain(k)
  })
  it('asks for key statements as short notes that scan, not full sentences', () => {
    expect(SUMMARY_SYSTEM).toContain('at most 8 words')
  })
  it('keeps questions and decisions short and key statements free of introductions', () => {
    expect(SUMMARY_SYSTEM).toContain('each a short question of at most 10 words')
    expect(SUMMARY_SYSTEM).toContain('each a short note of at most 10 words')
    expect(SUMMARY_SYSTEM).toContain('Never small talk, introductions')
  })
})

describe('parsing the nutshell (#198)', () => {
  it('reads decisions, answered questions and key statements', () => {
    const m = parseCallMemory(reply({ decisions: ['Pilot in January'], answeredQuestions: ['Which regions?'], keyStatements: [{ who: 'Dana', what: 'Budget approved' }, 'Two weeks for security'] }), EMPTY_MEMORY)!
    expect(m.decisions).toEqual(['Pilot in January'])
    expect(m.answeredQuestions).toEqual(['Which regions?'])
    expect(m.keyStatements).toEqual([{ who: 'Dana', what: 'Budget approved' }, { who: '', what: 'Two weeks for security' }])
  })
  it('a record without them reads exactly as before', () => {
    expect(parseCallMemory(reply({}), EMPTY_MEMORY)).toEqual({ summary: 's', openQuestions: [], commitments: [] })
  })
  it('an earlier decision the reply leaves out is kept; repeats are not added twice', () => {
    const prev: OleCallMemory = { ...EMPTY_MEMORY, decisions: ['Pilot in January'] }
    expect(parseCallMemory(reply({ decisions: ['Okta for SSO'] }), prev)!.decisions).toEqual(['Pilot in January', 'Okta for SSO'])
    expect(parseCallMemory(reply({ decisions: ['pilot in January.'] }), prev)!.decisions).toEqual(['Pilot in January'])
    expect(parseCallMemory(reply({}), prev)!.decisions).toEqual(['Pilot in January'])
  })
  it('answered questions build up and never include one still open', () => {
    const prev: OleCallMemory = { ...EMPTY_MEMORY, openQuestions: ['Who owns it?'], answeredQuestions: ['Which regions?'] }
    const m = parseCallMemory(reply({ openQuestions: ['Who owns it?'], answeredQuestions: ['Who owns it?', 'What version?'] }), prev)!
    expect(m.answeredQuestions).toEqual(['Which regions?', 'What version?'])
    expect(m.openQuestions).toEqual(['Who owns it?'])
  })
  it('key statements follow the reply, capped; left out, the earlier ones stay', () => {
    const many = Array.from({ length: STATEMENTS_MAX + 3 }, (_, i) => ({ who: 'A', what: `S${i}` }))
    expect(parseCallMemory(reply({ keyStatements: many }), EMPTY_MEMORY)!.keyStatements).toHaveLength(STATEMENTS_MAX)
    const prev: OleCallMemory = { ...EMPTY_MEMORY, keyStatements: [{ who: 'A', what: 'kept' }] }
    expect(parseCallMemory(reply({}), prev)!.keyStatements).toEqual([{ who: 'A', what: 'kept' }])
  })
  it('wrong shapes are ignored', () => {
    const m = parseCallMemory(reply({ decisions: 'yes', answeredQuestions: 3, keyStatements: [{ who: 'A' }, 7] }), EMPTY_MEMORY)!
    expect(m).not.toHaveProperty('decisions')
    expect(m).not.toHaveProperty('answeredQuestions')
    expect(m.keyStatements ?? []).toEqual([])
  })
})

describe('the nutshell elsewhere (#198)', () => {
  const m: OleCallMemory = { ...EMPTY_MEMORY, decisions: ['Pilot with Acme'], answeredQuestions: ['Acme regions?'], keyStatements: [{ who: 'Acme', what: 'Acme needs SSO' }] }
  it('is saved and read back', () => {
    expect(savedCallMemory(JSON.parse(JSON.stringify(m)))).toMatchObject({ decisions: m.decisions, answeredQuestions: m.answeredQuestions, keyStatements: m.keyStatements })
    expect(isEmptyMemory({ ...EMPTY_MEMORY, decisions: ['x'] })).toBe(false)
  })
  it('takes the person\'s corrections', () => {
    const fixed = correctMemory(m, [{ find: 'Acme', replace: 'Acne' }]).memory
    expect(fixed.decisions).toEqual(['Pilot with Acne'])
    expect(fixed.answeredQuestions).toEqual(['Acne regions?'])
    expect(fixed.keyStatements).toEqual([{ who: 'Acne', what: 'Acne needs SSO' }])
  })
  it('decisions go to the prompts and the notes', () => {
    expect(callMemoryText(m)).toContain('Decisions:\n- Pilot with Acme')
    expect(fromOleNotes(m)).toContain('**Decisions**\n- Pilot with Acme')
  })
  it('the next update is given the lists so far', async () => {
    const chat = vi.fn(async () => ({ content: reply({ decisions: ['Pilot with Acme'] }) }))
    let t = 0
    const s = createCallSummarizer({ chat, now: () => t, everyMs: 10 })
    t = 20; s.push({ speaker: 'A', text: 'let us do the pilot', startMs: 0 })
    await vi.waitFor(() => expect(s.memory().decisions).toEqual(['Pilot with Acme']))
    t = 40; s.push({ speaker: 'A', text: 'and Okta', startMs: 1000 })
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(2))
    const user = (chat.mock.calls[1] as unknown as [{ messages: Array<{ content: string }> }])[0].messages[1].content
    expect(user).toContain('Decisions so far:\n- Pilot with Acme')
    expect(user).toContain('Answered questions so far:\n(none)')
  })
})
