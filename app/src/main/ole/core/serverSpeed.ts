// Ole: how fast each MCP server answered live lookups on the last calls, for its row in Settings (#198). Kept in the
// host's settings, numbers only: per server and call, when it ended, the request times and the timeouts. Never a
// tool's arguments or results. Bounded: the last SPEED_CALLS calls within SPEED_DAYS, SPEED_SAMPLES times each.
import type { SettingsStore } from './host'
import type { McpEvent } from './latency'
import { percentile } from './latency'

/** calls kept per server */
export const SPEED_CALLS = 5
/** a call older than this no longer counts */
export const SPEED_DAYS = 7
/** request times kept per server and call; a longer call keeps the newest */
export const SPEED_SAMPLES = 100

/** one server on one call */
export type SpeedCall = { at: number; ms: number[]; timeouts: number }
/** a server's speed over its kept calls; p95 is null when no request finished */
export type ServerSpeed = { calls: number; requests: number; p50Ms: number | null; p95Ms: number | null; timeouts: number }

/** a call's live lookups by server, as they happen */
export type SpeedTally = { event(serverId: string, event: McpEvent, ms?: number): void; servers(): Map<string, { ms: number[]; timeouts: number }> }

export function createSpeedTally(): SpeedTally {
  const by = new Map<string, { ms: number[]; timeouts: number }>()
  return {
    event(serverId, event, ms) {
      // answered locally: no request reached the server
      if (!serverId || event === 'cache' || event === 'store') return
      let s = by.get(serverId)
      if (!s) { s = { ms: [], timeouts: 0 }; by.set(serverId, s) }
      if (event === 'timeout') s.timeouts++
      else if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) { s.ms.push(Math.round(ms)); if (s.ms.length > SPEED_SAMPLES) s.ms.shift() }
    },
    servers: () => by,
  }
}

const DAY_MS = 24 * 60 * 60_000
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

/** one server's kept calls, read defensively: recent ones only, newest last, at most SPEED_CALLS */
export function callsOf(v: unknown, now: number): SpeedCall[] {
  if (!Array.isArray(v)) return []
  return v.flatMap((c): SpeedCall[] => {
    const o = c && typeof c === 'object' && !Array.isArray(c) ? c as Record<string, unknown> : null
    if (!o || !isNum(o.at) || now - o.at > SPEED_DAYS * DAY_MS) return []
    const ms = Array.isArray(o.ms) ? o.ms.filter(isNum).slice(-SPEED_SAMPLES).map(Math.round) : []
    return [{ at: o.at, ms, timeouts: isNum(o.timeouts) ? Math.round(o.timeouts) : 0 }]
  }).sort((a, b) => a.at - b.at).slice(-SPEED_CALLS)
}

/** the call's tally added to the kept calls of the servers still configured; a server without a request is left as it was */
export function saveCallSpeed(settings: SettingsStore, tally: SpeedTally, now: number): void {
  const s = settings.get()
  const ids = new Set((s.oleMcpServers ?? []).map(x => x.id))
  const kept = s.oleMcpSpeed && typeof s.oleMcpSpeed === 'object' && !Array.isArray(s.oleMcpSpeed) ? s.oleMcpSpeed : {}
  const next: Record<string, SpeedCall[]> = {}
  for (const id of ids) {
    const calls = callsOf(kept[id], now)
    const t = tally.servers().get(id)
    if (t && (t.ms.length || t.timeouts)) calls.push({ at: now, ms: [...t.ms], timeouts: t.timeouts })
    if (calls.length) next[id] = calls.slice(-SPEED_CALLS)
  }
  settings.patch({ oleMcpSpeed: Object.keys(next).length ? next : undefined })
}

/** a server's speed over its kept calls; null when there are none */
export function speedOf(v: unknown, now: number): ServerSpeed | null {
  const calls = callsOf(v, now)
  if (!calls.length) return null
  const ms = calls.flatMap(c => c.ms)
  return { calls: calls.length, requests: ms.length, p50Ms: ms.length ? Math.round(percentile(ms, 0.5)) : null,
    p95Ms: ms.length ? Math.round(percentile(ms, 0.95)) : null, timeouts: calls.reduce((n, c) => n + c.timeouts, 0) }
}

/** every configured server's speed, by id; a server with no kept calls is left out */
export function speedsOf(settings: { oleMcpServers?: Array<{ id: string }>; oleMcpSpeed?: unknown }, now: number): Record<string, ServerSpeed> {
  const kept = settings.oleMcpSpeed && typeof settings.oleMcpSpeed === 'object' && !Array.isArray(settings.oleMcpSpeed) ? settings.oleMcpSpeed as Record<string, unknown> : {}
  const out: Record<string, ServerSpeed> = {}
  for (const { id } of settings.oleMcpServers ?? []) { const sp = speedOf(kept[id], now); if (sp) out[id] = sp }
  return out
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`

/** a server's row in Settings: "Typical 0.8 s · 2 timeouts in the last 3 calls"; slow: its p95 is over the live timeout */
export function speedText(s: ServerSpeed, liveTimeoutMs: number): { text: string; slow: boolean } {
  const last = s.calls === 1 ? 'the last call' : `the last ${s.calls} calls`
  const typical = s.p50Ms === null ? 'No answers' : `Typical ${secs(s.p50Ms)}`
  const timeouts = s.timeouts ? `${s.timeouts} ${s.timeouts === 1 ? 'timeout' : 'timeouts'}` : 'no timeouts'
  const slow = s.p95Ms !== null && s.p95Ms > liveTimeoutMs
  return { text: `${typical} · ${timeouts} in ${last}${slow ? ` · often slower than the ${secs(liveTimeoutMs)} live limit` : ''}`, slow }
}
