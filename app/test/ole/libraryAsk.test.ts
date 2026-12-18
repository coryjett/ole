// Ole (0.1.8): Ask outside calls on a remote model reaches the person's own sources (yogurt/libraryAsk.ts). The real
// conversation code and agent loop (Yogurt's conversations.ts and agent.ts) run with Ole's OpenAI agent turn against a
// fake Chat Completions server and a fake CRM server: the answer carries the amount and its source, a source that is
// down or slow is named, a follow-up is rewritten before its lookups and a rework looks nothing up.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openStore, type Store } from '../../src/main/store'
import { Library } from '../../src/main/library/store'
import { hookConversations } from '../../src/main/library/conversations'
import { createIndexer } from '../../src/main/library/indexer'
import { createEmbedder } from '../../src/main/library/embedder'
import { createQueue } from '../../src/main/notes/queue'
import { FakeEngine } from '../../src/main/notes/fake'
import { createOpenAIModel } from '../../src/main/ole/yogurt/openaiModel'
import { createLibraryAsk, scrubForDocs, splitTail, threadTurns } from '../../src/main/ole/yogurt/libraryAsk'
import { openaiChat } from '../../src/main/ole/core/openai'
import { REWORK_SYSTEM, REWRITE_SYSTEM } from '../../src/main/ole/core/askThread'
import { SLOW_RESULT } from '../../src/main/ole/core/liveLookup'
import { searchedServers } from '../../src/renderer/src/components/AskContext'
import type { OleTool } from '../../src/main/ole/core/types'
import type { UsageEvent } from '../../src/main/ole/core/usage'

const AMOUNT = '$250,000'
const LINK = 'https://crm.example.com/opportunities/42'
const CRM: OleTool = {
  name: 'example-crm__get_opportunities', serverId: 'example-crm', serverName: 'Example CRM', tool: 'get_opportunities',
  description: 'The open opportunities of an account: amount, stage, owner, close date', openWorld: false,
  parameters: { type: 'object', properties: { account: { type: 'string' } }, required: ['account'] },
}
const DOCS: OleTool = {
  name: 'example-docs__search_docs', serverId: 'example-docs', serverName: 'Example Docs', tool: 'search_docs',
  description: 'Search the public product documentation', openWorld: true,
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
}
const OPPORTUNITY = JSON.stringify({ account: 'Example Corp', opportunity: 'Example Corp platform', amount: AMOUNT, stage: 'Proposal', owner: 'Dana Lee', url: LINK })

