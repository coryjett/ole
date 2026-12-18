// The call's chat as one conversation (0.1.8, core/askThread.ts): earlier questions and answers go to the model as
// real chat turns within a budget (older ones folded into a digest), a follow-up that leans on them is rewritten to
// stand alone before any lookup, earlier lookups carry over, and the thread is saved and read back with the call.
// Neutral fake MCP server and fake model: no network.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatFn, ChatMessage } from '../../src/main/ole/core/bullets'
import type { OleHost, OleSettings } from '../../src/main/ole/core/host'
import type { OleAnswer, OleLiveState, SecretName } from '../../src/main/ole/core/types'
import { buildThread, carriedOf, digestOf, isRework, lookedOf, needsFollowUp, resolveFollowUp, REWORK_SYSTEM, REWORK_TOKENS, reworkAnswer, REWRITE_SYSTEM, REWRITE_TOKENS,
  threadMessages, threadOf, THREAD_TURNS_MIN, type ThreadTurn } from '../../src/main/ole/core/askThread'
import { answerQuestion, ASK_SYSTEM, gapLine } from '../../src/main/ole/core/ask'

const turn = (i: number, answer = `Answer ${i}.`): ThreadTurn => ({ question: `question ${i}?`, answer })
const answer = (id: string, question: string, text: string, extra: Partial<OleAnswer> = {}): OleAnswer => ({ id, question, text, at: 1, ok: true, ...extra })

describe('the thread (askThread.ts)', () => {
  it('is the settled answers before this one, oldest first; failed, pending and note-only entries are not turns', () => {
    // answers come newest first
    const list: OleAnswer[] = [
      answer('a5', 'the new one?', '', { pending: true }),
      answer('a4', 'note that', '', { actions: [] }),
      answer('a3', 'third?', "Couldn't answer (timeout). Try again.", { ok: false }),
      answer('a2', 'second?', 'Two.', { source: 'docs', url: 'https://docs.example.com/2', resolved: 'second thing?' }),
      answer('a1', 'first?', 'One.'),
    ]
    expect(threadOf(list, 'a5')).toEqual([
      { question: 'first?', answer: 'One.' },
      { question: 'second?', answer: 'Two.', source: 'docs', url: 'https://docs.example.com/2', resolved: 'second thing?' },
    ])
    // answered again (#198): only the turns before that answer, never a later one
    expect(threadOf(list, 'a2')).toEqual([{ question: 'first?', answer: 'One.' }])
    expect(threadOf(list).map(t => t.question)).toEqual(['first?', 'second?'])
  })

  it('reads a saved file defensively: a malformed rewrite or lookup is left out', () => {
    const saved = [answer('a1', 'first?', 'One.', { resolved: 7 as never, looked: [{ source: 'docs', excerpt: 'ok' }, { source: 1, excerpt: 'x' }, null] as never })]
    expect(threadOf(saved)).toEqual([{ question: 'first?', answer: 'One.', looked: [{ source: 'docs', excerpt: 'ok' }] }])
    expect(threadOf([answer('a1', 'first?', 'One.', { looked: 'nope' as never })])).toEqual([{ question: 'first?', answer: 'One.' }])
  })

  it('goes to the model as real turns: the question as asked, then the answer as the model gives it', () => {
    const msgs = threadMessages(buildThread([turn(1), { ...turn(2), source: 'docs: limits' }]))
    expect(msgs).toEqual([
      { role: 'user', content: 'question 1?' },
      { role: 'assistant', content: JSON.stringify({ answer: 'Answer 1.' }) },
      { role: 'user', content: 'question 2?' },
      { role: 'assistant', content: JSON.stringify({ answer: 'Answer 2.', source: 'docs: limits' }) },
    ])
  })

  it('answerQuestion sends the turns before the question, with the briefing in the system message and roles alternating', async () => {
    const chat = vi.fn<ChatFn>().mockResolvedValue({ content: JSON.stringify({ answer: 'Yes.' }) })
    const ctx = { meetingTitle: 'Sync', focus: null, text: '## Before you join\n- x', preparedAt: 1 }
    await answerQuestion({ chat, question: 'does it support that?', resolved: 'does the gateway support budget alerts?', context: ctx, lines: [], tools: [], call: vi.fn(),
      thread: buildThread([turn(1), turn(2)]) })
    const msgs = chat.mock.calls[0][0].messages
    expect(msgs.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'user', 'assistant', 'user'])
    expect(msgs[0].content).toContain(ASK_SYSTEM)
    expect(msgs[0].content).toContain('Briefing:\n## Before you join')
    const last = msgs.at(-1)!.content ?? ''
    expect(last).toContain('Question: does it support that?')
    expect(last).toContain('Read with the chat so far, it asks: does the gateway support budget alerts?')
    expect(last).not.toContain('Briefing:')
  })

  it('without a conversation the prompt is as before: one system and one user message', async () => {
    const chat = vi.fn<ChatFn>().mockResolvedValue({ content: JSON.stringify({ answer: 'Yes.' }) })
    await answerQuestion({ chat, question: 'q?', context: null, lines: [], tools: [], call: vi.fn(), thread: buildThread([]) })
    expect(chat.mock.calls[0][0].messages).toEqual([{ role: 'system', content: ASK_SYSTEM }, expect.objectContaining({ role: 'user' })])
  })
})

