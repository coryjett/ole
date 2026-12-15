// #79: a question or a new term from the other side brings the next bullets turn forward. #198: to 3 s after the last
// turn started (was 10 s), at most FAST_PER_MINUTE fast turns a minute.
import { describe, expect, it, vi } from 'vitest'
import { candidateTerms, createBulletsEngine, EARLY_CAP_HOLD_MS, EARLY_FLOW_MS, FAST_EARLY_MIN_MS, FAST_EARLY_PER_MINUTE, FAST_MIN_MS, FAST_PER_MINUTE, STALE_LINE_MS, fastTrigger, isQuestion, knownWords, type ChatFn } from '../../src/main/ole/core/bullets'
import { virtualClock } from '../../src/main/ole/core/replay'
import type { PreparedContext } from '../../src/main/ole/core/types'

describe('the trigger is pure string work (#79)', () => {
  it('questions: a question mark, or an interrogative opening (after an optional filler)', () => {
    for (const q of ['Does it support SAML?', 'what about pricing', 'How do you handle failover', 'So, can we self-host it', 'and which regions are covered', 'Is that GA yet', 'Should we start with a pilot', 'Who owns that today']) expect(isQuestion(q)).toBe(true)
    for (const q of ['We run six instances.', 'Thanks, that helps', 'Whatever works for you.', 'Domain names are fine', 'Isolation matters to us']) expect(isQuestion(q)).toBe(false)
  })

  it('terms: CamelCase, letters with digits, versions, ALLCAPS, capitalized words that do not start a sentence', () => {
    expect(candidateTerms('We moved to OpenShift and eBPF last year')).toEqual(['OpenShift', 'eBPF'])
    expect(candidateTerms('It runs on K8s with S3 and version 2.3.1')).toEqual(['K8s', 'S3', '2.3.1'])
    expect(candidateTerms('The SSO and our APIs, plus SCIM.')).toEqual(['SSO', 'APIs', 'SCIM'])
    expect(candidateTerms('we talked to Priya at Northwind about it')).toEqual(['Priya', 'Northwind'])
    // sentence starts, days, months, plain numbers, OK and I are not terms
    expect(candidateTerms('Great. Monday works, OK? I said 30 people at 10am, 3rd floor, 20% up')).toEqual([])
    expect(candidateTerms("Northwind's team")).toEqual([])
    expect(candidateTerms("our Northwind's team")).toEqual(['Northwind'])
  })

  it('a term counts only when the briefing and the bullets never mention it, and only once', () => {
    const known = knownWords('## Before you join\n- They run OpenShift 4.14 (CRM)\nEarlier bullet: Burst 429s fixed in 2.3')
    expect(fastTrigger('we also run OpenShift', known)).toBeNull()
    expect(fastTrigger('that was fixed in 2.3 I think', known)).toBeNull()
    expect(fastTrigger('we also run Nomad', known)).toEqual({ kind: 'term', term: 'nomad' })
    expect(fastTrigger('we also run Nomad', known, new Set(['nomad']))).toBeNull()
    expect(fastTrigger('does OpenShift matter?', known)).toEqual({ kind: 'question' })
  })
})

const ctx: PreparedContext = { meetingTitle: 'Sync', focus: null, text: '## Before you join\n- They run OpenShift (CRM)', preparedAt: 1 }

/** an engine on a virtual clock, answering every turn with no bullets (or the given ones), recording when turns started */
function harness(o: { fastMinMs?: number; staleMs?: number; bullets?: (turn: number) => string[] } = {}) {
  const clock = virtualClock()
  const starts: number[] = []
  const logs: string[] = []
  const chat = vi.fn<ChatFn>(async () => {
    starts.push(clock.now())
    const texts = o.bullets?.(starts.length) ?? []
    return { content: JSON.stringify({ bullets: texts.map(text => ({ text, source: 'issue #1' })) }) }
  })
  const engine = createBulletsEngine({
    chat, tools: () => [], callTool: async () => '', context: () => ctx, onBullets: () => {}, log: l => logs.push(l),
    now: clock.now, timers: clock.timers, ...(o.fastMinMs !== undefined ? { fastMinMs: o.fastMinMs } : {}), ...(o.staleMs !== undefined ? { staleMs: o.staleMs } : {}),
  })
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(r => setImmediate(r)) }
  const at = async (ms: number, speaker: string, text: string) => { await clock.advanceTo(ms, settle); engine.push({ speaker, text, startMs: ms }); await settle() }
  const until = (ms: number) => clock.advanceTo(ms, settle)
  return { engine, starts, logs, at, until }
}

