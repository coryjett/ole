// Cards in about 4 to 6 s after speech (#198, alpha.54 call: cards p50 11.0 s, fast p50 11.2 s, proactive p50 10.4 s,
// 9 of 17 proactive moments capped with no reason, 3 timeouts on one slow search tool). Early lines close sooner (3 s of
// talk, a clause stable 0.7 s), the proactive and finder caps rise, a duplicate moment is dropped before the cap, the
// cap reasons are counted, and a lookup a card waits on gets a shorter server budget. Fake clocks and fakes only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createEarlyLines, EARLY_MAX_MS, type LiveReading } from '../../src/main/ole/core/earlyLines'
import { createProactive, DUPLICATE_MS, momentKey, PROACTIVE_PER_MINUTE } from '../../src/main/ole/core/proactive'
import { createFinder, LOOKUPS_PER_MINUTE, type Found } from '../../src/main/ole/core/finder'
import type { LiveLookup } from '../../src/main/ole/core/liveLookup'
import { createLatencyRecorder, savedTiming, timingLine } from '../../src/main/ole/core/latency'
import { createBulletsEngine, type ChatFn, type TranscriptLine } from '../../src/main/ole/core/bullets'
import { virtualClock } from '../../src/main/ole/core/replay'
import type { OleTool } from '../../src/main/ole/core/types'

const line = (text: string, startMs = 0): TranscriptLine => ({ speaker: 'Them', text, startMs })
/** words 300 ms apart from `from` */
const words = (text: string, from = 0) => text.split(' ').map((t, i) => ({ text: t, startMs: from + i * 300, endMs: from + i * 300 + 250 }))

describe('early lines close at 3 s of talk on any reading (#198)', () => {
  const reading = (text: string, endMs: number, extra: Partial<LiveReading> = {}): LiveReading =>
    ({ meetingId: 'm', track: 'them', chunkStartMs: 0, endMs, words: words(text).filter(w => w.startMs < endMs), speaker: null, ...extra })

  it('under 3 s nothing; at 3 s all but the last word, without waiting for the host\'s live point', () => {
    expect(EARLY_MAX_MS).toBe(3_000)
    const e = createEarlyLines({ now: () => 0 })
    const said = 'we have about four hundred services across three clusters and two more regions in staging now'
    expect(e.reading(reading(said, 2_600))).toEqual([])
    expect(e.reading(reading(said, 3_000))).toEqual([expect.objectContaining({ text: 'we have about four hundred services across three clusters', why: 'max', startMs: 0 })])
    // the next line counts its 3 s from its own first word ("and", at 2.7 s)
    expect(e.reading(reading(said, 4_500))).toEqual([])
    expect(e.reading(reading(said, 5_700))).toEqual([expect.objectContaining({ text: 'and two more regions in staging', why: 'max', startMs: 2_700 })])
  })

  it('a finished clause stable 0.7 s still goes first, and the 3-word minimum holds except for a question', () => {
    let now = 0
    const e = createEarlyLines({ now: () => now })
    e.reading(reading('We run Kong. And then', 1_500))
    now = 700
    expect(e.reading(reading('We run Kong. And then', 1_500))).toEqual([expect.objectContaining({ text: 'We run Kong.', why: 'clause' })])
    const short = createEarlyLines({ now: () => 0 })
    // two words over 3 s of slow talk: not a line yet
    expect(short.reading({ meetingId: 'm', track: 'them', chunkStartMs: 0, endMs: 3_200, words: [{ text: 'Well', startMs: 0, endMs: 400 }, { text: 'honestly', startMs: 2_000, endMs: 2_600 }, { text: 'we', startMs: 3_000, endMs: 3_150 }] })).toEqual([])
    const q = createEarlyLines({ now: () => 0 })
    expect(q.reading({ meetingId: 'm', track: 'them', chunkStartMs: 0, endMs: 3_200, words: [{ text: 'Which', startMs: 0, endMs: 400 }, { text: 'version?', startMs: 2_000, endMs: 2_600 }, { text: 'we', startMs: 3_000, endMs: 3_150 }] }))
      .toEqual([expect.objectContaining({ text: 'Which version?' })])
  })

  it('the final still stands in for every early line of its stretch: read once, no second fast turn', async () => {
    const clock = virtualClock()
    const prompts: string[] = []
    const chat: ChatFn = async req => { prompts.push(String(req.messages.at(-1)?.content ?? '')); return { content: '{"bullets":[]}' } }
    const engine = createBulletsEngine({ chat, tools: () => [], callTool: async () => '', context: () => null, onBullets: () => {}, log: () => {}, now: clock.now, timers: clock.timers })
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(r => setImmediate(r)) }
    engine.push(line('thanks for joining everyone today', 0))
    await settle()
    // a 9 s monologue cut every 3 s: three early lines, the first with a new term
    const said = 'we moved our batch jobs to Nomad last spring and since then the scheduler has been slow under load every single night when the big reports run at two in the morning'
    const e = createEarlyLines({ now: clock.now })
    const early: TranscriptLine[] = []
    for (const end of [13_000, 16_000, 19_000]) {
      await clock.advanceTo(end + 200, settle)
      for (const l of e.reading({ meetingId: 'm', track: 'them', chunkStartMs: 10_000, endMs: end, words: words(said, 10_000).filter(w => w.startMs < end), speaker: null })) {
        const t = line(l.text, l.startMs)
        early.push(t)
        engine.push(t, { early: true })
      }
      await settle()
    }
    expect(early).toHaveLength(3)
    await clock.advanceTo(21_000, settle)
    const before = prompts.length
    expect(before).toBeGreaterThanOrEqual(2)
    // the final covers all three; the turns read them, they said most of it: no turn for it, now or at the rhythm
    e.final('them', 10_000, 20_500)
    engine.replace(early, line(said, 10_000))
    await clock.advanceTo(30_000, settle)
    expect(prompts).toHaveLength(before)
    engine.stop()
  })
})

