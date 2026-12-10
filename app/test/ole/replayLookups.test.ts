// Ole: lookups on the replay's clock (#198): how long each takes (recorded, a seeded model, the call's own samples), the
// live timeout and the tool bench as session.ts wires them, the stub asking the recorded lookups, the proactive path,
// the live timing line read back, the faithfulness check and the grid. Synthetic calls only.
import { describe, expect, it } from 'vitest'
import { parseReplayArgs, replayCall, stubPlans, type ReplayFixture } from '../../src/main/ole/core/replay'
import {
  drawLatency, faithfulnessTable, gridPoints, gridRank, gridTable, hashString, latencyFor, liveLineFor, lookupModel, parseGridSpec, parseLatencySpec, parseTimingLine, seeded, stubResult, timingLines,
  type GridScore,
} from '../../src/main/ole/core/replayLookups'
import { timingLine } from '../../src/main/ole/core/latency'
import { QUICK_TIMEOUT_MS } from '../../src/main/ole/core/liveLookup'
import type { OleCallTiming } from '../../src/main/ole/core/types'

/**
 * A synthetic call: three questions from the other side a minute apart, each reaching Ole 2 s after it was said; each
 * recorded turn asked one search, then gave one card about the question. The briefing matches a record.
 */
const QUESTIONS = ['how do we roll back a release on the shared cluster?', 'what about the audit trail for the release pipeline?', 'can the pipeline pause a rollout during an incident?']
const call = (tools = ['src__search_calls', 'src__get_notes'], extra: Partial<ReplayFixture> = {}): ReplayFixture => ({
  name: 'lookups-call',
  briefing: { meetingTitle: null, focus: null, text: '## Account\n- Rollouts run on a shared cluster with weekly release trains and a staged pipeline' },
  tools,
  transcript: QUESTIONS.map((text, i) => ({ speaker: 'Them', text, startMs: i * 60_000, arrivalMs: i * 60_000 + 2_000 })),
  turns: QUESTIONS.map((text, i) => ({ replies: [
    { toolCalls: [{ name: 'src__search_calls', arguments: { query: `question ${i}` }, result: `answer ${i}: the release page has it` }] },
    { bullets: [{ text: `card ${i}`, source: 'calls', heard: text.replace('?', ''), act: true }] },
  ] })),
  endMs: 180_000,
  settings: { staleMs: 4_000 },
  ...extra,
})
const slow = lookupModel({ profile: { search_calls: { p50Ms: 3_000, p95Ms: 3_000 } } })

