// MCP during a call, only on a miss and fast (#198): store first, then the call's and the account's cache, then the
// server with a short timeout; a slow server never blocks, and its late result is cached and handed over.
import { describe, expect, it, vi } from 'vitest'
import { createLiveLookup, liveTimeoutOf, LIVE_TIMEOUT_MS, QUICK_TIMEOUT_MS, SLOW_RESULT, CALL_TTL_MS, ACCOUNT_TTL_MS } from '../../src/main/ole/core/liveLookup'
import { createLatencyRecorder } from '../../src/main/ole/core/latency'
import type { LocalStore, OleTool } from '../../src/main/ole/core/types'

const tool = (name: string): OleTool => ({ name: `src__${name}`, serverId: 'src', serverName: 'Source', tool: name, description: '', parameters: { type: 'object' } })
const TOOLS = [tool('get_people'), tool('get_projects')]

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
    const store: LocalStore = { builtAt: 0, entries: [{ name: 'src__get_people', server: 'Source', tool: 'get_people', args: { org_id: 'A1' }, result: 'Dana, CTO', at: 0 }], prefetch: { calls: 1, kept: 1, ms: 5 } }
    const rec = createLatencyRecorder()
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => store, account: () => 'Acme', recorder: () => rec })
    // key order and spacing in values do not matter
    expect(await live.call('src__get_people', '{ "org_id": " A1 " }')).toBe('Dana, CTO')
    expect(call).not.toHaveBeenCalled()
    // case does: another record's id never gets this one's answer
    expect(await live.call('src__get_people', '{"org_id":"a1"}')).toBe('from server')
    expect(rec.timing()?.mcp).toEqual([expect.objectContaining({ server: 'Source', tool: 'get_people', storeHits: 1, calls: 1 })])
  })

  it('caches per call and per account, each with its own lifetime', async () => {
    const time = fakeTime()
    const call = vi.fn(async () => 'deal: renewal')
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => null, account: () => 'Acme', now: time.now, after: time.after })
    const args = '{"org_id":"A1"}'
    await live.call('src__get_projects', args)
    await live.call('src__get_projects', args)
    expect(call).toHaveBeenCalledTimes(1)
    // a new call drops the call cache, the account cache still answers
    live.newCall()
    time.advance(CALL_TTL_MS + 1)
    await live.call('src__get_projects', args)
    expect(call).toHaveBeenCalledTimes(1)
    // past the account's lifetime it is asked again
    time.advance(ACCOUNT_TTL_MS)
    await live.call('src__get_projects', args)
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('never caches a failure', async () => {
    const call = vi.fn(async () => 'error: the server timed out')
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => null, account: () => null })
    await live.call('src__get_people', '{}')
    await live.call('src__get_people', '{}')
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('a slow server returns "source was slow" at the timeout, then the late result is cached and handed over', async () => {
    const time = fakeTime()
    const slow = deferred()
    const call = vi.fn(() => slow.promise)
    const rec = createLatencyRecorder()
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => null, account: () => 'Acme', now: time.now, after: time.after, recorder: () => rec })
    const args = '{"org_id":"A1"}'
    const first = live.call('src__get_people', args)
    expect(live.late('src__get_people', args)).toBeUndefined()
    time.advance(LIVE_TIMEOUT_MS)
    expect(await first).toBe(SLOW_RESULT)
    const late = live.late('src__get_people', args)
    expect(late).toBeInstanceOf(Promise)
    time.advance(1500)
    slow.resolve('Dana, CTO')
    expect(await late).toBe('Dana, CTO')
    // cached now: no second request, and no late one left
    expect(await live.call('src__get_people', args)).toBe('Dana, CTO')
    expect(call).toHaveBeenCalledTimes(1)
    expect(live.late('src__get_people', args)).toBeUndefined()
    const m = rec.timing()!.mcp![0]
    expect(m).toMatchObject({ timeouts: 1, calls: 1, cacheHits: 1, p50Ms: 4000 })
  })

  it('identical lookups in flight share one request; different ones run in parallel', async () => {
    const pending: Array<ReturnType<typeof deferred>> = []
    const call = vi.fn(() => { const d = deferred(); pending.push(d); return d.promise })
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => null, account: () => null, after: () => {} })
    const a = live.call('src__get_people', '{"org_id":"A1"}')
    const b = live.call('src__get_people', '{ "org_id": "A1" }')
    const c = live.call('src__get_projects', '{"org_id":"A1"}')
    expect(call).toHaveBeenCalledTimes(2)
    pending.forEach((d, i) => d.resolve(`r${i}`))
    expect(await Promise.all([a, b, c])).toEqual(['r0', 'r0', 'r1'])
  })

  it('Stop rejects the caller at once and leaves the shared request running for others', async () => {
    const d = deferred()
    const call = vi.fn(() => d.promise)
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => null, account: () => null, after: () => {} })
    const ac = new AbortController()
    const stopped = live.call('src__get_people', '{}', { signal: ac.signal })
    const other = live.call('src__get_people', '{}')
    ac.abort(new Error('stopped'))
    await expect(stopped).rejects.toThrow('stopped')
    d.resolve('ok')
    expect(await other).toBe('ok')
  })

  it('ids that differ only in case are different records in every cache', async () => {
    const call = vi.fn(async (_n: string, a: string) => `for ${JSON.parse(a).org_id}`)
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => null, account: () => 'Acme' })
    expect(await live.call('src__get_people', '{"org_id":"ab"}')).toBe('for ab')
    expect(await live.call('src__get_people', '{"org_id":"AB"}')).toBe('for AB')
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('a slow result from an earlier call is dropped: it never lands in the next call or another account', async () => {
    const time = fakeTime()
    const pending: Array<ReturnType<typeof deferred>> = []
    const call = vi.fn(() => { const d = deferred(); pending.push(d); return d.promise })
    let account = 'Acme'
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => null, account: () => account, now: time.now, after: time.after })
    const args = '{"org_id":"A1"}'
    const first = live.call('src__get_people', args)
    time.advance(LIVE_TIMEOUT_MS)
    expect(await first).toBe(SLOW_RESULT)
    // the call ends and the next one, for another account, starts before the old request answers
    live.newCall(); account = 'Globex'
    expect(live.late('src__get_people', args)).toBeUndefined()
    pending[0].resolve('Acme contacts')
    await Promise.resolve(); await Promise.resolve()
    const again = live.call('src__get_people', args)
    expect(call).toHaveBeenCalledTimes(2)
    pending[1].resolve('Globex contacts')
    expect(await again).toBe('Globex contacts')
    // and back on the first account, nothing of the dropped request was cached either
    account = 'Acme'
    void live.call('src__get_people', args)
    expect(call).toHaveBeenCalledTimes(3)
  })

  it('a result is cached for the account it was asked for, even when the call switches record meanwhile', async () => {
    const d = deferred()
    const call = vi.fn(() => d.promise)
    let account = 'Acme'
    const live = createLiveLookup({ call, tools: () => TOOLS, store: () => null, account: () => account, after: () => {} })
    const asked = live.call('src__get_people', '{"org_id":"A1"}')
    account = 'Globex'
    d.resolve('Acme contacts')
    expect(await asked).toBe('Acme contacts')
    call.mockImplementation(async () => 'Globex contacts')
    expect(await live.call('src__get_people', '{"org_id":"A1"}')).toBe('Globex contacts')
    account = 'Acme'
    expect(await live.call('src__get_people', '{"org_id":"A1"}')).toBe('Acme contacts')
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('the timeout setting is clamped, and 2.5 s by default', () => {
    expect(liveTimeoutOf({})).toBe(2500)
    expect(liveTimeoutOf({ oleLiveLookupTimeoutMs: 'fast' })).toBe(2500)
    expect(liveTimeoutOf({ oleLiveLookupTimeoutMs: 50 })).toBe(500)
    expect(liveTimeoutOf({ oleLiveLookupTimeoutMs: 60_000 })).toBe(10_000)
    expect(liveTimeoutOf({ oleLiveLookupTimeoutMs: 1800 })).toBe(1800)
  })
})

