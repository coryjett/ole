import { afterEach, expect, it, vi } from 'vitest'
import { openStore, type Store } from '../src/main/store'
import { VectorIndex } from '../src/main/library/vectors'
import { Library } from '../src/main/library/store'
import { createAskTools, askTools } from '../src/main/library/agentTools'
import { runAgent, type AgentModel, type AgentReadTrace } from '../src/main/library/agent'
import { seed, now, cases, ownershipPass } from './fixtures/askAgent'
import { questionKind } from '../src/main/library/kind'
import { parseFilters } from '../src/main/library/filters'

const stores: Store[] = []
afterEach(() => { stores.splice(0).forEach(s => s.close()); vi.useRealTimers() })
function rig(scope?: string[]) {
  const store = openStore(':memory:'); stores.push(store)
  const ids = seed(store), library = new Library(store.db)
  const deps = { store, library, indexer: { ensure: () => {}, vectors: () => new VectorIndex() }, embedder: { ready: () => false, query: async () => undefined } }
  return { ...deps, ids, tools: createAskTools(deps, { now, scope }) }
}
const model = (turn: AgentModel['turn']): AgentModel => ({ contextSize: 32768, count: async texts => texts.map(t => Math.ceil(t.length / 3)), turn })

function selectedNotes() {
  const t = rig()
  const add = (title: string, minutes: number, summary: string, text: string) => {
    const m = t.store.createMeeting({ title, startedAt: now - minutes * 60000, endedAt: now, attendees: [{ name: 'John Vale', email: null }], state: 'done', eventId: null, app: null })
    t.store.setNotes(m.id, { enhanced: summary })
    t.store.addSegments([{ meetingId: m.id, track: 'them', speaker: 'John Vale', text, startMs: 60000, endMs: 90000 }])
    return m.id
  }
  const first = add('Planning workshop', 30, 'The team compared onboarding options.', 'Start with one shared project and ask new members where they get stuck.')
  const second = add('Practice session', 60, 'The team tried the first project.', 'Give every new member a task they can finish before lunch.')
  const folder = t.store.createFolder('Workshops')
  t.store.addToFolder(folder.id, first); t.store.addToFolder(folder.id, second)
  return { ...t, first, second, folder: folder.id }
}

it('shows that an unmatched spelling can miss a selected transcript without making the note unreadable', async () => {
  const t = selectedNotes(), tools = createAskTools(t, { now, scope: [t.first] })
  expect((await tools.call('search_words', { words: 'John', meeting_ids: null })).items[0].text).toContain('one shared project')
  for (const words of ['Jon', 'Johnny', 'lessons']) expect((await tools.call('search_words', { words, meeting_ids: null })).items).toEqual([])
  expect((await tools.call('get_summary', { meeting_id: t.first })).items[0].text).toContain('onboarding')
  expect((await tools.call('get_transcript', { meeting_id: t.first, from_ms: 0, to_ms: 300000 })).items[0].text).toContain('one shared project')
})