describe('the latency model (#198)', () => {
  it('reads entries and JSON profiles, and says what it cannot read', () => {
    expect(parseLatencySpec('search_calls=300:1900,0.4;*=200:600')).toEqual({ search_calls: { p50Ms: 300, p95Ms: 1_900, timeoutRate: 0.4 }, '*': { p50Ms: 200, p95Ms: 600 } })
    expect(parseLatencySpec('search_docs=280:1300,0,0')).toEqual({ search_docs: { p50Ms: 280, p95Ms: 1_300, timeoutRate: 0, hit: 0 } })
    expect(parseLatencySpec('{"search_calls":{"p50Ms":800,"p95Ms":2500,"timeoutRate":0.2,"hit":0.5}}')).toEqual({ search_calls: { p50Ms: 800, p95Ms: 2_500, timeoutRate: 0.2, hit: 0.5 } })
    expect(parseLatencySpec('search_calls=fast')).toHaveProperty('error')
    expect(parseLatencySpec('{"x":{"p50Ms":1}}')).toHaveProperty('error')
    expect(parseLatencySpec('{nope')).toHaveProperty('error')
    expect(latencyFor({ search_calls: { p50Ms: 1, p95Ms: 2 }, '*': { p50Ms: 3, p95Ms: 4 } }, 'src__search_calls')?.p50Ms).toBe(1)
    expect(latencyFor({ '*': { p50Ms: 3, p95Ms: 4 } }, 'src__get_notes')?.p50Ms).toBe(3)
  })

  it('draws the same time for the same request, near the median, slow ones past the quick budget', () => {
    expect(hashString('a')).toBe(hashString('a'))
    const r1 = seeded(7), r2 = seeded(7)
    expect([r1(), r1()]).toEqual([r2(), r2()])
    const draws = Array.from({ length: 2_000 }, (_, i) => drawLatency({ p50Ms: 300, p95Ms: 1_900 }, seeded(i)))
    const sorted = [...draws].sort((a, b) => a - b)
    expect(sorted[1_000]).toBeGreaterThan(250); expect(sorted[1_000]).toBeLessThan(350)
    expect(sorted[1_900]).toBeGreaterThan(1_500); expect(sorted[1_900]).toBeLessThan(2_400)
    const slowOnes = Array.from({ length: 200 }, (_, i) => drawLatency({ p50Ms: 300, p95Ms: 2_000, timeoutRate: 1 }, seeded(i)))
    expect(Math.min(...slowOnes)).toBeGreaterThan(QUICK_TIMEOUT_MS)
    expect(Math.max(...slowOnes)).toBeLessThanOrEqual(Math.max(2_000, QUICK_TIMEOUT_MS + 500))
  })

  it('a recorded time wins, then the profile, then the call\'s own lookups, else at once', () => {
    expect(lookupModel({}).ms('src__search_calls', '{}')).toBe(0)
    expect(lookupModel({}).source).toBe('none')
    expect(slow.ms('src__search_calls', '{"query":"a"}', 120)).toBe(120)
    expect(slow.ms('src__search_calls', '{"query":"a"}')).toBe(3_000)
    const sampled = lookupModel({ fixture: { lookups: [{ atMs: 0, name: 'src__search_calls', event: 'ok', ms: 640 }, { atMs: 0, name: 'src__search_calls', event: 'timeout' }] } })
    expect([sampled.source, sampled.ms('src__search_calls', '{"query":"z"}')]).toEqual(['recorded', 640])
    // hits: seeded by the request, so every run sees the same; the store by the query
    const m = lookupModel({ hitRate: 0.5, storeHit: 0.5, seed: 3 })
    expect(m.hit('t', '{"query":"a"}')).toBe(lookupModel({ hitRate: 0.5, seed: 3 }).hit('t', '{"query":"a"}'))
    expect(lookupModel({ hitRate: 1 }).hit('t', '{}')).toBe(true)
    expect(lookupModel({ storeHit: 0 }).storeHit('anything')).toBe(false)
    expect(stubResult('{"query":"rollback steps"}', true)).toMatch(/^rollback steps: (\w+ ){11}\w+$/)
    expect(stubResult('{"query":"rollback steps"}', false)).toBe('(empty result)')
  })
})

