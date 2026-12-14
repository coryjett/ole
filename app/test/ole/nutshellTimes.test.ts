// The Live tab's questions, decisions and key statements show the call time each came up (#261), like the topics: the
// time the summary reply gives it inside the transcript that update read, else that transcript's last line, never its
// start (0:00 on the first update), kept across updates; an answered question keeps the time it was raised. Records
// saved before it read fine and show no time.
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EMPTY_MEMORY, createCallSummarizer, parseCallMemory, replyTimes, savedCallMemory, withItemTimes } from '../../src/main/ole/core/callSummary'
import { correctMemory } from '../../src/main/ole/core/corrections'
import { timeOf } from '../../src/main/ole/core/itemTimes'
import type { ChatFn } from '../../src/main/ole/core/bullets'
import type { OleCallMemory } from '../../src/main/ole/core/types'
import type { OleLiveState } from '../../src/shared/types'
import { OleNutshell } from '../../src/renderer/src/ole/OleNutshell'

const reply = (o: object) => ({ content: JSON.stringify({ summary: 's', openQuestions: [], commitments: [], ...o }) })
const live = (o: Partial<OleLiveState> = {}): OleLiveState => ({
  meetingId: 'm-1', preparing: false, error: null, blocked: null, unavailable: [], answers: [], bullets: [], openQuestions: [], commitments: [], prepared: null, ...o,
})
const times = (html: string) => [...html.matchAll(/<time[^>]*>([^<]*)<\/time>/g)].map(m => m[1])

