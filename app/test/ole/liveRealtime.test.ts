// Near real-time live data (#198): the bullets engine takes the transcript in increments (only new lines, a little
// context before them, each increment handed out once), a slow lookup never blocks a card and fills it in later, time
// to card is reported per card, topics update in place, and the one lookup entry point goes local first. Fakes only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildBulletsPrompt, createBulletsEngine, CONTEXT_MS, type CallToolFn, type ChatFn, type ChatMessage, type TranscriptLine } from '../../src/main/ole/core/bullets'
import { createTopicTracker, mergeTopics } from '../../src/main/ole/core/topics'
import { createFinder, deeperSubject, docsQuery, foundText, lookupKindOf, productTermsOf } from '../../src/main/ole/core/finder'
import { createLiveLookup, SLOW_RESULT } from '../../src/main/ole/core/liveLookup'
import { createLatencyRecorder } from '../../src/main/ole/core/latency'
import { createIncrementFeed } from '../../src/main/ole/core/increments'
import { deeperQuestion } from '../../src/renderer/src/ole/oleTabs'
import type { LocalStore, OleBullet, OleTool, PreparedContext } from '../../src/main/ole/core/types'

const line = (speaker: string, text: string, startMs: number): TranscriptLine => ({ speaker, text, startMs })
const userOf = (req: { messages: ChatMessage[] }) => req.messages.find(m => m.role === 'user')!.content ?? ''
const tool = (name: string, extra: Partial<OleTool> = {}): OleTool => ({ name: `src__${name}`, serverId: 'src', serverName: 'Source', tool: name, description: '', parameters: { type: 'object', properties: { query: { type: 'string' } } }, ...extra })

describe('the transcript in increments (#198)', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('each turn sends only the new lines, with a little already-covered context before them', async () => {
    let now = 0
    const chat = vi.fn<ChatFn>().mockResolvedValue({ content: '{"bullets":[]}' })
    const increments: string[][] = []
    const engine = createBulletsEngine({ chat, tools: () => [], callTool: vi.fn<CallToolFn>(), context: () => null, onBullets: () => {}, now: () => now,
      minIntervalMs: 20_000, fastMinMs: 0, onIncrement: ls => increments.push(ls.map(l => l.text)) })
    engine.push(line('Them', 'first', 0))
    await vi.advanceTimersByTimeAsync(0)
    expect(userOf(chat.mock.calls[0][0])).toContain('Transcript, new since the last update (give bullets for this part):\n[0:00] Them: first')
    expect(userOf(chat.mock.calls[0][0])).not.toContain('already covered')
    // both lines come before the next turn is due, so it takes them together
    now = 10_000
    engine.push(line('Them', 'second', 30_000))
    engine.push(line('Me', 'third', 31_000))
    now = 20_000
    await vi.advanceTimersByTimeAsync(10_000)
    const second = userOf(chat.mock.calls[1][0])
    expect(second).toContain('Transcript just before (already covered, for context only):\n[0:00] Them: first')
    expect(second).toContain('new since the last update (give bullets for this part):\n[0:30] Them: second\n[0:31] Me: third')
    expect(increments).toEqual([['first'], ['second', 'third']])
    // a line older than CONTEXT_MS before the new part is not sent again
    now = 200_000
    engine.push(line('Them', 'much later', 200_000))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(userOf(chat.mock.calls[2][0])).not.toContain('first')
    expect(CONTEXT_MS).toBe(60_000)
  })

  it('no new line, no turn; a failed turn takes its lines again but hands them out once', async () => {
    let now = 0
    const chat = vi.fn<ChatFn>().mockRejectedValueOnce(new Error('http 500')).mockResolvedValue({ content: '{"bullets":[]}' })
    const increments: number[] = []
    const engine = createBulletsEngine({ chat, tools: () => [], callTool: vi.fn<CallToolFn>(), context: () => null, onBullets: () => {}, now: () => now,
      minIntervalMs: 20_000, fastMinMs: 0, log: () => {}, onIncrement: ls => increments.push(ls.length) })
    engine.push(line('Them', 'one', 0))
    await vi.advanceTimersByTimeAsync(0)
    now = 20_000
    await vi.advanceTimersByTimeAsync(20_000)
    expect(chat).toHaveBeenCalledTimes(2)
    expect(userOf(chat.mock.calls[1][0])).toContain('[0:00] Them: one')
    expect(increments).toEqual([1])
    now = 60_000
    await vi.advanceTimersByTimeAsync(60_000)
    expect(chat).toHaveBeenCalledTimes(2)
  })

  it('the increment feed: every listener gets each increment; one that throws stops no other', () => {
    const feed = createIncrementFeed()
    const got: string[] = []
    feed.subscribe(() => { throw new Error('boom') })
    const off = feed.subscribe(ls => got.push(ls.map(l => l.text).join()))
    feed.publish([line('Them', 'a', 0)])
    off()
    feed.publish([line('Them', 'b', 0)])
    expect(got).toEqual(['a'])
  })

  it('without `earlier` the prompt keeps the last-few-minutes form (replay and older callers)', () => {
    expect(buildBulletsPrompt({ context: null, lines: [line('Them', 'x', 0)], previous: [] })[1].content).toContain('Transcript (last few minutes):')
  })
})

