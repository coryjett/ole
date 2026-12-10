// Ole: lookups on the replay's clock (#198), for the dev replay harness (replay.ts, scripts/ole-replay.mjs). How long a
// lookup takes (what the call recorded, else a latency model from the command line, seeded so every run of a setting
// sees the same requests take the same time), what an unrecorded lookup answers in the stub, the live end-of-call
// timing line read back as numbers (to check a replay against the call it came from), and the grid of settings a
// replay can sweep. Dev only: nothing in the app imports it. Numbers and tool names only, never call content.
import { LATE_TIMEOUT_MS, QUICK_TIMEOUT_MS } from './liveLookup'
import type { ReplayFixture, ReplaySettings } from './replayFormat'

/**
 * a tool's lookup time: median and 95th percentile of the requests that answer in time; timeoutRate: the share that
 * pass the quick budget (1.5 s) and finish between it and max(p95, 2 s), as a slow search did on the alpha.60 call
 * (its late answers came at 1.5 to 2 s); hit: the share that find something (the stub's results)
 */
export type ToolLatency = { p50Ms: number; p95Ms: number; timeoutRate?: number; hit?: number }
/** by tool: the bare tool name (`search_calls`), the full `<server>__<tool>` name, or `*` for every other tool */
export type LatencyProfile = Record<string, ToolLatency>

/** a 32-bit hash of a string (FNV-1a): the seed of one request's draw, so the same request always draws the same */
export function hashString(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) }
  return h >>> 0
}

/** a small seeded random source (mulberry32): numbers in [0, 1) */
export function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** a standard normal draw from two uniform ones (Box-Muller) */
const normal = (r: () => number) => Math.sqrt(-2 * Math.log(Math.max(1e-12, r()))) * Math.cos(2 * Math.PI * r())

/** the profile entry for a tool: its full name, its bare name, else `*`; undefined when none applies */
export function latencyFor(profile: LatencyProfile, name: string): ToolLatency | undefined {
  const bare = name.includes('__') ? name.slice(name.indexOf('__') + 2) : name
  return profile[name] ?? profile[bare] ?? profile['*']
}

/**
 * One request's time from a profile entry, drawn from `r`: log-normal with the entry's median and 95th percentile; a
 * slow one (timeoutRate) takes from QUICK_TIMEOUT_MS to max(p95, QUICK_TIMEOUT_MS + 0.5 s), so it misses the quick budget and answers late
 */
export function drawLatency(t: ToolLatency, r: () => number): number {
  const p50 = Math.max(1, t.p50Ms), p95 = Math.max(p50, t.p95Ms)
  if (t.timeoutRate && r() < t.timeoutRate) {
    const lo = QUICK_TIMEOUT_MS + 1, hi = Math.max(p95, QUICK_TIMEOUT_MS + 500)
    return Math.round(lo + r() * (hi - lo))
  }
  const sigma = Math.log(p95 / p50) / 1.645
  return Math.round(Math.min(LATE_TIMEOUT_MS + 1_000, p50 * Math.exp(sigma * normal(r))))
}

/**
 * `--lookup-latency`: entries `tool=p50:p95[,timeoutRate[,hit]]` separated by `;` (or given several times), times in
 * ms, rates 0 to 1, or a JSON profile ({ "search_calls": { "p50Ms": 800, "p95Ms": 2500, "timeoutRate": 0.2 } }) passed
 * as text. An error names what it could not read.
 */
