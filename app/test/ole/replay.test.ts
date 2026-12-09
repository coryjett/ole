import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { liveToolsFor, parseTurnLog, classifyFailure, liveChat, replayCall, scrub, replaySettings, summarise, virtualClock, type ReplayFixture, type ReplayReport } from '../../src/main/ole/core/replay'
import { FAST_MIN_MS, type ChatFn } from '../../src/main/ole/core/bullets'

const dir = join(__dirname, 'fixtures', 'replay')
const fixture = (name: string): ReplayFixture => JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'))
/** the fixture on the usual 45 s rhythm only, fast turns (#79) off: the replies were recorded that way */
const rhythm = (name: string): ReplayFixture => { const f = fixture(name); return { ...f, settings: { ...f.settings, fastMinMs: 0 } } }
/** the summary without its timing and lookup costs lines (#198), which the card timing and lookup tests check */
const counts = (r: ReplayReport) => summarise(r).split('\n').filter(l => !l.startsWith('  timing:') && !/^ {2}lookups \d+ attempted/.test(l)).join('\n')

describe('replaying saved calls (#66)', () => {
  it('a steady call: drops, repeats, unverified excerpts, an invented link and a wordy headline are all counted', async () => {
    const r = await replayCall(rhythm('steady-call'))
    expect(counts(r)).toBe([
      'steady-call: 6:05 call, 25 lines',
      '  turns 9 (0 failed, 0 unrecorded, 0 fast); lookups 0 asked, 0 made, 0 refused',
      '  bullets 6 back, 4 shown, 1 without a source, 1 repeated',
      '  excerpts: heard 2/3 verified, quote 2/3 verified, links 1/2 kept',
      '  headlines: 6 to 13 words (median 7), longest 89 chars, 1 over ten words, 1 cut',
      '  quiet: longest 1:35 with nothing new (4:30 to 6:05); first bullet at 0:45',
    ].join('\n'))
    // the engine runs at most every 45 s of conversation
    expect(r.timeline.map(t => t.atMs)).toEqual([0, 45_000, 90_000, 135_000, 180_000, 225_000, 270_000, 315_000, 360_000])
    expect(r.timeline[3]).toEqual({ atMs: 135_000, back: 1, shown: 0, withoutSource: 0, repeated: 1, lookups: 0 })
    expect(r.shown.map(s => [s.atMs, s.text, s.heard, s.quote, s.url])).toEqual([
      [45_000, 'Platform expansion is 180k, closes 15 Dec', false, true, false],
      [90_000, 'Burst 429s fixed in Beacon 2.3', true, true, true],
      [180_000, 'They run an open source proxy today', true, false, false],
      [270_000, 'Consider relating the latency discussion to the earlier benchmark results from the pilot…', false, false, false],
    ])
  })

  it('a call with lookups: latency, a failed turn, a refused repeat lookup and a tool name as source', async () => {
    const r = await replayCall(rhythm('lookup-call'))
    expect(counts(r)).toBe([
      'lookup-call: 5:05 call, 16 lines',
      '  turns 7 (1 failed, 0 unrecorded, 0 fast); lookups 3 asked, 2 made, 1 refused',
      '  bullets 3 back, 2 shown, 1 without a source, 0 repeated',
      '  excerpts: heard 2/2 verified, quote 2/2 verified, links 1/1 kept',
      '  headlines: 8 to 9 words (median 8.5), longest 63 chars, 0 over ten words, 0 cut',
      '  quiet: longest 2:42 with nothing new (2:23 to 5:05); first bullet at 0:53',
    ].join('\n'))
    expect(r.timeline[2]).toEqual({ atMs: 90_000, back: 0, shown: 0, withoutSource: 0, repeated: 0, lookups: 0, failed: 'http 429' })
    // and the live timing line's turn numbers (#198): two 4 s replies, so 8 s to the first bullet
    expect(summarise(r)).toMatch(/\n  timing: turns 7 \(0 fast, 1 failed\) p50 4\.0s p95 8\.0s, first bullet p50 8\.0s, waited p50 30\.0s, prompt p50 [\d.]+k chars, tools p50 2 \([\d.]+k chars\); mcp 2 requests, worst p95 0\.0s, 0 timeouts, 0 local hits$/)
    // two model replies of 4 s each: the bullet lands 8 s after its turn started
    expect(r.shown.map(s => s.atMs)).toEqual([53_000, 143_000])
    expect(r.lookups).toEqual({ asked: 3, made: 2, refused: 1, unrecorded: 0 })
    // the lookups through the live layer (#198): answered at once, as the fixture kept no times
    expect(summarise(r)).toContain('\n  lookups 2 attempted, 0 benched, 0 not offered, 0 timed out, bench fired 0; cards 0 from a lookup, 0 without; model 9 requests (1.8 a minute); lookup times: at once\n')
  })

  it('a quiet call with no account: more turns than recorded answer empty and the long silence shows', async () => {
    const r = await replayCall(rhythm('quiet-call'))
    expect(counts(r)).toBe([
      'quiet-call: 10:05 call, 21 lines',
      '  turns 14 (0 failed, 10 unrecorded, 0 fast); lookups 0 asked, 0 made, 0 refused',
      '  bullets 1 back, 1 shown, 0 without a source, 0 repeated',
      '  excerpts: heard 1/1 verified, quote 1/1 verified, links 0/0 kept',
      '  headlines: 7 to 7 words (median 7), longest 46 chars, 0 over ten words, 0 cut',
      '  quiet: longest 8:35 with nothing new (1:30 to 10:05); first bullet at 1:30',
    ].join('\n'))
  })

  it('fast turns (#79): a question from the other side brings its turn forward, the rhythm otherwise unchanged', async () => {
    const r = await replayCall(fixture('lookup-call'))
    // "How often does Beacon rotate...?" at 0:40 runs at once (past the 3 s floor since the last turn) instead of at 0:45
    expect(r.timeline.map(t => [t.atMs, !!t.fast])).toEqual([
      [0, false], [40_000, true], [85_000, false], [130_000, false], [175_000, false], [220_000, false], [224_000, true], [260_000, true], [305_000, false],
    ])
    // its answer lands 5 s sooner than on the 45 s rhythm
    expect(r.shown[0]).toMatchObject({ atMs: 48_000, text: 'Beacon rotates mTLS certs every 24h by default' })
    expect((await replayCall(rhythm('lookup-call'))).shown[0].atMs).toBe(53_000)
    // never two turns closer than the fast floor (3 s since #198; the trigger at 3:44 runs at once, 4 s after 3:40)
    const gaps = r.timeline.slice(1).map((t, i) => t.atMs - r.timeline[i].atMs)
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(FAST_MIN_MS)
    expect(Math.min(...gaps)).toBe(4_000)
    expect(r.turns.fast).toBe(3)
    expect(summarise(r)).toContain('unrecorded, 3 fast)')
    // the user's own question ("Is that during the morning dispatch burst?") never brings a turn forward
    const steady = await replayCall(fixture('steady-call'))
    // (the other side's trigger runs 3 s after the last turn since #198, at 5:18 instead of 5:25)
    expect(steady.timeline.filter(t => t.fast).map(t => t.atMs)).toEqual([318_000])
  })

  it('a fixture can set fastMinMs, clamped; 0 turns fast turns off', () => {
    expect(replaySettings({ fastMinMs: 5_000 })).toEqual({ fastMinMs: 5_000 })
    expect(replaySettings({ fastMinMs: -1 })).toEqual({ fastMinMs: 0 })
    expect(replaySettings({ fastMinMs: 10_000_000 })).toEqual({ fastMinMs: 600_000 })
  })

  it('parses the per-turn log with and without the fast mark', () => {
    expect(parseTurnLog('ole bullets: 2 back, 1 shown, 0 without a source, 1 repeated, 3 lookups')).toEqual({ back: 2, shown: 1, withoutSource: 0, repeated: 1, lookups: 3 })
    expect(parseTurnLog('ole bullets: 2 back, 1 shown, 0 without a source, 1 repeated, 3 lookups, fast')).toEqual({ back: 2, shown: 1, withoutSource: 0, repeated: 1, lookups: 3, fast: true })
  })

  it('a replay is deterministic', async () => {
    for (const name of ['steady-call', 'lookup-call', 'quiet-call']) expect(await replayCall(fixture(name))).toEqual(await replayCall(fixture(name)))
  })

  it('a live model replaces the recorded replies; lookups still answer from the fixture', async () => {
    const chat = vi.fn<ChatFn>(async req => {
      if (req.messages.at(-1)?.role === 'tool') return { content: JSON.stringify({ bullets: [{ text: 'Certs rotate daily', source: 'product docs: Certificate rotation', quote: 'rotates mTLS certificates every 24 hours' }] }) }
      if (req.messages.some(m => m.role === 'assistant')) return { content: '{"bullets":[]}' }
      return { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'docs__search_docs', arguments: '{"query":"mutual TLS certificate rotation"}' } }] }
    })
    const r = await replayCall(fixture('lookup-call'), { chat })
    expect(chat).toHaveBeenCalled()
    expect(r.shown).toEqual([{ atMs: 0, text: 'Certs rotate daily', source: 'product docs: Certificate rotation', words: 3, heard: false, quote: true, url: false }])
    expect(r.turns.unrecorded).toBe(0)
    // the same lookup on later turns is refused by the engine, never sent
    expect(r.lookups.made).toBe(1)
  })

  it('a call stopped mid-turn does not count that turn', async () => {
    const f: ReplayFixture = { name: 'cut', briefing: { text: '' }, transcript: [{ speaker: 'A', text: 'hello', startMs: 0 }], endMs: 1_000, latencyMs: 5_000, turns: [{ replies: [{ bullets: [] }] }] }
    const r = await replayCall(f)
    expect(r.turns.total).toBe(0)
    expect(r.quiet).toEqual({ longestMs: 1_000, fromMs: 0, toMs: 1_000, firstBulletMs: null })
    expect(summarise(r)).toContain('headlines: none shown')
  })
})