describe('a slow lookup never blocks a card (#198)', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('the card shows from local data marked slow, then gets its detail when the lookup answers', async () => {
    let now = 1_000
    let resolveServer!: (v: string) => void
    const server = vi.fn(() => new Promise<string>(r => { resolveServer = r }))
    const tools = [tool('search_tickets', { description: 'tickets' })]
    const live = createLiveLookup({ call: server, tools: () => tools, store: () => null, account: () => 'Example', now: () => now, after: (ms, fn) => { setTimeout(fn, ms) }, timeoutMs: () => 2500 })
    const chat = vi.fn<ChatFn>()
      .mockResolvedValueOnce({ content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'src__search_tickets', arguments: '{"query":"429"}' } }] })
      .mockResolvedValueOnce({ content: '{"bullets":[{"text":"429s seen before at a similar org","source":"briefing: Open items","act":true}]}' })
    const detailChat = vi.fn<ChatFn>().mockResolvedValue({ content: '{"detail":"Fixed in 2.3 by raising the burst limit"}' })
    let shown: OleBullet[] = []
    const cards: Array<{ id: string; about: string | null }> = []
    const context: PreparedContext = { meetingTitle: 'Example', focus: null, text: '## Open items\n- 429s on the gateway (ticket 4821)', preparedAt: 0 }
    const engine = createBulletsEngine({ chat, detailChat, tools: () => tools, callTool: (n, a) => live.call(n, a), late: (n, a) => live.late(n, a), context: () => context,
      onBullets: all => { shown = all }, now: () => now, minIntervalMs: 20_000, onCard: (b, about) => cards.push({ id: b.id, about: about?.text ?? null }) })
    engine.push(line('Them', 'we keep getting 429s from the gateway?', 0))
    await vi.advanceTimersByTimeAsync(0)
    // the lookup is still running: at 2.5 s the turn goes on without it
    now += 2500
    await vi.advanceTimersByTimeAsync(2500)
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({ slow: true, act: true })
    expect(chat.mock.calls[1][0].messages.find(m => m.role === 'tool')!.content).toBe(SLOW_RESULT)
    // the card is about the line that brought the turn forward
    expect(cards).toEqual([{ id: shown[0].id, about: 'we keep getting 429s from the gateway?' }])
    resolveServer('Ticket 4821: fixed in 2.3 by raising the burst limit for the gateway')
    await vi.advanceTimersByTimeAsync(0)
    expect(detailChat).toHaveBeenCalledTimes(1)
    expect(shown[0].detail).toBe('Fixed in 2.3 by raising the burst limit')
    expect(shown[0].slow).toBeUndefined()
  })

  it('a detail whose words are not in the result is never shown; the card keeps "source was slow"', async () => {
    let resolveServer!: (v: string) => void
    const tools = [tool('search_tickets')]
    const live = createLiveLookup({ call: () => new Promise<string>(r => { resolveServer = r }), tools: () => tools, store: () => null, account: () => null, after: (ms, fn) => { setTimeout(fn, ms) } })
    const chat = vi.fn<ChatFn>()
      .mockResolvedValueOnce({ content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'src__search_tickets', arguments: '{"query":"x"}' } }] })
      .mockResolvedValueOnce({ content: '{"bullets":[{"text":"Known issue","source":"ticket 1"}]}' })
    let shown: OleBullet[] = []
    const engine = createBulletsEngine({ chat, detailChat: async () => ({ content: '{"detail":"Completely invented words here"}' }), tools: () => tools, callTool: (n, a) => live.call(n, a), late: (n, a) => live.late(n, a),
      context: () => null, onBullets: all => { shown = all } })
    engine.push(line('Them', 'what about x?', 0))
    await vi.advanceTimersByTimeAsync(2500)
    resolveServer('ticket 1: rate limits on the edge')
    await vi.advanceTimersByTimeAsync(0)
    expect(shown[0]).toMatchObject({ slow: true })
    expect(shown[0].detail).toBeUndefined()
  })
})

