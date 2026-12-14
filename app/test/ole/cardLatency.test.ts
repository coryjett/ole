// Card latency (#198, alpha.49 call: cards p50 24 s): the bullets turn's own timing measured per turn, fast turns 3 s
// after the last (capped a minute), more moments that bring a turn forward, short live requests without reasoning, the
// docs tier's head start for the servers' searches, and the timing line that says where the time went. Fakes only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createBulletsEngine, turnLine, type CallToolFn, type ChatFn, type TurnTiming } from '../../src/main/ole/core/bullets'
import { virtualClock } from '../../src/main/ole/core/replay'
import { openaiChat } from '../../src/main/ole/core/openai'
import { createProactive, rewriteCard, urgentKey, type Moment } from '../../src/main/ole/core/proactive'
import { createFinder, HEDGE_MS, type Found } from '../../src/main/ole/core/finder'
import { SLOW_RESULT, type LiveLookup } from '../../src/main/ole/core/liveLookup'
import { createLatencyRecorder, savedTiming, timingLine } from '../../src/main/ole/core/latency'
import type { OleBullet, OleTool } from '../../src/main/ole/core/types'

const tool = (name: string, extra: Partial<OleTool> = {}): OleTool => ({ name: `src__${name}`, serverId: 'src', serverName: 'Source', tool: name, description: '', parameters: { type: 'object', properties: { query: { type: 'string' } } }, ...extra })
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise<void>(r => setImmediate(r)) }

describe('short live requests answer without reasoning (#198)', () => {
  const ok = () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '{}' } }] }), { status: 200 })
  const bodyOf = (f: ReturnType<typeof vi.fn<typeof fetch>>, i = 0) => JSON.parse(String(f.mock.calls[i][1]?.body))

  it("fast sends reasoning_effort 'none' without tools; the same model as configured", async () => {
    const f = vi.fn<typeof fetch>(async () => ok())
    await openaiChat({ key: 'k-123456', model: 'model-fast-a', messages: [{ role: 'user', content: 'q' }], fast: true, fetch: f })
    expect(bodyOf(f)).toMatchObject({ model: 'model-fast-a', reasoning_effort: 'none' })
  })

  it('a model that refuses it is asked again without, and is not sent it again', async () => {
    const f = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Unsupported value: 'reasoning_effort' does not support 'none' with this model." } }), { status: 400 }))
      .mockImplementation(async () => ok())
    const req = { key: 'k-123456', model: 'model-refuses-b', messages: [{ role: 'user' as const, content: 'q' }], fast: true, fetch: f }
    expect((await openaiChat(req)).content).toBe('{}')
    expect(f).toHaveBeenCalledTimes(2)
    expect('reasoning_effort' in bodyOf(f, 1)).toBe(false)
    await openaiChat(req)
    expect(f).toHaveBeenCalledTimes(3)
    expect('reasoning_effort' in bodyOf(f, 2)).toBe(false)
  })
})

/** an engine on a virtual clock; each reply streams its bullets after `firstMs` and ends after `replyMs` */
function harness(o: { replyMs?: number; firstMs?: number; lookupMs?: number; withLookup?: boolean; urgentKey?: (l: { text: string }) => string | null } = {}) {
  const clock = virtualClock()
  const turns: TurnTiming[] = []
  const cards: Array<{ b: OleBullet; fast: boolean }> = []
  const requests: Array<{ fast?: boolean }> = []
  let n = 0
  const chat: ChatFn = req => {
    requests.push({ fast: req.fast })
    n++
    const first = n === 1 && o.withLookup
    const content = first ? null : JSON.stringify({ bullets: [{ text: `Fact ${n} from the docs`, source: 'issue #1', act: true, type: 'say' }] })
    if (content) clock.timers.set(() => req.onDelta?.(content), o.firstMs ?? 1_000)
    return new Promise(r => clock.timers.set(() => r(first ? { content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'src__search_docs', arguments: '{"query":"x"}' } }] } : { content }), o.replyMs ?? 2_000))
  }
  const callTool: CallToolFn = () => new Promise(r => clock.timers.set(() => r('a result'), o.lookupMs ?? 1_500))
  const engine = createBulletsEngine({
    chat, tools: () => o.withLookup ? [tool('search_docs')] : [], callTool, context: () => null, onBullets: () => {}, log: () => {},
    now: clock.now, timers: clock.timers, onTurn: t => turns.push(t), onCard: (b, _about, turn) => cards.push({ b, fast: turn.fast }),
    ...(o.urgentKey ? { urgentKey: o.urgentKey } : {}),
  })
  const at = async (ms: number, speaker: string, text: string) => { await clock.advanceTo(ms, settle); engine.push({ speaker, text, startMs: ms }); await settle() }
  return { engine, turns, cards, requests, at, until: (ms: number) => clock.advanceTo(ms, settle) }
}

