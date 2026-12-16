// Ole: replay a saved call through the live bullets engine and measure what it shows (#66).
// Dev only: scripts/ole-replay.mjs and the tests import this; nothing in the app does (a test pins that).
import { callKey, createBulletsEngine, EXCERPT_MATCH, generalTools, hasMatchedRecord, overlap, parseBullets, parseMoments, type CallToolFn, type ChatFn, type ChatMessage, type ToolCall, type TranscriptLine } from './bullets'
import { isLiveTool } from './tools'
import type { LocalStore, OleBullet, OleCallTiming, OleTool, PreparedContext } from './types'
import { classifyFailure, type FailureKind, type ReplayFixture, type ReplaySettings } from './replayFormat'
import { createLatencyRecorder, timingLine, type CardPath } from './latency'
import { createLiveLookup, LATE_TIMEOUT_MS, LIVE_TIMEOUT_MAX_MS, LIVE_TIMEOUT_MIN_MS, LIVE_TIMEOUT_MS, SLOW_RESULT } from './liveLookup'
import { createToolBench, searchGroup } from './toolBench'
import { createFinder, type Found, type LookupKind } from './finder'
import { createProactive, urgentKey } from './proactive'
import { mayGetNames } from './enrich'
import { usable } from './prefetch'
import { lookupModel, stubResult, type LookupModel } from './replayLookups'

// the fixture format lives in replayFormat.ts, so the app's export (#70) can build fixtures without importing the harness
export { classifyFailure, type FailureKind, type ReplayEarlyLine, type ReplayFixture, type ReplayLine, type ReplayReply, type ReplaySettings, type ReplayToolCall, type ReplayTurn } from './replayFormat'

export type TurnReport = { atMs: number; back: number; shown: number; withoutSource: number; repeated: number; lookups: number; failed?: FailureKind
  /** brought forward by a question or a new term from the other side (#79) */
  fast?: boolean }
export type ShownBullet = { atMs: number; text: string; source: string; words: number; heard: boolean; quote: boolean; url: boolean }
export type ReplayReport = {
  call: string
  /** who answered: the recorded replies, a real model (--live) or the stub (--stub, a fixed latency) */
  model: 'recorded' | 'live' | 'stub'
  /** the engine settings the replay ran with, after clamping */
  settings: ReturnType<typeof replaySettings>
  durationMs: number
  lines: number
  /** fast: turns a question or a new term brought forward (#79) */
  turns: { total: number; failed: number; unrecorded: number; fast: number }
  bullets: { back: number; shown: number; withoutSource: number; repeated: number }
  /** of the bullets shown: excerpts the model gave and how many of them Ole could verify */
  excerpts: { heard: { given: number; verified: number }; quote: { given: number; verified: number }; url: { given: number; kept: number } }
  headlines: { minWords: number; medianWords: number; maxWords: number; maxChars: number; overTenWords: number; cut: number }
  /** the longest part of the call with no new bullet: from the start, between bullets, or to the end */
  quiet: { longestMs: number; fromMs: number; toMs: number; firstBulletMs: number | null }
  /** asked: lookups the model asked for; made: reached the server; refused: blocked by the engine (repeat, rate, unknown) */
  lookups: { asked: number; made: number; refused: number; unrecorded: number }
  timeline: TurnReport[]
  shown: ShownBullet[]
  /** the live timing line's numbers (#198, latency.ts), measured as session.ts measures them; undefined when nothing was */
  timing?: OleCallTiming
  /**
   * lookups on the replay's clock (#198): requests through the live lookup layer (bullets and proactive), lookups the
   * bench or the tool cap kept from a turn (the stub's recorded lookups) or from a proactive search, live timeouts,
   * how often the bench fired; cards from a lookup (a turn that had a lookup's answer, a slow card its late answer
   * filled in, a proactive card) and Right now cards without one; model requests a minute (bullets rounds, rewrites,
   * details): the cost
   */
  costs?: { attempted: number; benched: number; cut: number; timedOut: number; benchFired: number; sourced: number; unsourced: number; modelCalls: number; callsPerMin: number
    /** where the lookups' times came from */
    latency: LookupModel['source']; unanchored: number }
}

/** the engine's per-turn log line (#59), parsed; null for anything else */
export function parseTurnLog(line: string): Omit<TurnReport, 'atMs'> | null {
  const ok = line.match(/^ole bullets: (\d+) back, (\d+) shown, (\d+) without a source, (\d+) repeated, (\d+) lookups(, fast)?$/)
  if (ok) {
    const [back, shown, withoutSource, repeated, lookups] = ok.slice(1, 6).map(Number)
    return { back, shown, withoutSource, repeated, lookups, ...(ok[6] ? { fast: true } : {}) }
  }
  const failed = line.match(/^ole bullets: turn failed: (.*)$/)
  return failed ? { back: 0, shown: 0, withoutSource: 0, repeated: 0, lookups: 0, failed: classifyFailure(failed[1]) } : null
}

/**
 * The --live ChatFn: only the request fields the engine sends go through, and the validated key, model and base URL
 * are pinned last, so nothing in a request can redirect it or swap the key.
 */
export function liveChat(send: (o: { messages: ChatMessage[]; tools?: unknown[]; response_format?: unknown; onDelta?: (text: string) => void; key: string; model: string; baseUrl: string }) => Promise<{ content: string | null; tool_calls?: ToolCall[] }>, pinned: { key: string; model: string; baseUrl: string }): ChatFn {
  // onDelta streams the answer as the app does (#84); it only receives text, so it can redirect nothing
  return (req) => send({ messages: req.messages, tools: req.tools, response_format: req.response_format, ...(req.onDelta ? { onDelta: req.onDelta } : {}), key: pinned.key, model: pinned.model, baseUrl: pinned.baseUrl })
}

/** every exact occurrence of each secret (an API key, say) taken out of text that is about to be printed */
export function scrub(text: string, secrets: Array<string | null | undefined>): string {
  return secrets.filter((x): x is string => !!x && x.length >= 4).reduce((t, x) => t.split(x).join('[key]'), text)
}

/** the tools the app would offer this call (#57): lookup-style only, and no single-record lookups on a call with no matching record */
export function liveToolsFor(tools: OleTool[], context: PreparedContext | null): OleTool[] {
  const live = tools.filter(isLiveTool)
  return hasMatchedRecord(context) ? live : generalTools(live)
}

