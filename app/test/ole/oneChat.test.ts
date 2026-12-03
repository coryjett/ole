// One chat box during a call (#185): one model turn decides whether a message asks, takes a note, corrects Ole's
// record or steers it; corrections stick (call memory, bullets, prompts, the saved record) and every action has Undo.
// The core session runs on an in-memory host, as in coreSession.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OleHost, OleSettings } from '../../src/main/ole/core/host'
import type { OleCallMemory, OleLiveState, SecretName } from '../../src/main/ole/core/types'
import { savedCallMemory } from '../../src/main/ole/core/callSummary'
import { buildBulletsPrompt } from '../../src/main/ole/core/bullets'
import { correctBullet, correctionLine, correctMemory, CORRECTIONS_MAX, replaceWords, withCorrection } from '../../src/main/ole/core/corrections'

vi.mock('../../src/main/ole/core/mcp', async (orig) => {
  const real = await orig<typeof import('../../src/main/ole/core/mcp')>()
  return { ...real, createMcpClient: () => ({ listTools: async () => [{ name: 'search_accounts', inputSchema: { type: 'object' } }], listPrompts: async () => [], getPrompt: async () => '', callTool: async () => '[]' }) }
})

/** the tools the chat turn calls, per test */
let route: Array<{ name: string; args: Record<string, unknown> }> = []
/** what the summarizer model says: it keeps the misheard name every time */
const DONNA = { summary: 'Donna will send the auth plan.', openQuestions: ['Can Donna join Friday?'], commitments: [{ who: 'Donna', what: 'send the auth plan', done: false }] }
type Req = { messages: Array<{ role: string; content: string | null }>; tools?: Array<{ function: { name: string } }> }
const openaiChat = vi.fn(async (req: Req) => {
  const sys = req.messages[0].content ?? ''
  if (sys.includes('one message the user typed into the chat')) {
    return { role: 'assistant', content: null, tool_calls: route.map((r, i) => ({ id: `c${i}`, type: 'function', function: { name: r.name, arguments: JSON.stringify(r.args) } })) }
  }
  if (sys.includes('surfacing short context bullets')) return { role: 'assistant', content: JSON.stringify({ bullets: [{ text: 'Donna owns the auth follow-up', source: 'ticket #4821', heard: 'Donna will own the auth follow-up' }] }) }
  if (sys.includes('running record of a live call')) return { role: 'assistant', content: JSON.stringify(DONNA) }
  if (sys.includes('question the user typed')) return { role: 'assistant', content: JSON.stringify({ answer: 'March.', source: 'opportunity: Renewal' }) }
  return { role: 'assistant', content: '## Before you join\n- x' }
})
vi.mock('../../src/main/ole/core/openai', async (orig) => ({ ...(await orig<object>()), openaiChat }))

const ID = '00000000-0000-4000-8000-000000000185'
const OTHER = '00000000-0000-4000-8000-000000000009'
let now = 1_000_000

function memoryHost() {
  let settings: OleSettings = { oleAssistant: 'openai', oleMcpServers: [{ id: 'crm', name: 'CRM', url: 'https://crm.example/mcp', enabled: true }] }
  const secrets = new Map<SecretName, string>([['openai', 'sk-test-123456']])
  const files = new Map<string, string>()
  const host: OleHost = {
    settings: { get: () => settings, patch: (p) => (settings = { ...settings, ...p }) },
    secrets: { read: (n) => secrets.get(n) ?? null, write: (n, v) => { if (v) secrets.set(n, v); else secrets.delete(n) }, remove: (n) => { secrets.delete(n) } },
    send: () => {},
    notes: { read: () => '' },
    // saved as JSON and read back as Yogurt does (index.ts: savedCallMemory over the file)
    files: {
      saveCall: (id, m) => files.set(`call:${id}`, JSON.stringify(m)),
      loadCall: (id) => files.has(`call:${id}`) ? savedCallMemory(JSON.parse(files.get(`call:${id}`)!)) : null,
    },
    genericTitle: () => false,
    clock: { now: () => now, after: () => {}, every: () => {} },
    log: { warn: () => {} },
  }
  return { host, files }
}

const calls = (part: string) => openaiChat.mock.calls.map(c => c[0] as Req).filter(r => (r.messages[0].content ?? '').includes(part))
const promptOf = (r: Req) => r.messages.map(m => m.content ?? '').join('\n')