export function parseLatencySpec(spec: string): LatencyProfile | { error: string } {
  const text = spec.trim()
  if (text.startsWith('{')) {
    let v: unknown
    try { v = JSON.parse(text) } catch { return { error: 'the latency profile is not valid JSON' } }
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: 'the latency profile must be an object by tool name' }
    const out: LatencyProfile = {}
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const o = x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : null
      const n = (f: string) => typeof o?.[f] === 'number' && Number.isFinite(o[f]) && (o[f] as number) >= 0 ? o[f] as number : undefined
      const p50 = n('p50Ms'), p95 = n('p95Ms'), rate = n('timeoutRate'), hit = n('hit')
      if (p50 === undefined || p95 === undefined || (rate !== undefined && rate > 1) || (hit !== undefined && hit > 1)) return { error: `the latency profile's ${k} needs p50Ms and p95Ms (and rates from 0 to 1)` }
      out[k] = { p50Ms: p50, p95Ms: Math.max(p50, p95), ...(rate !== undefined ? { timeoutRate: rate } : {}), ...(hit !== undefined ? { hit } : {}) }
    }
    return out
  }
  const out: LatencyProfile = {}
  for (const part of text.split(';').map(p => p.trim()).filter(Boolean)) {
    const m = part.match(/^([\w*.-]+)=(\d+):(\d+)(?:,(0(?:\.\d+)?|1(?:\.0+)?))?(?:,(0(?:\.\d+)?|1(?:\.0+)?))?$/)
    if (!m) return { error: `--lookup-latency takes tool=p50:p95[,timeoutRate[,hit]], not ${part}` }
    const p50 = Number(m[2]), p95 = Number(m[3])
    out[m[1]] = { p50Ms: p50, p95Ms: Math.max(p50, p95), ...(m[4] !== undefined ? { timeoutRate: Number(m[4]) } : {}), ...(m[5] !== undefined ? { hit: Number(m[5]) } : {}) }
  }
  return Object.keys(out).length ? out : { error: '--lookup-latency is empty' }
}

/**
 * How long each lookup of a replay takes and whether an unrecorded one finds something, in this order: the time
 * recorded for that exact request (a slow one: when its own answer came), then the profile, then the call's recorded
 * lookups of that tool (sampled), else at once. Deterministic: each draw is seeded by the seed, the tool and its
 * arguments, so every run (and every setting) sees the same request take the same time.
 */
export type LookupModel = {
  /** ms the server takes for this request */
  ms(name: string, argsJson: string, recordedMs?: number): number
  /** whether an unrecorded request finds something (the stub's result); hitRate unless the profile says */
  hit(name: string, argsJson: string): boolean
  /** whether the call's local store answers this query (storeHit, seeded by the query): the live store's records are not in a fixture */
  storeHit(query: string): boolean
  /** where the times come from, for the report */
  source: 'recorded' | 'profile' | 'none'
}

export function lookupModel(o: { profile?: LatencyProfile | null; fixture?: Pick<ReplayFixture, 'lookups'>; seed?: number; hitRate?: number; storeHit?: number }): LookupModel {
  const seed = o.seed ?? 1
  const profile = o.profile && Object.keys(o.profile).length ? o.profile : null
  // the call's own finished requests by tool, when it kept them
  const samples = new Map<string, number[]>()
  for (const l of o.fixture?.lookups ?? []) if (l.event === 'ok' || l.event === 'error') if (typeof l.ms === 'number') samples.set(l.name, [...(samples.get(l.name) ?? []), l.ms])
  const draw = (name: string, argsJson: string, salt: string) => seeded(hashString(`${seed}|${salt}|${name}|${argsJson}`))
  return {
    ms(name, argsJson, recordedMs) {
      if (typeof recordedMs === 'number' && Number.isFinite(recordedMs)) return Math.max(0, recordedMs)
      const entry = profile ? latencyFor(profile, name) : undefined
      if (entry) return drawLatency(entry, draw(name, argsJson, 'ms'))
      const s = samples.get(name)
      if (s?.length) return s[Math.floor(draw(name, argsJson, 'ms')() * s.length)]
      return 0
    },
    hit(name, argsJson) {
      const rate = (profile ? latencyFor(profile, name)?.hit : undefined) ?? o.hitRate ?? 0.5
      return draw(name, argsJson, 'hit')() < rate
    },
    storeHit: query => !!o.storeHit && seeded(hashString(`${seed}|store|${query.toLowerCase()}`))() < o.storeHit,
    source: profile ? 'profile' : samples.size ? 'recorded' : 'none',
  }
}

/**
 * The stub's answer to a lookup nothing recorded (#198): a line that holds the request's query and a few words more,
 * so a proactive card can be made from it, or none. Says nothing true: only the timing and the counts are measured.
 */
