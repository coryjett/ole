// Each MCP server's live lookup speed on its last calls, for its row in Settings (#198): kept bounded, numbers only,
// shown as one short line, and Test says how long listing the tools took.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { callsOf, createSpeedTally, saveCallSpeed, speedOf, speedsOf, speedText, SPEED_CALLS, SPEED_DAYS, SPEED_SAMPLES, type SpeedCall } from '../../src/main/ole/core/serverSpeed'
import { serverHandlers } from '../../src/main/ole/core/settingsHandlers'
import { OleServers, testBadgeText, type OleSettingsApi } from '../../src/renderer/src/ole/OleSettings'
import type { OleSettings, SettingsStore } from '../../src/main/ole/core/host'
import type { OleLiveState, SecretName } from '../../src/main/ole/core/types'
import type { OleHost } from '../../src/main/ole/core/host'

const DAY = 24 * 60 * 60_000
const store = (s: OleSettings): SettingsStore & { s: OleSettings } => {
  const o = { s, get: () => o.s, patch: (p: Partial<OleSettings>) => { o.s = { ...o.s, ...p }; for (const k of Object.keys(p) as Array<keyof OleSettings>) if (p[k] === undefined) delete o.s[k]; return o.s } }
  return o
}
const servers = [{ id: 'alpha', name: 'Alpha', url: 'https://alpha.example/mcp', enabled: true }, { id: 'beta', name: 'Beta', url: 'https://beta.example/mcp', enabled: true }]

describe('the speed tally of one call', () => {
  it('counts server requests and timeouts by server; local answers are not requests', () => {
    const t = createSpeedTally()
    t.event('alpha', 'ok', 800); t.event('alpha', 'error', 3_000); t.event('alpha', 'timeout'); t.event('alpha', 'cache'); t.event('alpha', 'store'); t.event('', 'ok', 5)
    expect(t.servers().get('alpha')).toEqual({ ms: [800, 3_000], timeouts: 1 })
    expect(t.servers().size).toBe(1)
    for (let i = 0; i < SPEED_SAMPLES + 5; i++) t.event('beta', 'ok', i)
    expect(t.servers().get('beta')!.ms).toHaveLength(SPEED_SAMPLES)
    expect(t.servers().get('beta')!.ms[0]).toBe(5)
  })
})

describe('kept across calls, bounded', () => {
  it(`keeps the last ${SPEED_CALLS} calls of each configured server within ${SPEED_DAYS} days`, () => {
    const st = store({ oleMcpServers: servers })
    let now = 10 * DAY
    for (let i = 0; i < SPEED_CALLS + 2; i++) {
      const t = createSpeedTally(); t.event('alpha', 'ok', 100 * (i + 1)); if (i === 0) t.event('alpha', 'timeout')
      saveCallSpeed(st, t, now += 60_000)
    }
    expect(st.s.oleMcpSpeed?.alpha).toHaveLength(SPEED_CALLS)
    expect(st.s.oleMcpSpeed?.alpha?.at(-1)?.ms).toEqual([700])
    // the oldest calls went, and with them the timeout
    expect(speedOf(st.s.oleMcpSpeed?.alpha, now)?.timeouts).toBe(0)
    // a call with no request to beta leaves it out; a week later the calls no longer count
    expect(st.s.oleMcpSpeed?.beta).toBeUndefined()
    expect(speedOf(st.s.oleMcpSpeed?.alpha, now + (SPEED_DAYS + 1) * DAY)).toBeNull()
    // a removed server's numbers go with the next save
    st.s = { ...st.s, oleMcpServers: [servers[1]] }
    const t = createSpeedTally(); t.event('beta', 'ok', 50)
    saveCallSpeed(st, t, now + 1)
    expect(Object.keys(st.s.oleMcpSpeed ?? {})).toEqual(['beta'])
  })

  it('reads hand-edited or broken data defensively', () => {
    expect(callsOf('nope', 0)).toEqual([])
    expect(callsOf([{ at: 5, ms: [1, 'x', -3, 2.4], timeouts: 'many' }, null, { at: 'x' }], 10)).toEqual([{ at: 5, ms: [1, 2], timeouts: 0 }])
    expect(speedsOf({ oleMcpServers: servers, oleMcpSpeed: [] as unknown }, 0)).toEqual({})
  })

  it('p50 and p95 over every kept request; timeouts summed', () => {
    const calls: SpeedCall[] = [{ at: 1, ms: [500, 700, 900], timeouts: 1 }, { at: 2, ms: [600, 4_000], timeouts: 1 }]
    expect(speedOf(calls, 3)).toEqual({ calls: 2, requests: 5, p50Ms: 700, p95Ms: 4_000, timeouts: 2 })
    expect(speedOf([{ at: 1, ms: [], timeouts: 3 }], 2)).toEqual({ calls: 1, requests: 0, p50Ms: null, p95Ms: null, timeouts: 3 })
  })
})

