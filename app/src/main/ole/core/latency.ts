// Ole: how fast the live call companion is on a real call (#198). Time from a transcript line to the card it brought,
// how long the running summary and the main topics take to catch up, and per MCP server and tool the lookup latency,
// timeouts and cache hits. Kept in memory during the call and saved with its record (ole-call.json, `timing`).
// Numbers only: never a line, a bullet, a tool's arguments or its result.
import type { OleCallTiming, OleLatencyStat, OleMcpTiming } from './types'
import type { TurnTiming } from './bullets'

/** a Right now card within this long of the moment it is about (#198) */
export const CARD_TARGET_MS = 5_000
/** the Live summary updated within this long of a change (#198) */
export const SUMMARY_TARGET_MS = 30_000
/** MCP-backed detail within this long, or the card says the source was slow (#198) */
export const MCP_TARGET_MS = 3_000
/** samples kept per measure; a longer call keeps the newest */
const SAMPLES_MAX = 1000

/** the p-th percentile (0..1) of the samples, nearest rank; 0 for none */
export function percentile(samples: readonly number[], p: number): number {
  if (!samples.length) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)))
  return sorted[rank - 1]
}

export function stat(samples: readonly number[]): OleLatencyStat | undefined {
  if (!samples.length) return undefined
  return { count: samples.length, p50Ms: Math.round(percentile(samples, 0.5)), p95Ms: Math.round(percentile(samples, 0.95)), maxMs: Math.round(Math.max(...samples)) }
}

/** how a lookup was answered: a server request that finished (ok or error), the live timeout firing, or no request */
export type McpEvent = 'ok' | 'error' | 'timeout' | 'cache' | 'store'

/** what happened to a proactive lookup (#198 part 4, proactive.ts) */
export type ProactiveEvent = 'moment' | 'lookup' | 'cache' | 'shown' | 'quiet' | 'capped' | 'prefetch' | 'hint' | 'rewrite' | 'verbatim'
  /**
   * capped, and why (#198): too old when its turn came, the waiting queue full, the finder's per-minute cap, the same
   * kind and term as a moment in flight or just looked up. 'capped' itself is the proactive per-minute rate
   */
  | 'stale' | 'full' | 'dropped' | 'duplicate'

/** what made a Right now card (#198): a bullets turn on the usual rhythm, one a trigger brought forward, a proactive lookup */
export type CardPath = 'turn' | 'fast' | 'proactive'

/** where a lookup through the entry point was answered (#198, finder.ts); slow: a server timed out */
export type LookupTier = 'local' | 'index' | 'docs' | 'server' | 'slow'

export type LatencyRecorder = {
  /** a bullet shown: ms from the line it is about, ms from that line reaching Ole, whether it is a Right now card, and what made it */
  card(ms: number, fromArrivalMs: number | null, now: boolean, path?: CardPath): void
  /** a line reached Ole this long after it was said (its start on the call); partial: an early line, before its final (#198) */
  heard(ms: number, path?: 'partial' | 'final'): void
  /** a bullets turn ended */
  turn(t: TurnTiming): void
  /** a lookup through the entry point found something in this tier */
  tier(t: LookupTier): void
  summary(ms: number): void
  topics(ms: number): void
  mcp(server: string, tool: string, event: McpEvent, ms?: number): void
  prefetch(p: { calls: number; kept: number; ms: number }): void
  /** one lookup through the lookup entry point (finder.ts) */
  lookup(event: 'made' | 'cached' | 'empty' | 'dropped'): void
  /** a proactive lookup event (#198 part 4); for 'shown', ms from the moment to the card; for 'rewrite' and 'verbatim', ms the rewrite took */
  proactive(event: ProactiveEvent, ms?: number): void
  /** a card dropped before it showed (0.1.6): only a record's title, or only scheduling from another call; rc.8, only an email's reply plumbing */
  dropped(kind: 'title' | 'logistics' | 'email'): void
  /** what was measured so far; undefined when nothing was */
  timing(): OleCallTiming | undefined
}