/** a call with one line from Donna, a bullet and a summary pass that both say "Donna", 65 s in */
async function call(m = memoryHost()) {
  const { createOleSession } = await import('../../src/main/ole/core/session')
  const s = createOleSession(m.host, { checkEveryMs: 0, autoEveryMs: 0, summaryEveryMs: 0 })
  s.meetingStarted({ id: ID, title: 'Acme renewal' })
  s.segment({ meetingId: ID, track: 'them', speaker: 'Donna', text: 'Donna will own the auth follow-up next week', startMs: 0 })
  await vi.waitFor(() => {
    expect(s.handlers.state().bullets).toHaveLength(1)
    expect(s.handlers.state().commitments).toHaveLength(1)
  }, { timeout: 3000 })
  now += 65_000
  return { s, m, state: () => s.handlers.state() as OleLiveState, memory: () => s.handlers.call(ID) as OleCallMemory }
}

beforeEach(() => { openaiChat.mockClear(); route = []; now = 1_000_000 })

describe('one message, one model turn decides (#185)', () => {
  it('a message that only asks: an answer, no note, no correction', async () => {
    const { s, state, memory } = await call()
    const before = memory()
    route = [{ name: 'answer', args: { question: 'when is the renewal?' } }]
    const { entry } = await s.handlers.chat('when is the renewal?')
    expect(entry).toMatchObject({ question: 'when is the renewal?', text: 'March.', ok: true })
    expect(entry?.actions).toBeUndefined()
    expect(state().corrections).toEqual([])
    expect(state().directions).toEqual([])
    expect(memory()).toEqual(before)
    // the router turn offered the four local tools through the function-calling path Ask uses
    expect(calls('one message the user typed')[0].tools?.map(t => t.function.name)).toEqual(['answer', 'add_note', 'correct', 'direct'])
    expect(calls('question the user typed')).toHaveLength(1)
    expect(state().answers[0]).toMatchObject({ id: entry!.id, text: 'March.' })
  })

  it('a reply with no tool call is a question, as Ask was before', async () => {
    const { s } = await call()
    route = []
    const { entry } = await s.handlers.chat('who signs?')
    expect(entry).toMatchObject({ text: 'March.' })
    expect(entry?.actions).toBeUndefined()
  })

  it('a message that only notes: My notes gets it with the call time, and nothing is asked', async () => {
    const { s, state } = await call()
    route = [{ name: 'add_note', args: { text: 'Send the deck' } }]
    const { entry } = await s.handlers.chat('note: send the deck')
    expect(entry?.actions).toEqual([{ id: 'x1', kind: 'note', text: 'Added to your notes', note: 'Send the deck', callMs: 65_000 }])
    expect(entry?.text).toBe('')
    expect(calls('question the user typed')).toHaveLength(0)
    expect(state().corrections).toEqual([])
    // the window showing the chat writes it as `- [01:05] Send the deck` (oneChatBox.test.ts, noteTabs.test.ts)
  })

  it('a note and a correction in one message: both happen, and the reply lists both', async () => {
    const { s, state } = await call()
    route = [{ name: 'add_note', args: { text: 'Dana owns the auth follow-up' } }, { name: 'correct', args: { find: 'Donna', replace: 'Dana' } }]
    const { entry } = await s.handlers.chat('note that Dana owns the auth follow-up')
    expect(entry?.actions?.map(a => [a.kind, a.text])).toEqual([
      ['note', 'Added to your notes'],
      ['correct', "Fixed: 'Donna' → 'Dana' in 1 commitment, 1 open question, the summary, 1 bullet and the speaker name"],
    ])
    expect(entry?.actions?.[0].note).toBe('Dana owns the auth follow-up')
    expect(state().corrections).toEqual([{ find: 'Donna', replace: 'Dana' }])
    expect(state().commitments[0].who).toBe('Dana')
  })

  it('a message starting with > is just a message: the chat decides (the > syntax is gone)', async () => {
    const { s, state } = await call()
    route = [{ name: 'direct', args: { text: 'focus on pricing', reply: "I'll focus on pricing" } }]
    const { entry } = await s.handlers.chat('> focus on pricing')
    expect(promptOf(calls('one message the user typed')[0])).toContain('Message: > focus on pricing')
    expect(entry?.actions?.map(a => a.text)).toEqual(["Got it, I'll focus on pricing"])
    expect(state().directions).toEqual(['focus on pricing'])
  })

  it('every path into a prompt goes through the quote-stripping line cleaner', async () => {
    const { s, state } = await call()
    route = [{ name: 'correct', args: { find: '"Donna"', replace: '`Dana`' } }, { name: 'add_note', args: { text: 'say "yes" `now`' } }, { name: 'answer', args: { question: 'is "it" `on`?' } }]
    const { entry } = await s.handlers.chat('fix "Donna" to `Dana`')
    expect(promptOf(calls('one message the user typed')[0])).toContain('Message: fix Donna to Dana')
    expect(state().corrections).toEqual([{ find: 'Donna', replace: 'Dana' }])
    expect(entry?.actions?.find(a => a.kind === 'note')?.note).toBe('say yes now')
    expect(promptOf(calls('question the user typed')[0])).toContain('Question: is it on?')
  })
})