describe('the line on a server row', () => {
  it('typical time and timeouts in the last calls; a p95 over the live timeout is flagged', () => {
    expect(speedText({ calls: 3, requests: 20, p50Ms: 800, p95Ms: 1_900, timeouts: 2 }, 2_500)).toEqual({ text: 'Typical 0.8 s · 2 timeouts in the last 3 calls', slow: false })
    expect(speedText({ calls: 1, requests: 4, p50Ms: 1_200, p95Ms: 6_000, timeouts: 1 }, 2_500)).toEqual({ text: 'Typical 1.2 s · 1 timeout in the last call · often slower than the 2.5 s live limit', slow: true })
    expect(speedText({ calls: 2, requests: 0, p50Ms: null, p95Ms: null, timeouts: 4 }, 2_500).text).toBe('No answers · 4 timeouts in the last 2 calls')
    expect(speedText({ calls: 2, requests: 9, p50Ms: 300, p95Ms: 400, timeouts: 0 }, 2_500).text).toBe('Typical 0.3 s · no timeouts in the last 2 calls')
  })

  const api = (): Pick<OleSettingsApi, 'getServers' | 'setServers' | 'testServer' | 'setSecret' | 'secretStatus' | 'serverSpeed'> => ({
    getServers: vi.fn(async () => servers), setServers: vi.fn(async () => servers), testServer: vi.fn(async () => ({ ok: true, tools: 4 })),
    setSecret: vi.fn(async () => ({})), secretStatus: vi.fn(async () => ({})), serverSpeed: vi.fn(async () => ({ speeds: {}, liveTimeoutMs: 2_500 })),
  })

  it('shows on each server row, muted, and flagged when slow', () => {
    const html = renderToStaticMarkup(createElement(OleServers, { api: api(), initialServers: servers, initialStatus: {},
      initialSpeed: { liveTimeoutMs: 2_500, speeds: { alpha: { calls: 3, requests: 12, p50Ms: 800, p95Ms: 1_500, timeouts: 2 }, beta: { calls: 2, requests: 5, p50Ms: 2_000, p95Ms: 7_000, timeouts: 3 } } } }))
    const row = (id: string) => html.match(new RegExp(`<p data-testid="ole-server-${id}-speed"[^>]*>[^<]*</p>`))?.[0] ?? ''
    expect(row('alpha')).toContain('class="settings-description"')
    expect(row('alpha')).toContain('Typical 0.8 s · 2 timeouts in the last 3 calls')
    expect(row('alpha')).not.toContain('data-slow')
    expect(row('beta')).toContain('data-slow="true"')
    expect(row('beta')).toContain('often slower than the 2.5 s live limit')
  })

  it('a server with no calls yet shows no line', () => {
    const html = renderToStaticMarkup(createElement(OleServers, { api: api(), initialServers: servers, initialStatus: {}, initialSpeed: { liveTimeoutMs: 2_500, speeds: {} } }))
    expect(html).not.toContain('-speed"')
  })
})

