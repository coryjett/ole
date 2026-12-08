// Ole: replay a saved call through the live bullets engine and measure what it shows (#66).
// Dev only: scripts/ole-replay.mjs and the tests import this; nothing in the app does (a test pins that).
import { callKey, createBulletsEngine, generalTools, hasMatchedRecord, parseBullets, type CallToolFn, type ChatFn, type ChatMessage, type ToolCall, type TranscriptLine } from './bullets'
import { isLiveTool } from './tools'
import type { OleBullet, OleCallTiming, OleTool, PreparedContext } from './types'
import { classifyFailure, type FailureKind, type ReplayFixture, type ReplaySettings } from './replayFormat'
import { createLatencyRecorder, timingLine } from './latency'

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
    ...pick('windowMs', 10_000, 1_800_000), ...pick('maxLookupsPerMinute', 0, 20) }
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
export function stubChat(o: { latencyMs: number; timers: { set(fn: () => void, ms: number): unknown } }): ChatFn {
  let n = 0
  return (req) => {
    const user = req.messages.filter(m => m.role === 'user').at(-1)?.content ?? ''
    const at = Math.max(user.lastIndexOf(NEW_PART), user.lastIndexOf(LAST_FEW))
    const part = at < 0 ? [] : user.slice(at).split('\n').slice(1)
    const newest = part.map(l => l.match(/^\[[^\]]*\] ([^:]+): (.*)$/)).filter((m): m is RegExpMatchArray => !!m && m[1].trim().toLowerCase() !== 'me').at(-1)
    const content = newest ? JSON.stringify({ bullets: [{ text: `Stub card ${++n}`, source: 'product docs', heard: newest[2].split(/\s+/).slice(0, 11).join(' '), act: true, type: 'say' }] }) : '{"bullets":[]}'
    const answer = () => { req.onDelta?.(content); return { content } }
    if (o.latencyMs <= 0) return Promise.resolve().then(answer)
    return new Promise(resolve => o.timers.set(() => resolve(answer()), o.latencyMs))
  }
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