describe('the budget', () => {
  it('keeps the newest turns whole and folds older ones into a digest, saying how many it left out', () => {
    const long = 'x'.repeat(1_000)
    const turns = Array.from({ length: 12 }, (_, i) => turn(i + 1, `First sentence of ${i + 1}. ${long}`))
    const t = buildThread(turns)
    // about 1 KB a turn in an 8 KB budget: the newest seven whole
    expect(t.turns.map(x => x.question)).toEqual(turns.slice(5).map(x => x.question))
    expect(t.folded).toBe(5)
    expect(t.digest.split('\n')).toHaveLength(5)
    expect(t.digest).toContain('- Asked: question 1? Answered: First sentence of 1.')
    expect(t.digest).not.toContain(long)
    // a small digest keeps the newest older turns and counts the rest
    const small = digestOf(turns.slice(0, 5), 150)
    expect(small).toMatch(/^- \(\d earlier exchanges not shown\)/)
    expect(small).toContain('question 5?')
    expect(small).not.toContain('question 1?')
  })

  it('the newest turns always go whole, however long', () => {
    const huge = 'y'.repeat(20_000)
    const t = buildThread([turn(1), turn(2, huge), turn(3, huge)])
    expect(t.turns).toHaveLength(THREAD_TURNS_MIN)
    expect(t.turns[1].answer).toBe(huge)
    expect(t.digest).toContain('question 1?')
  })

  it('at most eight whole turns, however short', () => {
    const t = buildThread(Array.from({ length: 11 }, (_, i) => turn(i)))
    expect(t.turns).toHaveLength(8)
    expect(t.folded).toBe(3)
  })
})