describe('when an item first came up (#261)', () => {
  it('a new item takes the update\'s time; one already there keeps its first time', () => {
    const first = withItemTimes({ ...EMPTY_MEMORY, openQuestions: ['Who owns it?'], decisions: ['Pilot in January'], keyStatements: [{ who: 'Dana', what: 'Budget approved' }] }, EMPTY_MEMORY, 65_000)
    expect(first.questionTimes).toEqual([{ text: 'Who owns it?', at: 65_000 }])
    expect(first.decisionTimes).toEqual([{ text: 'Pilot in January', at: 65_000 }])
    expect(first.keyStatements).toEqual([{ who: 'Dana', what: 'Budget approved', at: 65_000 }])
    // reworded in case and punctuation only: the same item, its time kept
    const next = withItemTimes({ ...EMPTY_MEMORY, openQuestions: ['who owns it', 'What version?'], decisions: ['Pilot in January', 'Okta for SSO'], keyStatements: [{ who: 'Dana', what: 'budget approved.' }, { who: 'Lee', what: 'Two weeks for security' }] }, first, 125_000)
    expect(next.questionTimes).toEqual([{ text: 'who owns it', at: 65_000 }, { text: 'What version?', at: 125_000 }])
    expect(next.decisionTimes).toEqual([{ text: 'Pilot in January', at: 65_000 }, { text: 'Okta for SSO', at: 125_000 }])
    expect(next.keyStatements!.map(k => k.at)).toEqual([65_000, 125_000])
  })
  it('an answered question keeps the time it was raised', () => {
    const raised = withItemTimes({ ...EMPTY_MEMORY, openQuestions: ['Which regions?'] }, EMPTY_MEMORY, 30_000)
    const answered = withItemTimes({ ...EMPTY_MEMORY, answeredQuestions: ['Which regions?'] }, raised, 90_000)
    expect(timeOf(answered.questionTimes, 'Which regions?')).toBe(30_000)
  })
  it('times are kept only for items on the record', () => {
    const m = withItemTimes({ ...EMPTY_MEMORY, openQuestions: ['B?'] }, withItemTimes({ ...EMPTY_MEMORY, openQuestions: ['A?'] }, EMPTY_MEMORY, 0), 1000)
    expect(m.questionTimes).toEqual([{ text: 'B?', at: 1000 }])
  })
  it('an item from a record without times stays without one', () => {
    const old: OleCallMemory = { ...EMPTY_MEMORY, openQuestions: ['Old?'], decisions: ['Old decision'], keyStatements: [{ who: 'A', what: 'Old statement' }] }
    const m = withItemTimes({ ...old, openQuestions: ['Old?', 'New?'] }, old, 5000)
    expect(m.questionTimes).toEqual([{ text: 'New?', at: 5000 }])
    expect(m).not.toHaveProperty('decisionTimes')
    expect(m.keyStatements).toEqual([{ who: 'A', what: 'Old statement' }])
  })

  it('the summarizer stamps the time the reply gives inside the transcript it read, else its last line, and keeps it', async () => {
    const chat = vi.fn<ChatFn>()
      .mockResolvedValueOnce(reply({ openQuestions: [{ text: 'Which regions?', at: '1:02' }], keyStatements: [{ who: 'Dana', what: 'Needs EU only' }] }))
      .mockResolvedValueOnce(reply({ openQuestions: [], answeredQuestions: ['Which regions?'], decisions: ['EU first'], keyStatements: [{ who: 'Dana', what: 'Needs EU only' }] }))
    let t = 0
    const s = createCallSummarizer({ chat, now: () => t, everyMs: 10 })
    s.push({ speaker: 'Dana', text: 'which regions do you run in', startMs: 62_000 })
    t = 20; s.push({ speaker: 'Dana', text: 'we only need the EU', startMs: 70_000 })
    await vi.waitFor(() => expect(s.memory().openQuestions).toEqual(['Which regions?']))
    expect(s.memory().questionTimes).toEqual([{ text: 'Which regions?', at: 62_000 }])
    // no time in the reply: the last line the update read, when it had come up by
    expect(s.memory().keyStatements).toEqual([{ who: 'Dana', what: 'Needs EU only', at: 70_000 }])
    t = 40; s.push({ speaker: 'Me', text: 'EU it is then', startMs: 95_000 })
    await vi.waitFor(() => expect(s.memory().decisions).toEqual(['EU first']))
    const m = s.memory()
    expect(m.questionTimes).toEqual([{ text: 'Which regions?', at: 62_000 }])
    expect(m.decisionTimes).toEqual([{ text: 'EU first', at: 95_000 }])
    expect(m.keyStatements![0].at).toBe(70_000)
    // the prompt carries the statements without their times
    const user = (chat.mock.calls[1] as unknown as [{ messages: Array<{ content: string }> }])[0].messages[1].content
    expect(user).toContain('Key statements so far:\n[{"who":"Dana","what":"Needs EU only"}]')
    s.stop()
  })

  it('a first update read minutes in never stamps 0:00: no time, or 0:00 for lines at 2:10, gives a real time', async () => {
    const chat = vi.fn<ChatFn>().mockResolvedValueOnce(reply({
      openQuestions: [{ text: 'Which regions?' }],
      decisions: [{ text: 'EU first', at: '0:00' }],
      keyStatements: [{ who: 'Dana', what: 'Needs EU only', at: '0:00' }, { who: 'Dana', what: 'Two weeks for security', at: '2:10' }, { who: 'Dana', what: 'Budget approved' }],
    }))
    let t = 0
    const s = createCallSummarizer({ chat, now: () => t, everyMs: 10 })
    s.push({ speaker: 'Dana', text: 'hello all', startMs: 4_000 })
    s.push({ speaker: 'Dana', text: 'we only need the EU, security takes two weeks', startMs: 130_400 })
    t = 20; s.push({ speaker: 'Dana', text: 'and budget is approved', startMs: 240_000 })
    await vi.waitFor(() => expect(s.memory().keyStatements).toHaveLength(3))
    const m = s.memory()
    expect(m.questionTimes).toEqual([{ text: 'Which regions?', at: 240_000 }])
    // 0:00 is before the first line the update read (0:04), so it is not believed
    expect(m.decisionTimes).toEqual([{ text: 'EU first', at: 240_000 }])
    // "2:10" for a line at 2:10.4 is believed (the prompt shows whole seconds)
    expect(m.keyStatements!.map(k => k.at)).toEqual([240_000, 130_000, 240_000])
    // the prompt shows the line times the reply may give
    expect((chat.mock.calls[0] as unknown as [{ messages: Array<{ content: string }> }])[0].messages[1].content).toContain('[2:10] Dana: we only need the EU')
    s.stop()
  })

  it('a reply time outside the update\'s transcript is rejected; a saved time stays put', () => {
    const said = replyTimes(JSON.stringify({ openQuestions: [{ text: 'Who owns it?', at: '0:30' }, { text: 'What version?', at: '9:00' }, { text: 'Which SKU?', at: '3:05' }], decisions: [{ text: 'Pilot in January', at: '3:20' }], keyStatements: [{ who: 'A', what: 'Old statement', at: '3:10' }] }))
    expect(said.get('who owns it')).toBe(30_000)
    const previous = withItemTimes({ ...EMPTY_MEMORY, keyStatements: [{ who: 'A', what: 'Old statement' }], decisions: ['Pilot in January'] }, EMPTY_MEMORY, { from: 10_000, to: 50_000 })
    const m = withItemTimes({ ...EMPTY_MEMORY, openQuestions: ['Who owns it?', 'What version?', 'Which SKU?'], decisions: ['Pilot in January'], keyStatements: [{ who: 'A', what: 'Old statement' }] }, previous, { from: 180_000, to: 240_000 }, said)
    // before the window and after it: the window's last line; inside: the reply's time
    expect(m.questionTimes).toEqual([{ text: 'Who owns it?', at: 240_000 }, { text: 'What version?', at: 240_000 }, { text: 'Which SKU?', at: 185_000 }])
    // already on the record: its saved time, whatever the reply says now
    expect(m.decisionTimes).toEqual([{ text: 'Pilot in January', at: 50_000 }])
    expect(m.keyStatements).toEqual([{ who: 'A', what: 'Old statement', at: 50_000 }])
  })

  it('0:00 stays when something really was said at the start', () => {
    const m = withItemTimes({ ...EMPTY_MEMORY, openQuestions: ['Can you hear me?'] }, EMPTY_MEMORY, { from: 0, to: 30_000 }, replyTimes(JSON.stringify({ openQuestions: [{ text: 'Can you hear me?', at: '0:00' }] })))
    expect(m.questionTimes).toEqual([{ text: 'Can you hear me?', at: 0 }])
  })

  it('a reply\'s items with times read as the same lists', () => {
    const r = JSON.stringify({ summary: 's', openQuestions: [{ text: 'Who owns it?', at: '1:00' }, 'Plain one?'], commitments: [], decisions: [{ text: 'EU first', at: '1:10' }], answeredQuestions: [{ text: 'Which regions?', at: '0:40' }] })
    const m = parseCallMemory(r, EMPTY_MEMORY)!
    expect(m.openQuestions).toEqual(['Who owns it?', 'Plain one?'])
    expect(m.decisions).toEqual(['EU first'])
    expect(m.answeredQuestions).toEqual(['Which regions?'])
  })

  it('times are saved and read back; a record without them reads as before; bad entries are dropped', () => {
    const m: OleCallMemory = { ...EMPTY_MEMORY, openQuestions: ['Q?'], decisions: ['D'], keyStatements: [{ who: 'A', what: 'K', at: 3000 }], questionTimes: [{ text: 'Q?', at: 1000 }], decisionTimes: [{ text: 'D', at: 2000 }] }
    expect(savedCallMemory(JSON.parse(JSON.stringify(m)))).toMatchObject({ keyStatements: m.keyStatements, questionTimes: m.questionTimes, decisionTimes: m.decisionTimes })
    const old = savedCallMemory({ summary: '', openQuestions: ['Q?'], commitments: [], keyStatements: [{ who: 'A', what: 'K' }] })!
    expect(old).not.toHaveProperty('questionTimes')
    expect(old.keyStatements).toEqual([{ who: 'A', what: 'K' }])
    const bad = savedCallMemory({ ...m, questionTimes: [{ text: 'Q?', at: -1 }, { text: '', at: 5 }, { text: 'Q?', at: 'x' }], keyStatements: [{ who: 'A', what: 'K', at: Infinity }] })!
    expect(bad).not.toHaveProperty('questionTimes')
    expect(bad.keyStatements).toEqual([{ who: 'A', what: 'K' }])
  })

  it('a correction keeps each time with its item', () => {
    const m: OleCallMemory = { ...EMPTY_MEMORY, openQuestions: ['Acme regions?'], decisions: ['Pilot with Acme'], keyStatements: [{ who: 'Acme', what: 'Acme needs SSO', at: 3000 }], questionTimes: [{ text: 'Acme regions?', at: 1000 }], decisionTimes: [{ text: 'Pilot with Acme', at: 2000 }] }
    const fixed = correctMemory(m, [{ find: 'Acme', replace: 'Acne' }]).memory
    expect(timeOf(fixed.questionTimes, fixed.openQuestions[0])).toBe(1000)
    expect(timeOf(fixed.decisionTimes, fixed.decisions![0])).toBe(2000)
    expect(fixed.keyStatements).toEqual([{ who: 'Acne', what: 'Acne needs SSO', at: 3000 }])
  })
})