it.each(['note', 'folder', 'no summary', 'undated note'])('reads selected %s evidence before accepting a first-turn missing-answer claim', async selection => {
  const t = selectedNotes(), trace: AgentReadTrace[] = [], visible: string[] = []
  if (selection === 'no summary') t.store.setNotes(t.first, { enhanced: '' })
  const scope = selection === 'folder' ? t.store.folderMeetingIds(t.folder) : [t.first]
  const tools = createAskTools(t, { now, scope })
  const question = selection === 'undated note' ? 'What should I share with Ada about lessons from Jon?' : "What should I share with Ada about today's lessons from Jon and takeaways?"
  if (selection !== 'undated note') expect(questionKind(question, parseFilters(question, { now, names: ['John Vale'] }))).toBe('across')
  let turns = 0
  const got = await runAgent({ tools, question, history: [], now, onRead: r => trace.push(r), onToken: text => visible.push(text), onReset: () => { visible.length = 0 }, model: model(async (req, token) => {
    turns++
    if (turns === 1) return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: 'Jon lessons', meeting_ids: null } }], read: 1, written: 1 }
    const sources = JSON.stringify(req.history)
    const read = sources.includes('one shared project') && (selection !== 'folder' || sources.includes('finish before lunch'))
    const evidence = req.history.flatMap(h => h.type === 'user' && h.text.includes('<additional_sources>\n') ? JSON.parse(h.text.split('<additional_sources>\n')[1].split('\n</additional_sources>')[0]).sources : [])
    const source = evidence.find((s: { text: string }) => s.text.includes('one shared project'))
    const answer = read ? `Share the lesson to start with one shared project. [${source.n}]` : "Your notes don't hold that answer."
    token(answer)
    return { text: answer, history: req.history, calls: [], read: 1, written: 1 }
  }) })
  expect(got.answer).toContain('one shared project')
  expect(visible.join('')).toBe(got.answer)
  expect(visible.join('')).not.toContain("don't hold")
  expect(got.sources.every(s => scope.includes(s.meetingId))).toBe(true)
  expect(got.answer).toContain(`[${got.sources.find(s => s.excerpt?.includes('one shared project'))!.n}]`)
  expect(trace.filter(r => r.name === 'get_transcript').map(r => r.args)).toEqual(scope.map(meeting_id => ({ meeting_id, from_ms: 0, to_ms: 300000 })))
  expect(got.rounds).toBe(1 + scope.length)
})

it('allows a genuine absence after bounded reads of the selected folder', async () => {
  const t = selectedNotes(), trace: AgentReadTrace[] = []
  const scope = t.store.folderMeetingIds(t.folder)
  let turns = 0
  const got = await runAgent({ tools: createAskTools(t, { now, scope }), question: 'What was the lunch budget?', history: [], now, onRead: r => trace.push(r), model: model(async req => {
    if (++turns === 1) return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: 'budget', meeting_ids: null } }], read: 1, written: 1 }
    return { text: "Your notes don't hold that answer.", history: req.history, calls: [], read: 1, written: 1 }
  }) })
  expect(got.answer).toBe("Your notes don't hold that answer.")
  expect(trace.filter(r => r.origin === 'scope').map(r => r.effectiveMeetingIds)).toEqual(scope.map(id => [id]))
  expect(got.rounds).toBe(3)
})

it.each(['failed read', 'time', 'rounds'])('does not turn %s into a missing-answer claim for an unread selection', async reason => {
  const t = selectedNotes(), tools = createAskTools(t, { now, scope: [t.first] }), trace: AgentReadTrace[] = [], visible: string[] = []
  const call = tools.call
  tools.call = async (...args) => {
    if (reason === 'failed read' && args[0] === 'get_transcript') throw new Error('Read failed')
    return call(...args)
  }
  let turns = 0, clock = 0
  await expect(runAgent({ tools, question: 'What should I share about lessons from Jon?', history: [], now, clock: () => clock,
    onRead: r => trace.push(r), onToken: text => visible.push(text), onReset: () => { visible.length = 0 }, model: model(async (req, token) => {
      if (++turns <= (reason === 'rounds' ? 4 : 1)) return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: 'Jon', meeting_ids: null } }], read: 1, written: 1 }
      if (reason === 'time') clock = 50000
      const text = "Your notes don't hold that answer."
      token(text)
      return { text, history: req.history, calls: [], read: 1, written: 1 }
    }) })).rejects.toThrow('selected notes were not checked')
  expect(visible).toEqual([])
  expect(trace.length).toBeLessThanOrEqual(4)
  expect(trace.filter(r => r.origin).every(r => r.status === 'failed')).toBe(true)
})

