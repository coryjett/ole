// Early lines (#198, card latency part 6; alpha.53 call: heard p50 15.7 s, 6 of 10 proactive moments stale). A line used
// to reach Ole only when its chunk closed (1 s of quiet or 15 s) and its final came back. The chunker now marks live
// points (a 0.6 s pause, 3 s of talk since alpha.55) without changing its chunks; the pipeline sends the other side's live words at
// each reading and each live point; earlyLines.ts cuts them into short lines; the final stands in for them. Staleness
// counts from arrival. Fake clocks and fake transcribers only.
import { describe, expect, it, vi } from 'vitest'
import { chunker, LIVE_MAX_WINS, LIVE_PAUSE_WINS, type Chunk, type LivePoint } from '../../src/main/asr/chunker'
import { createPipeline, type LiveReading as HostReading } from '../../src/main/asr/pipeline'
import type { Line } from '../../src/main/asr/transcribe'
import { createEarlyLines, EARLY_STABLE_MS, type LiveReading } from '../../src/main/ole/core/earlyLines'
import { createProactive, STALE_MAX_MS, STALE_MS } from '../../src/main/ole/core/proactive'
import type { Found } from '../../src/main/ole/core/finder'
import { createBulletsEngine, STALE_LINE_MS, type ChatFn, type TranscriptLine } from '../../src/main/ole/core/bullets'
import { virtualClock } from '../../src/main/ole/core/replay'
import { createLatencyRecorder, savedTiming, timingLine } from '../../src/main/ole/core/latency'

const RATE = 16000
const tone = (sec: number) => Float32Array.from({ length: Math.round(sec * RATE) }, (_, i) => 0.3 * Math.sin(i / 10))
const quiet = (sec: number) => new Float32Array(Math.round(sec * RATE))
const cat = (...xs: Float32Array[]) => { const o = new Float32Array(xs.reduce((n, x) => n + x.length, 0)); let p = 0; for (const x of xs) { o.set(x, p); p += x.length } return o }
/** 100 ms frames on meeting time, the way capture sends them */
const feed = (push: (t: 'me' | 'them', ms: number, s: Float32Array) => void, all: Float32Array, track: 'me' | 'them' = 'them') => {
  for (let i = 0; i < all.length; i += 1600) push(track, i / 16, all.subarray(i, i + 1600))
}
const cutWith = (all: Float32Array, live: boolean) => {
  const chunks: Chunk[] = [], points: Array<{ why: LivePoint; atMs: number; startMs: number }> = []
  const c = chunker(x => chunks.push(x), undefined, live ? (x, why) => points.push({ why, atMs: x.startMs + x.samples.length / 16, startMs: x.startMs }) : undefined)
  feed(c.push, all)
  c.flush()
  return { chunks: chunks.map(x => [x.startMs, x.samples.length]), points }
}

describe('live points in the chunker (#198): the live line is shorter, the chunks are not', () => {
  it('a 0.7 s pause is a live point at 0.6 s of quiet; the chunk still runs on to the 1 s pause', () => {
    const audio = cat(tone(3), quiet(0.7), tone(2), quiet(1.2))
    const { chunks, points } = cutWith(audio, true)
    expect(LIVE_PAUSE_WINS).toBe(6)
    expect(chunks).toHaveLength(1)
    // 3 s of talk is a live point too (LIVE_MAX_WINS); the pause is the next one
    const pause = points.find(p => p.why === 'pause')!
    expect(pause).toMatchObject({ why: 'pause', startMs: 0 })
    expect(pause.atMs).toBeGreaterThanOrEqual(3_500)
    expect(pause.atMs).toBeLessThanOrEqual(3_700)
    // the chunk's own close at 1 s is not a live point too: the final follows at once
    expect(points.filter(p => p.why === 'pause')).toHaveLength(2)
  })

  it('a 0.4 s breath is no live point', () => {
    expect(cutWith(cat(tone(2), quiet(0.4), tone(2), quiet(1.2)), true).points.filter(p => p.atMs < 4_000 && p.why === 'pause')).toEqual([])
  })

  it('12 s of talk with no pause: live points every 3 s (5 s before alpha.55), inside one chunk', () => {
    const { chunks, points } = cutWith(cat(tone(12), quiet(1.2)), true)
    expect(LIVE_MAX_WINS).toBe(30)
    expect(chunks).toHaveLength(1)
    expect(points.filter(p => p.why === 'max').map(p => p.atMs)).toEqual([3_000, 6_000, 9_000, 12_000])
  })

  it('the chunks, and so the saved transcript, are exactly what they were without live points', () => {
    for (const audio of [cat(tone(3), quiet(0.7), tone(2), quiet(1.2)), cat(tone(40), quiet(1.2)), cat(tone(1), quiet(0.65), tone(0.5), quiet(2), tone(7), quiet(0.6), tone(3))]) {
      expect(cutWith(audio, true).chunks).toEqual(cutWith(audio, false).chunks)
    }
  })

  it('a chunk cut at 15 s keeps its live points on time', () => {
    const { points } = cutWith(cat(tone(22), quiet(1.2)), true)
    const max = points.filter(p => p.why === 'max').map(p => p.atMs)
    expect(max.slice(0, 5)).toEqual([3_000, 6_000, 9_000, 12_000, 15_000])
    for (let i = 1; i < max.length; i++) expect(max[i] - max[i - 1]).toBeLessThanOrEqual(3_100)
  })
})