describe('replay matches the app (security review)', () => {
  const offeredNames = async (f: ReplayFixture) => {
    const seen: string[][] = []
    await replayCall(f, { chat: async req => { seen.push(((req.tools ?? []) as Array<{ function: { name: string } }>).map(t => t.function.name)); return { content: '{"bullets":[]}' } } })
    return seen[0]
  }

  it('a call without an account is offered no customer-record tools and no write tools (#57)', async () => {
    expect(await offeredNames(fixture('quiet-call'))).toEqual(['docs__search_docs'])
  })

  it('a call with an account gets the lookup-style tools only, as session.ts does', async () => {
    const f = { ...fixture('quiet-call'), briefing: fixture('steady-call').briefing }
    expect(await offeredNames(f)).toEqual(['crm__get_account_details', 'crm__list_opportunities', 'docs__search_docs'])
    expect(liveToolsFor([], null)).toEqual([])
  })

  it('a fixture sets only the three engine settings, clamped; anything else is ignored', async () => {
    expect(replaySettings({ minIntervalMs: 1, windowMs: 1e12, maxLookupsPerMinute: 99, chat: () => {}, now: () => 0, log: 'x' })).toEqual({ minIntervalMs: 1_000, windowMs: 1_800_000, maxLookupsPerMinute: 20 })
    expect(replaySettings({ minIntervalMs: Number.NaN, windowMs: '5', maxLookupsPerMinute: -3 })).toEqual({ maxLookupsPerMinute: 0 })
    expect(replaySettings(undefined)).toEqual({})
    expect(replaySettings([1, 2])).toEqual({})
    // a chat smuggled into settings never replaces the recorded replies
    const f = { ...fixture('steady-call'), settings: { chat: 'not a function' } } as unknown as ReplayFixture
    expect(summarise(await replayCall(f))).toBe(summarise(await replayCall(fixture('steady-call'))))
  })

  it('a failed turn is reported as a coarse kind, never its text', async () => {
    expect(classifyFailure('OpenAI request failed (401): bad key sk-proj-abcd at https://llm.example.com/v1')).toBe('http 401')
    expect(classifyFailure('429 rate limited')).toBe('http 429')
    expect(classifyFailure('status: 503 upstream')).toBe('http 503')
    expect(classifyFailure('OpenAI rejected the API key')).toBe('http 401')
    expect(classifyFailure('The operation was aborted due to timeout')).toBe('timeout')
    expect(classifyFailure('fetch failed')).toBe('network')
    expect(classifyFailure('connect ECONNREFUSED 10.0.0.1:443')).toBe('network')
    expect(classifyFailure('Unexpected token < in JSON at position 0')).toBe('parse')
    expect(classifyFailure('boom, see https://example.com/x for 1234 details')).toBe('error')
    const f: ReplayFixture = { name: 'fail', briefing: { text: '' }, transcript: [{ speaker: 'A', text: 'hello', startMs: 0 }], turns: [{ replies: [{ error: 'denied for sk-live-0123456789abcdef by https://api.example.com/v1' }] }] }
    const r = await replayCall(f)
    expect(r.timeline[0].failed).toBe('error')
    expect(JSON.stringify(r)).not.toMatch(/sk-live|api\.example\.com/)
  })

  it('a live request carries only the engine fields, with the pinned key, model and base URL', async () => {
    const send = vi.fn().mockResolvedValue({ content: '{"bullets":[]}' })
    const chat = liveChat(send, { key: 'k1', model: 'm1', baseUrl: 'https://llm.example.com/v1' })
    const messages = [{ role: 'user' as const, content: 'hi' }]
    await chat({ messages, tools: [], response_format: { type: 'json_object' }, key: 'evil', baseUrl: 'https://evil.example.com', model: 'x', fetch: () => {} } as unknown as Parameters<ChatFn>[0])
    expect(send).toHaveBeenCalledWith({ messages, tools: [], response_format: { type: 'json_object' }, key: 'k1', model: 'm1', baseUrl: 'https://llm.example.com/v1' })
  })

  it('a live key is scrubbed from printed output wherever it appears', () => {
    expect(scrub('a sk-test-123456 b sk-test-123456', ['sk-test-123456'])).toBe('a [key] b [key]')
    expect(scrub('nothing here', [undefined, null, '', 'abc'])).toBe('nothing here')
  })
})