export function createLatencyRecorder(): LatencyRecorder {
  const push = (list: number[], ms: number) => {
    if (!Number.isFinite(ms)) return
    list.push(Math.max(0, ms))
    if (list.length > SAMPLES_MAX) list.splice(0, list.length - SAMPLES_MAX)
  }
  const cards: number[] = [], cardsArrival: number[] = [], bullets: number[] = [], summary: number[] = [], topics: number[] = []
  const byPath: Record<CardPath, number[]> = { turn: [], fast: [], proactive: [] }
  const heard: number[] = [], heardPartial: number[] = []
  const turns = { count: 0, fast: 0, failed: 0, ms: [] as number[], first: [] as number[], lookups: [] as number[], model: [] as number[], waited: [] as number[], promptChars: [] as number[], tools: [] as number[], toolChars: [] as number[] }
  const tiers: Record<LookupTier, number> = { local: 0, index: 0, docs: 0, server: 0, slow: 0 }
  const mcp = new Map<string, { server: string; tool: string; ms: number[]; timeouts: number; errors: number; cacheHits: number; storeHits: number }>()
  let prefetch: OleCallTiming['prefetch']
  const lookups = { made: 0, cacheHits: 0, empty: 0, dropped: 0 }
  const proactive = { moments: 0, lookups: 0, cacheHits: 0, shown: 0, quiet: 0, capped: 0, prefetched: 0, hinted: 0, rewritten: 0, verbatim: 0, stale: 0, full: 0, dropped: 0, rate: 0, duplicate: 0 }
  const toCard: number[] = [], rewrites: number[] = []
  const dropped = { titles: 0, logistics: 0, emails: 0 }
  const proactiveKey: Record<ProactiveEvent, keyof typeof proactive> = { moment: 'moments', lookup: 'lookups', cache: 'cacheHits', shown: 'shown', quiet: 'quiet', capped: 'capped', prefetch: 'prefetched',
    hint: 'hinted', rewrite: 'rewritten', verbatim: 'verbatim', stale: 'stale', full: 'full', dropped: 'dropped', duplicate: 'duplicate' }
  return {
    card(ms, fromArrivalMs, now, path) {
      push(bullets, ms)
      if (!now) return
      push(cards, ms)
      if (fromArrivalMs !== null) push(cardsArrival, fromArrivalMs)
      if (path && byPath[path]) push(byPath[path], ms)
    },
    heard: (ms, path) => push(path === 'partial' ? heardPartial : heard, ms),
    turn(t) {
      turns.count++
      if (t.fast) turns.fast++
      if (!t.ok) turns.failed++
      push(turns.ms, t.ms)
      if (t.firstMs !== null) push(turns.first, t.firstMs)
      if (t.lookupMs > 0) push(turns.lookups, t.lookupMs)
      push(turns.model, Math.max(0, t.ms - Math.max(0, t.lookupMs)))
      if (t.waitedMs !== null) push(turns.waited, t.waitedMs)
      push(turns.promptChars, t.promptChars)
      // a recorded turn from before the tool counts has none
      if (typeof t.tools === 'number') { push(turns.tools, t.tools); push(turns.toolChars, t.toolChars ?? 0) }
    },
    tier(t) { if (t in tiers) tiers[t]++ },
    summary: ms => push(summary, ms),
    topics: ms => push(topics, ms),
    mcp(server, tool, event, ms) {
      const key = `${server}\0${tool}`
      let m = mcp.get(key)
      if (!m) { m = { server, tool, ms: [], timeouts: 0, errors: 0, cacheHits: 0, storeHits: 0 }; mcp.set(key, m) }
      if (event === 'timeout') m.timeouts++
      else if (event === 'cache') m.cacheHits++
      else if (event === 'store') m.storeHits++
      else {
        if (event === 'error') m.errors++
        if (typeof ms === 'number') push(m.ms, ms)
      }
    },
    prefetch(p) { prefetch = { calls: p.calls, kept: p.kept, ms: Math.round(p.ms) } },
    lookup(event) {
      if (event === 'made') lookups.made++
      else if (event === 'cached') lookups.cacheHits++
      else if (event === 'empty') lookups.empty++
      else lookups.dropped++
    },
    proactive(event, ms) {
      const k = proactiveKey[event]
      if (!k) return
      proactive[k]++
      // a reason for a cap is a cap too
      if (event === 'stale' || event === 'full' || event === 'dropped' || event === 'duplicate') proactive.capped++
      // the rate is a reason too (#198): the alpha.54 line said "9 capped" with no reason
      if (event === 'capped') proactive.rate++
      if (event === 'shown' && typeof ms === 'number') push(toCard, ms)
      if ((event === 'rewrite' || event === 'verbatim') && typeof ms === 'number') push(rewrites, ms)
    },
    dropped(kind) { if (kind === 'title') dropped.titles++; else if (kind === 'logistics') dropped.logistics++; else if (kind === 'email') dropped.emails++ },
    timing() {
      const t: OleCallTiming = {}
      const c = stat(cards)
      if (c) {
        const paths = Object.fromEntries((Object.keys(byPath) as CardPath[]).flatMap(k => { const st = stat(byPath[k]); return st ? [[k, st]] : [] })) as NonNullable<NonNullable<OleCallTiming['cards']>['byPath']>
        t.cards = { ...c, within: cards.filter(ms => ms <= CARD_TARGET_MS).length, ...(cardsArrival.length ? { fromArrival: stat(cardsArrival)! } : {}), ...(Object.keys(paths).length ? { byPath: paths } : {}) }
      }
      const h = stat(heard); if (h) t.heard = h
      const hp = stat(heardPartial)
      if (hp) t.heardBy = { partial: hp, ...(h ? { final: h } : {}) }
      if (turns.count) {
        const opt = (k: 'first' | 'lookups' | 'model' | 'waited' | 'promptChars' | 'tools' | 'toolChars') => { const st = stat(turns[k]); return st ? { [k]: st } : {} }
        t.turns = { count: turns.count, fast: turns.fast, failed: turns.failed, ms: stat(turns.ms)!, ...opt('first'), ...opt('lookups'), ...opt('model'), ...opt('waited'), ...opt('promptChars'), ...opt('tools'), ...opt('toolChars') }
      }
      const b = stat(bullets); if (b) t.bullets = b
      const s = stat(summary); if (s) t.summary = s
      const tp = stat(topics); if (tp) t.topics = tp
      const list: OleMcpTiming[] = [...mcp.values()].map(m => ({ server: m.server, tool: m.tool, calls: m.ms.length,
        p50Ms: Math.round(percentile(m.ms, 0.5)), p95Ms: Math.round(percentile(m.ms, 0.95)), timeouts: m.timeouts, errors: m.errors, cacheHits: m.cacheHits, storeHits: m.storeHits }))
      if (list.length) t.mcp = list
      if (prefetch) t.prefetch = prefetch
      if (lookups.made + lookups.cacheHits + lookups.dropped) t.lookups = { ...lookups, ...(Object.values(tiers).some(n => n > 0) ? { tiers: { ...tiers } } : {}) }
      if (Object.values(proactive).some(n => n > 0)) {
        const tc = stat(toCard), rw = stat(rewrites)
        const { stale, full, dropped, rate, duplicate, ...rest } = proactive
        t.proactive = { ...rest, ...(tc ? { toCard: tc } : {}), ...(rw ? { rewrite: rw } : {}), ...(stale ? { stale } : {}), ...(full ? { full } : {}), ...(dropped ? { dropped } : {}),
          ...(rate ? { rate } : {}), ...(duplicate ? { duplicate } : {}) }
      }
      if (dropped.titles || dropped.logistics || dropped.emails) t.dropped = { titles: dropped.titles, logistics: dropped.logistics, ...(dropped.emails ? { emails: dropped.emails } : {}) }
      return Object.keys(t).length ? t : undefined
    },
  }
}