const offered = (names: string[]): OleTool[] => names.map(name => {
  const [serverId, tool] = name.includes('__') ? [name.split('__')[0], name.split('__').slice(1).join('__')] : ['replay', name]
  return { name, serverId, serverName: serverId, tool, description: `[${serverId}] ${tool}`, parameters: { type: 'object', properties: { query: { type: 'string' } } } }
})

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length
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
export async function replayCall(fixture: ReplayFixture, opts: { chat?: ChatFn; stub?: { latencyMs?: number }; settings?: ReplaySettings } = {}): Promise<ReplayReport> {
  const clock = virtualClock()
  // each line as the engine gets it (a fresh object, only its speaker, text and start), and when it reached Ole (#198):
  // its arrivalMs, else its startMs as before early lines were kept
  const plain = (l: TranscriptLine): TranscriptLine => ({ speaker: l.speaker, text: l.text, startMs: l.startMs })
  const arrival = (l: { startMs: number; arrivalMs?: number }) => typeof l.arrivalMs === 'number' && Number.isFinite(l.arrivalMs) ? l.arrivalMs : null
  const early = (fixture.early ?? []).map(l => ({ line: plain(l), at: arrival(l), endMs: typeof l.endMs === 'number' && Number.isFinite(l.endMs) ? l.endMs : undefined }))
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
  const live = new Set<Promise<unknown>>()
  const settle = async () => {
    for (;;) {
      await new Promise<void>(r => setImmediate(r))
      if (!live.size) return
      await Promise.allSettled([...live])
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

  type Turn = { atMs: number; last: string | null; log?: Omit<TurnReport, 'atMs'>; fresh: OleBullet[] }
  const turns: Turn[] = []
  let unrecordedTurns = 0, made = 0, unrecordedLookups = 0, callSeq = 0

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

  const stub = opts.chat ? null : opts.stub ? stubChat({ latencyMs: Math.max(0, opts.stub.latencyMs ?? STUB_LATENCY_MS), timers: clock.timers }) : null
  const chat: ChatFn = async (req) => {
    const last = req.messages.at(-1)
    if (last?.role === 'user') turns.push({ atMs: clock.now(), last: null, fresh: [] })
    const p = opts.chat ? opts.chat(req) : stub ? stub(req) : recorded(req)
    if (opts.chat) { live.add(p); void p.finally(() => live.delete(p)).catch(() => {}) }
    const reply = await p
    const turn = turns.at(-1)
    if (turn && !reply.tool_calls?.length) turn.last = reply.content
    return reply
  }

  const callTool: CallToolFn = async (name, argsJson) => {
    made++
    const key = callKey(name, JSON.parse(argsJson))
    const hit = turnResults[turns.length - 1]?.get(key) ?? results.get(key)
    if (hit === undefined) { unrecordedLookups++; return 'no result' }
    return hit
  }

  const context: PreparedContext = { meetingTitle: fixture.briefing.meetingTitle ?? null, focus: fixture.briefing.focus ?? null, text: fixture.briefing.text, preparedAt: 0 }
  const seen = new Set<string>()
  // time to card as session.ts measures it (#198): the call starts at 0 on the replay's clock
  const latency = createLatencyRecorder()
  const arrivals = new Map<TranscriptLine, number>()
  const saidAt = (l: TranscriptLine) => { const came = arrivals.get(l); return came === undefined ? l.startMs : Math.min(l.startMs, came) }
  const engine = createBulletsEngine({
    chat,
    tools: () => liveToolsFor(offered(fixture.tools ?? []), context),
    callTool,
    context: () => context,
    onBullets: all => {
      const turn = turns.at(-1)
      for (const b of all) if (!seen.has(b.id)) { seen.add(b.id); turn?.fresh.push(b) }
    },
    log: line => { const t = turns.at(-1); const parsed = parseTurnLog(line); if (t && parsed) t.log = parsed },
    onCard: (b, about, turn) => {
      if (!about) return
      const shown = clock.now(), came = arrivals.get(about)
      latency.card(shown - saidAt(about), came === undefined ? null : shown - came, !!b.act, turn.fast ? 'fast' : 'turn')
    },
    onTurn: t => latency.turn(t),
    now: clock.now,
    timers: clock.timers,
    ...settings,
  })

  // as session.ts segment() and reading() do (#198): an early line is pushed as early, and a final stands in for the
  // early lines it replaced when it came
  const pushed = new Set<number>()
  for (const ev of events) {
    if (ev.at > endMs) break
    await clock.advanceTo(ev.at, settle)
    const { line, at } = ev.early ? early[ev.i] : finals[ev.i]
    arrivals.set(line, ev.at)
    if (at !== null) latency.heard(ev.at - line.startMs, ev.early ? 'partial' : 'final')
    if (ev.early) { pushed.add(ev.i); engine.push(line, { early: true }) }
    else {
      const kept = finals[ev.i].replaces.filter(j => pushed.has(j))
      for (const j of finals[ev.i].replaces) pushed.delete(j)
      // the tail its read early lines did not say (#198) arrives with the final
      if (kept.length) { const tail = engine.replace(kept.map(j => early[j].line), line, kept.map(j => early[j].endMs)); if (tail) arrivals.set(tail, ev.at) }
      else engine.push(line)
    }
    await settle()
  }
  await clock.advanceTo(endMs, settle)
  engine.stop()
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
    // the live end-of-call line's numbers (#198), so a replay reads against a real call's log
    `  ${timingLine(r.timing).replace(/^ole timing: /, 'timing: ')}`,
  ].join('\n')
}

const secs = (ms: number | undefined) => ms === undefined ? '-' : `${(ms / 1000).toFixed(1)}s`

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
export type ReplayArgs = { json: boolean; live: boolean; stub: number | null; stale: number[] | null; settings: ReplaySettings; files: string[] }

/**
 * The replay script's arguments: --json, --live, --stub (with --stub-latency <ms>), --stale <ms,ms,...> (one run per
 * value, side by side), --min-interval, --fast-min and --fast-early-min <ms>; a value after a space or an "=".
 */
export function parseReplayArgs(argv: string[]): ReplayArgs | { error: string } {
  const out: ReplayArgs = { json: false, live: false, stub: null, stale: null, settings: {}, files: [] }
  const numbers: Record<string, keyof ReplaySettings> = { '--min-interval': 'minIntervalMs', '--fast-min': 'fastMinMs', '--fast-early-min': 'fastEarlyMinMs' }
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
    } else if (numbers[flag]) { const v = ms(value()); if (v === null) return { error: `${flag} takes milliseconds` }; out.settings[numbers[flag]] = v }
    else return { error: `unknown flag ${flag}` }
  }
  if (stubLatency !== null) stub = true
  if (stub) out.stub = stubLatency ?? STUB_LATENCY_MS
  if (out.live && out.stub !== null) return { error: '--live and --stub: pick one' }
  if (!out.files.length) return { error: 'no fixture given' }
  return out
}