describe('each bullets turn is timed (#198)', () => {
  it('took, first bullet, lookups, prompt size and how long the oldest new line waited', async () => {
    const h = harness({ withLookup: true, firstMs: 800, replyMs: 2_000, lookupMs: 1_500 })
    await h.at(0, 'Them', 'hello there')
    await h.at(10_000, 'Them', 'we have a busy quarter')
    await h.until(60_000)
    h.engine.stop()
    expect(h.turns).toHaveLength(2)
    // turn 1: a reply with a lookup (2 s), the lookup (1.5 s), then the reply that streams its bullet after 0.8 s
    expect(h.turns[0]).toMatchObject({ ms: 5_500, firstMs: 4_300, lookupMs: 1_500, waitedMs: 0, fast: false, ok: true })
    expect(h.turns[0].promptChars).toBeGreaterThan(500)
    // turn 2 at 45 s: its line came at 10 s and waited 35 s
    expect(h.turns[1]).toMatchObject({ waitedMs: 35_000, fast: false })
    // every bullets request is a short live one
    expect(h.requests.every(r => r.fast === true)).toBe(true)
    expect(turnLine(h.turns[0])).toBe('ole turn: took 5.5s, first bullet 4.3s, lookups 1.5s, prompt ' + `${(h.turns[0].promptChars / 1000).toFixed(1)}k chars, tools 1 (${((h.turns[0].toolChars ?? 0) / 1000).toFixed(1)}k chars), oldest line waited 0.0s`)
    expect(turnLine({ ms: 900, firstMs: null, lookupMs: 0, promptChars: 2_000, waitedMs: null, fast: true, ok: false })).toBe('ole turn: failed, took 0.9s, first bullet none, lookups 0.0s, prompt 2.0k chars, fast')
  })

  it('a card from a turn a trigger brought forward says so', async () => {
    const h = harness()
    await h.at(0, 'Them', 'hello there')
    await h.at(5_000, 'Them', 'how does failover work?')
    await h.until(20_000)
    h.engine.stop()
    expect(h.cards.map(c => c.fast)).toEqual([false, true])
    // the question at 5 s: its turn starts at once (past the 3 s floor) and its bullet streams 1 s later
    expect(h.turns[1]).toMatchObject({ fast: true, firstMs: 1_000, waitedMs: 0 })
  })

  it('a moment the engine\'s own rules miss brings the turn forward, once per key', async () => {
    const h = harness({ urgentKey: l => /#\d+/.test(l.text) ? `moment\0ticket\0${l.text.match(/#\d+/)![0]}` : null })
    await h.at(0, 'Them', 'hello there')
    await h.at(10_000, 'Them', 'we hit #4821 again last night')
    await h.until(20_000)
    expect(h.turns.map(t => t.fast)).toEqual([false, true])
    await h.at(30_000, 'Them', 'that #4821 thing is painful')
    await h.until(44_000)
    // the same ticket again waits for the usual rhythm (10 s + 45 s)
    expect(h.turns).toHaveLength(2)
    await h.until(60_000)
    h.engine.stop()
    expect(h.turns.map(t => t.fast)).toEqual([false, true, false])
  })
})

describe('which lines bring a turn forward beyond questions and new terms (#198)', () => {
  const line = (text: string) => ({ speaker: 'Them', text, startMs: 0 })
  it('a ticket or bug, a competitor, a number with its unit; nothing else', () => {
    expect(urgentKey(line('we keep hitting ticket 4821 in staging'))).toBe('moment\0ticket\0#4821')
    expect(urgentKey(line('we are also looking at contoso for this'), { competitorTerms: new Set(['contoso']) })).toBe('moment\0competitor\0contoso')
    expect(urgentKey(line('we have about 40 clusters in production'))).toBe('moment\0question\0clusters\x0040')
    expect(urgentKey(line('that sounds good to me'))).toBeNull()
    expect(urgentKey(line('we hit ticket 4821'), { own: true })).toBeNull()
  })
})

describe('proactive cards (#198)', () => {
  it('the rewrite is a short live request', async () => {
    const chat = vi.fn<ChatFn>(async () => ({ content: JSON.stringify({ card: 'SCIM ships in 2.3 with group sync' }) }))
    const m: Moment = { kind: 'product', type: 'say', term: 'SCIM', query: 'SCIM', line: { speaker: 'Them', text: 'We want SCIM.', startMs: 0 } }
    const longLine = 'SCIM provisioning ships in release 2.3 with group sync and role mapping for every tenant on the platform'
    const got = await rewriteCard(chat, { m, picked: { card: { text: longLine, source: 'docs' }, line: longLine, others: [], rules: null } })
    expect(got).toBe('SCIM ships in 2.3 with group sync')
    expect(chat.mock.calls[0][0].fast).toBe(true)
  })

  it('says why moments were capped: stale, the queue full, the finder\'s cap', async () => {
    const rec = createLatencyRecorder()
    let now = 0
    // a finder that never answers: two lookups run, four wait, the seventh moment finds the queue full
    const p = createProactive({ find: () => new Promise<Found>(() => {}), context: () => null, shown: () => [], onCard: () => true, recorder: () => rec, now: () => now, maxPerMinute: 12, log: () => {} })
    for (let i = 1; i <= 7; i++) p.push({ speaker: 'Them', text: `we hit ticket ${4800 + i} again`, startMs: 0 })
    expect(rec.timing()!.proactive).toMatchObject({ moments: 7, lookups: 2, capped: 1, full: 1 })
    p.stop()
    const dropped = createProactive({ find: async q => ({ kind: q.kind, query: q.query, hits: [], dropped: true }), context: () => null, shown: () => [], onCard: () => true, recorder: () => rec, now: () => now, log: () => {} })
    dropped.push({ speaker: 'Them', text: 'we hit ticket 4900 again', startMs: 0 })
    await dropped.idle()
    expect(rec.timing()!.proactive).toMatchObject({ capped: 2, full: 1, dropped: 1 })
    const stale = createProactive({ find: async q => ({ kind: q.kind, query: q.query, hits: [] }), context: () => null, shown: () => [], onCard: () => true, recorder: () => rec, now: () => now, saidAt: () => 0, log: () => {} })
    now = 16_000
    stale.hint([{ kind: 'ticket', subject: 'login loop', line: { speaker: 'Them', text: 'the login loops', startMs: 0 } }])
    await stale.idle()
    expect(rec.timing()!.proactive).toMatchObject({ capped: 3, full: 1, dropped: 1, stale: 1 })
    expect(timingLine(rec.timing())).toContain('3 capped (1 stale, 1 queue full, 1 finder cap)')
  })
})

describe('the servers get a head start when the docs are slow (#198)', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  const docs = tool('search_docs', { name: 'docs__search_docs', serverId: 'docs', serverName: 'Docs', description: 'Search the product documentation', openWorld: true })
  const records = tool('search_records', { description: 'Records search', openWorld: false })

  /** a live lookup whose docs answer after docsMs with `docsResult`; the records search after 500 ms */
  function setup(docsMs: number, docsResult: string) {
    const asked: Array<{ name: string; at: number }> = []
    const live: LiveLookup = {
      call: name => {
        asked.push({ name, at: Date.now() })
        return new Promise(r => setTimeout(() => r(name === docs.name ? docsResult : 'Records: SAML login fixed in 2.3 for the pilot'), name === docs.name ? docsMs : 500))
      },
      late: () => undefined, newCall: () => {},
    }
    const rec = createLatencyRecorder()
    const finder = createFinder({ live, tools: () => [docs, records], store: () => null, names: () => [], recorder: () => rec, now: () => Date.now() })
    return { finder, asked, rec }
  }

  it('docs that answer within the head start: the servers are never asked', async () => {
    const s = setup(300, 'Docs: SAML login is configured under Settings, Identity')
    const f = s.finder.find({ kind: 'question', query: 'SAML login setup' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect((await f).hits.map(h => h.from)).toEqual(['docs'])
    expect(s.asked.map(a => a.name)).toEqual([docs.name])
    expect(s.rec.timing()!.lookups!.tiers).toMatchObject({ docs: 1, server: 0 })
  })

  it('slow docs with nothing: the servers were asked at the head start, not after the docs', async () => {
    const start = Date.now()
    const s = setup(2_500, SLOW_RESULT)
    const f = s.finder.find({ kind: 'question', query: 'SAML login setup' })
    await vi.advanceTimersByTimeAsync(3_000)
    const found = await f
    expect(found.hits.map(h => [h.from, !!h.slow])).toEqual([['docs', true], ['server', false]])
    expect(s.asked.map(a => [a.name, a.at - start])).toEqual([[docs.name, 0], [records.name, HEDGE_MS]])
    expect(HEDGE_MS).toBe(1_000)
    expect(s.rec.timing()!.lookups!.tiers).toMatchObject({ server: 1 })
  })

  it('slow docs that answer after all: the docs are used, the early search is not', async () => {
    const s = setup(1_800, 'Docs: SAML login is configured under Settings, Identity')
    const f = s.finder.find({ kind: 'question', query: 'SAML login setup' })
    await vi.advanceTimersByTimeAsync(3_000)
    expect((await f).hits.map(h => h.from)).toEqual(['docs'])
    expect(s.asked).toHaveLength(2)
  })
})

describe('the timing line says where the time went (#198)', () => {
  it('cards by path and from arrival, lines heard, turns, where lookups were found, the slowest tool', () => {
    const r = createLatencyRecorder()
    r.card(30_000, 25_000, true, 'turn'); r.card(6_000, 2_000, true, 'fast'); r.card(4_000, 1_500, true, 'proactive'); r.card(9_000, 3_000, false, 'turn')
    r.heard(4_000); r.heard(6_000)
    r.turn({ ms: 3_000, firstMs: 1_500, lookupMs: 0, promptChars: 12_000, waitedMs: 20_000, fast: false, ok: true })
    r.turn({ ms: 5_000, firstMs: null, lookupMs: 2_500, promptChars: 14_000, waitedMs: 0, fast: true, ok: false })
    r.tier('local'); r.tier('server'); r.lookup('made'); r.lookup('made')
    r.mcp('Src', 'search_records', 'ok', 900); r.mcp('Src', 'search_docs', 'ok', 9_000); r.mcp('Src', 'search_docs', 'timeout')
    const t = r.timing()!
    expect(t.cards!.byPath).toMatchObject({ turn: { count: 1, p50Ms: 30_000 }, fast: { count: 1 }, proactive: { count: 1 } })
    expect(t.turns).toMatchObject({ count: 2, fast: 1, failed: 1, first: { count: 1 }, lookups: { count: 1 }, waited: { count: 2 } })
    expect(savedTiming(JSON.parse(JSON.stringify(t)))).toEqual(t)
    expect(timingLine(t)).toBe('ole timing: cards p50 6.0s p95 30.0s (1/3 within 5.0s), from arrival p50 2.0s, by turn 1 p50 30.0s, fast 1 p50 6.0s, proactive 1 p50 4.0s; '
      + 'heard p50 4.0s p95 6.0s; turns 2 (1 fast, 1 failed) p50 3.0s p95 5.0s, first bullet p50 1.5s, lookups p50 2.5s, waited p50 0.0s, prompt p50 12.0k chars; '
      + 'mcp 2 requests, worst p95 9.0s (search_docs), 1 timeouts (search_docs 1), 0 local hits; lookups 2 made, 0 cached, 0 empty, 0 dropped, found 1 local, 0 index, 0 docs, 1 server, 0 slow')
  })

  it('each turn\'s model share is its time less its lookups (usage stats), kept and read back with the call', () => {
    const r = createLatencyRecorder()
    r.turn({ ms: 3_000, firstMs: 1_500, lookupMs: 0, promptChars: 1, waitedMs: 0, fast: false, ok: true })
    r.turn({ ms: 5_000, firstMs: 4_000, lookupMs: 2_500, promptChars: 1, waitedMs: 0, fast: false, ok: true })
    r.turn({ ms: 1_000, firstMs: null, lookupMs: 1_200, promptChars: 1, waitedMs: 0, fast: true, ok: false })
    const t = r.timing()!
    // 3.0 s, 2.5 s and 0 (lookups never count below zero); lookups only for the turns that made any
    expect(t.turns!.model).toMatchObject({ count: 3, p50Ms: 2_500, maxMs: 3_000 })
    expect(t.turns!.lookups).toMatchObject({ count: 2 })
    expect(savedTiming(JSON.parse(JSON.stringify(t)))).toEqual(t)
  })

  it('a call saved before these were measured reads back as it was', () => {
    const old = { cards: { count: 1, p50Ms: 4000, p95Ms: 4000, maxMs: 4000, within: 1 }, lookups: { made: 1, cacheHits: 0, empty: 0, dropped: 0 } }
    expect(savedTiming(old)).toEqual(old)
  })
})