describe('lookups on the replay clock (#198)', () => {
  it('the stub asks each recorded turn\'s lookup at its line; a slow search times out, its card fills in late, and the bench benches it after two', async () => {
    expect(stubPlans(call()).plans.map(p => p.anchor)).toEqual(QUESTIONS.map(q => q.replace('?', '')))
    // the bench as before #198's keep: every slow tool sits out (the app now keeps a server's last record search, below)
    const r = await replayCall(call(), { stub: { lookups: true }, lookups: slow, settings: { benchKeepLastSearch: false } })
    // three turns, each with its question: the search takes 3 s, past the live timeout, so each turn goes on at once
    expect(r.turns.total).toBe(3)
    // the first two time out; two timeouts bench the search for 5 min, so the third turn is not offered it
    expect(r.costs).toMatchObject({ attempted: 2, timedOut: 2, benchFired: 1, benched: 1, cut: 0, latency: 'profile' })
    // the slow cards get their detail from the late answer: from a lookup; the third has none
    expect(r.costs).toMatchObject({ sourced: 2, unsourced: 1 })
    expect(r.timing!.mcp).toEqual([expect.objectContaining({ tool: 'search_calls', calls: 2, timeouts: 2, p50Ms: 3_000 })])
    // the third turn made no lookup: its card comes a whole timeout sooner
    const at = r.shown.map((s, i) => s.atMs - r.timeline[i].atMs)
    expect(at[2]).toBeLessThan(at[0])
  })

  it('bench off keeps asking; keeping a server\'s last search tool does too; lookups at once never time out', async () => {
    const off = await replayCall(call(), { stub: { lookups: true }, lookups: slow, settings: { benchTimeouts: 0 } })
    expect(off.costs).toMatchObject({ attempted: 3, timedOut: 3, benchFired: 0, benched: 0, sourced: 3, unsourced: 0 })
    // the app's default: the only record search stays offered
    const keep = await replayCall(call(), { stub: { lookups: true }, lookups: slow })
    expect(keep.costs).toMatchObject({ attempted: 3, timedOut: 3, benchFired: 1, benched: 0 })
    const quick = await replayCall(call(), { stub: { lookups: true } })
    expect(quick.costs).toMatchObject({ attempted: 3, timedOut: 0, sourced: 3, latency: 'none' })
    // a longer live timeout lets the 3 s search answer in time on the usual turns
    const patient = await replayCall(call(), { stub: { lookups: true }, lookups: slow, settings: { liveTimeoutMs: 4_000, quickTimeoutMs: 4_000 } })
    expect(patient.costs).toMatchObject({ timedOut: 0, benchFired: 0, sourced: 3 })
  })

  it('a turn offered fewer tools than it recorded asking skips the rest (the tool cap)', async () => {
    const tools = ['src__get_notes', 'src__get_owner', 'src__search_calls']
    const r = await replayCall(call(tools, { turns: call().turns.map(t => ({ replies: [{ toolCalls: [{ name: 'src__get_owner', arguments: {} }] }, t.replies[1]] })) }),
      { stub: { lookups: true }, settings: { toolsMax: 1 } })
    expect(r.costs).toMatchObject({ attempted: 0, cut: 3, benched: 0 })
  })

  it('the proactive path: each question is a moment, its lookup a card when the result has something; model calls counted', async () => {
    const found = lookupModel({ hitRate: 1 })
    const r = await replayCall(call(), { stub: { lookups: true }, lookups: found, proactive: {} })
    const p = r.timing!.proactive!
    expect(p.moments).toBeGreaterThanOrEqual(3)
    expect(p.shown).toBeGreaterThanOrEqual(1)
    expect(p.shown + p.quiet + p.cacheHits + (p.capped ?? 0)).toBeGreaterThanOrEqual(p.moments - 1)
    expect(r.timing!.cards!.byPath?.proactive?.count).toBe(p.shown)
    // a card from a lookup each, besides the turns' own
    expect(r.costs!.sourced).toBe(3 + p.shown)
    // the bullets rounds (two per turn), the card rewrites
    expect(r.costs!.modelCalls).toBe(6 + (p.rewritten ?? 0) + (p.verbatim ?? 0))
    expect(r.costs!.callsPerMin).toBeCloseTo(r.costs!.modelCalls / 3)
    // nothing found: every lookup stays quiet
    const none = await replayCall(call(), { stub: { lookups: true }, lookups: lookupModel({ hitRate: 0 }), proactive: { store: false } })
    expect(none.timing!.proactive!.shown).toBe(0)
    // the store answers: found locally, no server request for it
    const local = await replayCall(call(), { stub: { lookups: true }, lookups: lookupModel({ hitRate: 1, storeHit: 1 }), proactive: {} })
    expect(local.timing!.lookups!.tiers!.local).toBeGreaterThanOrEqual(1)
    expect(local.timing!.lookups!.tiers!.server).toBe(0)
  })

  it('off by default: a replay without the options measures the bullets turns as before', async () => {
    const r = await replayCall(call(), { stub: {} })
    expect(r.timing!.proactive).toBeUndefined()
    expect(r.costs).toMatchObject({ attempted: 0, sourced: 0 })
  })
})

const fullTiming: OleCallTiming = {
  cards: { count: 18, p50Ms: 8_000, p95Ms: 29_400, maxMs: 30_000, within: 1, fromArrival: { count: 18, p50Ms: 3_400, p95Ms: 9_000, maxMs: 9_000 },
    byPath: { fast: { count: 13, p50Ms: 9_400, p95Ms: 20_000, maxMs: 20_000 }, proactive: { count: 5, p50Ms: 6_800, p95Ms: 9_000, maxMs: 9_000 } } },
  heard: { count: 14, p50Ms: 15_700, p95Ms: 15_900, maxMs: 16_000 }, heardBy: { partial: { count: 70, p50Ms: 3_400, p95Ms: 6_400, maxMs: 7_000 }, final: { count: 14, p50Ms: 15_700, p95Ms: 15_900, maxMs: 16_000 } },
  turns: { count: 27, fast: 26, failed: 0, ms: { count: 27, p50Ms: 1_800, p95Ms: 2_900, maxMs: 3_000 }, tools: { count: 27, p50Ms: 8, p95Ms: 8, maxMs: 8 } },
  mcp: [{ server: 'src', tool: 'search_calls', calls: 10, p50Ms: 300, p95Ms: 2_000, timeouts: 2, errors: 0, cacheHits: 0, storeHits: 0 },
    { server: 'src', tool: 'search_accounts', calls: 6, p50Ms: 300, p95Ms: 1_500, timeouts: 2, errors: 0, cacheHits: 0, storeHits: 0 }],
  lookups: { made: 13, cacheHits: 0, empty: 4, dropped: 0, tiers: { local: 4, index: 0, docs: 0, server: 3, slow: 2 } },
  proactive: { moments: 18, lookups: 13, cacheHits: 5, shown: 5, quiet: 13, capped: 0, prefetched: 0, toCard: { count: 5, p50Ms: 6_800, p95Ms: 9_000, maxMs: 9_000 }, hinted: 11, rewritten: 4, verbatim: 1 },
}