describe('a follow-up is rewritten; a question that stands alone is not', () => {
  const earlier = [turn(1)]
  it.each(['does it support that?', 'what about Azure?', 'and the cost?', 'pricing?', 'Does that cover the research team?', 'how do they log those calls?'])('rewrites "%s"', q => {
    expect(needsFollowUp(q, earlier)).toBe(true)
  })
  it.each(['What rate limits does the gateway apply per team?', 'Is it possible to cap spend per team in the gateway?', 'Is there a limit on tokens per minute for each key?',
    'Which regions does the hosted gateway run in today?'])('keeps "%s"', q => {
    expect(needsFollowUp(q, earlier)).toBe(false)
  })
  it('never without a conversation', () => {
    expect(needsFollowUp('does it support that?', [])).toBe(false)
  })

  it('the rewrite is one short request (fast, capped) that sees the conversation and returns one line', async () => {
    const chat = vi.fn<ChatFn>().mockResolvedValue({ content: '"Does the gateway support managed API access with budget controls?"\nextra' })
    const r = await resolveFollowUp({ chat, question: 'does it support that?', thread: buildThread([{ question: 'what do they want?', answer: 'Managed API access with budget controls.' }]) })
    expect(r).toEqual({ question: 'Does the gateway support managed API access with budget controls?' })
    const req = chat.mock.calls[0][0]
    expect(req).toMatchObject({ fast: true, maxTokens: REWRITE_TOKENS })
    expect(req.messages[0]).toEqual({ role: 'system', content: REWRITE_SYSTEM })
    expect(req.messages[1].content).toContain('Q: what do they want?\nA: Managed API access with budget controls.')
    expect(req.messages[1].content).toContain('Latest question: does it support that?')
  })

  it('the rewrite can say the question only reworks the last answer', async () => {
    const r = await resolveFollowUp({ chat: vi.fn<ChatFn>().mockResolvedValue({ content: 'REWORK' }), question: 'and for them?', thread: buildThread([turn(1)]) })
    expect(r).toEqual({ rework: true })
  })

  it('an empty, unchanged or failed rewrite keeps the question as asked; Stop still stops', async () => {
    const thread = buildThread([turn(1)])
    expect(await resolveFollowUp({ chat: vi.fn<ChatFn>().mockResolvedValue({ content: '' }), question: 'and that?', thread })).toBeNull()
    expect(await resolveFollowUp({ chat: vi.fn<ChatFn>().mockResolvedValue({ content: 'And that?' }), question: 'and that?', thread })).toBeNull()
    expect(await resolveFollowUp({ chat: vi.fn<ChatFn>().mockRejectedValue(new Error('boom')), question: 'and that?', thread })).toBeNull()
    const ac = new AbortController(); ac.abort()
    await expect(resolveFollowUp({ chat: vi.fn<ChatFn>().mockRejectedValue(new Error('aborted')), question: 'and that?', thread, signal: ac.signal })).rejects.toThrow()
  })
})

describe('lookups carry over', () => {
  it('keeps what answered, short: never a failure, an empty result or a slow source', () => {
    const looked = lookedOf([
      { tool: 'search_docs', server: 'Docs', argsJson: '{"query":"budget alerts"}', result: `Budgets: per key and per team. ${'z'.repeat(1_000)}` },
      { tool: 'search_docs', server: 'Docs', argsJson: '{"query":"budget alerts"}', result: 'the same again' },
      { tool: 'search_docs', server: 'Docs', argsJson: '{"query":"x"}', result: 'lookup failed' },
      { tool: 'search_docs', server: 'Docs', argsJson: '{"query":"y"}', result: '' },
    ])
    expect(looked).toHaveLength(1)
    expect(looked[0]).toMatchObject({ source: 'search docs from Docs', query: 'budget alerts' })
    expect(looked[0].excerpt.length).toBeLessThanOrEqual(300)
    expect(looked[0].excerpt).toMatch(/^Budgets: per key and per team\./)
  })
  it('are offered newest first, each once, within their budget', () => {
    const a: ThreadTurn = { ...turn(1), looked: [{ source: 'search docs from Docs', query: 'limits', excerpt: 'Old limits.' }] }
    const b: ThreadTurn = { ...turn(2), looked: [{ source: 'search docs from Docs', query: 'budgets', excerpt: 'Budgets per team.' }, { source: 'search docs from Docs', query: 'limits', excerpt: 'Newer.' }] }
    const text = carriedOf([a, b])
    expect(text.split('\n')).toEqual(['- search docs from Docs (asked for: budgets): Budgets per team.', '- search docs from Docs (asked for: limits): Newer.'])
    expect(carriedOf([a, b], 60).split('\n')).toHaveLength(1)
  })
  it('reach the next question\'s prompt, and their links count as received', async () => {
    const chat = vi.fn<ChatFn>().mockResolvedValue({ content: JSON.stringify({ answer: 'Per team.', source: 'Budgets page', url: 'https://docs.example.com/budgets' }) })
    const thread = buildThread([{ ...turn(1), looked: [{ source: 'search docs from Docs', query: 'budgets', excerpt: 'Budgets per team, see https://docs.example.com/budgets' }] }])
    const r = await answerQuestion({ chat, question: 'and per key?', context: null, lines: [], tools: [], call: vi.fn(), thread })
    expect(chat.mock.calls[0][0].messages.at(-1)!.content).toContain('Looked up earlier in this chat (use these before looking up again')
    expect(r.url).toBe('https://docs.example.com/budgets')
  })
})