describe('the Live tab shows the times (#261)', () => {
  it('each list shows mm:ss like the topics, the expanded answered list too', () => {
    const html = renderToStaticMarkup(createElement(OleNutshell, { expanded: { answered: true }, state: live({
      openQuestions: ['Who owns it?'], answeredQuestions: ['Which regions?'], decisions: ['EU first'], keyStatements: [{ who: 'Dana', what: 'Needs EU only', at: 62_000 }],
      questionTimes: [{ text: 'Which regions?', at: 61_000 }, { text: 'Who owns it?', at: 4_505_000 }], decisionTimes: [{ text: 'EU first', at: 95_000 }],
    }) }))
    expect(times(html)).toEqual(['01:35', '75:05', '01:01', '01:02'])
    expect(html).toMatch(/<time class="shrink-0 tabular-nums text-\[11px\]"[^>]*>01:35<\/time>/)
  })
  it('an item without a time (a record from before it) shows none', () => {
    const html = renderToStaticMarkup(createElement(OleNutshell, { expanded: { answered: true }, state: live({
      openQuestions: ['Who owns it?'], answeredQuestions: ['Which regions?'], decisions: ['EU first'], keyStatements: [{ who: 'Dana', what: 'Needs EU only' }],
    }) }))
    expect(html).toContain('Who owns it?')
    expect(html).toContain('Needs EU only')
    expect(times(html)).toEqual([])
  })
})