// #198 (alpha.54 call: a slow search tool, p95 3.1 s, 3 timeouts): a lookup a card waits on gets a shorter budget
describe('quick lookups (#198)', () => {
  it('a quick lookup gives the server 1.5 s, then the late path; a plain one keeps the setting', async () => {
    expect(QUICK_TIMEOUT_MS).toBe(1_500)
    const time = fakeTime()
    const slow = deferred()
    const call = vi.fn(() => slow.promise)
    const rec = createLatencyRecorder()
    const live = createLiveLookup({ call, tools: () => [tool('search_calls')], store: () => null, account: () => 'Acme', now: time.now, after: time.after, recorder: () => rec })
    let quick: string | undefined, plain: string | undefined
    void live.call('src__search_calls', '{"query":"a"}', { quick: true }).then(r => { quick = r })
    void live.call('src__search_calls', '{"query":"b"}').then(r => { plain = r })
    time.advance(QUICK_TIMEOUT_MS - 1)
    await Promise.resolve()
    expect(quick).toBeUndefined()
    time.advance(1)
    await vi.waitFor(() => expect(quick).toBe(SLOW_RESULT))
    expect(plain).toBeUndefined()
    // the late path is the same as for any timeout: the result comes and is cached
    const late = live.late('src__search_calls', '{"query":"a"}')
    expect(late).toBeDefined()
    time.advance(LIVE_TIMEOUT_MS - QUICK_TIMEOUT_MS)
    await vi.waitFor(() => expect(plain).toBe(SLOW_RESULT))
    slow.resolve('call notes: renewal')
    await expect(late).resolves.toBe('call notes: renewal')
    expect(await live.call('src__search_calls', '{"query":"a"}', { quick: true })).toBe('call notes: renewal')
    expect(rec.timing()?.mcp?.[0]).toMatchObject({ tool: 'search_calls', timeouts: 2 })
  })

  it('never longer than the setting: a setting under 1.5 s wins', async () => {
    const time = fakeTime()
    const live = createLiveLookup({ call: () => new Promise<string>(() => {}), tools: () => [tool('search_calls')], store: () => null, account: () => null, now: time.now, after: time.after, timeoutMs: () => 800 })
    let got: string | undefined
    void live.call('src__search_calls', '{"query":"a"}', { quick: true }).then(r => { got = r })
    time.advance(800)
    await vi.waitFor(() => expect(got).toBe(SLOW_RESULT))
  })

  it('a replay may set the quick budget (#198 grid); never longer than the setting', async () => {
    const time = fakeTime()
    const live = createLiveLookup({ call: () => new Promise<string>(() => {}), tools: () => [tool('search_calls')], store: () => null, account: () => null,
      now: time.now, after: time.after, quickTimeoutMs: 800, timeoutMs: () => 600 })
    let quick: string | undefined
    void live.call('src__search_calls', '{"query":"a"}', { quick: true }).then(r => { quick = r })
    time.advance(599)
    await Promise.resolve()
    expect(quick).toBeUndefined()
    time.advance(1)
    await vi.waitFor(() => expect(quick).toBe(SLOW_RESULT))
  })
})