it('rejects empty model selections while preserving inherited and server-empty contexts', async () => {
  const t = rig()
  expect(askTools.search_words.params.properties.meeting_ids.oneOf[0].minItems).toBe(1)
  expect(askTools.find_meetings.params.properties.title.oneOf[0].minLength).toBe(1)
  await expect(t.tools.call('search_words', { words: 'pricing', meeting_ids: [] })).rejects.toThrow('meeting_ids')
  await expect(t.tools.call('find_meetings', { title: '' })).rejects.toThrow('null')
  const inherited = await t.tools.call('search_words', { words: 'pricing', meeting_ids: null }, { meetingIds: [t.ids.c25] })
  expect(inherited.items.map(i => i.meetingId)).toEqual([t.ids.c25])
  expect((await t.tools.call('search_words', { words: 'pricing', meeting_ids: null }, { meetingIds: [] })).items).toEqual([])
  const scoped = createAskTools(t, { now, scope: [] })
  await expect(scoped.call('search_words', { words: 'pricing', meeting_ids: [t.ids.c25] })).rejects.toThrow('meeting_ids')
})

it('records rejected versus executed calls, effective selection and the numbered evidence', async () => {
  const t = rig(), trace: AgentReadTrace[] = []; let n = 0
  const got = await runAgent({ tools: t.tools, question: 'What is the price?', history: [], now, onRead: e => trace.push(e), model: model(async req => {
    if (++n === 1) return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: 'pricing', meeting_ids: [] } }], read: 1, written: 1 }
    if (n === 2) {
      expect(req.requireSearch).toBe(true)
      expect(JSON.stringify(req.history)).toContain('Use null')
      return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: 'pricing', meeting_ids: [t.ids.c25] } }], read: 1, written: 1 }
    }
    return { text: 'Thirty dollars for fifty seats. [1]', history: req.history, calls: [], read: 1, written: 1 }
  }) })
  expect(got.rounds).toBe(2)
  expect(trace.map(e => e.status)).toEqual(['rejected', 'executed'])
  expect(trace[1]).toMatchObject({ selection: 'explicit', effectiveMeetingIds: [t.ids.c25], effectiveMeetingCount: 1 })
  expect(trace[1].result).toMatchObject({ sources: [{ n: 1, meeting_id: t.ids.c25, text: expect.stringContaining('fifty') }] })
})


it('recovers once after a control-only post-tool turn while preserving history and the read count', async () => {
  const t = rig(); let n = 0; const visible: string[] = []; let before: unknown[] = []
  const got = await runAgent({ tools: t.tools, question: 'What is the price?', history: [], now, onToken: s => visible.push(s), model: model(async req => {
    n++
    if (n === 1) return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: 'pricing' } }], read: 1, written: 1 }
    if (n === 2) { before = req.history; return { text: '', history: req.history, calls: [], controlSyntax: true, stopReason: 'eogToken', read: 1, written: 1 } }
    expect(req.tools).toBeUndefined()
    expect(req.history.slice(0, before.length)).toEqual(before)
    return { text: 'Thirty dollars for fifty seats. [1]', history: req.history, calls: [], read: 1, written: 1 }
  }) })
  expect(n).toBe(3)
  expect(got.rounds).toBe(1)
  expect(visible.join('')).toBe('Thirty dollars for fifty seats. [1]')
})

it('stops after one recovery and keeps valid partial text when recovery fails', async () => {
  const t = rig(), visible: string[] = []; let n = 0
  await expect(runAgent({ tools: t.tools, question: 'What is the price?', history: [], now, onToken: s => visible.push(s), onReset: () => { visible.length = 0 }, model: model(async (req, token) => {
    n++
    if (n === 1) return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: 'pricing' } }], read: 1, written: 1 }
    if (n === 2) token('The price is')
    return { text: '', history: req.history, calls: [], stopReason: 'stopGenerationTrigger', read: 1, written: 1 }
  }) })).rejects.toThrow('did not finish an answer')
  expect(n).toBe(3)
  expect(visible.join('')).toBe('The price is')
})