describe('corrections stick (#185)', () => {
  it("a correction rewrites a commitment's who, a bullet with its Heard line, the open questions and the summary", async () => {
    const { s, state, memory } = await call()
    route = [{ name: 'correct', args: { find: 'Donna', replace: 'Dana' } }]
    await s.handlers.chat('it is Dana, not Donna')
    expect(state().commitments).toEqual([{ who: 'Dana', what: 'send the auth plan' }])
    expect(state().openQuestions).toEqual(['Can Dana join Friday?'])
    expect(memory().summary).toBe('Dana will send the auth plan.')
    expect(state().bullets[0]).toMatchObject({ text: 'Dana owns the auth follow-up', heard: 'Dana will own the auth follow-up' })
  })

  it('the next summary pass, with a model that keeps returning the old name, still shows the corrected one', async () => {
    const { s, state, memory } = await call()
    route = [{ name: 'correct', args: { find: 'Donna', replace: 'Dana' } }]
    await s.handlers.chat('it is Dana, not Donna')
    const passes = calls('running record of a live call').length
    // the speaker was renamed too: her next line reaches Ole as Dana's
    s.segment({ meetingId: ID, track: 'them', speaker: 'Donna', text: 'I can also share the rollout dates', startMs: 70_000 })
    await vi.waitFor(() => expect(calls('running record of a live call').length).toBeGreaterThan(passes), { timeout: 3000 })
    await vi.waitFor(() => expect(memory().summary).toBe('Dana will send the auth plan.'), { timeout: 3000 })
    expect(state().commitments[0].who).toBe('Dana')
    const prompt = promptOf(calls('running record of a live call').at(-1)!)
    expect(prompt).toContain('Corrections from the user (always apply):\n- write "Dana", never "Donna"')
    expect(prompt).toContain('Dana: I can also share the rollout dates')
    // Ask and the bullets get the corrections too
    route = [{ name: 'answer', args: { question: 'who owns auth?' } }]
    await s.handlers.chat('who owns auth?')
    expect(promptOf(calls('question the user typed').at(-1)!)).toContain('Corrections from the user (always apply)')
    expect(buildBulletsPrompt({ context: null, lines: [], previous: [], corrections: state().corrections })[1].content).toContain('Corrections from the user (always apply):\n- write "Dana", never "Donna"')
  })

  it('Undo restores the record exactly: correction, direction and note', async () => {
    const { s, state, memory } = await call()
    const before = { memory: memory(), bullets: state().bullets, corrections: state().corrections, directions: state().directions }
    const bulletId = state().bullets[0].id
    route = [{ name: 'correct', args: { find: 'Donna', replace: 'Dana' } }, { name: 'direct', args: { text: 'focus on auth' } }, { name: 'add_note', args: { text: 'auth plan' } }]
    const { entry } = await s.handlers.chat('Dana, not Donna; focus on auth; note the auth plan', undefined, undefined, bulletId)
    expect(state().bullets[0].note).toBe('auth plan')
    for (const a of entry!.actions!) s.handlers.undo(entry!.id, a.id)
    expect({ memory: memory(), bullets: state().bullets, corrections: state().corrections, directions: state().directions }).toEqual(before)
    expect(state().answers[0].actions?.every(a => a.undone)).toBe(true)
    // twice, or for another call, changes nothing
    s.handlers.undo(entry!.id, 'x1')
    s.handlers.undo(entry!.id, 'x1', OTHER)
    expect(memory()).toEqual(before.memory)
  })

  it('Undo after a summary pass changed the record swaps only the words back', () => {
    const m: OleCallMemory = { summary: 'Donna and Dana', openQuestions: [], commitments: [] }
    const fixed = correctMemory(m, [{ find: 'Donna', replace: 'Dana' }]).memory
    expect(fixed.summary).toBe('Dana and Dana')
    // the session puts back the exact record when nothing changed since; this is the fallback for a changed one
    expect(correctMemory({ ...fixed, summary: 'Dana again' }, [{ find: 'Dana', replace: 'Donna' }]).memory.summary).toBe('Donna again')
  })

  it('corrections are saved with the call and read back by ole:call, and the after-call summary gets them', async () => {
    const { s, m } = await call()
    route = [{ name: 'correct', args: { find: 'Donna', replace: 'Dana' } }]
    await s.handlers.chat('it is Dana')
    expect(s.handlers.call(ID)?.corrections).toEqual([{ find: 'Donna', replace: 'Dana' }])
    s.meetingStopped(ID)
    expect(JSON.parse(m.files.get(`call:${ID}`)!).corrections).toEqual([{ find: 'Donna', replace: 'Dana' }])
    expect(s.notesInput(ID)).toContain('**Corrections from the user (always apply)**\n- Dana, not Donna')
    // after a restart: read from the file
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const again = createOleSession(m.host, { checkEveryMs: 0, autoEveryMs: 0 })
    expect(again.handlers.call(ID)).toMatchObject({ commitments: [{ who: 'Dana', what: 'send the auth plan' }], corrections: [{ find: 'Donna', replace: 'Dana' }] })
    expect(again.notesInput(ID)).toContain('- Dana, not Donna')
    // the next call starts with none
    s.meetingStarted({ id: OTHER, title: 'Next' })
    expect(s.handlers.state().corrections).toEqual([])
  })

  it('a message or Undo for another call changes nothing (#125, #182)', async () => {
    const { s, state, memory } = await call()
    const before = memory()
    route = [{ name: 'correct', args: { find: 'Donna', replace: 'Dana' } }]
    expect((await s.handlers.chat('it is Dana', undefined, OTHER)).entry).toBeNull()
    expect(calls('one message the user typed')).toHaveLength(0)
    expect(memory()).toEqual(before)
    expect(state().corrections).toEqual([])
    // the #182 path itself (noteBullet with a stale forMeeting) is covered in steerCall.test.ts; that test came with #182
    // and passes before this change
  })
})