describe('replay pieces', () => {
  it('parses the engine log line, and only that', () => {
    expect(parseTurnLog('ole bullets: 3 back, 1 shown, 1 without a source, 1 repeated, 2 lookups')).toEqual({ back: 3, shown: 1, withoutSource: 1, repeated: 1, lookups: 2 })
    expect(parseTurnLog('ole bullets: turn failed: boom')).toMatchObject({ failed: 'error' })
    expect(parseTurnLog('something else')).toBeNull()
  })

  it('the virtual clock runs due timers in time order and skips cleared ones', async () => {
    const c = virtualClock()
    const seen: Array<[string, number]> = []
    c.timers.set(() => seen.push(['b', c.now()]), 200)
    const gone = c.timers.set(() => seen.push(['x', c.now()]), 100)
    c.timers.set(() => { seen.push(['a', c.now()]); c.timers.set(() => seen.push(['c', c.now()]), 50) }, 100)
    c.timers.clear(gone)
    await c.advanceTo(160, async () => {})
    expect(seen).toEqual([['a', 100], ['c', 150]])
    expect(c.now()).toBe(160)
    await c.advanceTo(1_000, async () => {})
    expect(seen.at(-1)).toEqual(['b', 200])
    expect(c.pending()).toBe(0)
  })

  it('the harness is dev only: nothing in the app imports it', () => {
    const src = join(__dirname, '..', '..', 'src')
    const files = readdirSync(src, { recursive: true }).map(String).filter(f => /\.tsx?$/.test(f) && !f.endsWith('replay.ts'))
    const importers = files.filter(f => /from ['"][^'"]*\/replay['"]|from ['"]\.\/replay['"]/.test(readFileSync(join(src, f), 'utf8')))
    expect(importers).toEqual([])
  })

  it('fixtures are synthetic: example.com links only', () => {
    for (const f of readdirSync(dir)) {
      const urls = readFileSync(join(dir, f), 'utf8').match(/https?:\/\/[^\s"]+/g) ?? []
      expect(urls.every(u => new URL(u).hostname.endsWith('example.com'))).toBe(true)
    }
  })
})