it('recovers a final non-text stop without adding a fifth read round', async () => {
  const t = rig(); let n = 0
  const got = await runAgent({ tools: t.tools, question: 'What is the price?', history: [], now, model: model(async req => {
    n++
    if (n <= 4) return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: 'pricing' } }], read: 1, written: 1 }
    expect(req.tools).toBeUndefined()
    if (n === 5) return { text: '', history: req.history, calls: [], stopReason: 'stopGenerationTrigger', read: 1, written: 1 }
    return { text: 'Thirty dollars per seat. [1]', history: req.history, calls: [], read: 1, written: 1 }
  }) })
  expect(n).toBe(6)
  expect(got.rounds).toBe(4)
  expect(got.answer).toContain('Thirty')
})


it('clarifies duplicate singular titles before reading summaries or calling a model', async () => {
  const t = rig(), turn = vi.fn<AgentModel['turn']>()
  for (const question of ['What was standup about?', 'What happened in Cedar / Northstar?']) {
    const got = await runAgent({ tools: t.tools, model: model(turn), question, history: [], now })
    expect(got.answer).toMatch(/Which .+ meeting do you mean, .+2026.+\?$/)
    expect(got.answer).not.toMatch(/release|quote|\[\d+\]/)
    expect(got.sources).toEqual([]); expect(got.rounds).toBe(0)
  }
  expect(turn).not.toHaveBeenCalled()
  expect(t.tools.headStart('What has Cedar asked for?').clarification).toBeUndefined()
  expect(t.tools.headStart('Summarize all standup meetings').clarification).toBeUndefined()
  expect(t.tools.headStart('What was standup about today?').items.map(i => i.meetingId)).toEqual([t.ids.s25])
  expect(t.tools.headStart('What was standup about?', [t.ids.s20]).items.map(i => i.meetingId)).toEqual([t.ids.s20])
  expect(createAskTools(t, { now, scope: [t.ids.s25] }).headStart('What was standup about?').clarification).toBeUndefined()
  expect(createAskTools(t, { now, scope: t.store.folderMeetingIds(t.ids.customers) }).headStart('What happened in Cedar / Northstar?').clarification).toBeDefined()
})


it('checks action ownership without changing expected facts or meeting IDs', async () => {
  const c = cases[2]
  expect(c.expected).toEqual(['c25']); expect(c.facts).toEqual(['thirty', 'quote'])
  expect(ownershipPass(c, 'Cedar accepted thirty dollars per seat. You will send the quote. [1]')).toBe(true)
  expect(ownershipPass(c, 'Cedar accepted thirty dollars per seat, and the other person was told to send the quote. [1]')).toBe(false)
  const t = rig()
  await runAgent({ tools: t.tools, question: c.question, history: [], now, model: model(async req => {
    const text = JSON.stringify(req.history)
    expect(text).toContain('You means the person asking')
    expect(text).toContain('An empty later search does not invalidate facts')
    expect(text).toContain('You will send the quote')
    expect(text).not.toContain("hold that answer in the question's language")
    return { text: 'You will send the quote. [1]', history: req.history, calls: [], read: 1, written: 1 }
  }) })
  expect(cases[23].facts).toEqual(['thirty', 'audit logs', 'annual'])
})

it('filters a speaker-only fixture by metadata without matching the name in the utterance', async () => {
  const { seedSpeakerOnly } = await import('./fixtures/askAgentSpeaker')
  const t = rig(), fixture = seedSpeakerOnly(t.store, t.library)
  const tools = createAskTools(t, { now, scope: [fixture.meetingId] })
  const head = tools.headStart(fixture.question)
  expect(head.people).toEqual(['Tess Rowan'])
  const context = { meetingIds: head.searchIds, people: head.people }
  for (const words of ['Tess seats', 'Tess Rowan seats', 'seats']) {
    const result = await tools.call('search_words', { words, meeting_ids: null }, context)
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({ meetingId: fixture.meetingId, atMs: 30000, text: 'Tess Rowan: Thirty dollars per seat works for fifty seats.' })
    expect(result.items[0].text).not.toMatch(/Eighty|Nine hundred/)
  }
  const vector = new VectorIndex(), chunks = t.library.chunksOf(fixture.meetingId)
  vector.set(fixture.meetingId, chunks.map(c => ({ id: c.id, vector: new Float32Array([1]) })))
  const semantic = createAskTools({ ...t, indexer: { ensure: () => {}, vectors: () => vector }, embedder: { ready: () => true, query: async () => new Float32Array([1]) } }, { now, scope: [fixture.meetingId] })
  const result = await semantic.call('search_meaning', { question: fixture.question, meeting_ids: null }, context)
  expect(result.items.map(i => i.text).join(' ')).toContain('fifty seats')
  expect(result.items.map(i => i.text).join(' ')).not.toMatch(/Eighty|Nine hundred/)
  expect(t.store.segmentHits(fixture.meetingId, 'seats', 20, ['Tess Rowan'])).toHaveLength(1)
})