describe('the live timing line read back, and the faithfulness check (#198)', () => {
  it('reads every number the line prints', () => {
    const n = parseTimingLine(`2026-12-09T15:35:15.467Z info ${timingLine(fullTiming)}`)
    expect(n).toEqual({ cards: 18, cardsP50: 8_000, cardsP95: 29_400, within: 1, arrivalP50: 3_400, fastCards: 13, fastP50: 9_400, proactiveCards: 5, proactiveP50: 6_800,
      partial: 70, final: 14, turns: 27, fastTurns: 26, turnMsP50: 1_800, tools: 8, mcpRequests: 16, mcpWorstP95: 2_000, mcpTimeouts: 4, localHits: 0,
      lookupsMade: 13, lookupsCached: 0, lookupsEmpty: 4, lookupsDropped: 0, foundLocal: 4, foundIndex: 0, foundDocs: 0, foundServer: 3, foundSlow: 2,
      moments: 18, proLookups: 13, reused: 5, shown: 5, quiet: 13, capped: 0, ahead: 0, toCardP50: 6_800, hinted: 11, rewritten: 4, verbatim: 1 })
  })

  it('finds a call\'s line by its end time, else by its early and final line counts', () => {
    const log = [`2026-12-09T15:10:08.153Z info ${timingLine({ ...fullTiming, heardBy: { partial: { count: 86, p50Ms: 1, p95Ms: 1, maxMs: 1 }, final: { count: 19, p50Ms: 1, p95Ms: 1, maxMs: 1 } } })}`,
      '2026-12-09T15:20:00.000Z info something else', `2026-12-09T15:35:15.467Z info ${timingLine(fullTiming)}`].join('\n')
    const lines = timingLines(log)
    expect(lines.map(l => l.at)).toEqual([Date.parse('2026-12-09T15:10:08.153Z'), Date.parse('2026-12-09T15:35:15.467Z')])
    const byEnd = liveLineFor({ endedAt: Date.parse('2026-12-09T15:35:14Z'), transcript: [] }, lines)
    expect(byEnd?.numbers.cards).toBe(18)
    const line = (n: number) => ({ speaker: 'Them', text: 'x', startMs: n, arrivalMs: n })
    const byCounts = liveLineFor({ early: Array.from({ length: 86 }, (_, i) => line(i)), transcript: [...Array.from({ length: 19 }, (_, i) => line(i)), { speaker: 'Them', text: 'x', startMs: 0 }] }, lines)
    expect(byCounts?.at).toBe(Date.parse('2026-12-09T15:10:08.153Z'))
    expect(liveLineFor({ transcript: [] }, lines)).toBeNull()
  })

  it('prints the live line and the replay side by side with the gap', () => {
    const t = faithfulnessTable('c', parseTimingLine(timingLine(fullTiming)), { cards: 20, cardsP50: 7_500 })
    expect(t).toContain('cards                   18     20      +2')
    expect(t).toMatch(/cards p50 +8\.0s +7\.5s +-0\.5s/)
    expect(t).toMatch(/shown +5 +- +-/)
  })
})

