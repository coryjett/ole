// Sections (0.1.6): every model call of the session goes through its own section's resolver. Each section here runs on
// a different fake server with its own key and model, so a call that took the wrong section's connection, model or key
// shows up as the wrong server: Prepare; Live (Right now cards, Ask); Notes (the running summary and the topics).
import { describe, expect, it, vi } from 'vitest'
import type { OleHost, OleSettings } from '../../src/main/ole/core/host'
import type { SecretName } from '../../src/main/ole/core/types'
import type { KeyAuth } from '../../src/main/ole/core/openai'

vi.mock('../../src/main/ole/core/mcp', async (orig) => {
  const real = await orig<typeof import('../../src/main/ole/core/mcp')>()
  return { ...real, createMcpClient: () => ({ listTools: async () => [{ name: 'search_accounts', inputSchema: { type: 'object' } }], listPrompts: async () => [], getPrompt: async () => '', callTool: async () => '[]' }) }
})

type Seen = { kind: string; baseUrl?: string; model: string; key: string }
const seen: Seen[] = []
const kindOf = (sys: string) => sys.includes('surfacing short context bullets') ? 'bullets' : sys.includes('question the user typed') ? 'ask'
  : sys.includes('running record of a live call') ? 'summary' : sys.includes('main topics of a live call') ? 'topics' : 'prepare'
const openaiChat = vi.fn(async (req: { messages: Array<{ role: string; content: string }>; baseUrl?: string; model: string; auth?: KeyAuth }) => {
  const kind = kindOf(req.messages[0].content)
  seen.push({ kind, baseUrl: req.baseUrl, model: req.model, key: req.auth ? await req.auth.get() : '' })
  if (kind === 'bullets') return { role: 'assistant', content: JSON.stringify({ bullets: [{ text: 'Renewal is in March', source: 'opportunity: Renewal' }] }) }
  if (kind === 'ask') return { role: 'assistant', content: JSON.stringify({ answer: 'March.', source: 'opportunity: Renewal' }) }
  if (kind === 'summary') return { role: 'assistant', content: JSON.stringify({ summary: 'Renewal.', openQuestions: [], commitments: [] }) }
  if (kind === 'topics') return { role: 'assistant', content: JSON.stringify({ topics: [{ title: 'Renewal timing', since: '0:00', bullets: [] }] }) }
  return { role: 'assistant', content: '## Before you join\n- x' }
})
vi.mock('../../src/main/ole/core/openai', async (orig) => ({ ...(await orig<object>()), openaiChat }))

const ID = '00000000-0000-4000-8000-000000000616'
const server = (name: string) => `https://${name}.example.com/v1`
const own = (name: string, model: string) => ({ sameAs: null, runsOn: 'custom', baseUrl: server(name), keySource: 'key', keyCommand: '', keyRefreshSec: 60, model, liveModel: '' })

function host(sections: unknown) {
  const settings = { oleSections: sections, oleMcpServers: [{ id: 'crm', name: 'CRM', url: 'https://crm.example/mcp', enabled: true }] } as unknown as OleSettings
  const secrets = new Map<SecretName, string>([['custom', 'key-prepare'], ['custom:live', 'key-live'], ['custom:notes', 'key-notes']])
  let now = 1_000_000
  const h: OleHost = {
    settings: { get: () => settings, patch: () => settings },
    secrets: { read: (n) => secrets.get(n) ?? null, write: () => {}, remove: () => {} },
    send: () => {}, notes: { read: () => '', append: () => {} },
    files: { saveCall: () => {}, loadCall: () => null },
    genericTitle: () => false,
    clock: { now: () => now, after: () => {}, every: () => {} },
    log: { warn: () => {} },
  }
  return { host: h, advance: (ms: number) => { now += ms } }
}