it('rejects invented, mixed and out-of-scope explicit IDs without counting a search', async () => {
  const t = rig()
  for (const id of ['*', 'null', 'none', '},{', '2026-11-22', 'a0000000-0000-0000-0000-000000000000']) {
    for (const name of ['search_words', 'search_meaning']) {
      const args = name === 'search_words' ? { words: 'price' } : { question: 'price' }
      await expect(t.tools.call(name, { ...args, meeting_ids: [id] })).rejects.toThrow('find_meetings')
      await expect(t.tools.call(name, { ...args, meeting_ids: [t.ids.c25, id] })).rejects.toThrow('find_meetings')
    }
  }
  const trace: AgentReadTrace[] = []; let n = 0
  await runAgent({ tools: t.tools, question: 'What is the price?', history: [], now, onRead: e => trace.push(e), model: model(async req => {
    if (++n === 1) return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: 'pricing', meeting_ids: ['none'] } }], read: 1, written: 1 }
    if (n === 2) {
      expect(req.requireSearch).toBe(true)
      return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: 'pricing', meeting_ids: null } }], read: 1, written: 1 }
    }
    return { text: 'Thirty dollars. [1]', history: req.history, calls: [], read: 1, written: 1 }
  }) })
  expect(trace.map(r => r.status)).toEqual(['rejected', 'executed'])
  const selected: unknown[] = []
  await t.tools.call('find_meetings', { title: 'Standup' }, { meetingIds: [], onSelection: s => selected.push(s) })
  expect(selected[0]).toMatchObject({ selection: 'library', effectiveMeetingCount: 5 })
})


it('uses a known n-prefixed citation without forcing an extra model turn', async () => {
  const t = rig(), turn = vi.fn<AgentModel['turn']>(async req => ({ text: 'The release is ready [n1].', history: req.history, calls: [], read: 1, written: 1 }))
  const got = await runAgent({ tools: t.tools, question: 'What was standup about today?', history: [], now, model: model(turn) })
  expect(got.answer).toBe('The release is ready [1].')
  expect(turn).toHaveBeenCalledTimes(1)
})

it('clarifies a generic singular recap while preserving topics, scopes, dates and prior selections', async () => {
  const t = rig(), turn = vi.fn<AgentModel['turn']>()
  for (const question of ['What happened in the call?', 'How did the meeting go?', 'What was it about?', 'Summarize that meeting']) {
    const got = await runAgent({ tools: t.tools, question, history: [], now, model: model(turn) })
    expect(got.answer).toBe('Which meeting do you mean?'); expect(got.sources).toEqual([])
  }
  expect(turn).not.toHaveBeenCalled()
  for (const q of ['What is the office door code?', 'What is the signed contract number?', 'What happened with pricing in the call?', 'What happened today?', 'Summarize all meetings']) expect(t.tools.headStart(q).clarification).toBeUndefined()
  expect(t.tools.headStart('What happened in the call?', [t.ids.c25]).clarification).toBeUndefined()
  expect(createAskTools(t, { now, scope: [t.ids.c25] }).headStart('What happened in the call?').clarification).toBeUndefined()
  expect(createAskTools(t, { now, scope: [] }).headStart('What happened in the call?').clarification).toBeUndefined()
  expect(createAskTools(t, { now, scope: t.store.folderMeetingIds(t.ids.customers) }).headStart('What happened in the call?').clarification).toEqual({ unresolved: true })
})