describe('Test says how long listing the tools took', () => {
  it('the handler times the listing; the badge shows it', async () => {
    let now = 1_000
    const h = serverHandlers({ settings: store({ oleMcpServers: servers }), secrets: { read: () => null, write: () => {}, remove: () => {} },
      test: async () => { now += 1_234; return { ok: true, tools: 3 } }, now: () => now })
    const r = await h.test('alpha')
    expect(r).toMatchObject({ ok: true, tools: 3, listMs: 1_234 })
    expect(testBadgeText(r)).toBe('Connected: 3 read-only tools · listed in 1.2 s')
    expect(testBadgeText({ ok: true, tools: 1 })).toBe('Connected: 1 read-only tool')
    expect(testBadgeText({ ok: false, tools: 0, error: 'The server rejected the key' })).toBe('The server rejected the key')
    const failed = serverHandlers({ settings: store({ oleMcpServers: servers }), secrets: { read: () => null, write: () => {}, remove: () => {} },
      test: async () => ({ ok: false, tools: 0, error: 'no' }), now: () => now })
    expect(await failed.test('alpha')).not.toHaveProperty('listMs')
  })

  it('the speed handler hands Settings every server with kept calls and the live timeout', () => {
    const h = serverHandlers({ settings: store({ oleMcpServers: servers, oleLiveLookupTimeoutMs: 4_000, oleMcpSpeed: { alpha: [{ at: 100, ms: [300], timeouts: 0 }] } }),
      secrets: { read: () => null, write: () => {}, remove: () => {} }, test: async () => ({ ok: true, tools: 0 }), now: () => 200 })
    expect(h.speed()).toEqual({ liveTimeoutMs: 4_000, speeds: { alpha: { calls: 1, requests: 1, p50Ms: 300, p95Ms: 300, timeouts: 0 } } })
  })
})

vi.mock('../../src/main/ole/core/mcp', async (orig) => {
  const real = await orig<typeof import('../../src/main/ole/core/mcp')>()
  return { ...real, createMcpClient: () => ({
    listTools: async () => [{ name: 'search_items', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } }],
    listPrompts: async () => [], getPrompt: async () => '',
    callTool: async () => 'Item 7: ready',
  }) }
})
const { openaiChat } = vi.hoisted(() => ({ openaiChat: vi.fn(async (req: { messages: Array<{ role: string; content: string | null }> }) => {
  const sys = req.messages[0].content ?? ''
  if (sys.includes('surfacing short context bullets') && !req.messages.some(m => m.role === 'tool'))
    return { role: 'assistant', content: null, tool_calls: [{ id: 'b1', type: 'function', function: { name: 'alpha__search_items', arguments: '{"query":"item seven"}' } }] }
  return { role: 'assistant', content: '{"bullets":[]}' }
}) }))
vi.mock('../../src/main/ole/core/openai', async (orig) => ({ ...(await orig<object>()), openaiChat }))

describe('a call keeps its servers\' speed', () => {
  it('a live lookup that reached the server is kept for Settings when the call ends', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const st = store({ oleAssistant: 'openai', oleMcpServers: [servers[0]] })
    let now = 5_000_000
    const host: OleHost = {
      settings: st, secrets: { read: (n: SecretName) => n === 'openai' ? 'sk-test-123456' : null, write: () => {}, remove: () => {} },
      send: (_s: OleLiveState) => {}, notes: { read: () => '', append: () => {} }, files: {}, genericTitle: () => false,
      clock: { now: () => now, after: () => {}, every: () => {} }, log: { warn: () => {} },
    }
    const s = createOleSession(host, { checkEveryMs: 0, autoEveryMs: 0, housekeepingEveryMs: 0 })
    const ID = '00000000-0000-4000-8000-000000000301'
    // the briefing lists the server's tools
    await s.handlers.prepare({ meetingTitle: 'Weekly sync' })
    s.meetingStarted({ id: ID, title: 'Weekly sync' })
    await vi.waitFor(() => expect(s.handlers.state().meetingId).toBe(ID))
    s.segment({ meetingId: ID, track: 'them', text: 'is item seven ready to ship?', startMs: 0 })
    await vi.waitFor(() => expect(openaiChat.mock.calls.some(c => c[0].messages.some(m => m.role === 'tool' && m.content === 'Item 7: ready'))).toBe(true))
    now += 1_000
    s.meetingStopped(ID)
    expect(st.s.oleMcpSpeed?.alpha).toEqual([expect.objectContaining({ at: now, timeouts: 0 })])
    expect(st.s.oleMcpSpeed?.alpha?.[0].ms.length).toBeGreaterThan(0)
  })
})