describe('fast turns in the engine (#79)', () => {
  it('the default rhythm stays 45 s when nothing triggers', async () => {
    const h = harness()
    await h.at(0, 'Them', 'hello there')
    await h.at(5_000, 'Them', 'we have a busy quarter')
    await h.until(60_000)
    h.engine.stop()
    expect(h.starts).toEqual([0, 45_000])
    expect(h.logs.every(l => !l.endsWith(', fast'))).toBe(true)
  })

  it('a question from the other side runs the next turn 3 s after the last, and the log says fast', async () => {
    const h = harness()
    await h.at(0, 'Them', 'hello there')
    await h.at(1_000, 'Them', 'how does failover work?')
    await h.until(60_000)
    h.engine.stop()
    expect(FAST_MIN_MS).toBe(3_000)
    expect(h.starts).toEqual([0, 3_000])
    expect(h.logs[1]).toBe('ole bullets: 0 back, 0 shown, 0 without a source, 0 repeated, 0 lookups, fast')
  })

  it('a trigger after the floor has passed runs at once; at most one fast turn per 3 s', async () => {
    const h = harness()
    await h.at(0, 'Them', 'hello there')
    await h.at(12_000, 'Them', 'what about pricing?')
    await h.at(13_000, 'Them', 'and who signs off?')
    await h.at(14_000, 'Them', 'which regions?')
    await h.until(40_000)
    h.engine.stop()
    // 12 s: at once; the next two questions wait for 15 s, one turn for both
    expect(h.starts).toEqual([0, 12_000, 15_000])
  })

  it(`at most ${FAST_PER_MINUTE} fast turns a minute (#198): past it a trigger waits for the oldest to be a minute old`, async () => {
    const h = harness()
    await h.at(0, 'Them', 'hello there')
    // a question every 4 s: each one past the 3 s floor
    for (let i = 1; i <= 9; i++) await h.at(i * 4_000, 'Them', `what about item ${i}?`)
    await h.until(80_000)
    h.engine.stop()
    const fast = h.starts.slice(1)
    expect(FAST_PER_MINUTE).toBe(6)
    // six fast turns at 4 s to 24 s; the questions after that wait until the oldest of them (4 s) is a minute old, at
    // 64 s, sooner than the usual rhythm (24 s + 45 s), one turn for all three
    expect(fast).toEqual([4_000, 8_000, 12_000, 16_000, 20_000, 24_000, 64_000])
    expect(h.logs.filter(l => l.endsWith(', fast'))).toHaveLength(7)
  })

  it('the user\'s own lines never bring a turn forward', async () => {
    const h = harness()
    await h.at(0, 'Them', 'hello there')
    await h.at(3_000, 'Me', 'how does failover work?')
    await h.at(4_000, 'me', 'does Nomad matter?')
    await h.until(50_000)
    h.engine.stop()
    expect(h.starts).toEqual([0, 45_000])
  })

  it('a term the briefing has does nothing; a new one triggers once, then is known', async () => {
    const h = harness()
    await h.at(0, 'Them', 'hello there')
    await h.at(3_000, 'Them', 'we run OpenShift today')
    await h.until(20_000)
    expect(h.starts).toEqual([0])
    await h.at(46_000, 'Them', 'we also run Nomad')
    await h.until(60_000)
    // the 45 s turn ran at 45 s; Nomad brings the next one to 48 s
    expect(h.starts).toEqual([0, 45_000, 48_000])
    await h.at(70_000, 'Them', 'Nomad is a pain')
    await h.until(92_000)
    expect(h.starts).toEqual([0, 45_000, 48_000])
    h.engine.stop()
  })

  it('a term an earlier bullet already named does not trigger', async () => {
    const h = harness({ bullets: n => n === 1 ? ['Nomad support ended in 3.1'] : [] })
    await h.at(0, 'Them', 'hello there')
    await h.at(3_000, 'Them', 'we also run Nomad')
    await h.until(30_000)
    h.engine.stop()
    expect(h.starts).toEqual([0])
  })

  it('fastMinMs 0 turns it off, and it is never slower than the usual rhythm', async () => {
    const off = harness({ fastMinMs: 0 })
    await off.at(0, 'Them', 'hello there')
    await off.at(3_000, 'Them', 'how does failover work?')
    await off.until(50_000)
    off.engine.stop()
    expect(off.starts).toEqual([0, 45_000])

    const slow = harness({ fastMinMs: 120_000 })
    await slow.at(0, 'Them', 'hello there')
    await slow.at(3_000, 'Them', 'how does failover work?')
    await slow.until(50_000)
    slow.engine.stop()
    expect(slow.starts).toEqual([0, 45_000])
  })

  it('a trigger during a running turn makes the next one fast', async () => {
    const clock = virtualClock()
    const starts: number[] = []
    // each reply takes 6 s of call time
    const chat: ChatFn = () => { starts.push(clock.now()); return new Promise(r => clock.timers.set(() => r({ content: '{"bullets":[]}' }), 6_000)) }
    const engine = createBulletsEngine({ chat, tools: () => [], callTool: async () => '', context: () => ctx, onBullets: () => {}, log: () => {}, now: clock.now, timers: clock.timers })
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(r => setImmediate(r)) }
    engine.push({ speaker: 'Them', text: 'hello', startMs: 0 })
    await clock.advanceTo(2_000, settle)
    engine.push({ speaker: 'Them', text: 'can it run on-prem?', startMs: 2_000 })
    await clock.advanceTo(30_000, settle)
    engine.stop()
    // the first turn ends at 6 s, past the 3 s floor: the fast one starts as it ends
    expect(starts).toEqual([0, 6_000])
  })
})

