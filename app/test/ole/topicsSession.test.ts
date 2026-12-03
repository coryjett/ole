// The call's main topics in the session (#184): in the live state, saved with the meeting and read back by ole:call,
// and with the assistant on Local nothing at all: no topics, no error, no model call.
import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { OleHost, OleSettings } from '../../src/main/ole/core/host'
import type { OleCallMemory, OleLiveState, SecretName } from '../../src/main/ole/core/types'
import { savedCallMemory } from '../../src/main/ole/core/callSummary'
import { TOPICS_EVERY_MS } from '../../src/main/ole/core/topics'

vi.mock('../../src/main/ole/core/mcp', async (orig) => {
  const real = await orig<typeof import('../../src/main/ole/core/mcp')>()
  return { ...real, createMcpClient: () => ({ listTools: async () => [{ name: 'search_accounts', inputSchema: { type: 'object' } }], listPrompts: async () => [], getPrompt: async () => '', callTool: async () => '[]' }) }
})
const topicsAsked = vi.fn()
const openaiChat = vi.fn(async (req: { messages: Array<{ role: string; content: string }> }) => {
  const sys = req.messages[0].content
  if (sys.includes('surfacing short context bullets')) return { role: 'assistant', content: JSON.stringify({ bullets: [{ text: 'Renewal is in March', source: 'opportunity: Renewal' }] }) }
  if (sys.includes('main topics of a live call')) {
    topicsAsked(req.messages[1].content)
    const ids = [...req.messages[1].content.matchAll(/- (b\d+):/g)].map(m => m[1])
    return { role: 'assistant', content: JSON.stringify({ topics: [{ title: 'Renewal timing', since: '0:00', bullets: ids }, { title: 'Pricing tiers', since: '3:00', bullets: [] }] }) }
  }
  return { role: 'assistant', content: '## Before you join\n- x' }
})
vi.mock('../../src/main/ole/core/openai', async (orig) => ({ ...(await orig<object>()), openaiChat }))

const ID = '00000000-0000-4000-8000-000000000184'

function memoryHost(assistant: 'openai' | 'local') {
  const settings: OleSettings = { oleAssistant: assistant, oleMcpServers: [{ id: 'crm', name: 'CRM', url: 'https://crm.example/mcp', enabled: true }] }
  const secrets = new Map<SecretName, string>([['openai', 'sk-test-123456']])
  const files = new Map<string, string>()
  const sent: OleLiveState[] = []
  let now = 1_000_000
  const host: OleHost = {
    settings: { get: () => settings, patch: () => settings },
    secrets: { read: (n) => secrets.get(n) ?? null, write: () => {}, remove: () => {} },
    send: (s) => { sent.push(s) },
    notes: { read: () => '', append: () => {} },
    files: {
      // as the app writes ole-call.json and reads it back (main/index.ts)
      saveCall: (id, m) => files.set(id, JSON.stringify(m)),
      loadCall: (id) => files.has(id) ? savedCallMemory(JSON.parse(files.get(id)!)) : null,
    },
    genericTitle: () => false,
    clock: { now: () => now, after: () => {}, every: () => {} },
    log: { warn: () => {} },
  }
  return { host, files, sent, advance: (ms: number) => { now += ms } }
}

beforeEach(() => { openaiChat.mockClear(); topicsAsked.mockClear() })

describe('main topics in the session (#184)', () => {
  it('go into the live state, and are saved with the meeting so the finished note has the final list', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const m = memoryHost('openai')
    const s = createOleSession(m.host, { checkEveryMs: 0, autoEveryMs: 0 })
    s.meetingStarted({ id: ID, title: 'Acme renewal' })
    expect(s.handlers.state().topics).toEqual([])
    s.segment({ meetingId: ID, track: 'them', text: 'when is the renewal again', startMs: 0 })
    await vi.waitFor(() => expect(s.handlers.state().bullets).toHaveLength(1), { timeout: 3000 })
    // not 3 minutes of call time yet: no topics
    expect(topicsAsked).not.toHaveBeenCalled()
    m.advance(TOPICS_EVERY_MS)
    s.segment({ meetingId: ID, track: 'them', text: 'and the pricing tiers', startMs: TOPICS_EVERY_MS })
    await vi.waitFor(() => expect(s.handlers.state().topics?.map(t => t.title)).toEqual(['Renewal timing', 'Pricing tiers']), { timeout: 3000 })
    const first = s.handlers.state().topics![0]
    expect(first.bulletIds).toEqual([s.handlers.state().bullets[0].id])
    expect(m.sent.at(-1)?.topics).toHaveLength(2)
    expect(s.handlers.state().error).toBeNull()
    s.meetingStopped(ID)
    // saved in the meeting's call file, and read back
    const saved = JSON.parse(m.files.get(ID)!) as OleCallMemory
    expect(saved.topics?.map(t => t.title)).toEqual(['Renewal timing', 'Pricing tiers'])
    expect(s.handlers.call(ID)?.topics?.map(t => t.title)).toEqual(['Renewal timing', 'Pricing tiers'])
    const fresh = createOleSession(m.host, { checkEveryMs: 0, autoEveryMs: 0 })
    expect(fresh.handlers.call(ID)?.topics?.[0]).toMatchObject({ title: 'Renewal timing', at: 0, bulletIds: [first.bulletIds[0]] })
    // the next call starts with none
    expect(s.handlers.state().topics).toEqual([])
  })
  it('Assistant on Local with nothing reachable: no topics, no error, never a model call', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const m = memoryHost('local')
    const s = createOleSession(m.host, { checkEveryMs: 0, autoEveryMs: 0 })
    s.meetingStarted({ id: ID, title: 'Acme renewal' })
    s.segment({ meetingId: ID, track: 'them', text: 'when is the renewal again', startMs: 0 })
    m.advance(2 * TOPICS_EVERY_MS)
    s.segment({ meetingId: ID, track: 'them', text: 'and the pricing tiers', startMs: TOPICS_EVERY_MS })
    await Promise.resolve()
    const st = s.handlers.state()
    expect(st.topics ?? []).toEqual([])
    expect(st.error).toBeNull()
    expect(topicsAsked).not.toHaveBeenCalled()
    expect(openaiChat).not.toHaveBeenCalled()
    s.meetingStopped(ID)
    expect(m.files.has(ID)).toBe(false)
  })
})
