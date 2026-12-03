// Ole: MCP during a call, only on a miss and fast (#198). Every live lookup (bullets, Go deeper, the chat) asks the
// call's local store first (prefetch.ts), then the call's cache, then the account's cache (kept across calls and
// briefings for the same record), and only then a server. A server request gets a short timeout (2.5 s by default,
// `oleLiveLookupTimeoutMs`): when it fires the caller gets a "source was slow" result at once and goes on from local
// data, while the request keeps running; its result lands in the caches, and `late()` hands the caller a promise of
// it so the card can be filled in. Identical requests in flight share one. Every lookup is measured (latency.ts).
import type { LocalStore, OleTool } from './types'
import type { CallToolFn } from './bullets'
import type { SourceCall } from './meetingSource'
import type { LatencyRecorder } from './latency'
import { exactKey } from './callKey'
import { fromStore, usable } from './prefetch'
import { knowledgeKindOf, type KnowledgeCache } from './knowledge'

/** the per-request timeout during a call when the settings name none */
export const LIVE_TIMEOUT_MS = 2_500
export const LIVE_TIMEOUT_MIN_MS = 500
export const LIVE_TIMEOUT_MAX_MS = 10_000
/** how long a request that timed out may keep running for its late result */
export const LATE_TIMEOUT_MS = 15_000
/** a call's cached lookups stay this long */
export const CALL_TTL_MS = 10 * 60_000
/** an account's cached lookups stay this long, across calls and briefings */
export const ACCOUNT_TTL_MS = 30 * 60_000
/** entries kept per cache; the oldest go first */
const CACHE_MAX = 200
/** accounts whose caches are kept */
const ACCOUNTS_MAX = 20

/** what a lookup that timed out returns: the model answers from what it has, and the detail follows */
export const SLOW_RESULT = 'not answered yet: the source is slow. Answer from the briefing and the local records; the detail will follow.'

/** the setting, clamped; the default when it is missing or not a number */
export function liveTimeoutOf(settings: { oleLiveLookupTimeoutMs?: unknown }): number {
  const v = settings.oleLiveLookupTimeoutMs
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(LIVE_TIMEOUT_MAX_MS, Math.max(LIVE_TIMEOUT_MIN_MS, Math.round(v))) : LIVE_TIMEOUT_MS
}

export type LiveLookup = {
  /** a CallToolFn: the answer as text, from the store, a cache or the server; SLOW_RESULT when the server is slow */
  call: CallToolFn
  /** the result of a lookup that timed out and is still running; undefined when there is none (it finished, or never timed out) */
  late(name: string, argsJson: string): Promise<string> | undefined
  /** a new call: its own cache starts empty (the account's stays) */
  newCall(): void
}

type Cached = { result: string; at: number }