/** engine settings a fixture may set, clamped to sane ranges; anything else in the fixture is ignored */
export function replaySettings(s: unknown): ReplaySettings {
  const o = s && typeof s === 'object' && !Array.isArray(s) ? s as Record<string, unknown> : {}
  const pick = (k: string, min: number, max: number) => typeof o[k] === 'number' && Number.isFinite(o[k]) ? { [k]: Math.min(max, Math.max(min, o[k] as number)) } : {}
  return { ...pick('minIntervalMs', 1_000, 600_000), ...pick('fastMinMs', 0, 600_000), ...pick('fastEarlyMinMs', 0, 600_000), ...pick('staleMs', 0, 600_000),
    ...pick('windowMs', 10_000, 1_800_000), ...pick('maxLookupsPerMinute', 0, 20),
    ...pick('fastPerMinute', 1, 120), ...pick('fastEarlyPerMinute', 1, 120), ...pick('toolsMax', 1, 1_000),
    ...pick('liveTimeoutMs', LIVE_TIMEOUT_MIN_MS, LIVE_TIMEOUT_MAX_MS), ...pick('quickTimeoutMs', 100, LIVE_TIMEOUT_MAX_MS),
    ...pick('benchTimeouts', 0, 100), ...pick('benchMs', 0, 3_600_000), ...(typeof o.benchKeepLastSearch === 'boolean' ? { benchKeepLastSearch: o.benchKeepLastSearch } : {}),
    ...pick('proactivePerMinute', 1, 24), ...pick('finderPerMinute', 1, 120) }
}

/** the stub model's default latency (#198 timing replays): about a fast turn's on a real call */
export const STUB_LATENCY_MS = 1_500
const NEW_PART = 'Transcript, new since the last update (give bullets for this part):\n'
const LAST_FEW = 'Transcript (last few minutes):\n'

/**
 * The stub model (#198): no network, a fixed latency on the replay's clock, and one actionable card per turn whose
 * heard is the newest line from the other side in the part the turn sent; no card when the other side said nothing.
 * Only timing is measured with it: its card names no fact.
 */
export function stubChat(o: { latencyMs: number; timers: { set(fn: () => void, ms: number): unknown }
  /**
   * the call's recorded lookups (#198): a turn whose new part has a plan's line asks that recorded turn's lookups, round
   * by round, the tools the turn offers only (skipped: one it did not offer), then answers
   */
  plans?: StubPlan[]
  /** the recorded replies' moments (#198 part 4): a turn whose new part has a moment's line names it, at most 2 a reply */
  moments?: Array<{ kind: string; subject: string; heard: string }>
  /**
   * the recorded replies' Right now cards, by the words each heard (#198): when given, a turn gives a card only for a
   * recorded card whose line is in its new part (each once), so the stub makes about as many cards as the call did
   */
  cards?: string[]
  now?: () => number
  skipped?: (name: string) => void
  /** each card the stub gives, and whether a lookup answered the turn it came from */
  answered?: (text: string, fromLookup: boolean) => void
  /** --stub-own: a recorded card about the user's own line is given too (the real model gives some; by default the stub gives only the other side's) */
  own?: boolean }): ChatFn {
  let n = 0
  const usedPlans = new Set<StubPlan>(), usedMoments = new Set<number>(), usedCards = new Set<number>()
  let current: { plan: StubPlan | null; moments: Array<{ kind: string; subject: string; heard: string }> } = { plan: null, moments: [] }
  return (req) => {
    const user = req.messages.filter(m => m.role === 'user').at(-1)?.content ?? ''
    const at = Math.max(user.lastIndexOf(NEW_PART), user.lastIndexOf(LAST_FEW))
    const part = at < 0 ? [] : user.slice(at).split('\n').slice(1)
    const parsed = part.map(l => l.match(/^\[[^\]]*\] ([^:]+): (.*)$/)).filter((m): m is RegExpMatchArray => !!m)
    const step = req.messages.filter(m => m.role === 'assistant').length
    if (step === 0) {
      const said = parsed.map(m => m[2])
      const has = (heard: string) => said.some(t => overlap(heard, t) >= EXCERPT_MATCH)
      const plan = (o.plans ?? []).find(p => !usedPlans.has(p) && (p.anchor !== null ? has(p.anchor) : p.atMs !== undefined && o.now !== undefined && p.atMs <= o.now())) ?? null
      if (plan) usedPlans.add(plan)
      const moments: typeof current.moments = []
      ;(o.moments ?? []).forEach((m, i) => { if (moments.length < 2 && !usedMoments.has(i) && has(m.heard)) { usedMoments.add(i); moments.push(m) } })
      current = { plan, moments }
    }
    const offered = new Set((req.tools as Array<{ function?: { name?: string } }> | undefined ?? []).map(t => t.function?.name).filter((x): x is string => !!x))
    const round = current.plan?.rounds[step]
    let reply: { content: string | null; tool_calls?: ToolCall[] }
    const calls = round ? round.filter(c => { if (offered.has(c.name)) return true; o.skipped?.(c.name); return false }) : []
    if (calls.length) {
      reply = { content: null, tool_calls: calls.map((c, i) => ({ id: `stub_${n}_${step}_${i}`, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) } })) }
    } else {
      const theirs = parsed.filter(m => o.own || m[1].trim().toLowerCase() !== 'me').map(m => m[2])
      // what the cards heard: the recorded cards whose line is here, else the newest line from the other side
      let heards: string[]
      if (o.cards) {
        heards = []
        o.cards.forEach((h, i) => { if (heards.length < 3 && !usedCards.has(i) && theirs.some(t => overlap(h, t) >= EXCERPT_MATCH)) { usedCards.add(i); heards.push(h) } })
      } else heards = theirs.length ? [theirs.at(-1)!.split(/\s+/).slice(0, 11).join(' ')] : []
      const fromLookup = req.messages.some(m => m.role === 'tool' && answeredWith(m.content ?? ''))
      const bullets = heards.map(heard => {
        const text = `Stub card ${++n}`
        o.answered?.(text, fromLookup)
        return { text, source: fromLookup ? 'a lookup' : 'product docs', heard, act: true, type: 'say' }
      })
      const moments = current.moments.length ? { moments: current.moments } : {}
      reply = { content: JSON.stringify({ bullets, ...moments }) }
    }
    const answer = () => { if (reply.content && !reply.tool_calls) req.onDelta?.(reply.content); return reply }
    if (o.latencyMs <= 0) return Promise.resolve().then(answer)
    return new Promise(resolve => o.timers.set(() => resolve(answer()), o.latencyMs))
  }
}

/** a lookup's answer that a card could cite: not the slow text, a refusal, a failure or nothing found */
const answeredWith = (r: string) => usable(r) && r !== SLOW_RESULT && !/^(?:not allowed:|lookup failed|no result|no results found)/i.test(r.trim()) && !r.startsWith(SLOW_RESULT)

/** a recorded turn's lookups for the stub (#198): the line it was about (its cards' or moments' heard), or when it ran; each round's calls */
export type StubPlan = { anchor: string | null; atMs?: number; rounds: Array<Array<{ name: string; arguments?: Record<string, unknown> }>> }