it.each([false, true])('adds only one bounded window after a summary-only follow-up decline (still absent %s)', async stillAbsent => {
  const t = rig(), trace: AgentReadTrace[] = [], visible: string[] = []; let turns = 0
  const m = t.store.createMeeting({ title: 'Invoice rollout', startedAt: now - 86400000, endedAt: now - 82800000, attendees: [], state: 'done', eventId: null, app: null })
  t.store.setNotes(m.id, { enhanced: 'The rollout paused for a schema review.' })
  t.store.addSegments([
    { meetingId: m.id, track: 'them', speaker: 'Niko Reed', text: 'Duplicate invoice keys must be rebuilt.', startMs: 60000, endMs: 90000 },
    { meetingId: m.id, track: 'them', speaker: 'Niko Reed', text: 'A later unrelated detail.', startMs: 360000, endMs: 390000 },
  ])
  const got = await runAgent({ tools: t.tools, question: 'Why was it paused?', history: [{ question: 'What happened with the rollout?', answer: 'It paused for a schema review.' }], follow: [m.id], now,
    onRead: e => trace.push(e), onToken: s => visible.push(s), onReset: () => { visible.length = 0 }, model: model(async (req, token) => {
      turns++
      if (turns === 1) return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: 'schema', meeting_ids: null } }], read: 1, written: 1 }
      if (turns === 2) {
        token("Your notes don't hold that answer.")
        return { text: "Your notes don't hold that answer.", history: req.history, calls: [], read: 1, written: 1 }
      }
      expect(req.tools).toBeUndefined()
      const evidence = JSON.stringify(req.history)
      expect(evidence).toContain('Duplicate invoice keys')
      expect(evidence).not.toContain('A later unrelated detail')
      expect(req.history.at(-2)).toMatchObject({ type: 'user', text: expect.stringContaining('application read one bounded transcript window') })
      const answer = stillAbsent ? "Your notes don't hold that answer." : 'The schema review requires rebuilding duplicate invoice keys [2].'
      token(answer)
      return { text: answer, history: req.history, calls: [], read: 1, written: 1 }
    }) })
  expect(turns).toBe(3); expect(got.rounds).toBe(2)
  expect(trace.map(r => r.name)).toEqual(['search_words', 'get_transcript'])
  expect(trace[1]).toMatchObject({ origin: 'follow-up', status: 'executed', effectiveMeetingIds: [m.id], args: { meeting_id: m.id, from_ms: 0, to_ms: 300000 } })
  expect(visible.join('')).toBe(got.answer)
})

it.each(['answered', 'transcript', 'time', 'rounds'])('does not add a follow-up read when blocked by %s', async reason => {
  const t = rig(), trace: AgentReadTrace[] = []; let turns = 0, clock = 0
  const got = await runAgent({ tools: t.tools, question: 'Why was it blocked?', history: [{ question: 'What happened in standup on Friday?', answer: 'A migration blocked the release.' }], follow: [t.ids.s20], now, clock: () => clock, onRead: e => trace.push(e), model: model(async req => {
    turns++
    if (turns <= (reason === 'rounds' ? 4 : 1)) return { text: '', history: req.history, calls: [{ name: 'search_words', args: { words: reason === 'transcript' ? 'backfill' : 'migration' } }], read: 1, written: 1 }
    if (reason === 'time') clock = 50000
    return { text: reason === 'answered' ? 'The release was blocked by a migration [1].' : "Your notes don't hold that answer.", history: req.history, calls: [], read: 1, written: 1 }
  }) })
  expect(trace.every(r => !r.origin)).toBe(true)
  expect(got.rounds).toBe(reason === 'rounds' ? 4 : 1)
  expect(turns).toBe(reason === 'rounds' ? 5 : 2)
})