// #198 (alpha.54 call: fast cards p50 11.2 s): while early lines flow, the floor between fast turns is 1.5 s and the cap
// 10 a minute; a fast turn takes every line since the last one, so a burst of early lines is one turn.
describe('fast turns while early lines flow (#198)', () => {
  /** like harness(), but each line can be an early one, and the prompts are kept */
  function flow() {
    const clock = virtualClock()
    const starts: number[] = []
    const prompts: string[] = []
    const chat = vi.fn<ChatFn>(async req => { starts.push(clock.now()); prompts.push(String(req.messages.at(-1)?.content ?? '')); return { content: '{"bullets":[]}' } })
    const engine = createBulletsEngine({ chat, tools: () => [], callTool: async () => '', context: () => ctx, onBullets: () => {}, log: () => {}, now: clock.now, timers: clock.timers })
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(r => setImmediate(r)) }
    const at = async (ms: number, text: string, early = true) => { await clock.advanceTo(ms, settle); engine.push({ speaker: 'Them', text, startMs: ms }, { early }); await settle() }
    return { engine, starts, prompts, at, until: (ms: number) => clock.advanceTo(ms, settle) }
  }

  it('an early question runs the next turn 1.5 s after the last; a final one waits the usual 3 s', async () => {
    expect(FAST_EARLY_MIN_MS).toBe(1_500)
    const h = flow()
    await h.at(0, 'hello there', false)
    await h.at(500, 'how does failover work?')
    await h.until(10_000)
    h.engine.stop()
    expect(h.starts).toEqual([0, 1_500])

    const finals = flow()
    await finals.at(0, 'hello there', false)
    await finals.at(500, 'how does failover work?', false)
    await finals.until(10_000)
    finals.engine.stop()
    expect(finals.starts).toEqual([0, 3_000])
  })

  it('coalesces: early lines inside the floor make one turn that reads them all, never a turn per line', async () => {
    const h = flow()
    await h.at(0, 'hello there', false)
    await h.at(200, 'which regions does it run in?')
    await h.at(600, 'we also run Nomad for batch')
    await h.at(1_000, 'and what does support cost?')
    await h.at(1_300, 'the team is about twelve people')
    await h.until(20_000)
    h.engine.stop()
    expect(h.starts).toEqual([0, 1_500])
    for (const said of ['which regions', 'Nomad', 'support cost', 'twelve people']) expect(h.prompts[1]).toContain(said)
  })

  it(`at most ${FAST_EARLY_PER_MINUTE} fast turns a minute while they flow; the usual 45 s rhythm is unchanged`, async () => {
    expect(FAST_EARLY_PER_MINUTE).toBe(12)
    const h = flow()
    await h.at(0, 'hello there', false)
    // an early question every 2 s: each past the 1.5 s floor
    for (let i = 1; i <= 15; i++) await h.at(i * 2_000, `what about item ${i}?`)
    await h.until(70_000)
    h.engine.stop()
    // twelve fast turns at 2 s to 24 s, then the questions wait until the oldest (2 s) is a minute old: one turn for the rest
    expect(h.starts.slice(1)).toEqual([2_000, 4_000, 6_000, 8_000, 10_000, 12_000, 14_000, 16_000, 18_000, 20_000, 22_000, 24_000, 62_000])

    const quiet = flow()
    await quiet.at(0, 'hello there')
    await quiet.at(5_000, 'we have a busy quarter')
    await quiet.until(50_000)
    quiet.engine.stop()
    expect(quiet.starts).toEqual([0, 45_000])
  })

  it(`the higher cap holds ${EARLY_CAP_HOLD_MS / 1000} s after the last early line (card tail): the minute's turns came while they flowed`, async () => {
    expect(EARLY_CAP_HOLD_MS).toBe(60_000)
    const h = flow()
    await h.at(0, 'hello there', false)
    // ten fast turns while early lines flow, 2 s to 20 s
    for (let i = 1; i <= 10; i++) await h.at(i * 2_000, `what about item ${i}?`)
    await h.until(39_000)
    expect(h.starts).toHaveLength(11)
    // 20 s after the last early line the flow is over (the 3 s floor is back), but its cap still holds: ten turns in the
    // last minute are under it, so a final question runs now, not at the usual rhythm (65 s) the lower cap (6) left it
    await h.at(40_000, 'and how does failover work?', false)
    await h.until(70_000)
    h.engine.stop()
    expect(h.starts.slice(11)).toEqual([40_000])
  })

  it(`the flow ends ${EARLY_FLOW_MS / 1000} s after the last early line: back to the 3 s floor`, async () => {
    const h = flow()
    await h.at(0, 'hello there', false)
    await h.at(1_000, 'we have a busy quarter')
    await h.until(44_000)
    expect(h.starts).toEqual([0])
    await h.at(46_000, 'hello again', false)
    await h.at(46_500, 'how does failover work?', false)
    await h.until(60_000)
    h.engine.stop()
    // the 45 s turn read the early line; 45 s after it, a final question waits the usual 3 s
    expect(h.starts).toEqual([0, 45_000, 48_000])
  })

  it('a fast turn\'s lookups are quick (the shorter server budget); a turn on the usual rhythm\'s are not', async () => {
    const clock = virtualClock()
    const quick: Array<boolean | undefined> = []
    let n = 0
    const chat: ChatFn = async () => {
      n++
      // each turn's first reply asks one lookup, its second answers
      return n % 2 ? { content: null, tool_calls: [{ id: `c${n}`, type: 'function', function: { name: 'src__search_calls', arguments: JSON.stringify({ query: `q${n}` }) } }] } : { content: '{"bullets":[]}' }
    }
    const tool = { name: 'src__search_calls', serverId: 'src', serverName: 'Source', tool: 'search_calls', description: '', parameters: { type: 'object', properties: { query: { type: 'string' } } } }
    const engine = createBulletsEngine({ chat, tools: () => [tool], callTool: async (_name, _args, o) => { quick.push(o?.quick); return 'result' }, context: () => ctx, onBullets: () => {}, log: () => {}, now: clock.now, timers: clock.timers })
    const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(r => setImmediate(r)) }
    engine.push({ speaker: 'Them', text: 'hello there', startMs: 0 })
    await settle()
    await clock.advanceTo(1_000, settle)
    engine.push({ speaker: 'Them', text: 'how does failover work?', startMs: 1_000 }, { early: true })
    await settle()
    await clock.advanceTo(10_000, settle)
    await settle()
    engine.stop()
    expect(quick).toEqual([undefined, true])
  })
})

