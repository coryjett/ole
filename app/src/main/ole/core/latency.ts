// Ole: how fast the live call companion is on a real call (#198). Time from a transcript line to the card it brought,
// how long the running summary and the main topics take to catch up, and per MCP server and tool the lookup latency,
// timeouts and cache hits. Kept in memory during the call and saved with its record (ole-call.json, `timing`).
// Numbers only: never a line, a bullet, a tool's arguments or its result.
import type { OleCallTiming, OleLatencyStat, OleMcpTiming } from './types'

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

export type LatencyRecorder = {
  /** a bullet shown: ms from the line it is about, ms from that line reaching Ole, and whether it is a Right now card */
  card(ms: number, fromArrivalMs: number | null, now: boolean): void
  summary(ms: number): void
  topics(ms: number): void
  mcp(server: string, tool: string, event: McpEvent, ms?: number): void
  prefetch(p: { calls: number; kept: number; ms: number }): void
  /** one lookup through the lookup entry point (finder.ts) */
  lookup(event: 'made' | 'cached' | 'empty' | 'dropped'): void
  /** a proactive lookup event (#198 part 4); for 'shown', ms from the moment to the card; for 'rewrite' and 'verbatim', ms the rewrite took */
  proactive(event: ProactiveEvent, ms?: number): void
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
  const mcp = new Map<string, { server: string; tool: string; ms: number[]; timeouts: number; errors: number; cacheHits: number; storeHits: number }>()
  let prefetch: OleCallTiming['prefetch']
  const lookups = { made: 0, cacheHits: 0, empty: 0, dropped: 0 }
  const proactive = { moments: 0, lookups: 0, cacheHits: 0, shown: 0, quiet: 0, capped: 0, prefetched: 0, hinted: 0, rewritten: 0, verbatim: 0 }
  const toCard: number[] = [], rewrites: number[] = []
  const proactiveKey: Record<ProactiveEvent, keyof typeof proactive> = { moment: 'moments', lookup: 'lookups', cache: 'cacheHits', shown: 'shown', quiet: 'quiet', capped: 'capped', prefetch: 'prefetched',
    hint: 'hinted', rewrite: 'rewritten', verbatim: 'verbatim' }
  return {
    card(ms, fromArrivalMs, now) {
      push(bullets, ms)
      if (!now) return
      push(cards, ms)
      if (fromArrivalMs !== null) push(cardsArrival, fromArrivalMs)
    },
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
      if (event === 'shown' && typeof ms === 'number') push(toCard, ms)
      if ((event === 'rewrite' || event === 'verbatim') && typeof ms === 'number') push(rewrites, ms)
    },
    timing() {
      const t: OleCallTiming = {}
      const c = stat(cards)
      if (c) t.cards = { ...c, within: cards.filter(ms => ms <= CARD_TARGET_MS).length, ...(cardsArrival.length ? { fromArrival: stat(cardsArrival)! } : {}) }
      const b = stat(bullets); if (b) t.bullets = b
      const s = stat(summary); if (s) t.summary = s
      const tp = stat(topics); if (tp) t.topics = tp
      const list: OleMcpTiming[] = [...mcp.values()].map(m => ({ server: m.server, tool: m.tool, calls: m.ms.length,
        p50Ms: Math.round(percentile(m.ms, 0.5)), p95Ms: Math.round(percentile(m.ms, 0.95)), timeouts: m.timeouts, errors: m.errors, cacheHits: m.cacheHits, storeHits: m.storeHits }))
      if (list.length) t.mcp = list
      if (prefetch) t.prefetch = prefetch
      if (lookups.made + lookups.cacheHits + lookups.dropped) t.lookups = { ...lookups }
      if (Object.values(proactive).some(n => n > 0)) { const tc = stat(toCard), rw = stat(rewrites); t.proactive = { ...proactive, ...(tc ? { toCard: tc } : {}), ...(rw ? { rewrite: rw } : {}) } }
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
    t.cards = { ...cards, within: Math.min(cards.count, num(c.within) ?? 0), ...(from ? { fromArrival: from } : {}) }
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
  if (l) t.lookups = { made: num(l.made) ?? 0, cacheHits: num(l.cacheHits) ?? 0, empty: num(l.empty) ?? 0, dropped: num(l.dropped) ?? 0 }
  const pr = o.proactive && typeof o.proactive === 'object' && !Array.isArray(o.proactive) ? o.proactive as Record<string, unknown> : null
  if (pr) {
    const tc = statOf(pr.toCard), rw = statOf(pr.rewrite)
    t.proactive = { moments: num(pr.moments) ?? 0, lookups: num(pr.lookups) ?? 0, cacheHits: num(pr.cacheHits) ?? 0, shown: num(pr.shown) ?? 0,
      quiet: num(pr.quiet) ?? 0, capped: num(pr.capped) ?? 0, prefetched: num(pr.prefetched) ?? 0, ...(tc ? { toCard: tc } : {}),
      // counted since the card rewrite and the bullets reply's moments (#198); absent on calls saved before
      ...(num(pr.hinted) !== null ? { hinted: num(pr.hinted)! } : {}), ...(num(pr.rewritten) !== null ? { rewritten: num(pr.rewritten)! } : {}),
      ...(num(pr.verbatim) !== null ? { verbatim: num(pr.verbatim)! } : {}), ...(rw ? { rewrite: rw } : {}) }
  }
  return Object.keys(t).length ? t : undefined
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`

/** one log line for a finished call (#198): counts and times only */
export function timingLine(t: OleCallTiming | undefined): string {
  if (!t) return 'ole timing: nothing measured'
  const parts: string[] = []
  if (t.cards) parts.push(`cards p50 ${secs(t.cards.p50Ms)} p95 ${secs(t.cards.p95Ms)} (${t.cards.within}/${t.cards.count} within ${secs(CARD_TARGET_MS)})`)
  if (t.summary) parts.push(`summary p50 ${secs(t.summary.p50Ms)} p95 ${secs(t.summary.p95Ms)}`)
  if (t.topics) parts.push(`topics p50 ${secs(t.topics.p50Ms)}`)
  if (t.mcp?.length) {
    const calls = t.mcp.reduce((n, m) => n + m.calls, 0), timeouts = t.mcp.reduce((n, m) => n + m.timeouts, 0)
    const hits = t.mcp.reduce((n, m) => n + m.cacheHits + m.storeHits, 0)
    const worst = Math.max(...t.mcp.map(m => m.p95Ms))
    parts.push(`mcp ${calls} requests, worst p95 ${secs(worst)}, ${timeouts} timeouts, ${hits} local hits`)
  }
  if (t.prefetch) parts.push(`prefetch ${t.prefetch.kept}/${t.prefetch.calls} in ${secs(t.prefetch.ms)}`)
  if (t.lookups) parts.push(`lookups ${t.lookups.made} made, ${t.lookups.cacheHits} cached, ${t.lookups.empty} empty, ${t.lookups.dropped} dropped`)
  if (t.proactive) {
    const p = t.proactive
    parts.push(`proactive ${p.moments} moments, ${p.lookups} lookups, ${p.cacheHits} reused, ${p.shown} shown, ${p.quiet} quiet, ${p.capped} capped, ${p.prefetched} ahead${p.toCard ? `, to card p50 ${secs(p.toCard.p50Ms)}` : ''}`
      + `${p.hinted ? `, ${p.hinted} from the bullets reply` : ''}${p.rewritten || p.verbatim ? `, ${p.rewritten ?? 0} rewritten, ${p.verbatim ?? 0} kept as found` : ''}${p.rewrite ? `, rewrite p50 ${secs(p.rewrite.p50Ms)}` : ''}`)
  }
  return `ole timing: ${parts.join('; ') || 'nothing measured'}`
}