describe('topics update in place (#198)', () => {
  it('a refresh sends only the bullets new since the last one; each topic keeps the bullets it had', async () => {
    let clock = 0
    let bullets: OleBullet[] = [{ id: 'b1', text: 'Renewal in March', source: 's', at: 0 }]
    const prompts: string[] = []
    const chat = vi.fn<ChatFn>(async req => {
      const user = userOf(req); prompts.push(user)
      const ids = [...user.matchAll(/- (b\d+):/g)].map(m => m[1])
      return { content: JSON.stringify({ topics: [{ title: 'Renewal', since: '0:00', bullets: ids }] }) }
    })
    const covered: number[] = []
    const t = createTopicTracker({ chat, bullets: () => bullets, now: () => clock, startedAt: 0, everyMs: 30_000, onRefreshed: ls => covered.push(ls.length) })
    clock = 30_000; t.push(line('Them', 'renewal', 30_000))
    await vi.waitFor(() => expect(t.topics()[0]?.bulletIds).toEqual(['b1']))
    bullets = [...bullets, { id: 'b2', text: 'Price up 5%', source: 's', at: 1 }]
    clock = 60_000; t.bulletsChanged()
    await vi.waitFor(() => expect(t.topics()[0]?.bulletIds).toEqual(['b1', 'b2']))
    expect(prompts[1]).toContain('Bullets new since the last update:\n- b2: Price up 5%')
    expect(prompts[1]).not.toContain('- b1:')
    expect(covered).toEqual([1, 0])
    expect(mergeTopics([{ id: 't-a', title: 'A', at: 0, bulletIds: ['b3', 'b1'] }], [{ id: 't-a', title: 'A', at: 0, bulletIds: ['b1'] }])[0].bulletIds).toEqual(['b1', 'b3'])
  })
})