describe('the pipeline sends the other side\'s live words (#198)', () => {
  const said = (c: Chunk, o?: { partial?: boolean }): Line[] => [{ track: c.track, startMs: c.startMs, endMs: c.startMs + c.samples.length / 16, text: o?.partial ? `heard ${Math.round(c.samples.length / 1600)} windows so far` : 'the whole line' }]
  const run = async (emitReading: boolean, track: 'me' | 'them' = 'them') => {
    const saved: string[] = [], readings: HostReading[] = []
    const p = createPipeline({ meetingId: 'm1', holdMs: 10, transcribe: async (c, o) => said(c, o), save: segs => saved.push(...segs.map(s => `${s.startMs}-${s.endMs} ${s.text}`)), emit: () => {},
      emitPartial: () => {}, ...(emitReading ? { emitReading: r => readings.push(r) } : {}), nameOf: () => 'Dana' })
    const audio = cat(tone(3), quiet(0.7), tone(2), quiet(1.2))
    for (let i = 0; i < audio.length; i += 1600) { p.push(track, i / 16, audio.subarray(i, i + 1600)); await new Promise(r => setImmediate(r)) }
    await p.finish()
    return { saved, readings }
  }

  it('a reading at the live point, with the chunk it belongs to and the speaker; the saved lines are unchanged', async () => {
    const withLive = await run(true), without = await run(false)
    expect(withLive.saved).toEqual(without.saved)
    const atPause = withLive.readings.find(r => r.point === 'pause')
    expect(atPause).toMatchObject({ meetingId: 'm1', track: 'them', chunkStartMs: 0, speaker: 'Dana' })
    expect(atPause!.words.map(w => w.text).join(' ')).toMatch(/^heard \d+ windows so far$/)
    expect(withLive.readings.length).toBeGreaterThan(1)
  })

  it('never the mic\'s words', async () => {
    expect((await run(true, 'me')).readings).toEqual([])
  })
})

const settle = async () => { for (let i = 0; i < 8; i++) await new Promise<void>(r => setImmediate(r)) }
const advance = (clock: ReturnType<typeof virtualClock>, ms: number) => clock.advanceTo(clock.now() + ms, settle)

/** readings of one chunk on a fake clock */
function early(o: { stableMs?: number } = {}) {
  let now = 0
  const e = createEarlyLines({ now: () => now, ...o })
  const words = (text: string, from = 0) => text.split(' ').map((t, i) => ({ text: t, startMs: from + i * 300, endMs: from + i * 300 + 250 }))
  const read = (text: string, extra: Partial<LiveReading> = {}) => e.reading({ meetingId: 'm', track: 'them', chunkStartMs: 0, endMs: text.split(' ').length * 300, words: words(text), speaker: null, ...extra })
  return { e, read, words, at: (ms: number) => { now = ms } }
}