/** the stub's plans from a fixture's recorded turns: each turn that made lookups; anchored by what its reply heard, else when it ran */
export function stubPlans(fixture: ReplayFixture): { plans: StubPlan[]; unanchored: number } {
  let unanchored = 0
  const plans: StubPlan[] = []
  for (const t of fixture.turns) {
    const rounds = t.replies.filter(r => r.toolCalls?.length).map(r => r.toolCalls!.map(c => ({ name: c.name, ...(c.arguments ? { arguments: c.arguments } : {}) })))
    if (!rounds.length) continue
    const last = t.replies.at(-1)
    const content = last?.bullets ? JSON.stringify({ bullets: last.bullets }) : last?.content ?? null
    const anchor = parseBullets(content).find(b => b.heard)?.heard ?? parseMoments(content).find(m => m.heard)?.heard ?? null
    if (anchor === null && t.atMs === undefined) { unanchored++; continue }
    plans.push({ anchor, ...(t.atMs !== undefined ? { atMs: t.atMs } : {}), rounds })
  }
  return { plans, unanchored }
}

/** the words each recorded Right now card heard (#198), in order */
export function recordedCards(fixture: ReplayFixture): string[] {
  return fixture.turns.flatMap(t => { const r = t.replies.at(-1); return parseBullets(r?.bullets ? JSON.stringify({ bullets: r.bullets }) : r?.content ?? null).filter(b => b.act && b.heard).map(b => b.heard!) })
}

/** every moment the recorded replies named with the words heard (#198 part 4), in order */
export function recordedMoments(fixture: ReplayFixture): Array<{ kind: string; subject: string; heard: string }> {
  return fixture.turns.flatMap(t => t.replies.flatMap(r => parseMoments(r.content ?? null).flatMap(m => m.heard ? [{ kind: m.kind, subject: m.subject, heard: m.heard }] : [])))
}

/** the briefing as the call's local store (#198): one record per section, so the finder's local tier reads it as the live store's records */
export function briefingStore(text: string): LocalStore {
  const parts = text.split(/\n(?=#{1,6}\s)|\n\s*\n/).map(p => p.trim()).filter(p => p.length >= 20)
  return { builtAt: 0, prefetch: { calls: 0, kept: parts.length, ms: 0 }, entries: parts.map((result, i) => ({ name: 'briefing__section', server: 'briefing', tool: 'section', args: { n: i }, result, at: 0 })) }
}

/** a clock and timers that only move when the replay moves them */
export function virtualClock() {
  let t = 0, seq = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => t,
    timers: {
      set: (fn: () => void, ms: number): unknown => { const id = ++seq; timers.set(id, { at: t + Math.max(0, ms), fn }); return id },
      clear: (h: unknown) => { timers.delete(h as number) },
    },
    pending: () => timers.size,
    /** runs every timer due by `to`, in time order, letting each one's promises settle before the next */
    async advanceTo(to: number, settle: () => Promise<void>) {
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | undefined
        for (const e of timers) if (e[1].at <= to && (!next || e[1].at < next[1].at || (e[1].at === next[1].at && e[0] < next[0]))) next = e
        if (!next) break
        timers.delete(next[0])
        t = Math.max(t, next[1].at)
        next[1].fn()
        await settle()
      }
      t = Math.max(t, to)
    },
  }
}

/** the fixture's tools as the app offers them; closedWorld: names their server marked openWorldHint false (#86), or all of them */
const offered = (names: string[], closedWorld?: readonly string[] | 'all'): OleTool[] => names.map(name => {
  const [serverId, tool] = name.includes('__') ? [name.split('__')[0], name.split('__').slice(1).join('__')] : ['replay', name]
  const closed = closedWorld === 'all' || !!closedWorld?.includes(name)
  return { name, serverId, serverName: serverId, tool, description: `[${serverId}] ${tool}`, parameters: { type: 'object', properties: { query: { type: 'string' } } }, ...(closed ? { openWorld: false } : {}) }
})

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length
/** how much of the time to `until` the intervals cover (lookups of one round run together) */
const unionMs = (spans: Array<[number, number]>, until: number) => {
  let total = 0, end = -Infinity
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) {
    const lo = Math.max(a, end), hi = Math.min(b, until)
    if (hi > lo) total += hi - lo
    end = Math.max(end, b)
  }
  return total
}
const median = (xs: number[]) => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/**
 * Replays a fixture through createBulletsEngine on a virtual clock: each line arrives at its startMs, the throttle and
 * the model's latency run on the same clock, and the recording stops at endMs. With `chat`, a real model answers
 * instead of the recorded replies (the lookups still answer from the fixture).
 */
export type ReplayOptions = {
  chat?: ChatFn
  /** lookups: the stub asks the recorded lookups at the lines their turns were about (#198) */
  stub?: { latencyMs?: number; lookups?: boolean; own?: boolean }
  settings?: ReplaySettings
  /**
   * lookups on the replay's clock (#198): how long each takes (replayLookups.ts lookupModel; default: the times the
   * call recorded, else at once), through the live lookup layer with its timeouts and the tool bench, as session.ts
   */
  lookups?: LookupModel
  /**
   * the proactive path (#198 part 4) as session.ts wires it: moments from early and final lines and from the bullets
   * replies, the finder (the briefing as the local store, then the docs and the servers' searches), the rewrite on the
   * stub (rewriteMs, default 1.2 s) and the caps; the same string rules bring turns forward (urgentKey).
   * closedWorld: which tools their server marked closed-world when the fixture does not say (default all)
   */
  proactive?: { rewriteMs?: number; closedWorld?: 'all' | 'none'; store?: boolean }
  /** where each card's time went (scripts/ole-replay.mjs --breakdown): every turn and every Right now card, numbers only */
  trace?: (e: ReplayTrace) => void
  /** a card dropped before it showed (0.1.6), with its text: for a person judging the filters on their own calls, never printed by the report */
  onDrop?: (kind: 'title' | 'logistics' | 'email', text: string) => void
}

/** the line a card is about, as the trace sees it: when it was said and reached Ole, early or final, whose, how long */
export type ReplayTraceLine = { startMs: number; arrivalMs: number; early: boolean; own: boolean; words: number
  /**
   * a final that replaced early lines: when the first of them reached Ole, and when the words the card heard had all
   * reached Ole in them (null when the card heard nothing they hold); the rest of the line's time waited for its final
   */
  firstEarlyMs?: number; heardMs?: number | null }
/**
 * the replay's trace (--breakdown): a bullets turn from its start to its end; a Right now card with the line it is about
 * and, for a turn's card, when that turn started and how much of the time to the card went on lookups (the rest is the
 * model's), or for a proactive card, the lookup that found it (the rest is the rewrite). Never a line's or a card's text
 */
export type ReplayTrace =
  | { kind: 'turn'; startMs: number; endMs: number; fast: boolean; ok: boolean; lookupMs: number }
  | { kind: 'card'; path: CardPath; shownMs: number; about: ReplayTraceLine; startMs: number | null; lookupMs: number; modelMs: number }