export function stubResult(argsJson: string, hit: boolean): string {
  // nothing found reads as the tool runner gives an empty answer: no hit, so the finder goes on to the next tier
  if (!hit) return EMPTY
  let q = ''
  try { const a = JSON.parse(argsJson) as Record<string, unknown>; q = Object.values(a).filter((v): v is string => typeof v === 'string').join(' ') } catch { q = '' }
  if (!q.trim()) return EMPTY
  // longer than a headline (12 words), so a card made from it goes through the rewrite as a real record's line does;
  // its other words drawn by the query, so two results are never near duplicates (a card repeating one is not shown)
  const r = seeded(hashString(q))
  const words = Array.from({ length: 12 }, () => FILLER[Math.floor(r() * FILLER.length)])
  return `${q.trim()}: ${words.join(' ')}`
}
const EMPTY = '(empty result)'
const FILLER = ('rollout cluster gateway policy upgrade region tenant quota latency budget pilot renewal migration audit '
  + 'certificate rotation dashboard alerting backlog sprint roadmap pricing contract review onboarding training escalation '
  + 'workaround patch release version mesh proxy ingress egress traffic routing retries tracing metrics logging storage '
  + 'network firewall identity token session cache replica failover backup schedule owner sponsor timeline milestone').split(' ')

/** the live end-of-call line's numbers (latency.ts timingLine), as one flat record; a field is absent when the line has none */
export type TimingNumbers = Partial<Record<
  'cards' | 'cardsP50' | 'cardsP95' | 'within' | 'arrivalP50' | 'turnCards' | 'turnP50' | 'fastCards' | 'fastP50' | 'proactiveCards' | 'proactiveP50'
  | 'partial' | 'final' | 'turns' | 'fastTurns' | 'turnMsP50' | 'tools'
  | 'mcpRequests' | 'mcpWorstP95' | 'mcpTimeouts' | 'localHits'
  | 'lookupsMade' | 'lookupsCached' | 'lookupsEmpty' | 'lookupsDropped' | 'foundLocal' | 'foundIndex' | 'foundDocs' | 'foundServer' | 'foundSlow'
  | 'moments' | 'proLookups' | 'reused' | 'shown' | 'quiet' | 'capped' | 'ahead' | 'toCardP50' | 'hinted' | 'rewritten' | 'verbatim', number>>

const sec = (s: string | undefined) => s === undefined ? undefined : Math.round(Number(s) * 1000)

/** a timing line read back (`ole timing: ...`, with or without the log's time and level in front) */
export function parseTimingLine(line: string): TimingNumbers {
  const t: TimingNumbers = {}
  const get = (re: RegExp) => line.match(re)
  const put = (k: keyof TimingNumbers, v: number | undefined) => { if (v !== undefined && Number.isFinite(v)) t[k] = v }
  let m = get(/cards p50 ([\d.]+)s p95 ([\d.]+)s \((\d+)\/(\d+) within/)
  if (m) { put('cardsP50', sec(m[1])); put('cardsP95', sec(m[2])); put('within', Number(m[3])); put('cards', Number(m[4])) }
  m = get(/from arrival p50 ([\d.]+)s/); if (m) put('arrivalP50', sec(m[1]))
  for (const [k, n, p] of [['turn', 'turnCards', 'turnP50'], ['fast', 'fastCards', 'fastP50'], ['proactive', 'proactiveCards', 'proactiveP50']] as const) {
    m = get(new RegExp(`(?:by |, )${k} (\\d+) p50 ([\\d.]+)s`))
    if (m) { put(n, Number(m[1])); put(p, sec(m[2])) }
  }
  m = get(/by partial (\d+) p50/); if (m) put('partial', Number(m[1]))
  m = get(/, final (\d+) p50/); if (m) put('final', Number(m[1]))
  m = get(/turns (\d+) \((\d+) fast[^)]*\) p50 ([\d.]+)s/); if (m) { put('turns', Number(m[1])); put('fastTurns', Number(m[2])); put('turnMsP50', sec(m[3])) }
  m = get(/tools p50 (\d+)/); if (m) put('tools', Number(m[1]))
  m = get(/mcp (\d+) requests, worst p95 ([\d.]+)s[^,;]*, (\d+) timeouts[^;]*?, (\d+) local hits/)
  if (m) { put('mcpRequests', Number(m[1])); put('mcpWorstP95', sec(m[2])); put('mcpTimeouts', Number(m[3])); put('localHits', Number(m[4])) }
  m = get(/lookups (\d+) made, (\d+) cached, (\d+) empty, (\d+) dropped/)
  if (m) { put('lookupsMade', Number(m[1])); put('lookupsCached', Number(m[2])); put('lookupsEmpty', Number(m[3])); put('lookupsDropped', Number(m[4])) }
  m = get(/found (\d+) local, (\d+) index, (\d+) docs, (\d+) server, (\d+) slow/)
  if (m) { put('foundLocal', Number(m[1])); put('foundIndex', Number(m[2])); put('foundDocs', Number(m[3])); put('foundServer', Number(m[4])); put('foundSlow', Number(m[5])) }
  m = get(/proactive (\d+) moments, (\d+) lookups, (\d+) reused, (\d+) shown, (\d+) quiet, (\d+) capped(?: \([^)]*\))?, (\d+) ahead/)
  if (m) { put('moments', Number(m[1])); put('proLookups', Number(m[2])); put('reused', Number(m[3])); put('shown', Number(m[4])); put('quiet', Number(m[5])); put('capped', Number(m[6])); put('ahead', Number(m[7])) }
  m = get(/to card p50 ([\d.]+)s/); if (m) put('toCardP50', sec(m[1]))
  m = get(/(\d+) from the bullets reply/); if (m) put('hinted', Number(m[1]))
  m = get(/(\d+) rewritten, (\d+) kept as found/); if (m) { put('rewritten', Number(m[1])); put('verbatim', Number(m[2])) }
  return t
}