describe('early lines from live words (#198)', () => {
  it('a completed clause goes once its words have held still for 0.7 s (1 s before alpha.55), not before', () => {
    const t = early()
    expect(EARLY_STABLE_MS).toBe(700)
    expect(t.read('We moved to Kong last year.')).toEqual([])
    t.at(600)
    expect(t.read('We moved to Kong last year. Now')).toEqual([])
    t.at(750)
    expect(t.read('We moved to Kong last year. Now we want')).toEqual([expect.objectContaining({ text: 'We moved to Kong last year.', startMs: 0, why: 'clause' })])
    // already given: the next reading adds only what is new
    t.at(1_200)
    expect(t.read('We moved to Kong last year. Now we want')).toEqual([])
  })

  it('a word the next reading changes is not stable: the clause waits', () => {
    const t = early()
    t.read('We use Istio today.')
    t.at(900)
    t.read('We use East today.')
    t.at(1_500)
    expect(t.read('We use East today.')).toEqual([])
    t.at(1_950)
    expect(t.read('We use East today.')).toEqual([expect.objectContaining({ text: 'We use East today.' })])
  })

  it('a pause gives everything heard since the last line, stable or not', () => {
    const t = early()
    expect(t.read('so the question is whether SCIM works with Okta', { point: 'pause' })).toEqual([expect.objectContaining({ text: 'so the question is whether SCIM works with Okta', why: 'pause', startMs: 0 })])
    t.at(3_000)
    const next = t.read('so the question is whether SCIM works with Okta and how long it takes', { point: 'pause', endMs: 6_000 })
    expect(next).toEqual([expect.objectContaining({ text: 'and how long it takes', why: 'pause' })])
    expect(next[0].startMs).toBeGreaterThan(0)
    expect(next[0].endMs).toBe(6_000)
  })

  it('a long-talk live point gives all but the last word, which the cut may have split', () => {
    const t = early()
    expect(t.read('we have about four hundred services across three clus', { point: 'max' })).toEqual([expect.objectContaining({ text: 'we have about four hundred services across three', why: 'max' })])
  })

  it('too few words wait for more, unless they ask something', () => {
    const t = early()
    expect(t.read('Yes okay', { point: 'pause' })).toEqual([])
    expect(t.read('Yes okay so we run', { point: 'pause' })).toEqual([expect.objectContaining({ text: 'Yes okay so we run' })])
    const q = early()
    expect(q.read('Which version?', { point: 'pause' })).toEqual([expect.objectContaining({ text: 'Which version?' })])
  })

  it('a new chunk starts over; a reading of a chunk whose final came is ignored', () => {
    const t = early()
    t.read('we run four clusters in prod', { point: 'pause' })
    t.e.final('them', 0, 2_000)
    expect(t.read('we run four clusters in prod and two in staging', { point: 'pause' })).toEqual([])
    expect(t.e.reading({ meetingId: 'm', track: 'them', chunkStartMs: 3_000, endMs: 5_000, words: t.words('and two more in staging', 3_000), point: 'pause' }))
      .toEqual([expect.objectContaining({ text: 'and two more in staging', startMs: 3_000 })])
    // a chunk cut at 15 s goes on in one starting where it ended: its final does not silence the next
    const long = early()
    long.e.final('them', 0, 15_000)
    expect(long.e.reading({ meetingId: 'm', track: 'them', chunkStartMs: 15_000, endMs: 17_000, words: long.words('and the rest of it here', 15_000), point: 'pause' }))
      .toEqual([expect.objectContaining({ text: 'and the rest of it here' })])
  })
})