export async function replayCall(fixture: ReplayFixture, opts: ReplayOptions = {}): Promise<ReplayReport> {
  const clock = virtualClock()
  // each line as the engine gets it (a fresh object, only its speaker, text and start), and when it reached Ole (#198):
  // its arrivalMs, else its startMs as before early lines were kept
  const plain = (l: TranscriptLine): TranscriptLine => ({ speaker: l.speaker, text: l.text, startMs: l.startMs })
  const arrival = (l: { startMs: number; arrivalMs?: number }) => typeof l.arrivalMs === 'number' && Number.isFinite(l.arrivalMs) ? l.arrivalMs : null
  const early = (fixture.early ?? []).map(l => ({ line: plain(l), at: arrival(l) }))
  const finals = fixture.transcript.map(l => ({ line: plain(l), at: arrival(l), replaces: Array.isArray(l.replaces) ? l.replaces : [] }))
  type Event = { at: number; early: boolean; i: number }
  // in arrival order; an early line before a final that came at the same moment, else in the fixture's order
  const events: Event[] = [
    ...early.flatMap((e, i) => e.at === null ? [] : [{ at: e.at, early: true, i }]),
    ...finals.map((f, i) => ({ at: f.at ?? f.line.startMs, early: false, i })),
  ].sort((a, b) => a.at - b.at || Number(b.early) - Number(a.early) || a.i - b.i)
  const lastFinal = events.filter(e => !e.early).at(-1)
  const endMs = fixture.endMs ?? (lastFinal?.at ?? 0) + 5_000
  const settings = replaySettings({ ...(fixture.settings ?? {}), ...(opts.settings ?? {}) })
  const pending = new Set<Promise<unknown>>()
  const settle = async () => {
    for (;;) {
      await new Promise<void>(r => setImmediate(r))
      if (!pending.size) return
      await Promise.allSettled([...pending])
    }
  }

  // lookups answer from what was recorded: this turn's first, then any turn's (a live model may ask in another turn)
  const results = new Map<string, string>()
  const turnResults: Array<Map<string, string>> = fixture.turns.map(t => {
    const m = new Map<string, string>()
    for (const r of t.replies) for (const c of r.toolCalls ?? []) if (c.result !== undefined) {
      const key = callKey(c.name, c.arguments ?? {})
      m.set(key, c.result)
      if (!results.has(key)) results.set(key, c.result)
    }
    return m
  })

  // recorded times of exact requests (#198): a slow one's own answer when it came, else when the turn had it
  const recordedMs = new Map<string, number>()
  for (const t of fixture.turns) for (const r of t.replies) for (const c of r.toolCalls ?? []) {
    const ms = c.slow ? c.lateMs : c.ms
    const key = callKey(c.name, c.arguments ?? {})
    if (typeof ms === 'number' && !recordedMs.has(key)) recordedMs.set(key, ms)
  }
  // a recorded slow answer is the slow text, not what the server said: a replay answers it as unrecorded
  const isSlowText = (r: string) => r.startsWith(SLOW_RESULT.slice(0, 30))

  type Turn = { atMs: number; last: string | null; log?: Omit<TurnReport, 'atMs'>; fresh: OleBullet[]; answered: boolean; looks: Array<[number, number]> }
  const turns: Turn[] = []
  let unrecordedTurns = 0, made = 0, unrecordedLookups = 0, callSeq = 0
  let modelCalls = 0, attempted = 0, benchedLookups = 0, cut = 0, benchFired = 0
  const stubCards = new Map<string, boolean>()

  const recorded: ChatFn = (req) => {
    const turn = turns.length - 1
    const step = req.messages.filter(m => m.role === 'assistant').length
    const reply = fixture.turns[turn]?.replies[step]
    if (!reply) {
      if (step === 0) unrecordedTurns++
      return Promise.resolve({ content: '{"bullets":[]}' })
    }
    const answer = () => {
      if (reply.error !== undefined) throw new Error(reply.error)
      const tool_calls: ToolCall[] | undefined = reply.toolCalls?.length
        ? reply.toolCalls.map(c => ({ id: `call_${++callSeq}`, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) } }))
        : undefined
      const content = reply.bullets ? JSON.stringify({ bullets: reply.bullets }) : reply.content ?? (tool_calls ? null : '{"bullets":[]}')
      // a recorded reply is a whole message: streamed, it arrives as one piece (#84), so a replay stays deterministic
      if (req.onDelta && content && !tool_calls) req.onDelta(content)
      return { content, ...(tool_calls ? { tool_calls } : {}) }
    }
    const latency = reply.latencyMs ?? fixture.latencyMs ?? 0
    if (latency <= 0) return Promise.resolve().then(answer)
    return new Promise((resolve, reject) => clock.timers.set(() => { try { resolve(answer()) } catch (e) { reject(e) } }, latency))
  }

  // the bench as session.ts wires it (toolBench.ts), on the replay's clock; the grid's settings may change it
  const bench = createToolBench({ now: clock.now, log: line => { if (/ left out /.test(line)) benchFired++ },
    timeouts: settings.benchTimeouts === 0 ? Number.POSITIVE_INFINITY : settings.benchTimeouts, benchMs: settings.benchMs,
    // as the app (#198): a server's last record search stays, unless a setting turns that off
    ...(settings.benchKeepLastSearch !== false ? { group: searchGroup } : {}) })
  const stubLatency = Math.max(0, opts.stub?.latencyMs ?? STUB_LATENCY_MS)
  const { plans, unanchored } = opts.stub?.lookups ? stubPlans(fixture) : { plans: [], unanchored: 0 }
  const stub = opts.chat ? null : opts.stub ? stubChat({ latencyMs: stubLatency, timers: clock.timers, ...(opts.stub.own ? { own: true } : {}),
    ...(opts.stub.lookups && fixture.turns.length ? { cards: recordedCards(fixture) } : {}),
    ...(opts.stub.lookups ? { plans, now: clock.now, skipped: (name: string) => { if (bench.benched(name)) benchedLookups++; else cut++ } } : {}),
    ...(opts.proactive ? { moments: recordedMoments(fixture) } : {}),
    answered: (text, fromLookup) => stubCards.set(text, fromLookup) }) : null
  const chat: ChatFn = async (req) => {
    const last = req.messages.at(-1)
    modelCalls++
    if (last?.role === 'user') turns.push({ atMs: clock.now(), last: null, fresh: [], answered: false, looks: [] })
    const p = opts.chat ? opts.chat(req) : stub ? stub(req) : recorded(req)
    if (opts.chat) { pending.add(p); void p.finally(() => pending.delete(p)).catch(() => {}) }
    const reply = await p
    const turn = turns.at(-1)
    if (turn && !reply.tool_calls?.length) turn.last = reply.content
    return reply
  }

  const context: PreparedContext = { meetingTitle: fixture.briefing.meetingTitle ?? null, focus: fixture.briefing.focus ?? null, text: fixture.briefing.text, preparedAt: 0 }
  const matched = hasMatchedRecord(context)
  if (opts.proactive && matched && opts.proactive.store !== false) context.local = briefingStore(fixture.briefing.text)
  const model = opts.lookups ?? lookupModel({ fixture })
  const all = offered(fixture.tools ?? [], fixture.closedWorld?.length ? fixture.closedWorld : opts.proactive?.closedWorld === 'none' ? [] : 'all')
  const liveTools = () => liveToolsFor(all, context)
  const callTools = () => bench.usable(liveTools())

  /**
   * the server (#198): what was recorded for this request (this turn's first), else the stub's answer when proactive
   * replays (found or not, seeded), else nothing; after the time the model gives it, on the replay's clock. Past the
   * late limit the request fails, as the tool runner's own timeout would
   */
  const server = (name: string, argsJson: string): Promise<string> => {
    let args: Record<string, unknown> = {}
    try { args = JSON.parse(argsJson) as Record<string, unknown> } catch { /* no arguments */ }
    const key = callKey(name, args)
    const kept = turnResults[turns.length - 1]?.get(key) ?? results.get(key)
    const answer = kept !== undefined && !isSlowText(kept) ? kept : opts.proactive ? stubResult(argsJson, model.hit(name, argsJson)) : (unrecordedLookups++, 'no result')
    const ms = model.ms(name, argsJson, recordedMs.get(key))
    if (ms <= 0) return Promise.resolve(answer)
    if (ms > LATE_TIMEOUT_MS) return new Promise(resolve => clock.timers.set(() => resolve('error: the server timed out'), LATE_TIMEOUT_MS))
    return new Promise(resolve => clock.timers.set(() => resolve(answer), ms))
  }
  const live = createLiveLookup({
    call: server, tools: () => all, store: () => matched ? context.local : null, account: () => matched ? 'replay' : null,
    now: clock.now, after: (ms, fn) => { clock.timers.set(fn, ms) }, timeoutMs: () => settings.liveTimeoutMs ?? LIVE_TIMEOUT_MS,
    ...(settings.quickTimeoutMs !== undefined ? { quickTimeoutMs: settings.quickTimeoutMs } : {}),
    recorder: () => latency, onEvent: (name, event) => bench.outcome(name, event),
  })
  const callLive: CallToolFn = (name, argsJson, o) => { attempted++; return live.call(name, argsJson, o) }

  const callTool: CallToolFn = async (name, argsJson, o) => {
    made++
    const turn = turns.at(-1)
    const asked = clock.now()
    const result = await callLive(name, argsJson, o)
    turn?.looks.push([asked, clock.now()])
    if (turn && answeredWith(result)) turn.answered = true
    return result
  }
  const seen = new Set<string>()
  // time to card as session.ts measures it (#198): the call starts at 0 on the replay's clock
  const latency = createLatencyRecorder()
  const arrivals = new Map<TranscriptLine, number>()
  const lineInfo = new Map<TranscriptLine, { early: boolean; words: number }>()
  /** the early lines each final replaced, with when each reached Ole */
  const earlyOf = new Map<TranscriptLine, Array<{ line: TranscriptLine; at: number }>>()
  const traceLine = (l: TranscriptLine, heard?: string): ReplayTraceLine => {
    const out: ReplayTraceLine = { startMs: l.startMs, arrivalMs: arrivals.get(l) ?? l.startMs, early: lineInfo.get(l)?.early ?? false,
      own: l.speaker.trim().toLowerCase() === 'me', words: lineInfo.get(l)?.words ?? words(l.text) }
    const parts = (earlyOf.get(l) ?? []).slice().sort((a, b) => a.at - b.at)
    if (!parts.length) return out
    out.firstEarlyMs = parts[0].at
    out.heardMs = null
    if (heard) for (let k = 1; k <= parts.length; k++) if (overlap(heard, parts.slice(0, k).map(p => p.line.text).join(' ')) >= EXCERPT_MATCH) { out.heardMs = parts[k - 1].at; break }
    return out
  }
  const saidAt = (l: TranscriptLine) => { const came = arrivals.get(l); return came === undefined ? l.startMs : Math.min(l.startMs, came) }
  const engine = createBulletsEngine({
    chat,
    callTool,
    context: () => context,
    onBullets: all => {
      const turn = turns.at(-1)
      // a proactive card joins the list too (#198 part 4): it is counted with the proactive cards, not the turn's
      for (const b of all) if (!seen.has(b.id)) { seen.add(b.id); if (!b.proactive) turn?.fresh.push(b) }
    },
    log: line => { const t = turns.at(-1); const parsed = parseTurnLog(line); if (t && parsed) t.log = parsed },
    onCard: (b, about, turn) => {
      if (!about) return
      const shown = clock.now(), came = arrivals.get(about)
      latency.card(shown - saidAt(about), came === undefined ? null : shown - came, !!b.act, turn.fast ? 'fast' : 'turn')
      if (opts.trace && b.act) {
        const t = turns.at(-1), start = t?.atMs ?? shown, look = unionMs(t?.looks ?? [], shown)
        opts.trace({ kind: 'card', path: turn.fast ? 'fast' : 'turn', shownMs: shown, about: traceLine(about, b.heard), startMs: start, lookupMs: look, modelMs: Math.max(0, shown - start - look) })
      }
    },
    onTurn: t => { latency.turn(t); const end = clock.now(); opts.trace?.({ kind: 'turn', startMs: end - t.ms, endMs: end, fast: t.fast, ok: t.ok, lookupMs: t.lookupMs }) },
    now: clock.now,
    timers: clock.timers,
    tools: callTools,
    late: (name, argsJson) => live.late(name, argsJson),
    // a slow card's detail (#198): the stub's, after its latency, from the late result's first words
    detailChat: opts.chat ?? (req => {
      modelCalls++
      const late = (req.messages.at(-1)?.content ?? '').split("The lookup's result:\n")[1] ?? ''
      const content = JSON.stringify({ detail: late.split(/\s+/).slice(0, 12).join(' ') })
      return new Promise(resolve => clock.timers.set(() => resolve({ content }), stubLatency))
    }),
    ...(opts.proactive ? {
      urgentKey: (line: TranscriptLine) => urgentKey(line, { names: callNames() }),
      onMoments: (moments: Parameters<NonNullable<Parameters<typeof createBulletsEngine>[0]['onMoments']>>[0]) => proactive?.hint(moments),
    } : {}),
    onDrop: (kind, text) => { latency.dropped(kind); opts.onDrop?.(kind, text) },
    ...settings,
  })

  /** names Ole knows for this call, as session.ts: the briefing's title and focus and the people heard */
  const speakers = new Set<string>()
  const callNames = () => [...speakers, ...(context.focus ? [context.focus] : []), ...(context.meetingTitle ? [context.meetingTitle] : [])]
  // the one lookup entry point (finder.ts) and the proactive lookups (proactive.ts), as session.ts wires them
  const finder = createFinder({
    live: { ...live, call: callLive },
    tools: () => {
      const usable = callTools()
      // a search the finder would ask that sits out on the bench
      if (liveTools().some(t => /^(?:search|find|lookup|query)[_-]/i.test(t.tool) && mayGetNames(t) && !usable.includes(t))) benchedLookups++
      return usable
    },
    store: () => matched ? context.local : null, names: callNames, now: clock.now, recorder: () => latency,
    after: (ms, fn) => { clock.timers.set(fn, ms) }, ...(settings.finderPerMinute ? { maxPerMinute: settings.finderPerMinute } : {}),
  })
  /**
   * the live store's records are not in a fixture (#198): a query the model's storeHit picks is answered from it at
   * once with the briefing (records hold more than the query, so later moments can reuse them), and the stub's line
   * about the query when the model's hit says the record has one; cached and counted as the finder counts a local hit;
   * anything else goes to the finder
   */
  const storeFound = new Map<string, Found>()
  /** the proactive lookups' times, for the trace: the one a card came from is the last to end before it, after its line came */
  const finds: Array<{ startMs: number; endMs: number }> = []
  const find = async (q: { kind: LookupKind; query: string; quick?: boolean }): Promise<Found> => {
    const key = `${q.kind}\0${q.query.replace(/\s+/g, ' ').trim()}`
    const kept = storeFound.get(key)
    if (kept) { latency.lookup('cached'); finds.push({ startMs: clock.now(), endMs: clock.now() }); return { ...kept, cached: true } }
    if (!matched || !model.storeHit(q.query)) {
      const f = { startMs: clock.now(), endMs: Number.POSITIVE_INFINITY }
      finds.push(f)
      try { return await finder.find(q) } finally { f.endMs = clock.now() }
    }
    finds.push({ startMs: clock.now(), endMs: clock.now() })
    latency.lookup('made')
    latency.tier('local')
    const found: Found = { kind: q.kind, query: q.query, hits: [{ from: 'local', name: 'store__record', argsJson: '{}', server: 'on file', tool: 'record',
      result: `${model.hit('store__record', q.query) ? `${stubResult(JSON.stringify({ query: q.query }), true)}\n` : ''}${fixture.briefing.text.slice(0, 3_000)}` }] }
    storeFound.set(key, found)
    return found
  }
  const proCards: OleBullet[] = []
  const rewriteMs = opts.proactive?.rewriteMs ?? 1_200
  const proactive = opts.proactive ? createProactive({
    find,
    late: (name, argsJson) => live.late(name, argsJson),
    context: () => context,
    shown: () => engine.bullets(),
    onCard: (card, about) => {
      if (!engine.add(card)) return false
      proCards.push(card)
      const shown = clock.now(), came = arrivals.get(about)
      latency.card(shown - saidAt(about), came === undefined ? null : shown - came, true, 'proactive')
      if (opts.trace) {
        const from = came ?? saidAt(about)
        const f = finds.filter(x => x.endMs <= shown && x.startMs >= from).at(-1) ?? null
        opts.trace({ kind: 'card', path: 'proactive', shownMs: shown, about: traceLine(about), startMs: f?.startMs ?? null, lookupMs: f ? f.endMs - f.startMs : 0, modelMs: f ? shown - f.endMs : 0 })
      }
      return true
    },
    names: callNames,
    material: () => engine.lookedUp(),
    saidAt,
    // the card's rewrite on the stub (#198): the result line's first words after rewriteMs, else the live model
    chat: opts.chat ?? (req => {
      modelCalls++
      const first = (req.messages.at(-1)?.content ?? '').split('Result lines:\n- ')[1]?.split('\n')[0] ?? ''
      const content = JSON.stringify({ card: first.split(/\s+/).slice(0, 18).join(' ') })
      return new Promise((resolve, reject) => {
        const h = clock.timers.set(() => resolve({ content }), rewriteMs)
        req.signal?.addEventListener('abort', () => { clock.timers.clear(h); reject(new Error('aborted')) }, { once: true })
      })
    }),
    timers: clock.timers,
    recorder: () => latency,
    now: clock.now,
    ...(settings.proactivePerMinute ? { maxPerMinute: settings.proactivePerMinute } : {}),
    log: () => {},
    onDrop: (kind, text) => { latency.dropped(kind); opts.onDrop?.(kind, text) },
  }) : null

  // as session.ts segment() and reading() do (#198): an early line is pushed as early, and a final stands in for the
  // early lines it replaced when it came
  const pushed = new Set<number>()
  for (const ev of events) {
    if (ev.at > endMs) break
    await clock.advanceTo(ev.at, settle)
    const { line, at } = ev.early ? early[ev.i] : finals[ev.i]
    arrivals.set(line, ev.at)
    lineInfo.set(line, { early: ev.early, words: words(line.text) })
    if (at !== null) latency.heard(ev.at - line.startMs, ev.early ? 'partial' : 'final')
    const own = line.speaker.trim().toLowerCase() === 'me'
    if (!own && !/^(?:them|you)$/i.test(line.speaker.trim())) speakers.add(line.speaker)
    if (ev.early) { pushed.add(ev.i); engine.push(line, { early: true }); proactive?.push(line, false, { early: true }) }
    else {
      const replaced = finals[ev.i].replaces.filter(j => pushed.has(j)).map(j => early[j].line)
      if (opts.trace) earlyOf.set(line, finals[ev.i].replaces.filter(j => pushed.has(j)).map(j => ({ line: early[j].line, at: early[j].at ?? early[j].line.startMs })))
      for (const j of finals[ev.i].replaces) pushed.delete(j)
      if (replaced.length) engine.replace(replaced, line)
      else engine.push(line)
      proactive?.push(line, own, replaced.length ? { replaces: replaced } : {})
    }
    await settle()
  }
  await clock.advanceTo(endMs, settle)
  engine.stop()
  proactive?.stop()
  await settle()

  // a turn the recording stopped in the middle of never reached the panel, so it is not counted
  const done = turns.filter(t => t.log)
  const timeline: TurnReport[] = done.map(t => ({ atMs: t.atMs, ...t.log! }))
  const shown: ShownBullet[] = []
  const excerpts = { heard: { given: 0, verified: 0 }, quote: { given: 0, verified: 0 }, url: { given: 0, kept: 0 } }
  for (const t of done) {
    const raw = parseBullets(t.last)
    for (const b of t.fresh) {
      // what the model gave for this bullet, before the engine checked its excerpts
      const given = raw.find(r => r.text === b.text)
      if (given?.heard) excerpts.heard.given++
      if (given?.quote) excerpts.quote.given++
      if (given?.url) excerpts.url.given++
      if (b.heard) excerpts.heard.verified++
      if (b.quote) excerpts.quote.verified++
      if (b.url) excerpts.url.kept++
      shown.push({ atMs: b.at, text: b.text, source: b.source, words: words(b.text), heard: !!b.heard, quote: !!b.quote, url: !!b.url })
    }
  }

  const counts = shown.map(s => s.words)
  const timing = latency.timing()
  // cards from a lookup (#198): a turn's cards when a lookup answered it (or the stub said so), a slow card its late
  // answer filled in, every proactive card; the other Right now cards had none
  const final = new Map(engine.bullets().map(b => [b.id, b]))
  let sourced = proCards.length, unsourced = 0
  for (const t of done) for (const b of t.fresh) {
    if (!b.act) continue
    const fromLookup = t.answered || stubCards.get(b.text) === true || !!final.get(b.id)?.detail
    if (fromLookup) sourced++
    else unsourced++
  }
  const timedOut = (timing?.mcp ?? []).reduce((n, m) => n + m.timeouts, 0)
  const marks = [0, ...shown.map(s => Math.min(s.atMs, endMs)).sort((a, b) => a - b), endMs]
  let quiet = { longestMs: 0, fromMs: 0, toMs: 0 }
  for (let i = 1; i < marks.length; i++) if (marks[i] - marks[i - 1] > quiet.longestMs) quiet = { longestMs: marks[i] - marks[i - 1], fromMs: marks[i - 1], toMs: marks[i] }
  const asked = timeline.reduce((n, t) => n + t.lookups, 0)
  const sum = (k: 'back' | 'shown' | 'withoutSource' | 'repeated') => timeline.reduce((n, t) => n + t[k], 0)

  return {
    call: fixture.name,
    model: opts.chat ? 'live' : stub ? 'stub' : 'recorded',
    settings,
    durationMs: endMs,
    lines: events.filter(e => !e.early && e.at <= endMs).length,
    turns: { total: timeline.length, failed: timeline.filter(t => t.failed !== undefined).length, unrecorded: unrecordedTurns, fast: timeline.filter(t => t.fast).length },
    bullets: { back: sum('back'), shown: sum('shown'), withoutSource: sum('withoutSource'), repeated: sum('repeated') },
    excerpts,
    headlines: {
      minWords: counts.length ? Math.min(...counts) : 0,
      medianWords: median(counts),
      maxWords: counts.length ? Math.max(...counts) : 0,
      maxChars: shown.reduce((n, s) => Math.max(n, s.text.length), 0),
      overTenWords: counts.filter(n => n > 10).length,
      cut: shown.filter(s => s.text.endsWith('…')).length,
    },
    quiet: { ...quiet, firstBulletMs: shown.length ? Math.min(...shown.map(s => s.atMs)) : null },
    lookups: { asked, made, refused: asked - made, unrecorded: unrecordedLookups },
    timeline,
    shown,
    ...(timing ? { timing } : {}),
    costs: { attempted, benched: benchedLookups, cut, timedOut, benchFired, sourced, unsourced, modelCalls, callsPerMin: endMs > 0 ? modelCalls / (endMs / 60_000) : 0,
      latency: model.source, unanchored },
  }
}

