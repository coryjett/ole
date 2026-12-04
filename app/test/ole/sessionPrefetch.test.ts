// The call's local store in the session (#198): a matched briefing prefetches narrow reads in the background; live
// bullets and Go deeper read it before any server; the account's records are reused by the next briefing while
// fresh; the call's timing is saved with it. A neutral fake MCP server and a fake model: no network.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OleHost, OleSettings } from '../../src/main/ole/core/host'
import type { OleCallMemory, OleLiveState, SecretName } from '../../src/main/ole/core/types'
import { createContextDb } from '../../src/main/ole/core/contextDb'
import { openDb } from '../../src/main/sqlite'
import { deeperQuestion } from '../../src/renderer/src/ole/oleTabs'

const served: string[] = []
const RESULTS: Record<string, string> = {
  search_orgs: JSON.stringify([{ org: { id: 'O1', name: 'Example Org' } }]),
  get_org_profile: 'Example Org: 400 people, renewing in March',
  list_people: 'Dana Whitfield, platform lead; Sam Ortiz, security',
}
vi.mock('../../src/main/ole/core/mcp', async (orig) => {
  const real = await orig<typeof import('../../src/main/ole/core/mcp')>()
  const byOrg = { type: 'object', properties: { org_id: { type: 'string' } }, required: ['org_id'] }
  return { ...real, createMcpClient: () => ({
    listTools: async () => [
      { name: 'search_orgs', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
      { name: 'get_org_profile', inputSchema: byOrg },
      { name: 'list_people', inputSchema: byOrg },
    ],
    listPrompts: async () => [], getPrompt: async () => '',
    callTool: async (name: string) => { served.push(name); return RESULTS[name] ?? '' },
  }) }
})

const bulletsPrompts: string[] = []
const askPrompts: string[] = []
let prepareTurn = 0
const openaiChat = vi.fn(async (req: { messages: Array<{ role: string; content: string | null }> }) => {
  const sys = req.messages[0].content ?? ''
  const user = req.messages.find(m => m.role === 'user')?.content ?? ''
  if (sys.includes('You prepare the user for an upcoming call')) {
    prepareTurn++
    if (req.messages.at(-1)!.role === 'user' && !req.messages.some(m => m.role === 'tool')) return { role: 'assistant', content: null, tool_calls: [{ id: 'p1', type: 'function', function: { name: 'src__search_orgs', arguments: '{"query":"Example Org"}' } }] }
    if (!req.messages.some(m => m.role === 'tool' && m.content?.includes('400 people'))) return { role: 'assistant', content: null, tool_calls: [{ id: 'p2', type: 'function', function: { name: 'src__get_org_profile', arguments: '{"org_id":"O1"}' } }] }
    return { role: 'assistant', content: '## Before you join\n- Example Org renews in March (org profile)' }
  }
  if (sys.includes('surfacing short context bullets')) {
    bulletsPrompts.push(user)
    if (!req.messages.some(m => m.role === 'tool')) return { role: 'assistant', content: null, tool_calls: [{ id: 'b1', type: 'function', function: { name: 'src__list_people', arguments: '{"org_id":"O1"}' } }] }
    return { role: 'assistant', content: '{"bullets":[]}' }
  }
  if (sys.includes('You answer a question the user typed')) { askPrompts.push(user); return { role: 'assistant', content: '{"answer":"Dana leads the platform","source":"list people"}' } }
  return { role: 'assistant', content: '{}' }
})
vi.mock('../../src/main/ole/core/openai', async (orig) => ({ ...(await orig<object>()), openaiChat }))

const ID = '00000000-0000-4000-8000-000000000198'

function fakeHost() {
  const settings: OleSettings = { oleAssistant: 'openai', oleMcpServers: [{ id: 'src', name: 'Source', url: 'https://source.example/mcp', enabled: true }] }
  const calls = new Map<string, OleCallMemory>()
  let now = 1_000_000
  const sent: OleLiveState[] = []
  const host: OleHost = {
    settings: { get: () => settings, patch: () => settings },
    secrets: { read: (n: SecretName) => n === 'openai' ? 'sk-test-123456' : null, write: () => {}, remove: () => {} },
    send: s => { sent.push(s) },
    notes: { read: () => '', append: () => {} },
    files: { saveCall: (id, m) => calls.set(id, m) },
    genericTitle: () => false,
    clock: { now: () => now, after: () => {}, every: () => {} },
    log: { warn: () => {} },
    contextDb: createContextDb({ file: ':memory:', open: (f) => openDb(f), memory: () => openDb(':memory:') }),
  }
  return { host, calls, sent, advance: (ms: number) => { now += ms } }
}

beforeEach(() => { served.length = 0; bulletsPrompts.length = 0; askPrompts.length = 0; prepareTurn = 0; openaiChat.mockClear() })

describe('the call\'s local store in the session (#198)', () => {
  it('prefetches after a matched briefing; bullets and Go deeper read it before any server; the timing is saved', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const f = fakeHost()
    const s = createOleSession(f.host, { checkEveryMs: 0, autoEveryMs: 0, housekeepingEveryMs: 0 })
    await s.handlers.prepare({ meetingTitle: 'Example Org sync' })
    // Prepare's own two lookups, then the prefetch's one narrow read (list_people, from the id Prepare found)
    await vi.waitFor(() => expect(served).toEqual(['search_orgs', 'get_org_profile', 'list_people']))
    await new Promise(r => setTimeout(r, 10))
    s.meetingStarted({ id: ID, title: 'Example Org sync' })
    await vi.waitFor(() => expect(s.handlers.state().meetingId).toBe(ID))
    s.segment({ meetingId: ID, track: 'them', text: 'who owns the platform on your side?', startMs: 0 })
    await vi.waitFor(() => expect(bulletsPrompts.length).toBeGreaterThan(0))
    await vi.waitFor(() => expect(openaiChat.mock.calls.filter(c => (c[0].messages[0].content ?? '').includes('surfacing')).length).toBe(2))
    // the prompt carries the local records, and the bullets' lookup never reached the server
    expect(bulletsPrompts[0]).toContain('Local records for this call')
    expect(bulletsPrompts[0]).toContain('Dana Whitfield, platform lead')
    expect(served.filter(n => n === 'list_people')).toHaveLength(1)
    // Go deeper: the entry point answers from the local store, so the question carries it and nothing is asked
    await s.handlers.ask(deeperQuestion({ text: 'Dana Whitfield platform lead', source: 'list people' }), 'r1', ID)
    expect(askPrompts[0]).toContain('Looked up for this question')
    expect(askPrompts[0]).toContain('Local record: list people from Source')
    expect(served).toHaveLength(3)
    s.meetingStopped(ID)
    const timing = f.calls.get(ID)?.timing
    expect(timing?.prefetch).toMatchObject({ calls: 1, kept: 1 })
    expect(timing?.mcp).toEqual(expect.arrayContaining([expect.objectContaining({ tool: 'list_people', storeHits: 1, calls: 0 })]))
    // Go deeper's lookup and the proactive one for the question heard (#198 part 4), both answered with no server request
    expect(timing?.lookups).toMatchObject({ made: 2 })
    expect(timing?.proactive).toMatchObject({ moments: 1, lookups: 1 })
  })

  it('the next briefing for the same account reuses its fresh records instead of fetching them again', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const f = fakeHost()
    const s = createOleSession(f.host, { checkEveryMs: 0, autoEveryMs: 0, housekeepingEveryMs: 0 })
    await s.handlers.prepare({ meetingTitle: 'Example Org sync' })
    await vi.waitFor(() => expect(served).toContain('list_people'))
    await new Promise(r => setTimeout(r, 10))
    served.length = 0
    f.advance(60 * 60_000)
    await s.handlers.prepare({ meetingTitle: 'Example Org sync' })
    // Prepare asks its own lookups again; the prefetch has nothing left to fetch
    await new Promise(r => setTimeout(r, 50))
    expect(served).toEqual(['search_orgs', 'get_org_profile'])
  })

  it('a briefing with no matched record id keeps nothing per account: the next briefing fetches again', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const f = fakeHost()
    // the briefing names no organization the tools returned, so no record is matched by name
    const was = RESULTS.search_orgs
    RESULTS.search_orgs = JSON.stringify([{ id: 'O1' }])
    try {
      const s = createOleSession(f.host, { checkEveryMs: 0, autoEveryMs: 0, housekeepingEveryMs: 0 })
      await s.handlers.prepare({ meetingTitle: 'Example Org sync' })
      await vi.waitFor(() => expect(served).toContain('list_people'))
      await new Promise(r => setTimeout(r, 10))
      served.length = 0
      await s.handlers.prepare({ meetingTitle: 'Example Org sync' })
      await new Promise(r => setTimeout(r, 50))
      expect(served).toEqual(['search_orgs', 'get_org_profile', 'list_people'])
    } finally { RESULTS.search_orgs = was }
  })
})