describe('a monologue reaches Ole in seconds, not at the 15 s cut (#198)', () => {
  it('12 s of talk then a pause: early lines arrive about 3 s after their start (5 s before alpha.55); the final only after the talk ends', async () => {
    let at = 0
    const cut = createEarlyLines({ now: () => at })
    const heard: number[] = []
    let finalAt = -1
    // a streamed transcription's deltas: one word per 300 ms heard so far, its words spread over the chunk
    const p = createPipeline({ meetingId: 'm1', holdMs: 10, save: () => {}, emit: () => { finalAt = at }, emitPartial: () => {},
      transcribe: async (c) => {
        const end = c.startMs + c.samples.length / 16
        const n = Math.floor((end - c.startMs) / 300)
        return [{ track: c.track, startMs: c.startMs, endMs: end, text: Array.from({ length: Math.max(1, n) }, (_, i) => `w${i}`).join(' ') }]
      },
      emitReading: r => { for (const l of cut.reading(r)) heard.push(at - l.startMs) },
    })
    const audio = cat(tone(12), quiet(1.2))
    for (let i = 0; i < audio.length; i += 1600) { at = i / 16 + 100; p.push('them', i / 16, audio.subarray(i, i + 1600)); await new Promise(r => setImmediate(r)) }
    await p.finish()
    expect(heard.length).toBeGreaterThanOrEqual(3)
    // a 3 s stretch, plus the word held back from the last one (its time a reading's guess); the old line took 12 s and more
    for (const ms of heard) expect(ms).toBeLessThanOrEqual(4_500)
    expect([...heard].sort((a, b) => a - b)[Math.floor(heard.length / 2)]).toBeLessThanOrEqual(4_000)
    expect(finalAt).toBeGreaterThanOrEqual(12_000)
  })
})

describe('moments and fast turns from early lines fire once (#198)', () => {
  const finder = () => {
    const asked: string[] = []
    const find = vi.fn(async (q: { kind: string; query: string }): Promise<Found> => { asked.push(`${q.kind}:${q.query}`); return { kind: q.kind as Found['kind'], query: q.query, hits: [] } })
    return { asked, find }
  }

  it('the final of an early line does not look up the same moment again; its other moments still go', async () => {
    const f = finder()
    const p = createProactive({ find: f.find, context: () => null, shown: () => [], onCard: () => true, log: () => {}, competitorTerms: () => new Set(['kong']) })
    const e: TranscriptLine = { speaker: 'Them', text: 'we compared it to Kong last quarter', startMs: 0 }
    p.push(e, false, { early: true })
    await p.idle()
    expect(f.asked).toEqual(['competitor:Kong'])
    p.push({ speaker: 'Them', text: 'we compared it to kong last quarter and hit ticket 4821', startMs: 0 }, false, { replaces: [e] })
    await p.idle()
    expect(f.asked).toEqual(['competitor:Kong', 'ticket:#4821'])
  })

  it('a question asked in an early line is not asked again when its final words it differently', async () => {
    const f = finder()
    const p = createProactive({ find: f.find, context: () => null, shown: () => [], onCard: () => true, log: () => {} })
    const e: TranscriptLine = { speaker: 'Them', text: 'how does the SCIM sync handle groups', startMs: 0 }
    p.push(e, false, { early: true })
    p.push({ speaker: 'Them', text: 'How does SCIM sync handle nested groups?', startMs: 0 }, false, { replaces: [e] })
    await p.idle()
    expect(f.asked.filter(a => a.startsWith('question:'))).toHaveLength(1)
  })

  it('an early question brings the turn forward; its final does not do it again, and a turn that read it does not read it again', async () => {
    const clock = virtualClock()
    const prompts: string[] = []
    const chat: ChatFn = async req => { prompts.push(String(req.messages.at(-1)?.content ?? '')); return { content: JSON.stringify({ bullets: [] }) } }
    const engine = createBulletsEngine({ chat, tools: () => [], callTool: async () => '', context: () => null, onBullets: () => {}, log: () => {}, now: clock.now, timers: clock.timers, minIntervalMs: 45_000 })
    engine.push({ speaker: 'Them', text: 'we have a lot to cover today', startMs: 0 })
    await advance(clock, 1)
    expect(prompts).toHaveLength(1)
    await advance(clock, 10_000)
    const e: TranscriptLine = { speaker: 'Them', text: 'which regions does the managed control plane support?', startMs: 10_000 }
    engine.push(e)
    await advance(clock, 3_000)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('which regions does the managed control plane support?')
    engine.replace([e], { speaker: 'Them', text: 'Which regions does the managed control plane support?', startMs: 10_000 })
    await advance(clock, 30_000)
    // no fast turn for the final, and at the usual rhythm there is nothing new to read
    expect(prompts).toHaveLength(2)
  })

  it('a final waits for a trigger from when its first early line came, not staleMs again from the final (card tail)', async () => {
    const clock = virtualClock()
    const starts: number[] = []
    const chat: ChatFn = async () => { starts.push(clock.now()); return { content: JSON.stringify({ bullets: [] }) } }
    const engine = createBulletsEngine({ chat, tools: () => [], callTool: async () => '', context: () => null, onBullets: () => {}, log: () => {}, now: clock.now, timers: clock.timers,
      minIntervalMs: 45_000, staleMs: STALE_LINE_MS })
    engine.push({ speaker: 'Them', text: 'hello there', startMs: 0 })
    await advance(clock, 1)
    // an early line of a long statement: no trigger, so its turn comes when it has waited staleMs
    await clock.advanceTo(10_000, settle)
    const e: TranscriptLine = { speaker: 'Them', text: 'we run four clusters', startMs: 10_000 }
    engine.push(e, { early: true })
    await advance(clock, 10_000)
    expect(starts).toEqual([0, 10_000 + STALE_LINE_MS])
    // its final comes 16 s after the statement started and says much more: read at once, its words have waited already
    await clock.advanceTo(26_000, settle)
    engine.replace([e], { speaker: 'Them', text: 'we run four clusters in prod and two more in staging on older versions', startMs: 10_000 })
    await advance(clock, 10_000)
    engine.stop()
    expect(starts).toEqual([0, 10_000 + STALE_LINE_MS, 26_000])
  })

  it('a final with more than its early lines said is read by the next turn', async () => {
    const clock = virtualClock()
    const prompts: string[] = []
    const chat: ChatFn = async req => { prompts.push(String(req.messages.at(-1)?.content ?? '')); return { content: JSON.stringify({ bullets: [] }) } }
    const engine = createBulletsEngine({ chat, tools: () => [], callTool: async () => '', context: () => null, onBullets: () => {}, log: () => {}, now: clock.now, timers: clock.timers, minIntervalMs: 45_000 })
    const e: TranscriptLine = { speaker: 'Them', text: 'we run four clusters', startMs: 0 }
    engine.push(e)
    await advance(clock, 1)
    engine.replace([e], { speaker: 'Them', text: 'we run four clusters in prod and two more in staging on older versions', startMs: 0 })
    await advance(clock, 46_000)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('two more in staging')
  })
})