describe('proactive caps, duplicates and their reasons (#198)', () => {
  it('8 lookups a minute, under the finder\'s 12 so Go deeper keeps room', () => {
    expect(PROACTIVE_PER_MINUTE).toBe(8)
    expect(LOOKUPS_PER_MINUTE).toBe(12)
    expect(LOOKUPS_PER_MINUTE - PROACTIVE_PER_MINUTE).toBeGreaterThanOrEqual(2)
  })

  it('past 8 a minute a moment is capped, counted as the rate', async () => {
    const rec = createLatencyRecorder()
    const find = vi.fn(async (q: { kind: Found['kind']; query: string }): Promise<Found> => ({ kind: q.kind, query: q.query, hits: [] }))
    const p = createProactive({ find, context: () => null, shown: () => [], onCard: () => true, recorder: () => rec, now: () => 0, log: () => {} })
    for (const term of ['SCIM', 'SAML', 'LDAP', 'OIDC', 'MTLS', 'RBAC', 'CIDR', 'IPAM', 'BGP', 'DNSSEC']) { p.push(line(`We need ${term} support soon.`)); await p.idle() }
    expect(find).toHaveBeenCalledTimes(8)
    expect(rec.timing()!.proactive).toMatchObject({ lookups: 8, capped: 2, rate: 2 })
  })

  it('the same kind and term as one in flight is a duplicate, dropped before the cap', async () => {
    const rec = createLatencyRecorder()
    const find = vi.fn(() => new Promise<Found>(() => {}))
    const p = createProactive({ find, context: () => null, shown: () => [], onCard: () => true, recorder: () => rec, now: () => 0, log: () => {} })
    p.push(line('We need SCIM support soon.'))
    // another query (with its version), the same product: one lookup
    p.push(line('SCIM 2.3 is what we really need.'))
    expect(find).toHaveBeenCalledTimes(1)
    expect(rec.timing()!.proactive).toMatchObject({ capped: 1, duplicate: 1 })
    p.stop()
  })

  it('looked up within a minute is a duplicate too; after that it is looked up again', async () => {
    let now = 0
    const rec = createLatencyRecorder()
    const find = vi.fn(async (q: { kind: Found['kind']; query: string }): Promise<Found> => ({ kind: q.kind, query: q.query, hits: [] }))
    const p = createProactive({ find, context: () => null, shown: () => [], onCard: () => true, recorder: () => rec, now: () => now, log: () => {} })
    p.push(line('We need SCIM support soon.'))
    await p.idle()
    now = DUPLICATE_MS - 1_000
    p.push(line('So SCIM 2.3 then.'))
    await p.idle()
    const onCall = () => find.mock.calls.filter(c => c[0].query.startsWith('SCIM') && !/setup|issues|notes/.test(c[0].query)).length
    expect(onCall()).toBe(1)
    now = DUPLICATE_MS + 1_000
    p.push(line('And SCIM 3.1 later.'))
    await p.idle()
    // (the third mention also makes SCIM a trend: its lookups ahead are not moments on the call)
    expect(onCall()).toBe(2)
    expect(rec.timing()!.proactive).toMatchObject({ moments: 3, lookups: 2, capped: 1, duplicate: 1 })
  })

  it('a moment key ignores case, punctuation and a question\'s word order', () => {
    expect(momentKey({ kind: 'product', term: 'SCIM' })).toBe(momentKey({ kind: 'product', term: 'scim.' }))
    expect(momentKey({ kind: 'question', term: 'SCIM groups sync' })).toBe(momentKey({ kind: 'question', term: 'sync scim groups' }))
    expect(momentKey({ kind: 'product', term: 'SCIM' })).not.toBe(momentKey({ kind: 'ticket', term: 'SCIM' }))
    expect(momentKey({ kind: 'question', term: 'users', unit: 'users', value: '120' })).not.toBe(momentKey({ kind: 'question', term: 'users', unit: 'users', value: '40' }))
  })

  it('the timing line says every reason, and a call saved before reads back as it was', () => {
    const rec = createLatencyRecorder()
    for (const e of ['moment', 'moment', 'moment', 'moment', 'moment', 'capped', 'capped', 'duplicate', 'full', 'stale'] as const) rec.proactive(e)
    const t = rec.timing()!
    expect(t.proactive).toMatchObject({ capped: 5, rate: 2, duplicate: 1, full: 1, stale: 1 })
    expect(timingLine(t)).toContain('5 capped (1 stale, 1 queue full, 2 rate, 1 duplicate)')
    expect(savedTiming(JSON.parse(JSON.stringify(t)))).toEqual(t)
    const old = savedTiming({ proactive: { moments: 17, lookups: 9, cacheHits: 3, shown: 5, quiet: 7, capped: 9, prefetched: 0 } })
    expect(old!.proactive).not.toHaveProperty('rate')
    expect(timingLine(old)).toContain('9 capped, 0 ahead')
  })
})