describe('a rework of the last answer (0.1.8)', () => {
  const earlier = [turn(1)]
  it.each(['shorten this', 'shorter', 'talking points', 'bullets', 'in order', 'say it for the customer', 'how should I say this?', 'rewrite', 'simpler',
    'one line', 'shorten this to talking points in order', 'make it shorter for the customer', 'Can you rephrase that?'])('"%s" is a rework', q => {
    expect(isRework(q, earlier)).toBe(true)
  })
  it.each(['what about Azure?', 'does it support that?', 'give me more detail on that', 'shorten this with the sources', 'What rate limits does the gateway apply per team?',
    'make it work with Azure?', 'which bullets came from the docs?'])('"%s" is not', q => {
    expect(isRework(q, earlier)).toBe(false)
  })
  it('never without an answer to rework', () => {
    expect(isRework('shorten this', [])).toBe(false)
  })
  it('is one request with the chat as turns and the instruction, capped, offering no tools', async () => {
    const chat = vi.fn<ChatFn>().mockResolvedValue({ content: JSON.stringify({ answer: '- Budgets per key\n\n- Alerts at a threshold' }) })
    const text = await reworkAnswer({ chat, instruction: 'talking points in order', thread: buildThread([turn(1, 'Budgets per key, with alerts at a threshold.')]) })
    expect(text).toBe('- Budgets per key\n- Alerts at a threshold')
    const req = chat.mock.calls[0][0]
    expect(req.tools).toBeUndefined()
    expect(req.maxTokens).toBe(REWORK_TOKENS)
    expect(req.messages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(req.messages[0].content).toBe(REWORK_SYSTEM)
    expect(req.messages[3].content).toBe('Rework your last answer: talking points in order')
  })
})

describe('a call-ready answer (0.1.8)', () => {
  const ask = (reply: Record<string, unknown>) => answerQuestion({ chat: vi.fn<ChatFn>().mockResolvedValue({ content: JSON.stringify(reply) }), question: 'does it cap spend per project?',
    context: null, lines: [], tools: [], call: vi.fn() })
  it('the prompt asks for the direct answer in one to three lines, and a gap only when the sources do not support it', () => {
    expect(ASK_SYSTEM).toContain('the direct answer first, in one to three short lines')
    expect(ASK_SYSTEM).toContain('"gap": only when the question implies something the briefing, the call and the lookups do not support')
    expect(ASK_SYSTEM).toContain('It states no fact.')
  })
  it('a gap the model marked becomes one "Don\'t promise:" line; the source stays apart', async () => {
    const r = await ask({ answer: 'Budgets are per key and per team.', gap: 'per-project budgets', source: 'Gateway docs' })
    expect(r).toMatchObject({ text: "Budgets are per key and per team.\nDon't promise: per-project budgets", source: 'Gateway docs', ok: true })
  })
  it('no gap marked, no line: Ole never writes one itself', async () => {
    expect((await ask({ answer: 'Budgets are per key.', source: 'Gateway docs' })).text).toBe('Budgets are per key.')
    expect((await ask({ answer: 'Budgets are per key.', gap: 'none' })).text).toBe('Budgets are per key.')
    expect((await ask({ answer: '', gap: 'per-project budgets' })).ok).toBe(false)
  })
  it('the line is one short line with no web address', () => {
    expect(gapLine("Don't promise: per-project budgets, see https://docs.example.com/x")).toBe("Don't promise: per-project budgets, see")
    expect(gapLine('x'.repeat(500)).length).toBeLessThanOrEqual(175)
    expect(gapLine(7)).toBe('')
  })
})

// --- the session -------------------------------------------------------------------------------------------------

/** every search the fake docs server was asked, by its query */
const searched: string[] = []
const DOCS = 'Gateway docs: budgets and spend limits per API key and per team, alerts at a threshold, request logs. See https://docs.example.com/budgets'
vi.mock('../../src/main/ole/core/mcp', async (orig) => {
  const real = await orig<typeof import('../../src/main/ole/core/mcp')>()
  return { ...real, createMcpClient: () => ({
    listTools: async () => [{ name: 'search_docs', description: 'Search the public product documentation', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      annotations: { readOnlyHint: true, openWorldHint: true } }],
    listPrompts: async () => [], getPrompt: async () => '',
    callTool: async (_name: string, args: Record<string, unknown>) => { searched.push(String(args.query ?? '')); await hold; return DOCS },
  }) }
})

/** a docs search waits on this: resolved unless a test holds it back */
let hold: Promise<void> = Promise.resolve()

/** what the tools offered to each Ask were picked for (pickLiveTools' lines) */
const picked: string[] = []
vi.mock('../../src/main/ole/core/tools', async (orig) => {
  const real = await orig<typeof import('../../src/main/ole/core/tools')>()
  return { ...real, pickLiveTools: (tools: Parameters<typeof real.pickLiveTools>[0], o: Parameters<typeof real.pickLiveTools>[1]) => { picked.push(o.lines); return real.pickLiveTools(tools, o) } }
})

const Q1 = 'is it accurate they are connecting to the research platform through APIs?'
const A1 = 'Yes: the research team wants API access with managed access, budget controls, alerts and logging.'
const Q2 = 'does the gateway support that?'
const RESOLVED = 'Does the gateway support managed API access with budget controls, alerts and logging for the research team?'
type Req = { messages: ChatMessage[]; maxTokens?: number }
/** a question the Ask answers with a docs lookup of its own, and the talking points a rework makes of that answer */
const LOOKED_UP = 'what does the gateway offer for budgets?'
const TALKING_POINTS = '- Budgets per API key and per team\n- Alerts at a threshold'
const askRequests: Req[] = []
const openaiChat = vi.fn(async (req: Req) => {
  const sys = req.messages[0].content ?? ''
  if (sys.startsWith('You rewrite the latest question')) return { role: 'assistant', content: RESOLVED }
  if (sys.startsWith('You rework your last answer')) return { role: 'assistant', content: JSON.stringify({ answer: TALKING_POINTS }) }
  if (sys.includes('You answer a question the user typed')) {
    askRequests.push(req)
    const last = req.messages.filter(m => m.role === 'user').at(-1)!.content ?? ''
    if (last.includes(`Question: ${LOOKED_UP}`)) {
      if (!req.messages.some(m => m.role === 'tool')) return { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'docs__search_docs', arguments: '{"query":"budgets"}' } }] }
      return { role: 'assistant', content: JSON.stringify({ answer: 'Budgets per API key and per team, with alerts at a threshold.', source: 'Gateway docs' }) }
    }
    if (last.includes(`Question: ${Q1}`)) return { role: 'assistant', content: JSON.stringify({ answer: A1, source: 'the call' }) }
    return { role: 'assistant', content: JSON.stringify({ answer: 'Yes, budgets per key and per team with alerts.', source: 'Gateway docs' }) }
  }
  return { role: 'assistant', content: '{}' }
})
vi.mock('../../src/main/ole/core/openai', async (orig) => ({ ...(await orig<object>()), openaiChat }))

