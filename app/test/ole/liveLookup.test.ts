// MCP during a call, only on a miss and fast (#198): store first, then the call's and the account's cache, then the
// server with a short timeout; a slow server never blocks, and its late result is cached and handed over.
import { describe, expect, it, vi } from 'vitest'
import { createLiveLookup, liveTimeoutOf, LIVE_TIMEOUT_MS, SLOW_RESULT, CALL_TTL_MS, ACCOUNT_TTL_MS } from '../../src/main/ole/core/liveLookup'
import { createLatencyRecorder } from '../../src/main/ole/core/latency'
import type { LocalStore, OleTool } from '../../src/main/ole/core/types'

const tool = (name: string): OleTool => ({ name: `crm__${name}`, serverId: 'crm', serverName: 'CRM', tool: name, description: '', parameters: { type: 'object' } })
const TOOLS = [tool('get_contacts'), tool('get_opportunities')]

/** a fake clock and timer: timers fire only when the test moves the clock */
function fakeTime() {
  let t = 0
  const timers: Array<{ at: number; fn: () => void }> = []
  return {
    now: () => t,
    after: (ms: number, fn: () => void) => { timers.push({ at: t + ms, fn }) },
    advance(ms: number) { t += ms; for (const x of timers.filter(x => x.at <= t)) { timers.splice(timers.indexOf(x), 1); x.fn() } },
  }
}

function deferred() {
  let resolve!: (v: string) => void
  const promise = new Promise<string>(r => { resolve = r })
  return { promise, resolve }
}

describe('live lookups (#198)', () => {
  it('answer from the local store without any request, and count it as a store hit', async () => {
    const call = vi.fn(async () => 'from server')
    const store: LocalStore = { builtAt: 0, entries: [{ name: 'crm__get_contacts', server: 'CRM', tool: 'get_contacts', args: { account_id: 'A1' }, result: 'Dana, CTO', at: 0 }], prefetch: { calls: 1, kept: 1, ms: 5 } }
    const rec = createLatencyRecorder()
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => store, account: () => 'Acme', recorder: () => rec })
    // key order and case in values do not matter
    expect(await live.call('crm__get_contacts', '{"account_id":"a1"}')).toBe('Dana, CTO')
    expect(call).not.toHaveBeenCalled()
    expect(rec.timing()?.mcp).toEqual([expect.objectContaining({ server: 'CRM', tool: 'get_contacts', storeHits: 1, calls: 0 })])
  })

  it('caches per call and per account, each with its own lifetime', async () => {
    const time = fakeTime()
    const call = vi.fn(async () => 'deal: renewal')
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => null, account: () => 'Acme', now: time.now, after: time.after })
    const args = '{"account_id":"A1"}'
    await live.call('crm__get_opportunities', args)
    await live.call('crm__get_opportunities', args)
    expect(call).toHaveBeenCalledTimes(1)
    // a new call drops the call cache, the account cache still answers
    live.newCall()
    time.advance(CALL_TTL_MS + 1)
    await live.call('crm__get_opportunities', args)
    expect(call).toHaveBeenCalledTimes(1)
    // past the account's lifetime it is asked again
    time.advance(ACCOUNT_TTL_MS)
    await live.call('crm__get_opportunities', args)
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('never caches a failure', async () => {
    const call = vi.fn(async () => 'error: the server timed out')
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => null, account: () => null })
    await live.call('crm__get_contacts', '{}')
    await live.call('crm__get_contacts', '{}')
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('a slow server returns "source was slow" at the timeout, then the late result is cached and handed over', async () => {
    const time = fakeTime()
    const slow = deferred()
    const call = vi.fn(() => slow.promise)
    const rec = createLatencyRecorder()
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => null, account: () => 'Acme', now: time.now, after: time.after, recorder: () => rec })
    const args = '{"account_id":"A1"}'
    const first = live.call('crm__get_contacts', args)
    expect(live.late('crm__get_contacts', args)).toBeUndefined()
    time.advance(LIVE_TIMEOUT_MS)
    expect(await first).toBe(SLOW_RESULT)
    const late = live.late('crm__get_contacts', args)
    expect(late).toBeInstanceOf(Promise)
    time.advance(1500)
    slow.resolve('Dana, CTO')
    expect(await late).toBe('Dana, CTO')
    // cached now: no second request, and no late one left
    expect(await live.call('crm__get_contacts', args)).toBe('Dana, CTO')
    expect(call).toHaveBeenCalledTimes(1)
    expect(live.late('crm__get_contacts', args)).toBeUndefined()
    const m = rec.timing()!.mcp![0]
    expect(m).toMatchObject({ timeouts: 1, calls: 1, cacheHits: 1, p50Ms: 4000 })
  })

  it('identical lookups in flight share one request; different ones run in parallel', async () => {
    const pending: Array<ReturnType<typeof deferred>> = []
    const call = vi.fn(() => { const d = deferred(); pending.push(d); return d.promise })
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => null, account: () => null, after: () => {} })
    const a = live.call('crm__get_contacts', '{"account_id":"A1"}')
    const b = live.call('crm__get_contacts', '{ "account_id": "A1" }')
    const c = live.call('crm__get_opportunities', '{"account_id":"A1"}')
    expect(call).toHaveBeenCalledTimes(2)
    pending.forEach((d, i) => d.resolve(`r${i}`))
    expect(await Promise.all([a, b, c])).toEqual(['r0', 'r0', 'r1'])
  })

  it('Stop rejects the caller at once and leaves the shared request running for others', async () => {
    const d = deferred()
    const call = vi.fn(() => d.promise)
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => null, account: () => null, after: () => {} })
    const ac = new AbortController()
    const stopped = live.call('crm__get_contacts', '{}', { signal: ac.signal })
    const other = live.call('crm__get_contacts', '{}')
    ac.abort(new Error('stopped'))
    await expect(stopped).rejects.toThrow('stopped')
    d.resolve('ok')
    expect(await other).toBe('ok')
  })

  it('the timeout setting is clamped, and 2.5 s by default', () => {
    expect(liveTimeoutOf({})).toBe(2500)
    expect(liveTimeoutOf({ oleLiveLookupTimeoutMs: 'fast' })).toBe(2500)
    expect(liveTimeoutOf({ oleLiveLookupTimeoutMs: 50 })).toBe(500)
    expect(liveTimeoutOf({ oleLiveLookupTimeoutMs: 60_000 })).toBe(10_000)
    expect(liveTimeoutOf({ oleLiveLookupTimeoutMs: 1800 })).toBe(1800)
  })
})