describe('a lookup a card waits on is quick; Go deeper is not (#198)', () => {
  const tool = (name: string): OleTool => ({ name: `src__${name}`, serverId: 'src', serverName: 'Source', tool: name, description: '', parameters: { type: 'object', properties: { query: { type: 'string' } } }, openWorld: false })

  it('the finder passes quick to every server search; without it, no option', async () => {
    const opts: unknown[] = []
    const live: LiveLookup = { call: async (_n, _a, o) => { opts.push(o); return '' }, late: () => undefined, newCall: () => {} }
    const finder = createFinder({ live, tools: () => [tool('search_calls')], store: () => null, names: () => [] })
    await finder.find({ kind: 'ticket', query: 'login loop', quick: true })
    await finder.find({ kind: 'ticket', query: 'login loop again' })
    expect(opts).toEqual([{ quick: true }, undefined])
  })

  it('proactive lookups ask quick', async () => {
    const asked: Array<{ quick?: boolean }> = []
    const p = createProactive({ find: async q => { asked.push(q); return { kind: q.kind, query: q.query, hits: [] } }, context: () => null, shown: () => [], onCard: () => true, log: () => {} })
    p.push(line('we hit ticket 4821 again'))
    await p.idle()
    expect(asked).toEqual([expect.objectContaining({ quick: true })])
  })
})