const mmss = (ms: number) => {
  const s = Math.round(ms / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** a few lines a person can read; the JSON report has the rest */
export function summarise(r: ReplayReport): string {
  const h = r.headlines, e = r.excerpts
  return [
    `${r.call}: ${mmss(r.durationMs)} call, ${r.lines} lines`,
    `  turns ${r.turns.total} (${r.turns.failed} failed, ${r.turns.unrecorded} unrecorded, ${r.turns.fast} fast); lookups ${r.lookups.asked} asked, ${r.lookups.made} made, ${r.lookups.refused} refused`,
    `  bullets ${r.bullets.back} back, ${r.bullets.shown} shown, ${r.bullets.withoutSource} without a source, ${r.bullets.repeated} repeated`,
    `  excerpts: heard ${e.heard.verified}/${e.heard.given} verified, quote ${e.quote.verified}/${e.quote.given} verified, links ${e.url.kept}/${e.url.given} kept`,
    r.shown.length
      ? `  headlines: ${h.minWords} to ${h.maxWords} words (median ${h.medianWords}), longest ${h.maxChars} chars, ${h.overTenWords} over ten words, ${h.cut} cut`
      : '  headlines: none shown',
    `  quiet: longest ${mmss(r.quiet.longestMs)} with nothing new (${mmss(r.quiet.fromMs)} to ${mmss(r.quiet.toMs)}); first bullet ${r.quiet.firstBulletMs === null ? 'never' : `at ${mmss(r.quiet.firstBulletMs)}`}`,
    ...(r.costs ? [costsLine(r.costs)] : []),
    // the live end-of-call line's numbers (#198), so a replay reads against a real call's log
    `  ${timingLine(r.timing).replace(/^ole timing: /, 'timing: ')}`,
  ].join('\n')
}

const secs = (ms: number | undefined) => ms === undefined ? '-' : `${(ms / 1000).toFixed(1)}s`

/** what the lookups cost and kept (#198): requests, the bench, timeouts, cards from a lookup or without, model requests a minute */
export function costsLine(c: NonNullable<ReplayReport['costs']>): string {
  return `  lookups ${c.attempted} attempted, ${c.benched} benched, ${c.cut} not offered, ${c.timedOut} timed out, bench fired ${c.benchFired}`
    + `${c.unanchored ? `, ${c.unanchored} recorded turns with lookups not placed` : ''}; cards ${c.sourced} from a lookup, ${c.unsourced} without; `
    + `model ${c.modelCalls} requests (${c.callsPerMin.toFixed(1)} a minute); lookup times: ${c.latency === 'none' ? 'at once' : c.latency}`
}

/**
 * One call replayed with several settings, side by side (#198): per run its label, then the live timing line's card
 * numbers (Right now cards from said and from arrival, by fast and usual turns) and the turns with how long their oldest
 * line waited. "-" where a run measured none.
 */
export function compareRuns(runs: Array<{ label: string; report: ReplayReport }>): string {
  if (!runs.length) return ''
  const head = ['', 'cards', 'p50', 'p95', 'within 5s', 'arrival p50', 'arrival p95', 'fast p50', 'turn p50', 'turns', 'fast', 'waited p50']
  const rows = runs.map(({ label, report: r }) => {
    const c = r.timing?.cards, u = r.timing?.turns
    const by = (k: 'fast' | 'turn') => { const st = c?.byPath?.[k]; return st ? `${st.count}: ${secs(st.p50Ms)}` : '-' }
    return [label, String(c?.count ?? 0), secs(c?.p50Ms), secs(c?.p95Ms), c ? `${c.within}/${c.count}` : '-', secs(c?.fromArrival?.p50Ms), secs(c?.fromArrival?.p95Ms),
      by('fast'), by('turn'), String(u?.count ?? 0), String(u?.fast ?? 0), secs(u?.waited?.p50Ms)]
  })
  const width = head.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)))
  const line = (cells: string[]) => `  ${cells.map((x, i) => x.padEnd(width[i])).join('  ').trimEnd()}`
  const r0 = runs[0].report
  const model = r0.model === 'stub' ? 'stub model' : r0.model === 'live' ? 'live model' : 'recorded replies'
  return [`${r0.call}: card timing, ${model}`, line(head), ...rows.map(line)].join('\n')
}