describe('a statement that waits brings a turn forward (#198)', () => {
  it('a plain statement from the other side gets a turn STALE_LINE_MS after it arrived, not at 45 s', async () => {
    const h = harness({ staleMs: STALE_LINE_MS })
    await h.at(0, 'Them', 'hello there')
    await h.until(1_000)
    expect(h.starts).toEqual([0])
    await h.at(10_000, 'Them', 'we use it for data privacy')
    await h.until(20_000)
    expect(h.starts).toEqual([0, 10_000 + STALE_LINE_MS])
  })
  it('the user\'s own lines never do', async () => {
    const h = harness({ staleMs: STALE_LINE_MS })
    await h.at(0, 'Them', 'hello there')
    await h.at(10_000, 'Me', 'we use it for data privacy')
    await h.until(30_000)
    expect(h.starts).toEqual([0])
  })
  it('a burst of statements is one turn, and the per-minute cap still holds', async () => {
    const h = harness({ staleMs: STALE_LINE_MS })
    await h.at(0, 'Them', 'hello there')
    for (let t = 10_000; t < 70_000; t += 1_000) await h.at(t, 'Them', `statement number ${t}`)
    await h.until(70_000)
    const inMinute = h.starts.filter(x => x >= 10_000 && x < 70_000)
    expect(inMinute.length).toBeLessThanOrEqual(FAST_PER_MINUTE)
    expect(inMinute[0]).toBe(10_000 + STALE_LINE_MS)
  })
  it('off by default: without staleMs the rhythm stays 45 s', async () => {
    const h = harness()
    await h.at(0, 'Them', 'hello there')
    await h.at(10_000, 'Them', 'we use it for data privacy')
    await h.until(30_000)
    expect(h.starts).toEqual([0])
  })
})