describe('a monologue card in about 4 to 6 s (#198, session, fake timers)', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers(); vi.doUnmock('../../src/main/ole/core/openai'); vi.doUnmock('../../src/main/ole/core/mcp') })

  it('live words every 0.8 s, an early line at 3 s, a fast turn at once, its card 1.6 s later', async () => {
    vi.resetModules()
    const { BULLETS_SYSTEM } = await import('../../src/main/ole/core/bullets')
    const turns: number[] = []
    const users: string[] = []
    // a bullets turn answers in 1.6 s (alpha.54: first bullet p50 1.6 s); a card only once it has heard about Nomad
    const openaiChat = vi.fn((req: { messages: Array<{ role: string; content: string | null }> }) => {
      if (req.messages[0]?.content !== BULLETS_SYSTEM) return Promise.resolve({ role: 'assistant', content: '{}' })
      turns.push(Date.now())
      const user = String(req.messages.at(-1)?.content ?? '')
      users.push(user)
      const bullets = /Nomad/.test(user) ? [{ text: 'Nomad batch jobs need the 1.6 scheduler for preemption', source: 'Release notes', heard: 'batch jobs to Nomad last spring', act: true, type: 'say' }] : []
      return new Promise(r => setTimeout(() => r({ role: 'assistant', content: JSON.stringify({ bullets }) }), 1_600))
    })
    vi.doMock('../../src/main/ole/core/openai', async (orig) => ({ ...(await orig<object>()), openaiChat }))
    vi.doMock('../../src/main/ole/core/mcp', async (orig) => ({ ...(await orig<object>()), createMcpClient: () => ({ listTools: async () => [], listPrompts: async () => [], getPrompt: async () => '', callTool: async () => '[]' }) }))
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const ID = '00000000-0000-4000-8000-000000000198'
    let saved: { timing?: { cards?: { count: number; byPath?: { fast?: { count: number; p50Ms: number } } }; heardBy?: { partial?: { p50Ms: number } } } } | undefined
    let settings: Record<string, unknown> = { oleAssistant: 'openai', oleMcpServers: [] }
    const s = createOleSession({
      settings: { get: () => settings as never, patch: (p: Record<string, unknown>) => (settings = { ...settings, ...p }) as never },
      secrets: { read: () => 'sk-test-123456', write: () => {}, remove: () => {} },
      send: () => {}, notes: { read: () => '', append: () => {} },
      files: { saveCall: (_id: string, m: unknown) => { saved = m as typeof saved } },
      genericTitle: () => false,
      clock: { now: () => Date.now(), after: (ms: number, fn: () => void) => { setTimeout(fn, ms) }, every: () => {} },
      log: { warn: () => {} },
    } as never, { summaryEveryMs: 0 })
    const t0 = Date.now()
    const to = async (callMs: number) => { await vi.advanceTimersByTimeAsync(t0 + callMs - Date.now()) }
    s.meetingStarted({ id: ID, title: 'Platform review' })
    await to(2_000)
    // the call's first line: its turn runs at once and ends by 3.6 s
    s.segment({ meetingId: ID, track: 'them', text: 'Thanks for having us today, glad we could make the time.', startMs: 0, endMs: 1_500 })
    await to(19_000)
    // from 20 s, a monologue: a word every 300 ms; a reading of the words so far every 0.8 s, 200 ms after its audio
    const said = 'We moved all of our batch jobs to Nomad last spring and the scheduling has been rough since then honestly'
    for (let end = 20_800; end <= 26_400; end += 800) {
      await to(end + 200)
      s.reading({ meetingId: ID, track: 'them', chunkStartMs: 20_000, endMs: end, words: words(said, 20_000).filter(w => w.startMs < end), speaker: null })
    }
    await to(30_000)
    // its final: replaces the early lines; never read again whole, and never a second fast turn about its start. Every
    // part of it reaches one turn: an early line no turn read yet goes as the final's tail (#198)
    const turnsBefore = turns.length
    s.segment({ meetingId: ID, track: 'them', text: said, startMs: 20_000, endMs: 26_200 })
    await to(40_000)
    const newPart = (u: string) => u.split('give bullets for this part):\n')[1] ?? ''
    for (const u of users.slice(turnsBefore)) expect(newPart(u)).not.toContain('batch jobs to Nomad')
    expect(users.filter(u => newPart(u).includes('rough since then'))).toHaveLength(1)
    s.meetingStopped(ID)
    const fast = saved?.timing?.cards?.byPath?.fast
    expect(fast?.count).toBe(1)
    // the early line closed at 3 s of talk (23.0 s, heard at 23.2 s), the fast turn started then, its card 1.6 s later:
    // 4.8 s from the monologue's start (alpha.54: fast p50 11.2 s)
    expect(fast!.p50Ms).toBeGreaterThanOrEqual(4_000)
    expect(fast!.p50Ms).toBeLessThanOrEqual(6_000)
    expect(saved?.timing?.heardBy?.partial?.p50Ms).toBeLessThanOrEqual(3_500)
  })
})
