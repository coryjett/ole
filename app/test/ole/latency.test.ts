// How fast Ole was on a call (#198): percentiles, the per-tool MCP numbers, the saved form read back, the log line.
import { describe, expect, it } from 'vitest'
import { createLatencyRecorder, percentile, savedTiming, timingLine } from '../../src/main/ole/core/latency'

describe('call timing (#198)', () => {
  it('percentiles by nearest rank', () => {
    const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    expect(percentile(s, 0.5)).toBe(5)
    expect(percentile(s, 0.95)).toBe(10)
    expect(percentile([], 0.5)).toBe(0)
  })

  it('cards count the Right now ones against the 5 s target; every bullet counts under bullets', () => {
    const r = createLatencyRecorder()
    expect(r.timing()).toBeUndefined()
    r.card(3000, 1000, true); r.card(7000, 4000, true); r.card(20_000, null, false)
    r.summary(25_000)
    const t = r.timing()!
    expect(t.cards).toMatchObject({ count: 2, within: 1, p50Ms: 3000, p95Ms: 7000, fromArrival: { count: 2, p50Ms: 1000 } })
    expect(t.bullets).toMatchObject({ count: 3, maxMs: 20_000 })
    expect(t.summary).toMatchObject({ count: 1, p50Ms: 25_000 })
  })

  it('MCP per server and tool: latency of finished requests, timeouts, errors and hits apart', () => {
    const r = createLatencyRecorder()
    r.mcp('CRM', 'get_contacts', 'ok', 400)
    r.mcp('CRM', 'get_contacts', 'timeout')
    r.mcp('CRM', 'get_contacts', 'ok', 4000)
    r.mcp('CRM', 'get_contacts', 'error', 100)
    r.mcp('CRM', 'get_contacts', 'cache')
    r.mcp('CRM', 'get_contacts', 'store')
    r.mcp('Docs', 'search_docs', 'ok', 900)
    expect(r.timing()!.mcp).toEqual([
      { server: 'CRM', tool: 'get_contacts', calls: 3, p50Ms: 400, p95Ms: 4000, timeouts: 1, errors: 1, cacheHits: 1, storeHits: 1 },
      { server: 'Docs', tool: 'search_docs', calls: 1, p50Ms: 900, p95Ms: 900, timeouts: 0, errors: 0, cacheHits: 0, storeHits: 0 },
    ])
  })

  it('reads a saved timing back defensively and writes one log line of numbers only', () => {
    const r = createLatencyRecorder()
    r.card(4000, 2000, true); r.mcp('CRM', 'get_contacts', 'ok', 300); r.prefetch({ calls: 6, kept: 5, ms: 812.4 })
    const t = r.timing()!
    expect(savedTiming(JSON.parse(JSON.stringify(t)))).toEqual(t)
    expect(savedTiming({ cards: { count: 'x' }, mcp: [{ server: 'CRM' }], prefetch: { calls: -1 } })).toBeUndefined()
    expect(savedTiming(null)).toBeUndefined()
    const line = timingLine(t)
    expect(line).toBe('ole timing: cards p50 4.0s p95 4.0s (1/1 within 5.0s), from arrival p50 2.0s; mcp 1 requests, worst p95 0.3s, 0 timeouts, 0 local hits; prefetch 5/6 in 0.8s')
    expect(timingLine(undefined)).toBe('ole timing: nothing measured')
  })
})