/** one `ole timing:` line of a log, with its time when the log gives one */
export type LoggedTiming = { at: number | null; line: string; numbers: TimingNumbers }

/** every `ole timing:` line of a log (the app's main.log), in order */
export function timingLines(log: string): LoggedTiming[] {
  return log.split('\n').filter(l => l.includes('ole timing: ')).map(l => {
    const at = Date.parse(l.slice(0, 24))
    const line = l.slice(l.indexOf('ole timing: '))
    return { at: Number.isFinite(at) ? at : null, line, numbers: parseTimingLine(line) }
  })
}

/**
 * The timing line of the call a fixture came from: by its end time when the export kept one (within 2 minutes), else
 * the one whose early and final line counts are the fixture's (the latest such). null when none matches.
 */
export function liveLineFor(fixture: Pick<ReplayFixture, 'endedAt' | 'early' | 'transcript'>, lines: readonly LoggedTiming[]): LoggedTiming | null {
  if (typeof fixture.endedAt === 'number') {
    const near = lines.filter(l => l.at !== null && Math.abs(l.at - fixture.endedAt!) <= 120_000)
    if (near.length) return near.reduce((a, b) => Math.abs(b.at! - fixture.endedAt!) < Math.abs(a.at! - fixture.endedAt!) ? b : a)
  }
  // the live line counts the finals that arrived during the call (the ones with an arrival time)
  const early = fixture.early?.length ?? 0, finals = fixture.transcript.filter(l => typeof l.arrivalMs === 'number').length
  const same = lines.filter(l => l.numbers.final === finals && (l.numbers.partial ?? 0) === early && l.numbers.cards !== undefined)
  return same.at(-1) ?? null
}

/** the fields a faithfulness check compares, in the order printed */
export const FAITH_FIELDS: ReadonlyArray<[keyof TimingNumbers, string, 'ms' | 'n']> = [
  ['cards', 'cards', 'n'], ['cardsP50', 'cards p50', 'ms'], ['cardsP95', 'cards p95', 'ms'], ['within', 'within 5s', 'n'], ['arrivalP50', 'from arrival p50', 'ms'],
  ['fastCards', 'fast cards', 'n'], ['fastP50', 'fast p50', 'ms'], ['turnCards', 'turn cards', 'n'], ['proactiveCards', 'proactive cards', 'n'], ['proactiveP50', 'proactive p50', 'ms'],
  ['turns', 'turns', 'n'], ['fastTurns', 'fast turns', 'n'], ['turnMsP50', 'turn p50', 'ms'], ['tools', 'tools offered p50', 'n'],
  ['mcpRequests', 'mcp requests', 'n'], ['mcpWorstP95', 'mcp worst p95', 'ms'], ['mcpTimeouts', 'mcp timeouts', 'n'],
  ['lookupsMade', 'finder lookups', 'n'], ['lookupsEmpty', 'finder empty', 'n'], ['foundLocal', 'found local', 'n'], ['foundDocs', 'found docs', 'n'], ['foundServer', 'found server', 'n'], ['foundSlow', 'found slow', 'n'],
  ['moments', 'proactive moments', 'n'], ['proLookups', 'proactive lookups', 'n'], ['reused', 'reused', 'n'], ['shown', 'shown', 'n'], ['quiet', 'quiet', 'n'], ['capped', 'capped', 'n'],
  ['toCardP50', 'to card p50', 'ms'], ['hinted', 'from the bullets reply', 'n'], ['rewritten', 'rewritten', 'n'], ['verbatim', 'kept as found', 'n'],
]