describe('correction helpers (#185)', () => {
  it('whole words in any case only, capped like the directions, one per wrong word', () => {
    expect(replaceWords('Donna, donna and Madonna', 'Donna', 'Dana')).toEqual({ text: 'Dana, Dana and Madonna', n: 2 })
    let list = [{ find: 'A', replace: 'B' }]
    list = withCorrection(list, { find: 'a', replace: 'C' })
    expect(list).toEqual([{ find: 'a', replace: 'C' }])
    for (let i = 0; i < CORRECTIONS_MAX + 3; i++) list = withCorrection(list, { find: `w${i}`, replace: 'x' })
    expect(list).toHaveLength(CORRECTIONS_MAX)
    expect(correctBullet({ id: 'b', text: 'no match', source: 's', at: 1 }, list)).toEqual({ id: 'b', text: 'no match', source: 's', at: 1 })
    expect(correctionLine({ find: 'A', replace: 'B' }, { summary: false, commitments: 0, questions: 0, bullets: 0 })).toBe("Fixed: 'A' → 'B', from now on")
    expect(correctionLine({ find: 'A', replace: 'B' }, { summary: false, commitments: 1, questions: 0, bullets: 2 })).toBe("Fixed: 'A' → 'B' in 1 commitment and 2 bullets")
  })
  it('a scoped correction leaves the other parts alone', () => {
    const m: OleCallMemory = { summary: 'Donna', openQuestions: ['Donna?'], commitments: [{ who: 'Donna', what: 'x' }] }
    const out = correctMemory(m, [{ find: 'Donna', replace: 'Dana', scope: 'commitments' }])
    expect(out.memory).toEqual({ summary: 'Donna', openQuestions: ['Donna?'], commitments: [{ who: 'Dana', what: 'x' }] })
    expect(savedCallMemory({ summary: '', openQuestions: [], commitments: [], corrections: [{ find: '"x"', replace: 'y', scope: 'nope' }, 7, { find: 'z' }] })?.corrections).toEqual([{ find: 'x', replace: 'y' }])
  })
})
