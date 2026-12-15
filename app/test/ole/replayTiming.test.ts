// Ole: card timing in the replay (#198): early lines and arrival times replayed as session.ts takes them, the stub
// model, the live timing line's numbers, and one call replayed with several staleMs side by side.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compareRuns, parseReplayArgs, replayCall, STUB_LATENCY_MS, summarise, stubChat, virtualClock, type ReplayFixture, type ReplayTrace } from '../../src/main/ole/core/replay'
import { FAST_EARLY_MIN_MS, FAST_MIN_MS, STALE_LINE_MS } from '../../src/main/ole/core/bullets'
import { timingLine } from '../../src/main/ole/core/latency'

/**
 * A synthetic call (fixtures/replay/early-lines-call.json), every time hand-placed (ms from the start of the call):
 * - 0: my greeting, final at 1000. The first turn runs at once and has nothing from the other side: no card.
 * - 10000: a statement from the other side, its early line at 12000 and its final (in its place) at 16000.
 * - 30000: a question from the other side, its early line at 31000 and its final at 33000.
 * - 40000: my reply, final at 41000 (my lines never bring a turn forward).
 * - 50000: a statement from the other side with no early line, final at 53000.
 * The recording stops at 80000.
 */
const call = (settings: ReplayFixture['settings'] = {}): ReplayFixture =>
  ({ ...JSON.parse(readFileSync(join(__dirname, 'fixtures', 'replay', 'early-lines-call.json'), 'utf8')) as ReplayFixture, settings })