describe('the grid (#198)', () => {
  it('reads the spec, every combination of its values', () => {
    const axes = parseGridSpec('default')
    if ('error' in axes) throw new Error(axes.error)
    expect(axes.map(a => [a.key, a.values.map(v => v.label)])).toEqual([['stale', ['0', '2000', '3000', '4000']], ['fastcap', ['10', '15']], ['bench', ['off', '2m', '5m', 'keep']],
      ['tools', ['8', '16', 'all']], ['timeout', ['2500', '4000']]])
    const points = gridPoints(axes)
    expect(points).toHaveLength(4 * 2 * 4 * 3 * 2)
    expect(points.find(p => p.label.includes('bench=2m'))?.settings).toMatchObject({ benchMs: 120_000, benchKeepLastSearch: false })
    expect(points[0]).toEqual({ label: 'stale=0 fastcap=10 bench=off tools=8 timeout=2500', settings: { staleMs: 0, fastEarlyPerMinute: 10, benchTimeouts: 0, toolsMax: 8, liveTimeoutMs: 2_500 }, profile: undefined })
    expect(points.find(p => p.label.includes('bench=keep'))?.settings).toMatchObject({ benchMs: 300_000, benchKeepLastSearch: true })
    const withProfile = parseGridSpec('stale=4000;profile=slow,fast;quick=1s')
    if ('error' in withProfile) throw new Error(withProfile.error)
    expect(gridPoints(withProfile).map(p => [p.label, p.profile, p.settings])).toEqual([['stale=4000 profile=slow quick=1s', 'slow', { staleMs: 4_000, quickTimeoutMs: 1_000 }], ['stale=4000 profile=fast quick=1s', 'fast', { staleMs: 4_000, quickTimeoutMs: 1_000 }]])
    expect(parseGridSpec('colour=red')).toHaveProperty('error')
    expect(parseGridSpec('tools=many')).toHaveProperty('error')
  })

  it('ranks faster runs first, and a run that gives up cards from a lookup or costs more requests below', () => {
    const base: GridScore = { cards: 10, p50Ms: 6_000, p95Ms: 20_000, within: 2, sourced: 6, unsourced: 4, proactiveShown: 3, lookupsAttempted: 10, lookupsBenched: 0, lookupsTimedOut: 1, callsPerMin: 10, benchFired: 0 }
    expect(gridRank(base, 6)).toBeCloseTo(6 + 5 + 1)
    const { ranked, text } = gridTable('t', [
      { label: 'slow', score: { ...base, p50Ms: 7_000 } },
      { label: 'fast but no sources', score: { ...base, p50Ms: 5_000, sourced: 0 } },
      { label: 'base', score: base },
    ])
    expect(ranked.map(r => r.label)).toEqual(['base', 'slow', 'fast but no sources'])
    expect(text.split('\n')[1]).toMatch(/^ {2}rank {2}score {2}setting/)
  })

  it('the command line', () => {
    const a = parseReplayArgs(['--stub', '--lookup-latency', 'search_calls=300:1900,0.4', '--profile', 'slow=@p.json', '--seed', '4', '--lookup-hit=0.5', '--store-hit', '0.9,0.3',
      '--grid', 'default', '--grid-top', '5', '--bench', 'keep', '--tools-max', '8', '--live-timeout', '4000', '--fast-cap', '15', '--compare', 'a.json'])
    expect(a).toMatchObject({ latency: ['search_calls=300:1900,0.4'], profiles: { slow: '@p.json' }, seed: 4, hit: 0.5, storeHit: [0.9, 0.3], grid: 'default', gridTop: 5,
      settings: { benchKeepLastSearch: true, toolsMax: 8, liveTimeoutMs: 4_000, fastEarlyPerMinute: 15 }, compare: '~/Library/Application Support/Ole/logs/main.log', proactive: true })
    expect(parseReplayArgs(['--bench', 'off', '--bullets-only', 'a.json'])).toMatchObject({ settings: { benchTimeouts: 0 }, proactive: false })
    expect(parseReplayArgs(['--bench', '2m', 'a.json'])).toMatchObject({ settings: { benchMs: 120_000, benchKeepLastSearch: false } })
    expect(parseReplayArgs(['--store-hit', '2', 'a.json'])).toHaveProperty('error')
    expect(parseReplayArgs(['--live', '--grid', 'default', 'a.json'])).toHaveProperty('error')
    expect(parseReplayArgs(['--live', '--compare', 'a.json'])).toEqual({ error: '--compare runs the stub or the recorded replies, never --live' })
    expect(parseReplayArgs(['--compare-log', 'x.log', '--live', 'a.json'])).toHaveProperty('error')
  })
})