export function createLiveLookup(o: {
  /** the tool runner: one request to the server that offers the tool; failures come back as `error: ...` text */
  call: SourceCall
  tools: () => readonly OleTool[]
  /** the call's local store, null when the briefing has none */
  store: () => LocalStore | null | undefined
  /** the call's record, the key of the account cache; null on a call with no matched record */
  account: () => string | null
  now?: () => number
  /** the timer the timeout waits on (the host's clock in the app; tests pass their own) */
  after?: (ms: number, fn: () => void) => void
  timeoutMs?: () => number
  recorder?: () => LatencyRecorder | null
  callTtlMs?: number
  accountTtlMs?: number
  /** the shared cache of docs, release notes and issues (knowledge.ts): asked before the server, filled after it */
  knowledge?: () => KnowledgeCache | null
  /** the servers the person marked as knowledge: only their tools may share results across accounts */
  knowledgeServers?: () => ReadonlySet<string>
}): LiveLookup {
  const now = o.now ?? Date.now
  const after = o.after ?? ((ms: number, fn: () => void) => { setTimeout(fn, ms) })
  const callTtl = o.callTtlMs ?? CALL_TTL_MS, accountTtl = o.accountTtlMs ?? ACCOUNT_TTL_MS
  let callCache = new Map<string, Cached>()
  /** bumped on every new call: a request from an earlier call never writes into this one's caches */
  let generation = 0
  const accounts = new Map<string, Map<string, Cached>>()
  /** requests running now, by key: an identical lookup waits on the same one */
  const inflight = new Map<string, Promise<string>>()
  /** requests that timed out and are still running, by key */
  const lateOnes = new Map<string, Promise<string>>()

  const put = (cache: Map<string, Cached>, key: string, result: string) => {
    cache.delete(key)
    cache.set(key, { result, at: now() })
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!)
  }
  const fresh = (c: Cached | undefined, ttl: number) => c && now() - c.at <= ttl ? c.result : undefined
  const accountOf = () => o.account()?.trim().toLowerCase() || null
  const accountCache = (a: string | null, create: boolean): Map<string, Cached> | null => {
    if (!a) return null
    let m = accounts.get(a)
    if (!m && create) {
      m = new Map()
      accounts.set(a, m)
      if (accounts.size > ACCOUNTS_MAX) accounts.delete(accounts.keys().next().value!)
    }
    return m ?? null
  }
  const describe = (name: string) => {
    const t = o.tools().find(x => x.name === name)
    return { server: t?.serverName ?? name.split('__')[0] ?? '', tool: t?.tool ?? name }
  }
  const record = (name: string, event: Parameters<LatencyRecorder['mcp']>[2], ms?: number) => {
    try { const { server, tool } = describe(name); o.recorder?.()?.mcp(server, tool, event, ms) } catch { /* measuring never breaks a lookup */ }
  }

  /** one server request, shared by every caller of the same lookup; never cancelled by one of them (Stop races it instead) */
  const request = (name: string, argsJson: string, key: string): Promise<string> => {
    const running = inflight.get(key)
    if (running) return running
    const started = now()
    // where its result may go is decided now: the call and the account it was asked for, never the ones current when it ends
    const gen = generation, cache = callCache, account = accountOf()
    let p: Promise<string>
    try { p = Promise.resolve(o.call(name, argsJson, { timeoutMs: LATE_TIMEOUT_MS })) } catch (e) { p = Promise.reject(e) }
    const done = p.then(result => {
      const ok = usable(result)
      record(name, ok || !/^error:/i.test(result.trim()) ? 'ok' : 'error', now() - started)
      if (ok && gen === generation) { put(cache, key, result); const a = accountCache(account, true); if (a) put(a, key, result) }
      // not about a customer: shared with every later call, whatever its account (a dropped call's result too)
      if (ok) shareKnowledge(name, argsJson, result)
      return result
    }, e => { record(name, 'error', now() - started); throw e })
    const tracked = done.finally(() => { inflight.delete(key); lateOnes.delete(key) })
    tracked.catch(() => {})
    inflight.set(key, tracked)
    return tracked
  }

  const knowledgeOf = (name: string) => {
    const t = o.tools().find(x => x.name === name)
    const kind = t && o.knowledge ? knowledgeKindOf(t, o.knowledgeServers?.() ?? new Set()) : null
    return kind && t ? { t, kind } : null
  }
  const shareKnowledge = (name: string, argsJson: string, result: string) => {
    const k = knowledgeOf(name)
    if (!k) return
    try {
      const args = argsJson?.trim() ? JSON.parse(argsJson) as Record<string, unknown> : {}
      o.knowledge?.()?.put({ name, server: k.t.serverName, tool: k.t.tool, args, result, kind: k.kind })
    } catch { /* a cache that can't take it never breaks a lookup */ }
  }

  return {
    async call(name, argsJson, opts) {
      let args: unknown
      try { args = argsJson?.trim() ? JSON.parse(argsJson) : {} } catch { return o.call(name, argsJson, opts) }
      // the account is part of every cache key: a call that switches record mid-call never reads the other's answers
      const key = `${accountOf() ?? ''}\0${exactKey(name, args)}`
      const local = fromStore(o.store(), name, args)
      if (local !== undefined) { record(name, 'store'); return local }
      const cached = fresh(callCache.get(key), callTtl) ?? fresh(accountCache(accountOf(), false)?.get(key), accountTtl)
      if (cached !== undefined) { record(name, 'cache'); return cached }
      if (knowledgeOf(name) && args && typeof args === 'object' && !Array.isArray(args)) {
        let shared: string | undefined
        try { shared = o.knowledge?.()?.get(name, args as Record<string, unknown>) } catch { shared = undefined }
        if (shared !== undefined) { record(name, 'cache'); put(callCache, key, shared); return shared }
      }
      opts?.signal?.throwIfAborted()
      const req = request(name, argsJson, key)
      const ms = o.timeoutMs?.() ?? LIVE_TIMEOUT_MS
      let settled = false
      const timedOut = new Promise<string>(resolve => after(ms, () => {
        if (settled) return
        record(name, 'timeout')
        lateOnes.set(key, req)
        resolve(SLOW_RESULT)
      }))
      const racers = [req, timedOut]
      const signal = opts?.signal
      if (signal) racers.push(new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })))
      try { return await Promise.race(racers) } finally { settled = true }
    },
    late(name, argsJson) {
      let args: unknown
      try { args = argsJson?.trim() ? JSON.parse(argsJson) : {} } catch { return undefined }
      return lateOnes.get(`${accountOf() ?? ''}\0${exactKey(name, args)}`)
    },
    // requests of the call before keep running but are never shared with, cached in or handed to this one
    newCall() { generation++; callCache = new Map(); inflight.clear(); lateOnes.clear() },
  }
}