describe('proactive staleness counts from arrival (#198)', () => {
  const setup = (arriveAt: number) => {
    let now = arriveAt
    const finds: string[] = []
    const rec = createLatencyRecorder()
    const p = createProactive({ find: async q => { finds.push(q.query); return { kind: q.kind, query: q.query, hits: [] } }, context: () => null, shown: () => [], onCard: () => true,
      recorder: () => rec, now: () => now, saidAt: () => 0, log: () => {} })
    return { p, finds, rec, later: (ms: number) => { now += ms } }
  }

  it('a line that reached Ole 16 s after it started is still looked up', async () => {
    const s = setup(16_000)
    s.p.push({ speaker: 'Them', text: 'we keep hitting ticket 4821', startMs: 0 })
    await s.p.idle()
    expect(s.finds).toEqual(['#4821'])
    expect(s.rec.timing()?.proactive?.stale).toBeUndefined()
  })

  it('a moment that waits STALE_MS after arriving is dropped as stale', async () => {
    const s = setup(0)
    // a hint about a line never pushed here: it counts from when it was said
    s.later(STALE_MS + 1)
    s.p.hint([{ kind: 'ticket', subject: 'login loop', line: { speaker: 'Them', text: 'the login loops', startMs: 0 } }])
    await s.p.idle()
    expect(s.finds).toEqual([])
    expect(s.rec.timing()?.proactive?.stale).toBe(1)
  })

  it('never later than STALE_MAX_MS after it was said, however late the line came', async () => {
    const s = setup(STALE_MAX_MS + 1)
    s.p.push({ speaker: 'Them', text: 'we keep hitting ticket 4821', startMs: 0 })
    await s.p.idle()
    expect(s.finds).toEqual([])
    expect(s.rec.timing()?.proactive?.stale).toBe(1)
  })
})

