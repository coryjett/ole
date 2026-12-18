import { afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { openStore, type Store } from '../src/main/store'
import { Library } from '../src/main/library/store'
import { hookConversations } from '../src/main/library/conversations'
import { createIndexer } from '../src/main/library/indexer'
import { createEmbedder } from '../src/main/library/embedder'
import { createQueue } from '../src/main/notes/queue'
import { FakeEngine } from '../src/main/notes/fake'
import { BETA_FEATURES } from '../src/shared/beta'
import type { Llm } from '../src/main/notes/enhance'
import type { ConversationView } from '../src/shared/types'

const stores: Store[] = []
afterEach(() => stores.splice(0).forEach(s => s.close()))
async function rig(initial: boolean | undefined, held = false, scoped = false) {
  const store = openStore(':memory:'); stores.push(store)
  const library = new Library(store.db), now = new Date(2026, 10, 25, 12).getTime()
  const meeting = store.createMeeting({ title: 'Standup', startedAt: now - 60000, endedAt: now, attendees: [], state: 'done', eventId: null, app: null })
  store.setNotes(meeting.id, { enhanced: 'The paper guide is ready.' })
  store.addSegments([{ meetingId: meeting.id, track: 'them', speaker: null, text: 'The paper guide is ready.', startMs: 0, endMs: 1000 }])
  const embedder = createEmbedder({ engine: new FakeEngine(), modelPath: () => undefined, id: 'fake', dims: 768 })
  const queue = createQueue({ recording: () => false, smallMac: false })
  const indexer = createIndexer({ store, library, embedder, queue })
  await indexer.schedule()
  const settings = initial === undefined ? {} : { askAgent: initial }
  let release = () => {}, started = () => {}
  const began = new Promise<void>(resolve => { started = resolve })
  const wait = held ? new Promise<void>(resolve => { release = resolve }) : Promise.resolve()
  const chat = vi.fn< Llm['chat']>(async (_prompt, token) => { started(); await wait; token('The paper guide is ready. [1]'); return 'The paper guide is ready. [1]' })
  const agent = vi.fn<NonNullable<Llm['agent']>>(async req => { started(); await wait; return { text: 'The paper guide is ready. [1]', calls: [], history: req.history, read: 10, written: 10 } })
  const views: ConversationView[] = []
  const deps = { store, library, indexer, embedder, queue, model: { llm: async () => ({ readAhead: async () => {}, contextSize: 32768, count: async (texts: string[]) => texts.map(s => Math.ceil(s.length / 4)), chat, agent }) },
    send: (v: ConversationView) => views.push(v), sendList: () => {}, waitsForMeeting: () => false, waitsForModel: () => false, now: () => now, betaEnabled: () => settings.askAgent === true, agentEnabled: () => true }
  const api = hookConversations(deps), id = library.current(scoped ? [{ kind: 'meeting', id: meeting.id }] : [], true)
  return { api, id, settings, chat, agent, began, release, views, deps, library }
}
it.each([undefined, false, true])('routes Ask through the single Beta choice %s', async enabled => {
  const r = await rig(enabled)
  await r.api.ask(r.id, 'What was Standup about today?').done
  expect(r.agent).toHaveBeenCalledTimes(enabled ? 1 : 0)
  expect(r.chat).toHaveBeenCalledTimes(enabled ? 0 : 1)
  expect(r.api.view(r.id)?.turns[0]).toMatchObject({ askBeta: enabled === true, status: 'done', answer: 'The paper guide is ready. [1]' })
})
it.each([false, true])('holds mode %s through a mid-answer toggle and uses the new setting next', async enabled => {
  const r = await rig(enabled, true)
  const task = r.api.ask(r.id, 'What was Standup about today?')
  await r.began
  r.settings.askAgent = !enabled; r.api.refresh()
  expect(r.api.view(r.id)).toMatchObject({ askBeta: enabled, turns: [{ askBeta: enabled, status: 'answering' }] })
  r.release(); await task.done
  expect(r.api.view(r.id)?.turns[0]).toMatchObject({ askBeta: enabled, status: 'done', answer: 'The paper guide is ready. [1]' })
  await r.api.ask(r.id, 'What was Standup about today?').done
  expect(r.api.view(r.id)?.turns[1]).toMatchObject({ askBeta: !enabled, status: 'done' })
  expect(r.agent).toHaveBeenCalledTimes(1); expect(r.chat).toHaveBeenCalledTimes(1)
  const reopened = hookConversations(r.deps)
  expect(reopened.view(r.id)?.turns.map(t => t.askBeta)).toEqual([enabled, !enabled])
})
it('keeps main single-meeting Ask when off and uses the approved scoped agent when on', async () => {
  for (const enabled of [false, true]) {
    const r = await rig(enabled, false, true)
    await r.api.ask(r.id, 'What was Standup about today?').done
    expect(r.agent).toHaveBeenCalledTimes(enabled ? 1 : 0)
    expect(r.chat).toHaveBeenCalledTimes(enabled ? 0 : 1)
  }
})
it('keeps small-model Ask on the one-shot path with the Beta presentation', async () => {
  const r = await rig(true)
  const api = hookConversations({ ...r.deps, agentEnabled: () => false })
  await api.ask(r.id, 'What was Standup about today?').done
  expect(r.agent).not.toHaveBeenCalled(); expect(r.chat).toHaveBeenCalledOnce()
  expect(api.view(r.id)?.turns[0].askBeta).toBe(true)
})
it('Ask uses tool calls for everyone: no Beta switch for it, and settings saved with one are ignored', () => {
  expect(BETA_FEATURES.some(f => (f.key as string) === 'askAgent')).toBe(false)
  const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  expect(source).toContain('betaEnabled: () => true,')
  // the stand-in model of test mode makes no tool calls, so tests ask the one-shot way it can answer
  // Ole: Ask on OpenAI or a Custom server runs the agent there too, test mode included (0.1.8: its model is the fake
  // server's, which can call tools); on this computer only with the notes models the agent supports
  expect(source).toContain("agentEnabled: () => oleKeys().ready('live') || (!isFake() && agentEnabled(")
  expect(source).not.toContain("'askAgent'")
  expect(source).not.toContain('YOGURT_ASK_AGENT')
})