type Body = { stream?: boolean; tools?: Array<{ function: { name: string } }>; tool_choice?: string; reasoning_effort?: string; messages: Array<{ role: string; content: string | null; tool_calls?: unknown }> }
const sse = (events: unknown[]) => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
const reply = (content: string) => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
const toolCall = (name: string, args: unknown) => sse([{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_crm', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }])
const streamed = (text: string) => sse([...text.split(/(?<= )/).map(content => ({ choices: [{ index: 0, delta: { content } }] })), { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }])

/**
 * The fake model: the follow-up rewrite and the rework as the call Ask's prompts ask for them; the agent calls the CRM
 * once when it is offered (or the docs search for a docs question), then answers from what came back
 */
function fakeModel(o: { rewritten?: string; reworked?: string; answer?: (toolResult: string | null) => string; docsQuery?: string } = {}) {
  const bodies: Body[] = []
  const fetch = vi.fn(async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Body
    bodies.push(body)
    const system = body.messages[0]?.content ?? ''
    if (system.startsWith(REWRITE_SYSTEM.split('\n')[0])) return reply(o.rewritten ?? '')
    if (system.startsWith(REWORK_SYSTEM.split('\n')[0])) return reply(JSON.stringify({ answer: o.reworked ?? '' }))
    const tool = body.messages.filter(m => m.role === 'tool').at(-1)?.content ?? null
    const offered = new Set((body.tools ?? []).map(t => t.function.name))
    if (tool === null && o.docsQuery && offered.has(DOCS.name)) return toolCall(DOCS.name, { query: o.docsQuery })
    if (tool === null && offered.has(CRM.name)) return toolCall(CRM.name, { account: 'Example Corp' })
    if (tool === null && body.tool_choice === 'required') return toolCall('search_words', { words: 'Example Corp' })
    return streamed(o.answer ? o.answer(tool) : `Example Corp's deal size is ${AMOUNT}, at the proposal stage. [S1]`)
  })
  return { fetch, bodies, agentTurns: () => bodies.filter(b => !b.messages[0]?.content?.startsWith(REWRITE_SYSTEM.split('\n')[0]) && !b.messages[0]?.content?.startsWith(REWORK_SYSTEM.split('\n')[0])) }
}

const stores: Store[] = []
afterEach(() => stores.splice(0).forEach(s => s.close()))

async function rig(o: { model?: ReturnType<typeof fakeModel>; call?: (name: string, argsJson: string) => Promise<string>; tools?: OleTool[]; unavailable?: Array<{ name: string; reason: string }>; enabled?: boolean } = {}) {
  const store = openStore(':memory:'); stores.push(store)
  const library = new Library(store.db), now = new Date(2026, 10, 25, 12).getTime()
  const meeting = store.createMeeting({ title: 'Standup', startedAt: now - 60000, endedAt: now, attendees: [], state: 'done', eventId: null, app: null })
  store.setNotes(meeting.id, { enhanced: 'The paper guide is ready.' })
  store.addSegments([{ meetingId: meeting.id, track: 'them', speaker: null, text: 'The paper guide is ready.', startMs: 0, endMs: 1000 }])
  const embedder = createEmbedder({ engine: new FakeEngine(), modelPath: () => undefined, id: 'fake', dims: 768 })
  const queue = createQueue({ recording: () => false, smallMac: false })
  const indexer = createIndexer({ store, library, embedder, queue })
  await indexer.schedule()
  const model = o.model ?? fakeModel()
  const call = vi.fn(o.call ?? (async () => OPPORTUNITY))
  const usage: UsageEvent[] = []
  const askExtras = createLibraryAsk({
    enabled: () => o.enabled ?? true,
    chat: (req) => openaiChat({ key: 'sk-test', model: 'gpt-test', fetch: model.fetch as never, ...req }),
    sources: async () => ({ tools: o.tools ?? [CRM], unavailable: o.unavailable ?? [] }),
    call: (name, argsJson) => call(name, argsJson),
    usage: (e) => { usage.push(e) },
    log: () => {},
  })
  const api = hookConversations({
    store, library, indexer, embedder, queue, model: createOpenAIModel({ key: () => 'sk-test', model: () => 'gpt-test', fetch: model.fetch as never }),
    send: () => {}, sendList: () => {}, waitsForMeeting: () => false, waitsForModel: () => false, now: () => now,
    betaEnabled: () => true, agentEnabled: () => true, askExtras,
  })
  const id = library.current([], true)
  const ask = async (q: string) => { await api.ask(id, q).done; return api.view(id)!.turns.at(-1)! }
  return { api, id, ask, model, call, usage, meeting }
}

describe('library Ask on a remote model reaches the MCP servers (0.1.8)', () => {
  it("what is Example Corp's deal size? is answered from the CRM, with the amount and where it came from", async () => {
    const r = await rig()
    const turn = await r.ask("What is Example Corp's deal size?")
    expect(turn.status).toBe('done')
    expect(turn.answer).toContain(AMOUNT)
    expect(turn.answer).not.toContain('[S1]')
    expect(turn.answer).toContain(`Source: get opportunities from Example CRM, ${LINK}`)
    expect(turn.answer).not.toContain("couldn't find")
    // the lookup went to the CRM with the account the model asked for
    expect(r.call).toHaveBeenCalledWith(CRM.name, JSON.stringify({ account: 'Example Corp' }))
    // the activity shows it, and the footer names it next to the meetings
    expect(turn.steps?.some(s => s.kind === 'server' && s.server === 'Example CRM' && s.call?.status === 'done')).toBe(true)
    expect(searchedServers(turn.steps)).toEqual(['Example CRM'])
    // the agent offered the meetings search and the CRM side by side, with reasoning off as every request with tools
    const first = r.model.agentTurns()[0]
    expect(first.tools?.map(t => t.function.name)).toEqual(expect.arrayContaining(['search_words', 'search_meaning', 'find_meetings', CRM.name]))
    expect(first.reasoning_effort).toBe('none')
    expect(first.tool_choice).toBe('required')
    expect(String(first.messages[0].content)).toContain('server_result')
    // the CRM's result reached the model as a cited source, not a meeting
    const second = r.model.agentTurns()[1]
    expect(second.messages.find(m => m.role === 'tool')?.content).toContain('"ref":"S1"')
    expect(r.usage).toEqual([{ event: 'library_ask', properties: { library_ask_server_lookups: 1 } }])
  })

  it('a server that is down: the meetings answer, and a line saying which source could not be reached', async () => {
    const r = await rig({ call: async () => 'error: the server could not be reached', model: fakeModel({ answer: () => 'The paper guide is ready. [1]' }) })
    const turn = await r.ask('What was Standup about?')
    expect(turn.status).toBe('done')
    expect(turn.answer).toContain('The paper guide is ready.')
    expect(turn.answer).toContain("Couldn't reach Example CRM.")
    expect(turn.answer).not.toContain('Source:')
    expect(turn.steps?.find(s => s.kind === 'server')?.call?.status).toBe('error')
    expect(searchedServers(turn.steps)).toEqual([])
  })

  it('a server that could not even be listed is named too, and nothing is looked up there', async () => {
    const r = await rig({ tools: [], unavailable: [{ name: 'Example CRM', reason: 'timed out' }], model: fakeModel({ answer: () => 'The paper guide is ready. [1]' }) })
    const turn = await r.ask('What was Standup about?')
    expect(turn.answer).toContain('The paper guide is ready.')
    expect(turn.answer).toContain("Couldn't reach Example CRM.")
    expect(r.call).not.toHaveBeenCalled()
    expect(r.model.agentTurns()[0].tools?.map(t => t.function.name)).not.toContain(CRM.name)
  })

  it('a slow server: the answer from what returned, and a line saying it did not answer in time', async () => {
    const r = await rig({ call: async () => SLOW_RESULT, model: fakeModel({ answer: () => 'The paper guide is ready. [1]' }) })
    const turn = await r.ask('What was Standup about?')
    expect(turn.answer).toContain('The paper guide is ready.')
    expect(turn.answer).toContain("Example CRM didn't answer in time.")
  })

  it('a follow-up is rewritten from the chat before its lookups; the answer is to the question as asked', async () => {
    const model = fakeModel({ rewritten: 'Who owns the Example Corp account?', answer: (tool) => tool?.includes('Dana Lee') ? 'Dana Lee owns it. [S1]' : 'Not found.' })
    const r = await rig({ model })
    await r.ask("What is Example Corp's deal size?")
    const turn = await r.ask('and who owns it?')
    expect(turn.question).toBe('and who owns it?')
    expect(turn.answer).toContain('Dana Lee owns it.')
    const rewrites = model.bodies.filter(b => b.messages[0]?.content?.startsWith(REWRITE_SYSTEM.split('\n')[0]))
    expect(rewrites).toHaveLength(1)
    // the conversation it read: the first question and its answer, without the citation or the source line
    expect(rewrites[0].messages[1].content).toContain("Q: What is Example Corp's deal size?")
    expect(rewrites[0].messages[1].content).not.toContain('Source:')
    expect(rewrites[0].messages[1].content).toContain('Latest question: and who owns it?')
    // the agent searched for what it means
    const agent = model.agentTurns().at(-2)!
    expect(String(agent.messages[1].content)).toContain('Who owns the Example Corp account?')
  })

  it('a rework of the last answer is answered from the chat alone: nothing looked up, the source line kept', async () => {
    const model = fakeModel({ reworked: `- Deal size: ${AMOUNT}\n- Stage: proposal` })
    const r = await rig({ model })
    await r.ask("What is Example Corp's deal size?")
    const turnsBefore = model.agentTurns().length, callsBefore = r.call.mock.calls.length
    const turn = await r.ask('as talking points')
    expect(turn.status).toBe('done')
    expect(turn.answer).toContain(`- Deal size: ${AMOUNT}`)
    expect(turn.answer).toContain(`Source: get opportunities from Example CRM, ${LINK}`)
    expect(model.agentTurns()).toHaveLength(turnsBefore)
    expect(r.call.mock.calls.length).toBe(callsBefore)
    const rework = model.bodies.find(b => b.messages[0]?.content?.startsWith(REWORK_SYSTEM.split('\n')[0]))!
    expect(rework.messages.at(-1)?.content).toBe('Rework your last answer: as talking points')
    expect(r.usage.at(-1)).toEqual({ event: 'library_ask', properties: { library_ask_server_lookups: 0 } })
  })

  it('a docs search never gets a name: only topic words reach a public documentation tool', async () => {
    const model = fakeModel({ docsQuery: 'Example Corp gateway budgets per team', answer: () => 'Budgets are set per team. [S1]' })
    const r = await rig({ model, tools: [DOCS], call: async () => 'Budgets and spend limits per API key and per team.' })
    const turn = await r.ask('Does the gateway support budgets per team?')
    expect(r.call).toHaveBeenCalledWith(DOCS.name, JSON.stringify({ query: 'gateway budgets per team' }))
    expect(turn.answer).toContain('Source: search docs from Example Docs')
  })

  it('a link the sources never gave is taken out of the answer', async () => {
    const model = fakeModel({ answer: () => `The deal is ${AMOUNT}, see https://made-up.example.org/deal and ${LINK} [S1]` })
    const r = await rig({ model })
    const turn = await r.ask("What is Example Corp's deal size?")
    expect(turn.answer).not.toContain('made-up.example.org')
    expect(turn.answer).toContain(LINK)
  })

  it('with Live on this computer nothing changes: no extras, no lookups', async () => {
    const extras = createLibraryAsk({ enabled: () => false, chat: vi.fn(), sources: vi.fn(), call: vi.fn() })
    expect(await extras('What is the deal size?', [], new AbortController().signal)).toBeNull()
  })
})

describe('library Ask helpers', () => {
  it("splits Ole's lines off an answer, and the thread reads the answer without citations or those lines", () => {
    const answer = `The deal is ${AMOUNT}. [1]\n\nSource: get opportunities from Example CRM\n\nCouldn't reach Example Docs.`
    expect(splitTail(answer)).toEqual({ body: `The deal is ${AMOUNT}. [1]`, tail: ['Source: get opportunities from Example CRM', "Couldn't reach Example Docs."] })
    expect(threadTurns([{ question: 'Deal size?', answer }])).toEqual([{ question: 'Deal size?', answer: `The deal is ${AMOUNT}.` }])
  })

  it('scrubs names out of a docs search, and refuses one with nothing else left', () => {
    expect(scrubForDocs({ query: 'Example Corp SSO setup', limit: 5 })).toEqual({ query: 'SSO setup', limit: 5 })
    // a capitalized word stays only when it is one of the person's product terms
    expect(scrubForDocs({ query: 'Example Corp Gateway setup' })).toEqual({ query: 'setup' })
    expect(scrubForDocs({ query: 'Example Corp Gateway setup' }, new Set(['gateway']))).toEqual({ query: 'Gateway setup' })
    expect(scrubForDocs({ query: 'Example Corp' })).toBeNull()
  })
})