/** what the replay script was asked: its flags (#66, #198); error for anything it does not know */
export type ReplayArgs = { json: boolean; live: boolean; stub: number | null; stale: number[] | null; settings: ReplaySettings; files: string[]
  /**
   * lookups and proactive (#198): latency, --lookup-latency entries or @file.json profiles (merged in order); profiles,
   * named ones for the grid (--profile name=spec); seed; hit, the share of unrecorded lookups that find something;
   * proactive, false with --bullets-only; rewriteMs, the stub rewrite's time
   */
  latency: string[]; profiles: Record<string, string>; seed: number; hit: number | null; proactive: boolean; rewriteMs: number | null
  /** --store-hit: the share of proactive lookups the call's local store answered, per fixture in order (the last for the rest) */
  storeHit: number[] | null
  /** --grid <spec> (replayLookups.ts parseGridSpec) and how many rows each table shows */
  grid: string | null; gridTop: number
  /** --compare: check each fixture against its call's live timing line in this log (default the app's main.log) */
  compare: string | null
  /** --breakdown: where the time went for the slow Right now cards (above p75), per call */
  breakdown: boolean
  /** --stub-own: the stub also gives the recorded cards about the user's own lines */
  stubOwn: boolean }

/** the app's own log, where a call's end-of-call timing line is (#198) */
export const APP_LOG = '~/Library/Application Support/Ole/logs/main.log'