const fmt = (v: number | undefined, kind: 'ms' | 'n') => v === undefined ? '-' : kind === 'ms' ? `${(v / 1000).toFixed(1)}s` : String(v)

/** the live line and the replay side by side, with the gap (replay minus live) */
export function faithfulnessTable(name: string, live: TimingNumbers, replay: TimingNumbers): string {
  const rows = FAITH_FIELDS.filter(([k]) => live[k] !== undefined || replay[k] !== undefined).map(([k, label, kind]) => {
    const a = live[k], b = replay[k]
    const gap = a === undefined || b === undefined ? '-' : kind === 'ms' ? `${b - a >= 0 ? '+' : ''}${((b - a) / 1000).toFixed(1)}s` : `${b - a >= 0 ? '+' : ''}${b - a}`
    return [label, fmt(a, kind), fmt(b, kind), gap]
  })
  return table(`${name}: the replay at the call's own settings against its live timing line`, ['', 'live', 'replay', 'gap'], rows)
}

/** a plain text table, columns padded */
export function table(title: string, head: string[], rows: string[][]): string {
  const width = head.map((h, i) => Math.max(h.length, ...rows.map(r => (r[i] ?? '').length)))
  const line = (cells: string[]) => `  ${cells.map((x, i) => (x ?? '').padEnd(width[i])).join('  ').trimEnd()}`
  return [title, line(head), ...rows.map(line)].join('\n')
}

/** one axis of the grid: a label per value, and the settings each value sets */
export type GridAxis = { key: string; values: Array<{ label: string; settings: ReplaySettings; profile?: string }> }

/** the grid's axes and their values: --grid default, or key=v,v;key=v,... */
export const GRID_DEFAULT = 'stale=0,2000,3000,4000;fastcap=10,15;bench=off,2m,5m,keep;tools=8,16,all;timeout=2500,4000'

/** the most tools for "all": more than any setup offers (pickLiveTools keeps half of it per server) */
const ALL_TOOLS = 400

/**
 * The grid's spec read: stale (ms), fastcap (fast turns a minute while early lines flow; the 6 a minute without them
 * stays), bench (off; a time such as 2m or 300000, every slow tool benched; or keep: 5 min but never a server's last record search, the app's default), tools (a
 * number or all), timeout (the live timeout in ms; a quick lookup keeps min(1.5 s, it)), quick (the quick budget in
 * ms), profile (latency profiles by name, from --lookup-latency-file name=path; `cli` is --lookup-latency)
 */