const ID = '00000000-0000-4000-8000-000000000018'
const NEXT = '00000000-0000-4000-8000-000000000019'

const timers: Array<() => void> = []
const fire = () => { for (const fn of timers.splice(0)) fn() }

function fakeHost() {
  const settings: OleSettings = { oleAssistant: 'openai', oleMcpServers: [{ id: 'docs', name: 'Docs', url: 'https://docs.example.com/mcp', enabled: true }] }
  const saved = new Map<string, string>()
  const usage: unknown[] = []
  const host: OleHost = {
    settings: { get: () => settings, patch: () => settings },
    secrets: { read: (n: SecretName) => n === 'openai' ? 'sk-test-123456' : null, write: () => {}, remove: () => {} },
    send: () => {},
    notes: { read: () => '', append: () => {} },
    // saved as JSON and read back, as the app keeps a meeting's answers
    files: { saveAnswers: (id, a) => saved.set(id, JSON.stringify(a)), loadAnswers: id => saved.has(id) ? JSON.parse(saved.get(id)!) : [] },
    genericTitle: () => false,
    // timers wait until the test fires them (a slow lookup's timeout)
    clock: { now: () => Date.now(), after: (_ms, fn) => { timers.push(fn) }, every: () => {} },
    log: { warn: () => {} },
    usage: e => { usage.push(e) },
  }
  return { host, saved, usage }
}

