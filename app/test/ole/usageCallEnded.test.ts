// A finished call reaches the host's usage hook as one call_ended event (core/usage.ts): counts and timings only.
import { describe, expect, it, vi } from 'vitest'
import type { OleHost, OleSettings } from '../../src/main/ole/core/host'
import type { OleLiveState, SecretName } from '../../src/main/ole/core/types'
import { validateUsage, type UsageEvent } from '../../src/main/ole/core/usage'

vi.mock('../../src/main/ole/core/mcp', async (orig) => {
  const real = await orig<typeof import('../../src/main/ole/core/mcp')>()
  return { ...real, createMcpClient: () => ({ listTools: async () => [{ name: 'search_accounts', inputSchema: { type: 'object' } }], listPrompts: async () => [], getPrompt: async () => '', callTool: async () => '[]' }) }
})
let actCards = false
const openaiChat = vi.fn(async (req: { messages: Array<{ role: string; content: string }> }) => {
  const sys = req.messages[0].content
  if (sys.includes('surfacing short context bullets')) return { role: 'assistant', content: JSON.stringify({ bullets: [{ text: 'Renewal is in March', source: 'opportunity: Renewal', ...(actCards ? { act: true, type: 'say' } : {}) }] }) }
  if (sys.includes('question the user typed')) return { role: 'assistant', content: JSON.stringify({ answer: 'March.', source: 'opportunity: Renewal' }) }
  return { role: 'assistant', content: '## Before you join\n- x' }
})
vi.mock('../../src/main/ole/core/openai', async (orig) => ({ ...(await orig<object>()), openaiChat }))

const ID = '00000000-0000-4000-8000-000000000007'

function memoryHost() {
  let settings: OleSettings = { oleAssistant: 'openai', oleMcpServers: [{ id: 'crm', name: 'CRM', url: 'https://crm.example/mcp', enabled: true }] }
  const secrets = new Map<SecretName, string>([['openai', 'sk-test-123456']])
  const saved = new Map<string, unknown>()
  const timers: Array<{ ms: number; every: boolean }> = []
  const sent: OleLiveState[] = []
  const appended: string[] = []
  const host: OleHost = {
    settings: { get: () => settings, patch: (p) => (settings = { ...settings, ...p }) },
    secrets: { read: (n) => secrets.get(n) ?? null, write: (n, v) => { if (v) secrets.set(n, v); else secrets.delete(n) }, remove: (n) => { secrets.delete(n) } },
    send: (s) => { sent.push(s) },
    notes: { read: () => 'my notes', append: (_id, md) => { appended.push(md) } },
    files: {
      saveBullets: (id, b) => saved.set(`bullets:${id}`, b), loadBullets: (id) => (saved.get(`bullets:${id}`) as never) ?? [],
      saveBriefing: (id, t) => saved.set(`briefing:${id}`, t), loadBriefing: (id) => (saved.get(`briefing:${id}`) as string) ?? '',
    },
    genericTitle: (t) => /^(meeting|zoom call)$/i.test(t.trim()),
    clock: { now: () => Date.now(), after: (ms) => { timers.push({ ms, every: false }) }, every: (ms) => { timers.push({ ms, every: true }) } },
    log: { warn: () => {} },
  }
  return { host, saved, timers, sent, appended, settings: () => settings }
}

describe('call_ended from the core session', () => {
  it('a finished call gives one allowlisted event with its counts and ratings, and no text', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const m = memoryHost()
    const events: UsageEvent[] = []
    m.host.usage = (e) => { events.push(e) }
    const s = createOleSession(m.host, { summaryEveryMs: 0 })
    s.meetingStarted({ id: ID, title: 'Acme renewal' })
    s.segment({ meetingId: ID, track: 'them', text: 'when is the renewal again', startMs: 0 })
    await vi.waitFor(() => expect(s.handlers.state().bullets).toHaveLength(1), { timeout: 3000 })
    s.handlers.rate(s.handlers.state().bullets[0].id, 'up')
    s.meetingStopped(ID)
    expect(events.map(e => e.event)).toEqual(['call_ended'])
    const e = events[0]
    expect(() => validateUsage(e as never)).not.toThrow()
    expect(e.properties).toMatchObject({ duration_bucket: 'under_5m', card_count: 1, helpful_count: 1, not_helpful_count: 0, mcp_servers: 1, assistant_mode: 'openai' })
    const json = JSON.stringify(e)
    for (const leak of ['Acme', 'renewal', 'Renewal', 'CRM', 'crm.example', 'search_accounts', ID]) expect(json).not.toContain(leak)
  })

  it('pins, Go deeper and chat questions are counted; the first Right now card\'s call time; the briefing as it stood', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const { DEEPER_PREFIX } = await import('../../src/main/ole/core/finder')
    const m = memoryHost()
    const events: UsageEvent[] = []
    m.host.usage = (e) => { events.push(e) }
    actCards = true
    const s = createOleSession(m.host, { summaryEveryMs: 0 })
    s.meetingStarted({ id: ID, title: 'Acme renewal' })
    const started = Date.now()
    s.segment({ meetingId: ID, track: 'them', text: 'when is the renewal again', startMs: 0 })
    await vi.waitFor(() => expect(s.handlers.state().bullets).toHaveLength(1), { timeout: 3000 })
    s.handlers.pin(s.handlers.state().bullets[0].id, true)
    await s.handlers.ask('when does it renew?', 'r1', ID)
    await s.handlers.ask(`${DEEPER_PREFIX}Renewal. It came from opportunity: Renewal`, 'r2', ID)
    await s.handlers.chat('and who signs it?', 'r3', ID)
    // the person picks who the call is with
    s.handlers.chooseSubject('Someone')
    expect(s.handlers.state().bullets[0].act).toBe(true)
    const shownBy = Date.now() - started
    s.meetingStopped(ID)
    const e = events.find(x => x.event === 'call_ended')!
    expect(() => validateUsage(e as never)).not.toThrow()
    expect(e.properties).toMatchObject({ pin_count: 1, ask_count: 2, go_deeper_count: 1, briefing_status: 'chosen' })
    const p = e.properties as Record<string, unknown>
    expect(Number.isInteger(p.first_card_ms)).toBe(true)
    expect(p.first_card_ms as number).toBeLessThanOrEqual(shownBy + 50)
    actCards = false
    for (const k of ['model_p50_ms', 'model_p95_ms', 'lookup_p50_ms', 'lookup_p95_ms']) expect(Number.isInteger(p[k])).toBe(true)
    // the counts start over with the next call
    events.length = 0
    s.meetingStarted({ id: ID, title: 'Meeting' })
    s.meetingStopped(ID)
    expect(events[0].properties).toMatchObject({ pin_count: 0, ask_count: 0, go_deeper_count: 0, first_card_ms: null, briefing_status: 'none' })
  })

  it('no usage hook: the call ends as before', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const m = memoryHost()
    const s = createOleSession(m.host, { summaryEveryMs: 0 })
    s.meetingStarted({ id: ID, title: 'Acme renewal' })
    expect(() => s.meetingStopped(ID)).not.toThrow()
  })

  it('a usage hook that throws never breaks the end of a call', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const m = memoryHost()
    m.host.usage = () => { throw new Error('boom') }
    const s = createOleSession(m.host, { summaryEveryMs: 0 })
    s.meetingStarted({ id: ID, title: 'Acme renewal' })
    expect(() => s.meetingStopped(ID)).not.toThrow()
  })
})
