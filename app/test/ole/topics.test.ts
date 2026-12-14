// The call's main topics (#184): refreshed at most every 3 minutes of call time and only with new bullets, a refresh
// replaces the list, saved with the meeting, and never an error when the assistant can't make them.
import { describe, expect, it, vi } from 'vitest'
import type { ChatFn } from '../../src/main/ole/core/bullets'
import { createTopicTracker, parseSince, parseTopics, TOPICS_EVERY_MS, TOPICS_MAX, TOPICS_SYSTEM } from '../../src/main/ole/core/topics'
import { savedCallMemory } from '../../src/main/ole/core/callSummary'
import type { OleBullet } from '../../src/main/ole/core/types'

const b = (id: string, at = 0): OleBullet => ({ id, text: `Bullet ${id}`, source: 'call', at })
const reply = (topics: unknown[]) => ({ content: JSON.stringify({ topics }) })

describe('reading the model reply (#184)', () => {
  it('keeps known bullet ids, one topic per bullet, the time it first came up', () => {
    const bullets = [b('b1', 1_000), b('b2', 2_000), b('b3', 3_000)]
    const got = parseTopics(JSON.stringify({ topics: [
      { title: 'Registry before governance', since: '1:05', bullets: ['b1', 'nope', 'b2'] },
      { title: 'MCP guardrails not in play yet', since: '10:42', bullets: ['b2', 'b3'] },
    ] }), { bullets, previous: [], startedAt: 0, fallbackAt: 0 })!
    expect(got[0]).toEqual({ id: 't-registry-before-governance', title: 'Registry before governance', at: 65_000, bulletIds: ['b1', 'b2'] })
    expect(got[1]).toMatchObject({ title: 'MCP guardrails not in play yet', at: 642_000, bulletIds: ['b3'] })
  })
  it('at the cap the newest topics are kept, so a long call never freezes on its first ones (#198)', () => {
    const topics = Array.from({ length: TOPICS_MAX + 3 }, (_, i) => ({ title: `Topic ${i}`, since: `${i * 5}:00`, bullets: [] }))
    const got = parseTopics(JSON.stringify({ topics }), { bullets: [], previous: [], startedAt: 0, fallbackAt: 0 })!
    expect(got).toHaveLength(TOPICS_MAX)
    expect(got[0].title).toBe('Topic 3')
    expect(got[got.length - 1]).toMatchObject({ title: `Topic ${TOPICS_MAX + 2}`, at: (TOPICS_MAX + 2) * 5 * 60_000 })
    // more than the six the first version kept, and the prompt asks for new themes to be added however long the call
    expect(TOPICS_MAX).toBeGreaterThan(6)
    expect(TOPICS_SYSTEM).toContain('add it at the end, however long the call has run')
    expect(TOPICS_SYSTEM).not.toContain('3 to')
  })
  it('a saved list longer than the cap reads back with its newest topics', () => {
    const topics = Array.from({ length: TOPICS_MAX + 2 }, (_, i) => ({ title: `Topic ${i}`, at: i * 1000, bulletIds: [] }))
    const got = savedCallMemory({ summary: '', openQuestions: [], commitments: [], topics })!.topics!
    expect(got).toHaveLength(TOPICS_MAX)
    expect(got[0].title).toBe('Topic 2')
  })
  it('without a time: an earlier topic of the same title keeps its time, else its first bullet', () => {
    const previous = [{ id: 't-nda-before-pricing', title: 'NDA before pricing', at: 30_000, bulletIds: [] }]
    const got = parseTopics(JSON.stringify({ topics: [{ title: 'NDA before pricing' }, { title: 'Pilot scope', bullets: ['b2'] }] }),
      { bullets: [b('b2', 125_000)], previous, startedAt: 5_000, fallbackAt: 999 })!
    expect(got.map(t => t.at)).toEqual([30_000, 120_000])
  })
  it('a "since" outside the lines offered is not believed: the first bullet, then the newest line, never 0:00 from the summary', () => {
    const lines = { from: 120_000, to: 240_000 }
    const got = parseTopics(JSON.stringify({ topics: [
      { title: 'From the briefing', since: '0:00', bullets: ['b2'] },
      { title: 'From the summary', since: '0:00' },
      { title: 'In the window', since: '2:10' },
      { title: 'Past the window', since: '9:00' },
    ] }), { bullets: [b('b2', 135_000)], previous: [], startedAt: 5_000, fallbackAt: 300_000, lines })!
    expect(got.map(t => t.at)).toEqual([130_000, 240_000, 130_000, 240_000])
  })
  it('a "since" the list already shows is believed (folded topics keep the earlier time); a listed topic keeps its time', () => {
    const previous = [{ id: 't-pricing', title: 'Pricing', at: 65_400, bulletIds: [] }]
    const got = parseTopics(JSON.stringify({ topics: [{ title: 'Pricing', since: '3:00' }, { title: 'Pricing and terms', since: '1:05' }] }),
      { bullets: [], previous, startedAt: 0, fallbackAt: 300_000, lines: { from: 180_000, to: 240_000 } })!
    expect(got.map(t => t.at)).toEqual([65_400, 65_400])
  })
  it('a refresh with no lines believes no new "since"; 0:00 stays when the call really opened with it', () => {
    const none = parseTopics(JSON.stringify({ topics: [{ title: 'Late', since: '0:00' }] }), { bullets: [], previous: [], startedAt: 0, fallbackAt: 200_000, lines: null })!
    expect(none[0].at).toBe(200_000)
    const opening = parseTopics(JSON.stringify({ topics: [{ title: 'Intro', since: '0:00' }] }), { bullets: [], previous: [], startedAt: 0, fallbackAt: 30_000, lines: { from: 400, to: 29_000 } })!
    expect(opening[0].at).toBe(0)
  })
  it('the tracker bounds "since" by the lines it offered: a first refresh minutes in never stamps 0:00 for a later topic', async () => {
    let clock = 0
    const chat = vi.fn<ChatFn>().mockResolvedValueOnce(reply([{ title: 'Hello', since: '0:03' }, { title: 'Pricing', since: '0:00', bullets: ['b1'] }, { title: 'Security review', since: '0:00' }]))
    const t = createTopicTracker({ chat, bullets: () => [b('b1', 125_000)], now: () => clock, startedAt: 0, everyMs: 30_000 })
    t.push({ speaker: 'Them', text: 'hi', startMs: 3_000 })
    t.push({ speaker: 'Them', text: 'about pricing', startMs: 125_000 })
    clock = 240_000; t.push({ speaker: 'Them', text: 'and the security review', startMs: 238_000 })
    await vi.waitFor(() => expect(t.topics()).toHaveLength(3))
    expect(t.topics().map(x => x.at)).toEqual([3_000, 125_000, 238_000])
  })
  it('not a reply it can use: null, so the list stays', () => {
    const o = { bullets: [], previous: [], startedAt: 0, fallbackAt: 0 }
    expect(parseTopics('not json', o)).toBeNull()
    expect(parseTopics('{"topics":[]}', o)).toBeNull()
    expect(parseTopics('{"other":1}', o)).toBeNull()
    expect(parseSince('1:05')).toBe(65_000)
    expect(parseSince('1:02:03')).toBe(3_723_000)
    expect(parseSince('1:75')).toBeNull()
  })
})