describe('each call site uses its own section (fake provider per section)', () => {
  it('Prepare, live cards, Ask, the running summary and topics each reach their own server, model and key', async () => {
    seen.length = 0
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const m = host({
      prepare: own('prepare', 'model-prepare'),
      live: own('live', 'model-live'),
      notes: own('notes', 'model-notes'),
      transcription: { ...own('prepare', 'gpt-transcribe'), runsOn: 'local' },
    })
    const s = createOleSession(m.host, { checkEveryMs: 0, autoEveryMs: 0, summaryEveryMs: 0, topicsEveryMs: 0 })
    await s.handlers.prepare({ meetingTitle: 'Acme renewal' })
    s.meetingStarted({ id: ID, title: 'Acme renewal' })
    s.segment({ meetingId: ID, track: 'them', text: 'when is the renewal again', startMs: 0 })
    await vi.waitFor(() => expect(s.handlers.state().bullets).toHaveLength(1), { timeout: 3000 })
    m.advance(5 * 60_000)
    s.segment({ meetingId: ID, track: 'them', text: 'and the pricing tiers for next year', startMs: 5 * 60_000 })
    await s.handlers.ask('When is the renewal?')
    await vi.waitFor(() => expect(new Set(seen.map(x => x.kind))).toEqual(new Set(['prepare', 'bullets', 'ask', 'summary', 'topics'])), { timeout: 3000 })
    s.meetingStopped(ID)
    const by = (kind: string) => [...new Set(seen.filter(x => x.kind === kind).map(x => `${x.baseUrl} ${x.model} ${x.key}`))]
    expect(by('prepare')).toEqual([`${server('prepare')} model-prepare key-prepare`])
    expect(by('bullets')).toEqual([`${server('live')} model-live key-live`])
    expect(by('ask')).toEqual([`${server('live')} model-live key-live`])
    expect(by('summary')).toEqual([`${server('notes')} model-notes key-notes`])
    expect(by('topics')).toEqual([`${server('notes')} model-notes key-notes`])
  })

  it('"Same as Prepare" shares the connection and key, never the model', async () => {
    seen.length = 0
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const m = host({
      prepare: own('prepare', 'model-prepare'),
      live: { ...own('live', 'model-live'), sameAs: 'prepare' },
      notes: { ...own('notes', 'model-notes'), sameAs: 'prepare' },
      transcription: { ...own('prepare', 'gpt-transcribe'), runsOn: 'local' },
    })
    const s = createOleSession(m.host, { checkEveryMs: 0, autoEveryMs: 0, summaryEveryMs: 0, topicsEveryMs: 0 })
    s.meetingStarted({ id: ID, title: 'Acme renewal' })
    s.segment({ meetingId: ID, track: 'them', text: 'when is the renewal again', startMs: 0 })
    await vi.waitFor(() => expect(seen.some(x => x.kind === 'bullets') && seen.some(x => x.kind === 'summary')).toBe(true), { timeout: 3000 })
    s.meetingStopped(ID)
    for (const x of seen) expect([x.baseUrl, x.key]).toEqual([server('prepare'), 'key-prepare'])
    expect(seen.find(x => x.kind === 'bullets')!.model).toBe('model-live')
    expect(seen.find(x => x.kind === 'summary')!.model).toBe('model-notes')
  })

  it('Live off: no cards and no live model call, while Prepare still runs on its own', async () => {
    seen.length = 0
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const m = host({ prepare: own('prepare', 'model-prepare'), live: { ...own('live', 'model-live'), runsOn: 'off' }, notes: own('notes', 'model-notes'), transcription: { ...own('x', ''), runsOn: 'local' } })
    const s = createOleSession(m.host, { checkEveryMs: 0, autoEveryMs: 0 })
    expect(s.handlers.state().blocked).toBeNull()
    await s.handlers.prepare({ meetingTitle: 'Acme renewal' })
    s.meetingStarted({ id: ID, title: 'Acme renewal' })
    expect(s.handlers.state().blocked).toContain('Live context is off')
    s.segment({ meetingId: ID, track: 'them', text: 'when is the renewal again', startMs: 0 })
    await new Promise(r => setTimeout(r, 50))
    s.meetingStopped(ID)
    expect(seen.map(x => x.kind).filter(k => k !== 'prepare')).toEqual([])
    expect(seen.filter(x => x.kind === 'prepare').every(x => x.baseUrl === server('prepare'))).toBe(true)
  })
})