async function session(f = fakeHost()) {
  const { createOleSession } = await import('../../src/main/ole/core/session')
  const s = createOleSession(f.host, { checkEveryMs: 0, autoEveryMs: 0, housekeepingEveryMs: 0, summaryEveryMs: 0 })
  return { s, f, state: () => s.handlers.state() as OleLiveState }
}

beforeEach(() => { searched.length = 0; picked.length = 0; askRequests.length = 0; timers.length = 0; hold = Promise.resolve(); openaiChat.mockClear() })

describe('the thread in the session', () => {
  it('a follow-up is rewritten before its lookups: the tools are picked and the docs searched for what it means', async () => {
    const { s, state, f } = await session()
    s.meetingStarted({ id: ID, title: 'Research platform sync' })
    await s.handlers.retryServers()
    await s.handlers.ask(Q1, 'r1', ID)
    // a first question stands alone: no rewrite, no lookup before the model
    expect(openaiChat.mock.calls.filter(c => (c[0].messages[0].content ?? '').startsWith('You rewrite'))).toHaveLength(0)
    expect(searched).toEqual([])
    await s.handlers.ask(Q2, 'r2', ID)
    const rewrites = openaiChat.mock.calls.filter(c => (c[0].messages[0].content ?? '').startsWith('You rewrite'))
    expect(rewrites).toHaveLength(1)
    expect(rewrites[0][0].messages[1].content).toContain(A1)
    // the docs search asked for budgets and managed API access, not for "that"
    expect(searched).toHaveLength(1)
    expect(searched[0]).toContain('budget')
    expect(searched[0]).toContain('API access')
    expect(picked.at(-1)).toContain(RESOLVED)
    expect(picked.at(-1)).not.toMatch(new RegExp(`^${Q2}`))
    // answered in the thread: Q1 and its answer as turns, Q2 as asked, the found docs beside it
    const req = askRequests.at(-1)!
    expect(req.messages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(req.messages[1].content).toBe(Q1)
    expect(req.messages[2].content).toContain(A1)
    expect(req.messages[3].content).toContain(`Question: ${Q2}`)
    expect(req.messages[3].content).toContain('budgets and spend limits per API key')
    // the answer keeps the rewrite and what it looked up, for the next question and the saved call
    const [latest] = state().answers
    expect(latest).toMatchObject({ question: Q2, resolved: RESOLVED, ok: true })
    expect(latest.looked?.[0]).toMatchObject({ source: 'search docs from Docs' })
    // counts only in the call's usage stats
    s.meetingStopped(ID)
    const ended = f.usage.find(e => (e as { event: string }).event === 'call_ended') as { properties: Record<string, unknown> }
    expect(ended.properties).toMatchObject({ ask_followups_rewritten: 1, ask_thread_turns: 2 })
  })

  it('what a turn looked up is offered to the next one', async () => {
    const { s } = await session()
    s.meetingStarted({ id: ID, title: 'Research platform sync' })
    await s.handlers.retryServers()
    await s.handlers.ask(Q1, 'r1', ID)
    await s.handlers.ask(Q2, 'r2', ID)
    await s.handlers.ask('What rate limits does the gateway apply per team?', 'r3', ID)
    const last = askRequests.at(-1)!.messages.at(-1)!.content ?? ''
    expect(last).toContain('Looked up earlier in this chat')
    expect(last).toContain('search docs from Docs (asked for:')
  })

  it('the thread is saved with the call and read back when the call is resumed; a new call starts empty', async () => {
    const f = fakeHost()
    const first = await session(f)
    first.s.meetingStarted({ id: ID, title: 'Research platform sync' })
    await first.s.handlers.retryServers()
    await first.s.handlers.ask(Q1, 'r1', ID)
    first.s.meetingStopped(ID)
    expect(JSON.parse(f.saved.get(ID)!)).toEqual([expect.objectContaining({ id: 'a1', question: Q1, text: A1 })])

    // the app restarted, and the same meeting records again: the chat picks up where it stopped
    const again = await session(f)
    again.s.meetingStarted({ id: ID, title: 'Research platform sync' })
    expect(again.state().answers.map(a => a.question)).toEqual([Q1])
    await again.s.handlers.retryServers()
    await again.s.handlers.ask(Q2, 'r2', ID)
    expect(again.state().answers.map(a => a.id)).toEqual(['a2', 'a1'])
    expect(askRequests.at(-1)!.messages[1].content).toBe(Q1)
    again.s.meetingStopped(ID)
    expect(JSON.parse(f.saved.get(ID)!).map((a: OleAnswer) => a.question)).toEqual([Q2, Q1])

    // another call: no thread, so its first follow-up-looking question is not rewritten
    again.s.meetingStarted({ id: NEXT, title: 'Another sync' })
    expect(again.state().answers).toEqual([])
    const before = openaiChat.mock.calls.length
    await again.s.handlers.ask(Q2, 'r3', NEXT)
    expect(openaiChat.mock.calls.slice(before).filter(c => (c[0].messages[0].content ?? '').startsWith('You rewrite'))).toHaveLength(0)
    expect(askRequests.at(-1)!.messages.map(m => m.role)).toEqual(['system', 'user'])
  })

  it('a follow-up answered while its lookup was slow is answered again in the thread, with the same rewrite (#198)', async () => {
    const { s, state } = await session()
    s.meetingStarted({ id: ID, title: 'Research platform sync' })
    await s.handlers.retryServers()
    await s.handlers.ask(Q1, 'r1', ID)
    let release = () => {}
    hold = new Promise<void>(r => { release = r })
    const asked = s.handlers.ask(Q2, 'r2', ID)
    // the docs search is out: its head start and its live timeout run out
    await vi.waitFor(() => { expect(searched).toHaveLength(1); fire(); expect(state().answers[0]).toMatchObject({ question: Q2, slow: true }) })
    await asked
    expect(askRequests.at(-1)!.messages[3].content).not.toContain('budgets and spend limits')
    const requests = askRequests.length
    release()
    await vi.waitFor(() => expect(state().answers[0].slow).toBeUndefined())
    // answered again: the thread before it (Q1 as a turn), the docs result now in hand, and no second rewrite
    const again = askRequests.at(-1)!
    expect(askRequests.length).toBe(requests + 1)
    expect(again.messages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(again.messages[1].content).toBe(Q1)
    expect(again.messages[3].content).toContain('budgets and spend limits')
    expect(openaiChat.mock.calls.filter(c => (c[0].messages[0].content ?? '').startsWith('You rewrite'))).toHaveLength(1)
    expect(state().answers[0]).toMatchObject({ resolved: RESOLVED, ok: true })
  })

  it('"shorten this to talking points in order" answers from the chat alone: nothing looked up, the sources kept', async () => {
    const { s, state, f } = await session()
    s.meetingStarted({ id: ID, title: 'Research platform sync' })
    await s.handlers.retryServers()
    await s.handlers.ask(LOOKED_UP, 'r1', ID)
    expect(searched).toHaveLength(1)
    const before = { searched: searched.length, picked: picked.length, asks: askRequests.length }
    await s.handlers.ask('shorten this to talking points in order', 'r2', ID)
    // turn 2 made no lookup, picked no tools and never reached the Ask or the rewrite
    expect(searched).toHaveLength(before.searched)
    expect(picked).toHaveLength(before.picked)
    expect(askRequests).toHaveLength(before.asks)
    expect(openaiChat.mock.calls.filter(c => (c[0].messages[0].content ?? '').startsWith('You rewrite'))).toHaveLength(0)
    const rework = openaiChat.mock.calls.map(c => c[0]).filter(r => (r.messages[0].content ?? '').startsWith('You rework')).at(-1)!
    expect(rework.messages[1].content).toBe(LOOKED_UP)
    expect(rework.messages[2].content).toContain('Budgets per API key and per team')
    const [latest, first] = state().answers
    expect(latest).toMatchObject({ question: 'shorten this to talking points in order', text: TALKING_POINTS, reworked: true, source: first.source, ok: true })
    expect(first.source).toBe('Gateway docs')
    s.meetingStopped(ID)
    const ended = f.usage.find(e => (e as { event: string }).event === 'call_ended') as { properties: Record<string, unknown> }
    expect(ended.properties).toMatchObject({ ask_reworks: 1, ask_followups_rewritten: 0, ask_thread_turns: 2 })
  })
})
