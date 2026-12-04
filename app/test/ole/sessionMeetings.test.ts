// The session gets its meetings from the meeting source (#98): the person's calendar only, for auto-prepare and the
// meeting on now. MCP servers stay for context (get_meeting_context); none is ever asked for meetings, even one that
// offers get_upcoming_meetings.
import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { OleHost, OleSettings } from '../../src/main/ole/core/host'
import type { SecretName } from '../../src/main/ole/core/types'

const callTool = vi.fn(async (name: string, _args: Record<string, unknown>) => name === 'get_upcoming_meetings' ? JSON.stringify([{ title: 'From the server', start: new Date().toISOString() }]) : contextResult())
let contextResult = () => '{"matchedBy":null}'
vi.mock('../../src/main/ole/core/mcp', async (orig) => {
  const real = await orig<typeof import('../../src/main/ole/core/mcp')>()
  return { ...real, createMcpClient: () => ({ listTools: async () => [{ name: 'get_upcoming_meetings', inputSchema: { type: 'object' } }, { name: 'get_meeting_context', inputSchema: { type: 'object', properties: { meeting_title: { type: 'string' }, starts_at: { type: 'string' }, attendee_domains: { type: 'array' } } }, annotations: { openWorldHint: false } }], listPrompts: async () => [], getPrompt: async () => '', callTool }) }
})
const openaiChat = vi.fn(async (req: { messages: Array<{ role: string; content: string }> }) => {
  if (req.messages[0].content.includes('surfacing short context bullets')) return { role: 'assistant', content: JSON.stringify({ bullets: [] }) }
  return { role: 'assistant', content: '## Before you join\n- x' }
})
vi.mock('../../src/main/ole/core/openai', async (orig) => ({ ...(await orig<object>()), openaiChat }))

const ID = '00000000-0000-4000-8000-000000000009'
const userAsk = (i: number) => openaiChat.mock.calls[i][0].messages.find(m => m.role === 'user' && m.content.startsWith('Now:'))?.content ?? ''

function host(calendar?: OleHost['calendar'], settings: OleSettings = { oleAssistant: 'openai', oleMcpServers: [{ id: 'crm', name: 'CRM', url: 'https://crm.example/mcp', enabled: true }] }): OleHost {
  const secrets = new Map<SecretName, string>([['openai', 'sk-test-123456']])
  return {
    settings: { get: () => settings, patch: (p) => (settings = { ...settings, ...p }) },
    secrets: { read: (n) => secrets.get(n) ?? null, write: () => {}, remove: () => {} },
    send: () => {}, notify: () => {}, calendar, files: {},
    genericTitle: (t) => /^meeting$/i.test(t.trim()),
    clock: { now: () => Date.now(), after: () => {}, every: () => {} },
    log: { warn: () => {} },
  }
}
const iso = (ms: number) => new Date(ms).toISOString()

beforeEach(() => { callTool.mockClear(); openaiChat.mockClear(); contextResult = () => '{"matchedBy":null}' })
const askedForMeetings = () => callTool.mock.calls.some(c => c[0] === 'get_upcoming_meetings')

describe('meetings from the calendar in the session (#98)', () => {
  it('auto-prepare uses the calendar, passes the start and the attendees\' domains to the context tool and Prepare', async () => {
    const start = Date.now() + 6 * 60_000
    const calendar = { upcoming: vi.fn(async () => [{ id: 'h', title: 'Beta kickoff', start, end: start + 1800_000, domains: ['example.com'] }]) }
    contextResult = () => JSON.stringify({ matchedBy: 'calendar attendee domain', account: { name: 'Example Co' } })
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const s = createOleSession(host(calendar), { checkEveryMs: 0, autoEveryMs: 0 })
    await s.autoPrepare()
    expect(s.handlers.state().prepared?.meetingTitle).toBe('Beta kickoff')
    expect(calendar.upcoming).toHaveBeenCalled()
    expect(askedForMeetings()).toBe(false)
    expect(callTool).toHaveBeenCalledWith('get_meeting_context', { meeting_title: 'Beta kickoff', starts_at: iso(start), attendee_domains: ['example.com'] }, expect.anything())
    expect(userAsk(0)).toContain("Attendees' email domains (from the calendar): example.com")
  })

  it('auto-prepare adds the invite\'s hints to Prepare\'s request, never its text, and never to the state', async () => {
    const start = Date.now() + 6 * 60_000
    const invite = { text: 'Beta POC kickoff with the platform team', domains: ['partner.io'] }
    const calendar = { upcoming: vi.fn(async () => [{ id: 'h2', title: 'Beta kickoff', start, end: start + 1800_000, invite }]) }
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const s = createOleSession(host(calendar), { checkEveryMs: 0, autoEveryMs: 0 })
    await s.autoPrepare()
    expect(userAsk(0)).toContain('Hints from the calendar invite: "Beta POC kickoff with the"; domain partner.io')
    expect(JSON.stringify(s.handlers.state())).not.toContain('platform team')
  })

  it('no calendar: auto-prepare has nothing to prepare, and no server is asked for meetings', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const s = createOleSession(host(undefined), { checkEveryMs: 0, autoEveryMs: 0 })
    await s.autoPrepare()
    expect(s.handlers.state().prepared).toBeFalsy()
    expect(askedForMeetings()).toBe(false)
  })

  it('a default-titled call is named by the calendar meeting on now', async () => {
    const started = Date.now() - 10 * 60_000
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const s = createOleSession(host({ upcoming: async () => [{ id: 'h', title: 'Epsilon sync', start: started, end: started + 3600_000 }] }), { checkEveryMs: 0, autoEveryMs: 0, summaryEveryMs: 0 })
    s.meetingStarted({ id: ID, title: 'Meeting' })
    await vi.waitFor(() => expect(s.handlers.state().prepared?.meetingTitle).toBe('Epsilon sync'), { timeout: 3000 })
    expect(callTool).toHaveBeenCalledWith('get_meeting_context', { meeting_title: 'Epsilon sync', starts_at: iso(started) }, expect.anything())
    expect(askedForMeetings()).toBe(false)
    s.meetingStopped(ID)
  })

  it('with the Assistant on Local the servers are never asked for meetings; the host calendar is used', async () => {
    const start = Date.now() + 6 * 60_000
    const calendar = { upcoming: vi.fn(async () => [{ id: 'h', title: 'Host meeting', start, end: start + 1800_000 }]) }
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const s = createOleSession(host(calendar, { oleAssistant: 'local', oleMcpServers: [{ id: 'crm', name: 'CRM', url: 'https://crm.example/mcp', enabled: true }] }), { checkEveryMs: 0, autoEveryMs: 0 })
    s.meetingStarted({ id: ID, title: 'Meeting' })
    await new Promise(r => setTimeout(r, 30))
    expect(callTool).not.toHaveBeenCalled()
    expect(calendar.upcoming).toHaveBeenCalled()
    s.meetingStopped(ID)
  })
})