describe('refreshing the topics (#184)', () => {
  it('at most once every 3 minutes of call time, and only with new bullets since the last refresh; a refresh replaces the list', async () => {
    let clock = 0
    let bullets: OleBullet[] = []
    const chat = vi.fn<ChatFn>()
      .mockResolvedValueOnce(reply([{ title: 'First topic', since: '0:10', bullets: ['b1'] }]))
      .mockResolvedValueOnce(reply([{ title: 'Second topic', since: '4:00', bullets: ['b2'] }, { title: 'Third topic', since: '5:00', bullets: [] }]))
    const onChange = vi.fn()
    const t = createTopicTracker({ chat, bullets: () => bullets, now: () => clock, startedAt: 0, onChange })
    const line = (text: string) => t.push({ speaker: 'Them', text, startMs: clock })
    // new bullets, but not 3 minutes in yet
    bullets = [b('b1')]; t.bulletsChanged(); line('early')
    clock = TOPICS_EVERY_MS - 1; line('still early')
    expect(chat).not.toHaveBeenCalled()
    // 3 minutes in, with a bullet the topics haven't seen
    clock = TOPICS_EVERY_MS; line('now')
    await vi.waitFor(() => expect(t.topics().map(x => x.title)).toEqual(['First topic']))
    expect(chat).toHaveBeenCalledTimes(1)
    expect(chat.mock.calls[0][0].messages[0]).toEqual({ role: 'system', content: TOPICS_SYSTEM })
    expect(chat.mock.calls[0][0].messages[1].content).toContain('b1: Bullet b1')
    // a new bullet, but only a minute later: no refresh
    clock = TOPICS_EVERY_MS + 60_000; bullets = [b('b1'), b('b2')]; t.bulletsChanged(); line('a minute later')
    // 3 minutes later with nothing new would not refresh; here b2 is new since the last refresh
    clock = 2 * TOPICS_EVERY_MS; line('later')
    await vi.waitFor(() => expect(t.topics().map(x => x.title)).toEqual(['Second topic', 'Third topic']))
    expect(chat).toHaveBeenCalledTimes(2)
    // 3 more minutes, no new bullets: no refresh
    clock = 3 * TOPICS_EVERY_MS; line('quiet'); t.bulletsChanged()
    expect(chat).toHaveBeenCalledTimes(2)
    expect(onChange).toHaveBeenCalledTimes(2)
    t.stop()
    clock = 9 * TOPICS_EVERY_MS; bullets = [...bullets, b('b3')]; t.bulletsChanged()
    expect(chat).toHaveBeenCalledTimes(2)
  })
  it('a failed refresh keeps the list as it was and throws nothing; the bullets count again next time', async () => {
    let clock = TOPICS_EVERY_MS
    const chat = vi.fn<ChatFn>().mockRejectedValueOnce(new Error('connect ECONNREFUSED')).mockResolvedValueOnce(reply([{ title: 'Back', bullets: ['b1'] }]))
    const t = createTopicTracker({ chat, bullets: () => [b('b1')], now: () => clock, startedAt: 0 })
    t.bulletsChanged()
    await vi.waitFor(() => expect(chat).toHaveBeenCalledTimes(1))
    await Promise.resolve(); await Promise.resolve()
    expect(t.topics()).toEqual([])
    clock = 2 * TOPICS_EVERY_MS; t.bulletsChanged()
    await vi.waitFor(() => expect(t.topics().map(x => x.title)).toEqual(['Back']))
  })
  it('saved topics read back from the meeting file', () => {
    const saved = savedCallMemory(JSON.parse(JSON.stringify({ summary: 's', openQuestions: [], commitments: [], topics: [{ id: 'x', title: 'Pilot scope', at: 61_000, bulletIds: ['b1', 3] }, { title: '' }] })))
    expect(saved?.topics).toEqual([{ id: 't-pilot-scope', title: 'Pilot scope', at: 61_000, bulletIds: ['b1'] }])
    expect(savedCallMemory({ summary: 's', openQuestions: [], commitments: [] })?.topics).toBeUndefined()
  })
})