describe('card timing in the replay (#198)', () => {
  it('the defaults it is checked against', () => {
    expect([FAST_MIN_MS, FAST_EARLY_MIN_MS, STALE_LINE_MS, STUB_LATENCY_MS]).toEqual([3_000, 1_500, 4_000, 1_500])
  })

  it('staleMs 4000 under the stub: a statement waits 4 s from its arrival, then the model takes 1.5 s', async () => {
    const r = await replayCall(call({ staleMs: 4_000 }), { stub: {} })
    expect(r.model).toBe('stub')
    // 1000: my greeting (first turn, at once); 16000: the statement's early line has waited 4 s since 12000;
    // 31000: the question's early line, at once (1.5 s floor while early lines flow); 57000: the last statement (final at
    // 53000) has waited 4 s, though my reply at 41000 had already set the rhythm's timer (a pending timer no longer hides it)
    expect(r.timeline.map(t => [t.atMs, !!t.fast])).toEqual([[1_000, false], [16_000, true], [31_000, true], [57_000, true]])
    // each card lands 1.5 s after its turn started; the finals the early lines stood in for bring no turn of their own
    expect(r.shown.map(s => [s.atMs, s.text, s.heard])).toEqual([[17_500, 'Stub card 1', true], [32_500, 'Stub card 2', true], [58_500, 'Stub card 3', true]])
    const c = r.timing!.cards!
    // from said: 17500-10000, 32500-30000, 58500-50000; from arrival: 17500-12000 (arrival + 4 s + 1.5 s), 32500-31000, 58500-53000
    expect(c).toEqual({ count: 3, p50Ms: 7_500, p95Ms: 8_500, maxMs: 8_500, within: 1,
      fromArrival: { count: 3, p50Ms: 5_500, p95Ms: 5_500, maxMs: 5_500 },
      byPath: { fast: { count: 3, p50Ms: 7_500, p95Ms: 8_500, maxMs: 8_500 } } })
    // heard: early lines 2000 and 1000 after they were said, finals 1000, 6000, 3000, 1000, 3000
    expect(r.timing!.heardBy).toEqual({ partial: { count: 2, p50Ms: 1_000, p95Ms: 2_000, maxMs: 2_000 }, final: { count: 5, p50Ms: 3_000, p95Ms: 6_000, maxMs: 6_000 } })
    // the oldest line each turn took waited 0, 4000, 0 and 16000 (my reply at 41000, taken with the statement at 57000)
    expect(r.timing!.turns).toMatchObject({ count: 4, fast: 3, failed: 0, waited: { count: 4, p50Ms: 0, p95Ms: 16_000, maxMs: 16_000 }, ms: { p50Ms: 1_500 } })
    // the same words as the live end-of-call line
    expect(summarise(r)).toContain('\n  timing: cards p50 7.5s p95 8.5s (1/3 within 5.0s), from arrival p50 5.5s, by fast 3 p50 7.5s; heard p50 3.0s p95 6.0s, by partial 2 p50 1.0s p95 2.0s, final 5 p50 3.0s p95 6.0s; turns 4 (3 fast) p50 1.5s')
    expect(summarise(r)).toBe(`${summarise(r).split('\n').slice(0, -1).join('\n')}\n  ${timingLine(r.timing).replace('ole timing: ', 'timing: ')}`)
  })

  it('staleMs 0: the statements wait for the usual rhythm or a question', async () => {
    const r = await replayCall(call({ staleMs: 0 }), { stub: {} })
    // the first statement's final is not taken again (its early line was never read), so the question's turn reads both
    expect(r.timeline.map(t => [t.atMs, !!t.fast])).toEqual([[1_000, false], [31_000, true], [76_000, false]])
    expect(r.timing!.cards).toMatchObject({ count: 2, p50Ms: 2_500, p95Ms: 27_500, fromArrival: { p50Ms: 1_500, p95Ms: 24_500 } })
  })

  it('a slower stub moves every card by the difference', async () => {
    const r = await replayCall(call({ staleMs: 4_000 }), { stub: { latencyMs: 4_000 } })
    expect(r.shown.map(s => s.atMs)).toEqual([20_000, 35_000, 61_000])
    expect(r.timing!.cards!.fromArrival).toMatchObject({ p50Ms: 8_000 })
  })

  it('the stub gives no card when the other side said nothing new, and answers on the replay clock', async () => {
    const clock = virtualClock()
    const chat = stubChat({ latencyMs: 1_500, timers: clock.timers })
    let got: string | null | undefined
    void chat({ messages: [{ role: 'user', content: 'Transcript, new since the last update (give bullets for this part):\n[0:01] Me: hello there' }] }).then(r => { got = r.content })
    await clock.advanceTo(1_499, async () => {})
    expect(got).toBeUndefined()
    await clock.advanceTo(1_500, async () => { await Promise.resolve() })
    expect(got).toBe('{"bullets":[]}')
  })

  it('settings from the command line win over the fixture\'s', async () => {
    const r = await replayCall(call({ staleMs: 0 }), { stub: {}, settings: { staleMs: 2_000 } })
    expect(r.settings.staleMs).toBe(2_000)
    // the statement's early line waits 2 s from 12000
    expect(r.shown.map(s => s.atMs)).toEqual([15_500, 32_500, 56_500])
  })

  it('one call with several staleMs, side by side', async () => {
    // waited, stale 0: a final counts as reaching Ole with its first early line (card tail), so the statement read at
    // the 45 s turn waited from 12000, not from its final at 16000
    const runs = await Promise.all([0, 2_000, 4_000].map(async staleMs => ({ label: `stale ${staleMs}`, report: await replayCall(call(), { stub: {}, settings: { staleMs } }) })))
    expect(compareRuns(runs)).toBe([
      'early-lines-call: card timing, stub model',
      '              cards  p50   p95    within 5s  arrival p50  arrival p95  fast p50  turn p50  turns  fast  waited p50',
      '  stale 0     2      2.5s  27.5s  1/2        1.5s         24.5s        1: 2.5s   1: 27.5s  3      1     19.0s',
      '  stale 2000  3      5.5s  6.5s   1/3        3.5s         3.5s         3: 5.5s   -         4      3     0.0s',
      '  stale 4000  3      7.5s  8.5s   1/3        5.5s         5.5s         3: 7.5s   -         4      3     0.0s',
    ].join('\n'))
  })

  it('the trace (--breakdown): each turn, and each Right now card with its line and how its time split', async () => {
    const events: ReplayTrace[] = []
    const r = await replayCall(call({ staleMs: 4_000 }), { stub: {}, trace: e => events.push(e) })
    const turns = events.filter(e => e.kind === 'turn'), cards = events.filter(e => e.kind === 'card')
    expect(turns.map(t => [t.startMs, t.endMs, t.fast])).toEqual([[1_000, 2_500, false], [16_000, 17_500, true], [31_000, 32_500, true], [57_000, 58_500, true]])
    // one per Right now card the timing line counts; each about the line it heard, its turn's start, the model's 1.5 s
    expect(cards).toHaveLength(r.timing!.cards!.count)
    expect(cards.map(c => c.kind === 'card' && [c.path, c.shownMs, c.about.startMs, c.about.arrivalMs, c.about.early, c.startMs, c.lookupMs, c.modelMs])).toEqual([
      ['fast', 17_500, 10_000, 12_000, true, 16_000, 0, 1_500],
      ['fast', 32_500, 30_000, 31_000, true, 31_000, 0, 1_500],
      ['fast', 58_500, 50_000, 53_000, false, 57_000, 0, 1_500],
    ])
    // numbers only: never a line's or a card's text
    expect(JSON.stringify(events)).not.toMatch(/[a-z]{4,} [a-z]{4,}/i)
  })

  it('an old fixture with no early lines or arrival times replays as before: each line arrives at its start', async () => {
    const f = call()
    const old: ReplayFixture = { ...f, transcript: f.transcript.map(l => ({ speaker: l.speaker, text: l.text, startMs: l.startMs })), early: undefined, settings: undefined }
    const r = await replayCall(old, { stub: {} })
    // no staleMs set: off, as before #241; a turn at 0, the question at 30000, then the usual rhythm
    expect(r.settings).toEqual({})
    expect(r.timeline.map(t => [t.atMs, !!t.fast])).toEqual([[0, false], [30_000, true], [75_000, false]])
    // from said and from arrival are the same, and nothing was measured for heard
    expect(r.timing!.cards).toMatchObject({ count: 2, p50Ms: 1_500, p95Ms: 26_500, fromArrival: { p50Ms: 1_500, p95Ms: 26_500 } })
    expect(r.timing!.heard).toBeUndefined()
    expect(r.lines).toBe(5)
  })

  it('the command line', () => {
    // the lookup flags' defaults (#198): no profile, seed 1, the proactive path on, no grid, no comparison
    const rest = { latency: [], profiles: {}, seed: 1, hit: null, proactive: true, rewriteMs: null, storeHit: null, grid: null, gridTop: 15, compare: null, breakdown: false, stubOwn: false }
    expect(parseReplayArgs(['--stub', '--stale', '0,2000,4000', 'a.json'])).toEqual({ json: false, live: false, stub: 1_500, stale: [0, 2_000, 4_000], settings: {}, files: ['a.json'], ...rest })
    expect(parseReplayArgs(['--stub-latency=2500', '--fast-min', '2000', '--fast-early-min=1000', '--min-interval', '30000', '--json', 'a.json', 'b.json']))
      .toEqual({ json: true, live: false, stub: 2_500, stale: null, settings: { fastMinMs: 2_000, fastEarlyMinMs: 1_000, minIntervalMs: 30_000 }, files: ['a.json', 'b.json'], ...rest })
    expect(parseReplayArgs(['--live', '--stub', 'a.json'])).toEqual({ error: '--live and --stub: pick one' })
    expect(parseReplayArgs(['--stale', '0,x', 'a.json'])).toHaveProperty('error')
    expect(parseReplayArgs(['--bogus', 'a.json'])).toEqual({ error: 'unknown flag --bogus' })
    // the card tail (#198): --breakdown, and --stub-own (the stub, with the cards about the user's own lines too)
    expect(parseReplayArgs(['--stub', '--breakdown', 'a.json'])).toMatchObject({ breakdown: true, stub: 1_500, stubOwn: false })
    expect(parseReplayArgs(['--stub-own', 'a.json'])).toMatchObject({ breakdown: false, stub: 1_500, stubOwn: true })
    expect(parseReplayArgs(['--stub'])).toEqual({ error: 'no fixture given' })
  })
})