describe('the one lookup entry point (#198)', () => {
  const store: LocalStore = { builtAt: 0, prefetch: { calls: 0, kept: 0, ms: 0 }, entries: [
    { name: 'src__get_project_status', server: 'Source', tool: 'get_project_status', args: { org_id: 'O1' }, result: 'SSO rollout blocked on the Okta group mapping', at: 0 },
  ] }
  const docs = tool('search_docs', { serverId: 'docs', serverName: 'Docs', description: 'Search the product documentation', openWorld: true })
  const people = tool('search_people', { description: 'People records', openWorld: false })

  it('answers from the local store first, with no request', async () => {
    const call = vi.fn(async () => 'server')
    const rec = createLatencyRecorder()
    const live = createLiveLookup({ call, tools: () => [docs, people], store: () => store, account: () => 'Example', after: () => {} })
    const finder = createFinder({ live, tools: () => [docs, people], store: () => store, names: () => ['Example Org'], recorder: () => rec })
    const f = await finder.find({ kind: 'question', query: 'Okta group mapping for SSO' })
    expect(f.hits).toEqual([expect.objectContaining({ from: 'local', tool: 'get_project_status' })])
    expect(call).not.toHaveBeenCalled()
    // the same lookup again in the call is a cache hit
    expect((await finder.find({ kind: 'question', query: 'Okta group mapping for SSO' })).cached).toBe(true)
    // where it was found (#198): the local store
    expect(rec.timing()!.lookups).toEqual({ made: 1, cacheHits: 1, empty: 0, dropped: 0, tiers: { local: 1, index: 0, docs: 0, server: 0, slow: 0 } })
  })

  it('then docs (never with a name), then the servers allowed to get names; a person never goes to docs', async () => {
    const call = vi.fn(async (name: string, args: string) => `${name} ${args}`)
    const live = createLiveLookup({ call, tools: () => [docs, people], store: () => null, account: () => null, after: () => {} })
    const finder = createFinder({ live, tools: () => [docs, people], store: () => null, names: () => ['Example Org', 'Dana Whitfield'] })
    const f = await finder.find({ kind: 'product', query: 'Does Example Org get SAML in Gateway 2.3?' })
    expect(f.hits[0]).toMatchObject({ from: 'docs' })
    expect(call.mock.calls[0][1]).toBe('{"query":"get SAML 2.3"}')
    const p = await finder.find({ kind: 'person', query: 'Dana Whitfield' })
    expect(p.hits.map(h => h.from)).toEqual(['server'])
    expect(call.mock.calls.at(-1)![0]).toBe('src__search_people')
  })

  it('a docs query never carries a name: a sentence-initial attendee, a capitalized run, the matched record', () => {
    const q = docsQuery('Dana asked whether Example Org can use SAML with Gateway 2.3 and OpenShift', ['Dana Whitfield', 'Example Org'])
    expect(q).toBe('asked whether use SAML 2.3 OpenShift')
    expect(docsQuery('Sam Ortiz', [])).toBe('')
    // emails and domains never go; a lower-case name Ole knows doesn't either, in any case
    expect(docsQuery('mail dana@example.com about api.example.io sso', ['Dana Whitfield'])).toBe('mail sso')
    expect(docsQuery('can ortiz see the SAML page', ['Sam ORTIZ'])).toBe('see SAML page')
    // a capitalized word goes only when the person's curated product list names it, and never when it is a known name
    expect(docsQuery('Okta groups with Gateway', [])).toBe('groups')
    expect(docsQuery('Okta groups with Gateway', [], productTermsOf({ oleProductTerms: ['Okta', 'bad term!'] }))).toBe('Okta groups')
    expect(docsQuery('Dana uses Okta', ['Dana Whitfield'], new Set(['dana', 'okta']))).toBe('uses Okta')
    expect(productTermsOf({})).toEqual(new Set())
    expect(docsQuery('how does sso work for dana', ['Dana Whitfield'])).toBe('sso work')
  })

  it('a docs answer is kept for its call only: the next call, whatever its account, asks again (nothing shared)', async () => {
    const call = vi.fn(async () => 'SAML setup page')
    let account = 'Acme'
    const live = createLiveLookup({ call, tools: () => [docs], store: () => null, account: () => account, after: () => {} })
    const finder = createFinder({ live, tools: () => [docs], store: () => null, names: () => [] })
    expect((await finder.find({ kind: 'product', query: 'saml setup' })).hits[0]).toMatchObject({ from: 'docs', result: 'SAML setup page' })
    live.newCall(); finder.newCall(); account = 'Globex'
    expect((await finder.find({ kind: 'product', query: 'saml setup' })).hits[0]).toMatchObject({ from: 'docs' })
    expect(call).toHaveBeenCalledTimes(2)
  })

  it('a docs search that says customer data, or may receive names, is never asked as docs', async () => {
    const call = vi.fn(async () => 'page')
    const customerDocs = tool('search_docs', { serverId: 'crm', serverName: 'CRM', description: '[CRM] Search account documents', openWorld: true })
    const namedDocs = tool('search_knowledge', { description: 'Knowledge records by organization', openWorld: false })
    const live = createLiveLookup({ call, tools: () => [customerDocs, namedDocs], store: () => null, account: () => null, after: () => {} })
    const finder = createFinder({ live, tools: () => [customerDocs, namedDocs], store: () => null, names: () => [] })
    await finder.find({ kind: 'product', query: 'saml setup' })
    expect(call).not.toHaveBeenCalled()
  })

  it('a per-minute cap drops lookups past it, and says so in the numbers', async () => {
    const rec = createLatencyRecorder()
    const live = createLiveLookup({ call: async () => '', tools: () => [], store: () => null, account: () => null })
    const finder = createFinder({ live, tools: () => [], store: () => null, names: () => [], recorder: () => rec, maxPerMinute: 2, now: () => 0 })
    for (const q of ['a1', 'b2', 'c3']) await finder.find({ kind: 'question', query: q })
    expect(rec.timing()!.lookups).toEqual({ made: 2, cacheHits: 0, empty: 2, dropped: 1 })
  })

  it('Go deeper questions name the bullet the entry point looks up', () => {
    const q = deeperQuestion({ text: 'SSO is enterprise only', source: 'ticket #4821' })
    expect(deeperSubject(q)).toBe('SSO is enterprise only')
    expect(deeperSubject('What is SSO?')).toBeNull()
    expect(lookupKindOf('bug #12 in the gateway')).toBe('ticket')
    expect(foundText({ kind: 'question', query: 'x', hits: [{ from: 'local', name: 'n', argsJson: '{}', server: 'Source', tool: 'get_x', result: 'fact' }] })).toBe('Local record: get x from Source\nfact')
  })
})