/**
 * The replay script's arguments: --json, --live, --stub (with --stub-latency <ms>), --stale <ms,ms,...> (one run per
 * value, side by side), --min-interval, --fast-min, --fast-early-min, --fast-cap (fast turns a minute while early
 * lines flow), --tools-max, --live-timeout and --quick-timeout <ms>, --bench off|<ms or 2m>|keep; lookups (#198):
 * --lookup-latency <tool=p50:p95[,timeoutRate[,hit]];...|@profile.json>, --profile <name>=<spec|@file>, --seed <n>,
 * --lookup-hit <0..1>, --store-hit <0..1,...> (one per fixture), --rewrite-latency <ms>, --bullets-only (no proactive path, no recorded lookups in the stub);
 * --grid <spec|default> with --grid-top <n>; --stub-own (the stub cards the user's own lines too); --breakdown (the slow cards' time, part by part); --compare (the app's main.log) or --compare-log <path>. A value after a
 * space or an "=".
 */
export function parseReplayArgs(argv: string[]): ReplayArgs | { error: string } {
  const out: ReplayArgs = { json: false, live: false, stub: null, stale: null, settings: {}, files: [], latency: [], profiles: {}, seed: 1, hit: null, proactive: true,
    rewriteMs: null, storeHit: null, grid: null, gridTop: 15, compare: null, breakdown: false, stubOwn: false }
  type NumberKey = 'minIntervalMs' | 'fastMinMs' | 'fastEarlyMinMs' | 'fastEarlyPerMinute' | 'toolsMax' | 'liveTimeoutMs' | 'quickTimeoutMs'
  const numbers: Record<string, NumberKey> = { '--min-interval': 'minIntervalMs', '--fast-min': 'fastMinMs', '--fast-early-min': 'fastEarlyMinMs',
    '--fast-cap': 'fastEarlyPerMinute', '--tools-max': 'toolsMax', '--live-timeout': 'liveTimeoutMs', '--quick-timeout': 'quickTimeoutMs' }
  let stubLatency: number | null = null, stub = false
  const ms = (v: string | undefined) => v !== undefined && /^\d+$/.test(v.trim()) ? Number(v) : null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) { out.files.push(a); continue }
    const [flag, inline] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined]
    const value = () => inline ?? argv[++i]
    if (flag === '--json') out.json = true
    else if (flag === '--live') out.live = true
    else if (flag === '--stub') stub = true
    else if (flag === '--stub-latency') { const v = ms(value()); if (v === null) return { error: '--stub-latency takes milliseconds' }; stubLatency = v }
    else if (flag === '--stale') {
      const vs = (value() ?? '').split(',').map(x => ms(x))
      if (!vs.length || vs.some(v => v === null)) return { error: '--stale takes milliseconds, comma separated: --stale 0,2000,4000' }
      out.stale = [...new Set(vs as number[])]
    } else if (numbers[flag]) { const v = ms(value()); if (v === null) return { error: `${flag} takes a whole number` }; out.settings[numbers[flag]] = v }
    else if (flag === '--bench') {
      const v = (value() ?? '').trim()
      if (v === 'off') out.settings.benchTimeouts = 0
      else if (v === 'keep') out.settings.benchKeepLastSearch = true
      else { const n = /^\d+m$/.test(v) ? Number(v.slice(0, -1)) * 60_000 : ms(v); if (n === null) return { error: '--bench takes off, keep, or a time (300000 or 5m)' }; out.settings.benchMs = n; out.settings.benchKeepLastSearch = false }
    } else if (flag === '--lookup-latency') { const v = value(); if (!v?.trim()) return { error: '--lookup-latency takes tool=p50:p95[,timeoutRate[,hit]] or @profile.json' }; out.latency.push(v.trim()) }
    else if (flag === '--profile') {
      const v = value() ?? '', eq = v.indexOf('=')
      if (eq < 1 || !v.slice(eq + 1).trim()) return { error: '--profile takes name=<spec or @profile.json>' }
      out.profiles[v.slice(0, eq).trim()] = v.slice(eq + 1).trim()
    } else if (flag === '--seed') { const v = ms(value()); if (v === null) return { error: '--seed takes a whole number' }; out.seed = v }
    else if (flag === '--lookup-hit') { const v = Number(value()); if (!Number.isFinite(v) || v < 0 || v > 1) return { error: '--lookup-hit takes a share from 0 to 1' }; out.hit = v }
    else if (flag === '--store-hit') {
      const vs = (value() ?? '').split(',').map(Number)
      if (!vs.length || vs.some(v => !Number.isFinite(v) || v < 0 || v > 1)) return { error: '--store-hit takes shares from 0 to 1, one per fixture: --store-hit 0.9,0.3' }
      out.storeHit = vs
    } else if (flag === '--rewrite-latency') { const v = ms(value()); if (v === null) return { error: '--rewrite-latency takes milliseconds' }; out.rewriteMs = v }
    else if (flag === '--bullets-only') out.proactive = false
    else if (flag === '--grid') { const v = value(); if (!v?.trim()) return { error: '--grid takes a spec, or default' }; out.grid = v.trim() }
    else if (flag === '--grid-top') { const v = ms(value()); if (!v) return { error: '--grid-top takes a number' }; out.gridTop = v }
    else if (flag === '--breakdown') out.breakdown = true
    else if (flag === '--stub-own') { out.stubOwn = true; stub = true }
    else if (flag === '--compare') out.compare = APP_LOG
    else if (flag === '--compare-log') { const v = value(); if (!v?.trim()) return { error: '--compare-log takes the log\'s path' }; out.compare = v.trim() }
    else return { error: `unknown flag ${flag}` }
  }
  if (stubLatency !== null) stub = true
  if (stub) out.stub = stubLatency ?? STUB_LATENCY_MS
  if (out.live && out.stub !== null) return { error: '--live and --stub: pick one' }
  if (out.live && out.grid) return { error: '--grid runs the stub or the recorded replies, never --live' }
  if (out.live && out.compare) return { error: '--compare runs the stub or the recorded replies, never --live' }
  if (!out.files.length) return { error: 'no fixture given' }
  return out
}