export function parseGridSpec(spec: string): GridAxis[] | { error: string } {
  const text = spec.trim() === 'default' ? GRID_DEFAULT : spec
  const axes: GridAxis[] = []
  for (const part of text.split(';').map(p => p.trim()).filter(Boolean)) {
    const eq = part.indexOf('=')
    if (eq < 1) return { error: `--grid takes key=v,v;key=v, not ${part}` }
    const key = part.slice(0, eq).trim().toLowerCase(), raw = part.slice(eq + 1).split(',').map(v => v.trim()).filter(Boolean)
    if (!raw.length) return { error: `--grid ${key} has no values` }
    const ms = (v: string) => /^\d+$/.test(v) ? Number(v) : /^\d+(?:\.\d+)?m$/.test(v) ? Math.round(Number(v.slice(0, -1)) * 60_000) : /^\d+(?:\.\d+)?s$/.test(v) ? Math.round(Number(v.slice(0, -1)) * 1000) : null
    const values: GridAxis['values'] = []
    for (const v of raw) {
      let s: ReplaySettings | null = null
      let profile: string | undefined
      if (key === 'stale') { const n = ms(v); s = n === null ? null : { staleMs: n } }
      else if (key === 'fastcap') s = /^\d+$/.test(v) && Number(v) > 0 ? { fastEarlyPerMinute: Number(v) } : null
      else if (key === 'bench') {
        if (v === 'off') s = { benchTimeouts: 0 }
        else if (v === 'keep') s = { benchMs: 5 * 60_000, benchKeepLastSearch: true }
        else { const n = ms(v); s = n === null ? null : { benchMs: n, benchKeepLastSearch: false } }
      } else if (key === 'tools') s = v === 'all' ? { toolsMax: ALL_TOOLS } : /^\d+$/.test(v) && Number(v) > 0 ? { toolsMax: Number(v) } : null
      else if (key === 'timeout') { const n = ms(v); s = n === null ? null : { liveTimeoutMs: n } }
      else if (key === 'quick') { const n = ms(v); s = n === null ? null : { quickTimeoutMs: n } }
      else if (key === 'profile') { s = {}; profile = v }
      else return { error: `--grid does not know ${key} (stale, fastcap, bench, tools, timeout, quick, profile)` }
      if (!s) return { error: `--grid ${key} cannot take ${v}` }
      values.push({ label: v, settings: s, ...(profile ? { profile } : {}) })
    }
    axes.push({ key, values })
  }
  return axes.length ? axes : { error: '--grid is empty' }
}

/** every combination of the axes' values: its label (key=value ...), settings and latency profile's name */
export function gridPoints(axes: readonly GridAxis[]): Array<{ label: string; settings: ReplaySettings; profile?: string }> {
  let out: Array<{ label: string; settings: ReplaySettings; profile?: string }> = [{ label: '', settings: {} }]
  for (const a of axes) out = out.flatMap(p => a.values.map(v => ({ label: `${p.label}${p.label ? ' ' : ''}${a.key}=${v.label}`, settings: { ...p.settings, ...v.settings }, profile: v.profile ?? p.profile })))
  return out
}

/** what a grid run is ranked by (numbers from one replay) */
export type GridScore = { cards: number; p50Ms: number; p95Ms: number; within: number; sourced: number; unsourced: number; proactiveShown: number
  lookupsAttempted: number; lookupsBenched: number; lookupsTimedOut: number; callsPerMin: number; benchFired: number }

/**
 * Lower is better: the median card in seconds, a quarter of the 95th percentile, half a second for each card with a
 * source given up against the best run of the same call, and a tenth of a second per model call a minute. A setting
 * that is faster but loses sources or costs more requests ranks below one that keeps them
 */
export function gridRank(s: GridScore, bestSourced: number): number {
  return s.p50Ms / 1000 + s.p95Ms / 4000 + 0.5 * Math.max(0, bestSourced - s.sourced) + 0.1 * s.callsPerMin
}

export const GRID_HEAD = ['rank', 'score', 'setting', 'cards', 'p50', 'p95', 'in 5s', 'sourced', 'unsourced', 'pro shown', 'lookups', 'benched', 'timed out', 'bench fired', 'calls/min']

const s1 = (ms: number) => `${(ms / 1000).toFixed(1)}s`

/** a grid's runs for one call (or the aggregate), ranked by gridRank; the top `top` rows */
export function gridTable(title: string, runs: Array<{ label: string; score: GridScore }>, top = 15): { text: string; ranked: Array<{ label: string; score: GridScore; rank: number }> } {
  const best = Math.max(0, ...runs.map(r => r.score.sourced))
  const ranked = runs.map(r => ({ ...r, rank: gridRank(r.score, best) })).sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label))
  const rows = ranked.slice(0, top).map((r, i) => {
    const s = r.score
    return [String(i + 1), r.rank.toFixed(2), r.label, String(s.cards), s1(s.p50Ms), s1(s.p95Ms), String(s.within), String(s.sourced), String(s.unsourced), String(s.proactiveShown),
      String(s.lookupsAttempted), String(s.lookupsBenched), String(s.lookupsTimedOut), String(s.benchFired), s.callsPerMin.toFixed(1)]
  })
  return { text: table(title, GRID_HEAD, rows), ranked }
}