describe('heard by path (#198)', () => {
  it('the timing line adds partial and final when there were early lines, and reads as before when not', () => {
    const r = createLatencyRecorder()
    r.heard(15_000, 'final'); r.heard(16_000, 'final'); r.heard(3_000, 'partial'); r.heard(5_500, 'partial'); r.heard(4_000, 'partial')
    const t = r.timing()!
    expect(t.heard).toMatchObject({ count: 2, p50Ms: 15_000 })
    expect(t.heardBy).toMatchObject({ partial: { count: 3, p50Ms: 4_000, p95Ms: 5_500 }, final: { count: 2 } })
    expect(timingLine(t)).toBe('ole timing: heard p50 15.0s p95 16.0s, by partial 3 p50 4.0s p95 5.5s, final 2 p50 15.0s p95 16.0s')
    expect(savedTiming(JSON.parse(JSON.stringify(t)))).toEqual(t)
    const before = createLatencyRecorder()
    before.heard(15_700)
    expect(timingLine(before.timing())).toBe('ole timing: heard p50 15.7s p95 15.7s')
    expect(before.timing()!.heardBy).toBeUndefined()
  })
})

describe('a session takes early lines and lets their final stand in (#198)', () => {
  it('reading, then the final: heard by path, the final pushed once, timing saved', async () => {
    vi.resetModules()
    const openaiChat = vi.fn(async () => ({ role: 'assistant', content: JSON.stringify({ bullets: [] }) }))
    vi.doMock('../../src/main/ole/core/openai', async (orig) => ({ ...(await orig<object>()), openaiChat }))
    vi.doMock('../../src/main/ole/core/mcp', async (orig) => ({ ...(await orig<object>()), createMcpClient: () => ({ listTools: async () => [], listPrompts: async () => [], getPrompt: async () => '', callTool: async () => '[]' }) }))
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const ID = '00000000-0000-4000-8000-000000000042'
    let savedCall: { timing?: { heard?: { count: number }; heardBy?: { partial?: { count: number } } } } | undefined
    let settings: Record<string, unknown> = { oleAssistant: 'openai', oleMcpServers: [] }
    const s = createOleSession({
      settings: { get: () => settings as never, patch: (p: Record<string, unknown>) => (settings = { ...settings, ...p }) as never },
      secrets: { read: () => 'sk-test-123456', write: () => {}, remove: () => {} },
      send: () => {}, notes: { read: () => '', append: () => {} },
      files: { saveCall: (_id: string, m: unknown) => { savedCall = m as typeof savedCall } },
      genericTitle: () => false,
      clock: { now: () => Date.now(), after: () => {}, every: () => {} },
      log: { warn: () => {} },
    } as never, { summaryEveryMs: 0 })
    s.meetingStarted({ id: ID, title: 'Platform review' })
    const words = 'how long does the migration to the managed control plane take?'.split(' ').map((t, i) => ({ text: t, startMs: i * 300, endMs: i * 300 + 250 }))
    s.reading({ meetingId: ID, track: 'them', chunkStartMs: 0, endMs: 3_500, words, speaker: null, point: 'pause' })
    // the mic's words and another meeting's are not taken
    s.reading({ meetingId: ID, track: 'me', chunkStartMs: 0, endMs: 3_500, words, speaker: null, point: 'pause' })
    s.reading({ meetingId: 'other', track: 'them', chunkStartMs: 0, endMs: 3_500, words, speaker: null, point: 'pause' })
    await vi.waitFor(() => expect(openaiChat).toHaveBeenCalled(), { timeout: 3000 })
    s.segment({ meetingId: ID, track: 'them', text: 'How long does the migration to the managed control plane take?', startMs: 0, endMs: 4_000 })
    s.meetingStopped(ID)
    expect(savedCall?.timing?.heardBy?.partial?.count).toBe(1)
    expect(savedCall?.timing?.heard?.count).toBe(1)
    vi.doUnmock('../../src/main/ole/core/openai')
    vi.doUnmock('../../src/main/ole/core/mcp')
  })
})