const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null
const statOf = (v: unknown): OleLatencyStat | undefined => {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
  if (!o) return undefined
  const count = num(o.count), p50 = num(o.p50Ms), p95 = num(o.p95Ms), max = num(o.maxMs)
  return count && p50 !== null && p95 !== null && max !== null ? { count, p50Ms: p50, p95Ms: p95, maxMs: max } : undefined
}
const text = (v: unknown, n: number) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, n) : ''

/** a call's saved timing read back defensively (#198); undefined when there is nothing usable */
export function savedTiming(v: unknown): OleCallTiming | undefined {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
  if (!o) return undefined
  const t: OleCallTiming = {}
  const cards = statOf(o.cards)
  if (cards) {
    const c = o.cards as Record<string, unknown>
    const from = statOf(c.fromArrival)
    const bp = c.byPath && typeof c.byPath === 'object' && !Array.isArray(c.byPath) ? c.byPath as Record<string, unknown> : null
    const paths = bp ? Object.fromEntries((['turn', 'fast', 'proactive'] as const).flatMap(k => { const st = statOf(bp[k]); return st ? [[k, st]] : [] })) : {}
    t.cards = { ...cards, within: Math.min(cards.count, num(c.within) ?? 0), ...(from ? { fromArrival: from } : {}), ...(Object.keys(paths).length ? { byPath: paths } : {}) }
  }
  const heard = statOf(o.heard); if (heard) t.heard = heard
  const hb = o.heardBy && typeof o.heardBy === 'object' && !Array.isArray(o.heardBy) ? o.heardBy as Record<string, unknown> : null
  if (hb) {
    const partial = statOf(hb.partial), final = statOf(hb.final)
    if (partial || final) t.heardBy = { ...(partial ? { partial } : {}), ...(final ? { final } : {}) }
  }
  const tu = o.turns && typeof o.turns === 'object' && !Array.isArray(o.turns) ? o.turns as Record<string, unknown> : null
  const tms = tu ? statOf(tu.ms) : undefined
  if (tu && tms && num(tu.count)) {
    const opt = (k: 'first' | 'lookups' | 'model' | 'waited' | 'promptChars' | 'tools' | 'toolChars') => { const st = statOf(tu[k]); return st ? { [k]: st } : {} }
    t.turns = { count: num(tu.count)!, fast: num(tu.fast) ?? 0, failed: num(tu.failed) ?? 0, ms: tms, ...opt('first'), ...opt('lookups'), ...opt('model'), ...opt('waited'), ...opt('promptChars'), ...opt('tools'), ...opt('toolChars') }
  }
  for (const k of ['bullets', 'summary', 'topics'] as const) { const s = statOf(o[k]); if (s) t[k] = s }
  if (Array.isArray(o.mcp)) {
    const list = o.mcp.slice(0, 100).flatMap((m): OleMcpTiming[] => {
      const x = m && typeof m === 'object' && !Array.isArray(m) ? m as Record<string, unknown> : null
      const tool = x ? text(x.tool, 100) : ''
      if (!x || !tool) return []
      return [{ server: text(x.server, 100), tool, calls: num(x.calls) ?? 0, p50Ms: num(x.p50Ms) ?? 0, p95Ms: num(x.p95Ms) ?? 0,
        timeouts: num(x.timeouts) ?? 0, errors: num(x.errors) ?? 0, cacheHits: num(x.cacheHits) ?? 0, storeHits: num(x.storeHits) ?? 0 }]
    })
    if (list.length) t.mcp = list
  }
  const p = o.prefetch && typeof o.prefetch === 'object' ? o.prefetch as Record<string, unknown> : null
  if (p && num(p.calls) !== null && num(p.kept) !== null && num(p.ms) !== null) t.prefetch = { calls: num(p.calls)!, kept: num(p.kept)!, ms: num(p.ms)! }
  const l = o.lookups && typeof o.lookups === 'object' ? o.lookups as Record<string, unknown> : null
  if (l) {
    const ti = l.tiers && typeof l.tiers === 'object' && !Array.isArray(l.tiers) ? l.tiers as Record<string, unknown> : null
    t.lookups = { made: num(l.made) ?? 0, cacheHits: num(l.cacheHits) ?? 0, empty: num(l.empty) ?? 0, dropped: num(l.dropped) ?? 0,
      ...(ti ? { tiers: { local: num(ti.local) ?? 0, index: num(ti.index) ?? 0, docs: num(ti.docs) ?? 0, server: num(ti.server) ?? 0, slow: num(ti.slow) ?? 0 } } : {}) }
  }
  const pr = o.proactive && typeof o.proactive === 'object' && !Array.isArray(o.proactive) ? o.proactive as Record<string, unknown> : null
  if (pr) {
    const tc = statOf(pr.toCard), rw = statOf(pr.rewrite)
    t.proactive = { moments: num(pr.moments) ?? 0, lookups: num(pr.lookups) ?? 0, cacheHits: num(pr.cacheHits) ?? 0, shown: num(pr.shown) ?? 0,
      quiet: num(pr.quiet) ?? 0, capped: num(pr.capped) ?? 0, prefetched: num(pr.prefetched) ?? 0, ...(tc ? { toCard: tc } : {}),
      // counted since the card rewrite and the bullets reply's moments (#198); absent on calls saved before
      ...(num(pr.hinted) !== null ? { hinted: num(pr.hinted)! } : {}), ...(num(pr.rewritten) !== null ? { rewritten: num(pr.rewritten)! } : {}),
      ...(num(pr.verbatim) !== null ? { verbatim: num(pr.verbatim)! } : {}), ...(rw ? { rewrite: rw } : {}),
      // why moments were capped (#198); absent when none was for that reason, and on calls saved before
      ...(num(pr.stale) ? { stale: num(pr.stale)! } : {}), ...(num(pr.full) ? { full: num(pr.full)! } : {}), ...(num(pr.dropped) ? { dropped: num(pr.dropped)! } : {}),
      ...(num(pr.rate) ? { rate: num(pr.rate)! } : {}), ...(num(pr.duplicate) ? { duplicate: num(pr.duplicate)! } : {}) }
  }
  const dr = o.dropped && typeof o.dropped === 'object' && !Array.isArray(o.dropped) ? o.dropped as Record<string, unknown> : null
  if (dr && (num(dr.titles) || num(dr.logistics) || num(dr.emails))) t.dropped = { titles: num(dr.titles) ?? 0, logistics: num(dr.logistics) ?? 0, ...(num(dr.emails) ? { emails: num(dr.emails)! } : {}) }
  return Object.keys(t).length ? t : undefined
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`

/** one log line for a finished call (#198): counts and times only */
export function timingLine(t: OleCallTiming | undefined): string {
  if (!t) return 'ole timing: nothing measured'
  const parts: string[] = []
  if (t.cards) {
    const c = t.cards
    const paths = (['turn', 'fast', 'proactive'] as const).flatMap(k => { const st = c.byPath?.[k]; return st ? [`${k} ${st.count} p50 ${secs(st.p50Ms)}`] : [] })
    parts.push(`cards p50 ${secs(c.p50Ms)} p95 ${secs(c.p95Ms)} (${c.within}/${c.count} within ${secs(CARD_TARGET_MS)})`
      + `${c.fromArrival ? `, from arrival p50 ${secs(c.fromArrival.p50Ms)}` : ''}${paths.length ? `, by ${paths.join(', ')}` : ''}`)
  }
  // by path only when there were early lines (#198): the line reads as before otherwise
  const by = (['partial', 'final'] as const).flatMap(k => { const st = t.heardBy?.[k]; return st && t.heardBy?.partial ? [`${k} ${st.count} p50 ${secs(st.p50Ms)} p95 ${secs(st.p95Ms)}`] : [] })
  if (t.heard || by.length) parts.push(`heard${t.heard ? ` p50 ${secs(t.heard.p50Ms)} p95 ${secs(t.heard.p95Ms)}` : ''}${by.length ? `${t.heard ? ',' : ''} by ${by.join(', ')}` : ''}`)
  if (t.turns) {
    const u = t.turns
    parts.push(`turns ${u.count} (${u.fast} fast${u.failed ? `, ${u.failed} failed` : ''}) p50 ${secs(u.ms.p50Ms)} p95 ${secs(u.ms.p95Ms)}`
      + `${u.first ? `, first bullet p50 ${secs(u.first.p50Ms)}` : ''}${u.lookups ? `, lookups p50 ${secs(u.lookups.p50Ms)}` : ''}`
      + `${u.waited ? `, waited p50 ${secs(u.waited.p50Ms)}` : ''}${u.promptChars ? `, prompt p50 ${(u.promptChars.p50Ms / 1000).toFixed(1)}k chars` : ''}`
      // the tools a turn offered and their schemas' size: what a server added costs every request
      + `${u.tools ? `, tools p50 ${u.tools.p50Ms}${u.toolChars ? ` (${(u.toolChars.p50Ms / 1000).toFixed(1)}k chars)` : ''}` : ''}`)
  }
  if (t.summary) parts.push(`summary p50 ${secs(t.summary.p50Ms)} p95 ${secs(t.summary.p95Ms)}`)
  if (t.topics) parts.push(`topics p50 ${secs(t.topics.p50Ms)}`)
  if (t.mcp?.length) {
    const calls = t.mcp.reduce((n, m) => n + m.calls, 0), timeouts = t.mcp.reduce((n, m) => n + m.timeouts, 0)
    const hits = t.mcp.reduce((n, m) => n + m.cacheHits + m.storeHits, 0)
    const worst = t.mcp.reduce((w, m) => m.p95Ms > w.p95Ms ? m : w, t.mcp[0])
    // the tool's name (a server's own label, never call content) says which lookup to look at (#198)
    const named = t.mcp.length > 1 && worst.p95Ms > 0 ? ` (${worst.tool})` : ''
    const slowest = t.mcp.filter(m => m.timeouts > 0).sort((a, b) => b.timeouts - a.timeouts).slice(0, 3).map(m => `${m.tool} ${m.timeouts}`)
    parts.push(`mcp ${calls} requests, worst p95 ${secs(worst.p95Ms)}${named}, ${timeouts} timeouts${slowest.length && t.mcp.length > 1 ? ` (${slowest.join(', ')})` : ''}, ${hits} local hits`)
  }
  if (t.prefetch) parts.push(`prefetch ${t.prefetch.kept}/${t.prefetch.calls} in ${secs(t.prefetch.ms)}`)
  if (t.lookups) {
    const tr = t.lookups.tiers
    parts.push(`lookups ${t.lookups.made} made, ${t.lookups.cacheHits} cached, ${t.lookups.empty} empty, ${t.lookups.dropped} dropped`
      + `${tr ? `, found ${tr.local} local, ${tr.index} index, ${tr.docs} docs, ${tr.server} server, ${tr.slow} slow` : ''}`)
  }
  if (t.proactive) {
    const p = t.proactive
    const why = [p.stale ? `${p.stale} stale` : '', p.full ? `${p.full} queue full` : '', p.dropped ? `${p.dropped} finder cap` : '',
      p.rate ? `${p.rate} rate` : '', p.duplicate ? `${p.duplicate} duplicate` : ''].filter(Boolean)
    parts.push(`proactive ${p.moments} moments, ${p.lookups} lookups, ${p.cacheHits} reused, ${p.shown} shown, ${p.quiet} quiet, ${p.capped} capped${why.length ? ` (${why.join(', ')})` : ''}, ${p.prefetched} ahead${p.toCard ? `, to card p50 ${secs(p.toCard.p50Ms)}` : ''}`
      + `${p.hinted ? `, ${p.hinted} from the bullets reply` : ''}${p.rewritten || p.verbatim ? `, ${p.rewritten ?? 0} rewritten, ${p.verbatim ?? 0} kept as found` : ''}${p.rewrite ? `, rewrite p50 ${secs(p.rewrite.p50Ms)}` : ''}`)
  }
  // cards that stated no fact (0.1.6): a record's title alone, or scheduling from another call
  if (t.dropped) parts.push(`cards dropped ${t.dropped.titles} title, ${t.dropped.logistics} logistics${t.dropped.emails ? `, ${t.dropped.emails} email` : ''}`)
  return `ole timing: ${parts.join('; ') || 'nothing measured'}`
}
