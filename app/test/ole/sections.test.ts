// Sections (0.1.6): Settings' four sections (Prepare, Live, Notes, Transcription), how settings from before them are
// read, "Same as" (one level, no chains or cycles), per-section models, keys and commands, the Transcription URLs on a
// Custom server, and each section's Test.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { OleSettings, SecretStore, SettingsStore } from '../../src/main/ole/core/host'
import { migrateSections, providersOf, setProviders, setRepairLog } from '../../src/main/ole/core/providers'
import {
  connectionLabel, connectionSummary, dependentsNote, dependentsOf, modelFor, NEW_SECTIONS, noShareReason, repairSharing, runsOnChoices, runsOnPatch, runsOnValue, sectionList, realtimeUrlOf, resolveSection, secretCandidates, shareTargets, transcriptionsUrlOf,
  SECTION_IDS, type OleSections, type SectionConfig, type SectionId,
} from '../../src/main/ole/core/sections'
import { createProviderKeys } from '../../src/main/ole/core/providerKeys'
import { createKeyCommand, type RunCommand } from '../../src/main/ole/core/keyCommand'
import { KEY_REFUSED_403 } from '../../src/main/ole/core/openai'
import { testChatSection, testTranscription, type TestWs } from '../../src/main/ole/core/sectionTest'
import { createOpenAITranscriber } from '../../src/main/ole/yogurt/openaiTranscribe'
import { createOpenAIStreaming, type WsLike } from '../../src/main/ole/yogurt/openaiStream'
import { createOpenAIModel } from '../../src/main/ole/yogurt/openaiModel'

const GW = 'https://agw.example.com/v1'
const CMD = '~/bin/key-helper token --audience models'
const memory = (s: OleSettings = {}): SettingsStore => ({ get: () => s, patch: (p) => (s = { ...s, ...p }) })
const secretsOf = (m: Record<string, string>): SecretStore => ({ read: (n) => m[n] ?? null, write: () => {}, remove: () => {} })
const own = (c: Partial<SectionConfig>): SectionConfig => ({ sameAs: null, runsOn: 'openai', baseUrl: '', keySource: 'key', keyCommand: '', keyRefreshSec: 60, model: '', liveModel: '', ...c })
const sectionsWith = (c: Partial<OleSections>): OleSections => ({ ...NEW_SECTIONS, ...c })
afterEach(() => { vi.restoreAllMocks() })

describe('reading settings from before sections (migration)', () => {
  it("the person's own: Assistant on a Custom server with a command and gpt-5.6-luna, Transcription on OpenAI with a key", () => {
    const s = migrateSections({ oleAssistant: 'custom', oleCustomBaseUrl: GW, oleCustomKeySource: 'command', oleCustomKeyCommand: CMD, oleCustomModel: 'gpt-5.6-luna', oleTranscription: 'openai', oleTranscribeModel: 'gpt-transcribe' })
    // Prepare: the Custom server with its own command connection, keeping the person's model
    expect(s.prepare).toEqual({ sameAs: null, runsOn: 'custom', baseUrl: GW, keySource: 'command', keyCommand: CMD, keyRefreshSec: 60, model: 'gpt-5.6-luna', liveModel: '' })
    // Live and Notes: "Same as Prepare", with the same model
    expect(s.live).toMatchObject({ sameAs: 'prepare', model: 'gpt-5.6-luna' })
    expect(s.notes).toMatchObject({ sameAs: 'prepare', model: 'gpt-5.6-luna' })
    // Transcription: OpenAI with its own key (the OpenAI key saved before)
    expect(s.transcription).toMatchObject({ sameAs: null, runsOn: 'openai', keySource: 'key', model: 'gpt-transcribe', liveModel: 'gpt-live-transcribe' })
    const r = resolveSection(s, 'transcription')
    // its own OpenAI key, then Prepare's, then any other section's (an OpenAI key only ever goes to OpenAI)
    expect(secretCandidates(s, r)).toEqual(['openai:transcription', 'openai', 'openai:live', 'openai:notes'])
    for (const id of ['live', 'notes'] as const) expect(resolveSection(s, id)).toMatchObject({ from: 'prepare', runsOn: 'custom', baseUrl: GW, keySource: 'command', keyCommand: CMD, model: 'gpt-5.6-luna' })
    // the key saved for the Custom server before sections is the one Prepare (and so Live and Notes) send
    expect(secretCandidates(s, resolveSection(s, 'live'), GW)[0]).toBe('custom')
  })
  it('Assistant on OpenAI: Prepare takes the Prepare model, Live and Notes the chat model; Transcription "Same as Prepare"', () => {
    const s = migrateSections({ oleAssistant: 'openai', olePrepareModel: 'gpt-5.6-sol', oleChatModel: 'gpt-5.6-mini', oleTranscription: 'openai' })
    expect(s.prepare).toMatchObject({ sameAs: null, runsOn: 'openai', model: 'gpt-5.6-sol' })
    expect(s.live).toMatchObject({ sameAs: 'prepare', model: 'gpt-5.6-mini' })
    expect(s.notes).toMatchObject({ sameAs: 'prepare', model: 'gpt-5.6-mini' })
    expect(s.transcription).toMatchObject({ sameAs: 'prepare', runsOn: 'openai', model: 'gpt-transcribe' })
  })
  it('"Prepare runs on This Mac" is Prepare on this computer; Live has the Assistant\'s connection as its own and Notes shares it', () => {
    const s = migrateSections({ oleAssistant: 'custom', oleCustomBaseUrl: GW, olePrepareOn: 'local', oleCustomModel: 'qwen3' })
    expect(s.prepare.runsOn).toBe('local')
    expect(s.live).toMatchObject({ sameAs: null, runsOn: 'custom', baseUrl: GW, model: 'qwen3' })
    expect(s.notes).toMatchObject({ sameAs: 'live', model: 'qwen3' })
    expect(resolveSection(s, 'notes')).toMatchObject({ from: 'live', runsOn: 'custom', baseUrl: GW })
  })
  it('Assistant on Local, as chosen: Prepare and Live off, Notes and Transcription on this computer', () => {
    const s = migrateSections({ oleAssistant: 'local' })
    expect([s.prepare.runsOn, s.live.runsOn, s.notes.runsOn, s.transcription.runsOn]).toEqual(['off', 'off', 'local', 'local'])
    expect(migrateSections({ oleAssistant: 'local', olePrepareOn: 'local' }).prepare.runsOn).toBe('local')
  })
  it('nothing saved is a new install: Prepare on OpenAI, Live the same; the rest on this computer until a key comes', () => {
    expect(migrateSections({})).toEqual(NEW_SECTIONS)
    expect(resolveSection(NEW_SECTIONS, 'live')).toMatchObject({ from: 'prepare', runsOn: 'openai', model: 'gpt-5.6-luna' })
    expect(resolveSection(NEW_SECTIONS, 'prepare').model).toBe('gpt-5.6-terra')
  })
  it('a retiring transcription model is read as its successor (#89)', () => {
    expect(migrateSections({ oleTranscription: 'openai', oleTranscribeModel: 'whisper-1' }).transcription.model).toBe('gpt-transcribe')
  })
  it('the old fields stay readable: nothing is written until a save, and then the sections are saved beside them', () => {
    const store = memory({ oleAssistant: 'custom', oleCustomBaseUrl: GW, oleCustomModel: 'gpt-5.6-luna' })
    expect(providersOf(store.get()).sections.live.sameAs).toBe('prepare')
    expect(store.get().oleSections).toBeUndefined()
    setProviders(store, { sections: { notes: { model: 'gpt-5.6-terra' } } })
    expect(store.get()).toMatchObject({ oleAssistant: 'custom', oleCustomBaseUrl: GW, oleSections: { prepare: { runsOn: 'custom', baseUrl: GW }, notes: { sameAs: 'prepare', model: 'gpt-5.6-terra' } } })
    // once saved, the sections win over the old fields
    store.patch({ oleAssistant: 'openai' })
    expect(providersOf(store.get()).sections.prepare.runsOn).toBe('custom')
  })
  it('a hand-edited section falls back field by field to what the old settings say', () => {
    const p = providersOf({ oleAssistant: 'custom', oleCustomBaseUrl: GW, oleSections: { live: { runsOn: 'local', sameAs: 'live', model: 'a b', baseUrl: 'http://x' } as never } })
    expect(p.sections.live).toMatchObject({ runsOn: 'custom', sameAs: null, baseUrl: GW })
    expect(p.sections.prepare).toMatchObject({ runsOn: 'custom', baseUrl: GW })
  })
})

describe('"Same as": one level, no chains, no cycles', () => {
  it('resolves to a section with its own connection on OpenAI or a server; anything else falls back to its own', () => {
    const s = sectionsWith({
      prepare: own({ runsOn: 'custom', baseUrl: GW, keySource: 'command', keyCommand: CMD }),
      live: own({ sameAs: 'prepare', model: 'm-live' }),
      // a chain: Notes "Same as Live", which shares Prepare's: Notes uses its own
      notes: own({ sameAs: 'live', runsOn: 'openai', model: 'm-notes' }),
    })
    expect(resolveSection(s, 'live')).toMatchObject({ from: 'prepare', runsOn: 'custom', baseUrl: GW, keyCommand: CMD, model: 'm-live' })
    expect(resolveSection(s, 'notes')).toMatchObject({ from: 'notes', runsOn: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'm-notes' })
  })
  it('a cycle resolves each to its own', () => {
    const s = sectionsWith({ prepare: own({ sameAs: 'live', runsOn: 'openai' }), live: own({ sameAs: 'prepare', runsOn: 'custom', baseUrl: GW }) })
    expect(resolveSection(s, 'prepare').from).toBe('prepare')
    expect(resolveSection(s, 'live')).toMatchObject({ from: 'live', runsOn: 'custom' })
  })
  it('never to a section on this computer or off; Live never runs on this computer', () => {
    const s = sectionsWith({ prepare: own({ runsOn: 'local' }), live: own({ sameAs: 'prepare', runsOn: 'custom', baseUrl: GW }) })
    expect(resolveSection(s, 'live')).toMatchObject({ from: 'live', runsOn: 'custom' })
    // Live still names Prepare, so it is not offered: only a section whose connection is its own by choice
    expect(shareTargets(s, 'notes')).toEqual([])
    expect(shareTargets({ ...s, live: { ...s.live, sameAs: null } }, 'notes')).toEqual(['live'])
    expect(resolveSection(sectionsWith({ live: own({ runsOn: 'local' as never }) }), 'live').runsOn).toBe('off')
  })
  it('Settings refuse a chain, and sections that shared one follow it when it changes', () => {
    const store = memory({ oleAssistant: 'openai' })
    // Live and Notes share Prepare: Prepare can't be "Same as" either of them
    expect(setProviders(store, { sections: { prepare: { sameAs: 'live' } } }).sections.prepare.sameAs).toBeNull()
    // nor "Same as Transcription": Prepare is the base and never shares
    setProviders(store, { sections: { transcription: { runsOn: 'custom', baseUrl: GW } } })
    const p = setProviders(store, { sections: { prepare: { sameAs: 'transcription' } } })
    expect([p.sections.prepare.sameAs, p.sections.live.sameAs, p.sections.notes.sameAs]).toEqual([null, 'prepare', 'prepare'])
    // Live may share Transcription, which has its own; then Notes "Same as Live" is refused (Live shares in turn)
    const q = setProviders(store, { sections: { live: { sameAs: 'transcription' } } })
    expect(q.sections.live.sameAs).toBe('transcription')
    expect(setProviders(store, { sections: { notes: { sameAs: 'live' } } }).sections.notes.sameAs).toBe('prepare')
    // Prepare moves to this computer: those that shared it keep running where they ran, with its connection as their own
    const r = setProviders(store, { sections: { prepare: { runsOn: 'local' } } })
    expect(resolveSection(r.sections, 'notes')).toMatchObject({ from: 'notes', runsOn: 'openai' })
    expect(resolveSection(r.sections, 'live')).toMatchObject({ from: 'transcription', runsOn: 'custom', baseUrl: GW })
  })
})

describe('"Same as" offers (0.1.6-rc.6)', () => {
  // the person's own: Prepare on a Custom server with a command, Live and Notes "Same as Prepare", Transcription on OpenAI
  const mine = () => sectionsWith({
    prepare: own({ runsOn: 'custom', baseUrl: GW, keySource: 'command', keyCommand: CMD }),
    live: own({ sameAs: 'prepare', model: 'm-live' }),
    notes: own({ sameAs: 'prepare', model: 'm-notes' }),
    transcription: own({ runsOn: 'openai', model: 'gpt-transcribe', liveModel: 'gpt-live-transcribe' }),
  })
  it('Prepare is the base: it offers no "Same as", whatever else has a connection of its own', () => {
    expect(shareTargets(mine(), 'prepare')).toEqual([])
    expect(shareTargets(sectionsWith({ prepare: own({}), live: own({ runsOn: 'custom', baseUrl: GW }), notes: own({}), transcription: own({}) }), 'prepare')).toEqual([])
    expect(noShareReason(mine(), 'prepare')).toBe('Live and Notes share this connection.')
    // nobody shares it: nothing to say (0.1.6-rc.7: Prepare has no Connection row to fill)
    expect(noShareReason(sectionsWith({ live: own({}) }), 'prepare')).toBe('')
  })
  it('Live, Notes and Transcription are offered only sections with a connection of their own, never one that points back', () => {
    const s = mine()
    expect(shareTargets(s, 'live')).toEqual(['prepare', 'transcription'])
    expect(shareTargets(s, 'notes')).toEqual(['prepare', 'transcription'])
    // Transcription: Prepare only; Live and Notes share Prepare's
    expect(shareTargets(s, 'transcription')).toEqual(['prepare'])
    // Transcription "Same as Live", Live its own: Live is not offered Transcription back
    const t = sectionsWith({ prepare: own({}), live: own({ runsOn: 'custom', baseUrl: GW }), notes: own({ runsOn: 'local' }), transcription: own({ sameAs: 'live' }) })
    expect(shareTargets(t, 'transcription')).toEqual(['prepare', 'live'])
    expect(shareTargets(t, 'notes')).toEqual(['prepare', 'live'])
    // a section on this computer or off is never offered
    expect(shareTargets(sectionsWith({ prepare: own({}), live: own({ runsOn: 'off' }), notes: own({}), transcription: own({}) }), 'notes')).toEqual(['prepare', 'transcription'])
  })
  it('a section others share offers no "Same as", and says who shares it; Notes may still be "Same as Live" when Live is its own', () => {
    const s = sectionsWith({ prepare: own({}), live: own({ runsOn: 'custom', baseUrl: GW }), notes: own({ sameAs: 'live' }), transcription: own({}) })
    expect(shareTargets(s, 'notes')).toEqual(['prepare', 'live', 'transcription'])
    expect(dependentsOf(s, 'live')).toEqual(['notes'])
    expect(shareTargets(s, 'live')).toEqual([])
    expect(noShareReason(s, 'live')).toBe('Notes shares this connection.')
    expect(noShareReason(s, 'transcription')).toBe('')
    // and Settings refuse it too
    const store = memory({ oleSections: s })
    expect(setProviders(store, { sections: { live: { sameAs: 'prepare' } } }).sections.live.sameAs).toBeNull()
  })
  it('the note while a shared connection is changed names those that use it', () => {
    expect(dependentsNote(mine(), 'prepare')).toBe('Live and Notes use this connection too.')
    expect(dependentsNote(sectionsWith({ prepare: own({}), live: own({}), notes: own({ sameAs: 'live' }), transcription: own({ sameAs: 'live' }) }), 'live')).toBe('Notes and Transcription use this connection too.')
    expect(dependentsNote(sectionsWith({ prepare: own({}), live: own({ sameAs: 'prepare' }), notes: own({}), transcription: own({}) }), 'prepare')).toBe('Live uses this connection too.')
    expect(dependentsNote(mine(), 'transcription')).toBe('')
    expect(sectionList(['live', 'notes', 'transcription'])).toBe('Live, Notes and Transcription')
  })
})

describe('one Runs on menu (0.1.6-rc.7)', () => {
  // the person's own: Prepare its own Custom server with a command, Live and Notes "Same as Prepare", Transcription its own OpenAI
  const mine = () => sectionsWith({
    prepare: own({ runsOn: 'custom', baseUrl: GW, keySource: 'command', keyCommand: CMD }),
    live: own({ sameAs: 'prepare', model: 'm-live' }),
    notes: own({ sameAs: 'prepare', model: 'm-notes' }),
    transcription: own({ runsOn: 'openai', model: 'gpt-transcribe', liveModel: 'gpt-live-transcribe' }),
  })
  const labels = (s: ReturnType<typeof mine>, id: SectionId) => runsOnChoices(s, id).map(c => c.label)
  it('Live: "Same as" Prepare and Transcription, each with its connection, Prepare first; then its own places, This Mac never', () => {
    expect(labels(mine(), 'live')).toEqual(['Same connection as Prepare · Custom server (agw…/v1)', 'Same connection as Transcription · OpenAI', 'OpenAI', 'Custom server', 'Off'])
    expect(labels(mine(), 'notes')).toEqual(['Same connection as Prepare · Custom server (agw…/v1)', 'Same connection as Transcription · OpenAI', 'OpenAI', 'Custom server', 'This Mac'])
  })
  it('Transcription: "Same as Prepare" only (Live and Notes share Prepare\'s), then its own; Prepare its own only', () => {
    expect(labels(mine(), 'transcription')).toEqual(['Same connection as Prepare · Custom server (agw…/v1)', 'OpenAI', 'Custom server', 'This Mac'])
    expect(labels(mine(), 'prepare')).toEqual(['OpenAI', 'Custom server', 'This Mac', 'Off'])
    expect(runsOnChoices(mine(), 'transcription', 'This computer').map(c => c.label)).toContain('This computer')
  })
  it('a section with dependents lists no "Same as"', () => {
    const s = sectionsWith({ prepare: own({}), live: own({ runsOn: 'custom', baseUrl: GW }), notes: own({ sameAs: 'live' }), transcription: own({}) })
    expect(labels(s, 'live')).toEqual(['OpenAI', 'Custom server', 'Off'])
    expect(runsOnChoices(s, 'live').every(c => c.sameAs === null)).toBe(true)
    expect(labels(s, 'notes')).toEqual(['Same connection as Prepare · OpenAI', 'Same connection as Live · Custom server (agw…/v1)', 'Same connection as Transcription · OpenAI', 'OpenAI', 'Custom server', 'This Mac'])
  })
  it('the selected value: "Same as" the section it resolves to, else where it runs', () => {
    const s = mine()
    expect(runsOnValue(s, 'live')).toBe('same:prepare')
    expect(runsOnValue(s, 'transcription')).toBe('openai')
    expect(runsOnValue(s, 'prepare')).toBe('custom')
    // every value is one of the choices
    for (const id of SECTION_IDS) expect(runsOnChoices(s, id).map(c => c.value)).toContain(runsOnValue(s, id))
  })
  it('a choice maps to sameAs and runsOn, and Settings save it as offered', () => {
    expect(runsOnPatch('same:prepare')).toEqual({ sameAs: 'prepare' })
    expect(runsOnPatch('openai')).toEqual({ sameAs: null, runsOn: 'openai' })
    expect(runsOnPatch('custom')).toEqual({ sameAs: null, runsOn: 'custom' })
    expect(runsOnPatch('local')).toEqual({ sameAs: null, runsOn: 'local' })
    expect(runsOnPatch('off')).toEqual({ sameAs: null, runsOn: 'off' })
    expect(runsOnPatch('same:nobody')).toBeNull()
    expect(runsOnPatch('cloud')).toBeNull()
    for (const c of runsOnChoices(mine(), 'live')) expect(runsOnPatch(c.value)).toEqual(c.sameAs ? { sameAs: c.sameAs } : { sameAs: null, runsOn: c.runsOn })
    // Transcription to "Same as Prepare": it shares; back to OpenAI: its own key and fields as they were
    const store = memory({ oleSections: mine() })
    const shared = setProviders(store, { sections: { transcription: runsOnPatch('same:prepare')! } }).sections
    expect(shared.transcription).toMatchObject({ sameAs: 'prepare', runsOn: 'openai' })
    expect(resolveSection(shared, 'transcription')).toMatchObject({ from: 'prepare', runsOn: 'custom', baseUrl: GW })
    expect(setProviders(store, { sections: { transcription: runsOnPatch('openai')! } }).sections.transcription).toMatchObject({ sameAs: null, runsOn: 'openai' })
    // Live picks its own Custom server: its own fields, not Prepare's
    expect(setProviders(store, { sections: { live: runsOnPatch('custom')! } }).sections.live).toMatchObject({ sameAs: null, runsOn: 'custom', baseUrl: '' })
    // saving still validates against shareTargets: Prepare never shares, and nothing shares a section others share
    expect(setProviders(store, { sections: { prepare: runsOnPatch('same:transcription')! } }).sections.prepare.sameAs).toBeNull()
  })
  it('connection labels: OpenAI, or the Custom server with its short address', () => {
    expect(connectionLabel(resolveSection(mine(), 'prepare'))).toBe('Custom server (agw…/v1)')
    expect(connectionLabel(resolveSection(mine(), 'transcription'))).toBe('OpenAI')
    expect(connectionLabel(resolveSection(sectionsWith({ prepare: own({ runsOn: 'custom', baseUrl: '' }) }), 'prepare'))).toBe('Custom server (no address yet)')
    // an IP address is kept whole: its first part alone says nothing
    expect(connectionLabel(resolveSection(sectionsWith({ prepare: own({ runsOn: 'custom', baseUrl: 'http://127.0.0.1:5123/v1' }) }), 'prepare'))).toBe('Custom server (127.0.0.1:5123/v1)')
  })
})

describe('"Same as" saved as a chain or a cycle (rc.5, or edited by hand) is repaired when settings load', () => {
  const tx = own({ runsOn: 'openai', model: 'gpt-transcribe', liveModel: 'gpt-live-transcribe' })
  it('Prepare "Same as Transcription" while Live and Notes point at Prepare: Prepare takes Transcription\'s connection as its own', () => {
    const lines: string[] = []
    setRepairLog((l) => lines.push(l))
    const saved = {
      prepare: own({ sameAs: 'transcription', runsOn: 'custom', baseUrl: GW, keySource: 'command', keyCommand: CMD, model: 'm-prepare' }),
      live: own({ sameAs: 'prepare', model: 'm-live' }),
      notes: own({ sameAs: 'prepare', model: 'm-notes' }),
      transcription: own({ runsOn: 'custom', baseUrl: 'https://speech.example.com/v1', keySource: 'key', model: 'gpt-transcribe', liveModel: 'gpt-live-transcribe' }),
    }
    // as rc.5 ran it: Prepare on Transcription's server, and Live and Notes fell back to their own (OpenAI)
    expect(resolveSection(saved, 'live').from).toBe('live')
    const store = memory({ oleSections: saved })
    const p = providersOf(store.get())
    expect(p.sections.prepare).toMatchObject({ sameAs: null, runsOn: 'custom', baseUrl: 'https://speech.example.com/v1', keySource: 'key', model: 'm-prepare' })
    // Live and Notes share Prepare again, which now has a connection of its own: where Prepare ran
    for (const id of ['live', 'notes'] as const) expect(resolveSection(p.sections, id)).toMatchObject({ from: 'prepare', runsOn: 'custom', baseUrl: 'https://speech.example.com/v1' })
    expect(resolveSection(p.sections, 'live').model).toBe('m-live')
    // logged once, however often the file is read until the next save
    providersOf(store.get()); providersOf(store.get())
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('prepare (was "Same as" transcription)')
    // the next save writes the repair
    setProviders(store, { sections: { notes: { model: 'm-notes-2' } } })
    expect(store.get().oleSections?.prepare).toMatchObject({ sameAs: null, runsOn: 'custom', baseUrl: 'https://speech.example.com/v1' })
    setRepairLog((l) => console.info(l))
  })
  it('a chain: a section "Same as" one that shares in turn takes the connection that one resolves to', () => {
    const { sections, repaired } = repairSharing(sectionsWith({
      prepare: own({ runsOn: 'custom', baseUrl: GW, keySource: 'command', keyCommand: CMD }),
      live: own({ sameAs: 'prepare' }),
      notes: own({ sameAs: 'live', runsOn: 'local', model: 'm-notes' }),
      transcription: tx,
    }))
    expect(repaired).toEqual(['notes'])
    expect(sections.notes).toMatchObject({ sameAs: null, runsOn: 'custom', baseUrl: GW, keySource: 'command', keyCommand: CMD, model: 'm-notes' })
    expect(sections.live.sameAs).toBe('prepare')
  })
  it('a cycle: Live and Notes "Same as" each other, both end on one connection of its own', () => {
    const { sections, repaired } = repairSharing(sectionsWith({
      prepare: own({}),
      live: own({ sameAs: 'notes', runsOn: 'custom', baseUrl: GW }),
      notes: own({ sameAs: 'live', runsOn: 'openai' }),
      transcription: tx,
    }))
    expect(repaired).toEqual(['live'])
    expect(sections.live).toMatchObject({ sameAs: null, runsOn: 'openai' })
    expect(resolveSection(sections, 'notes')).toMatchObject({ from: 'live', runsOn: 'openai' })
    // and a cycle through Prepare: Prepare takes what Live resolved to (its own, as its target shares in turn), Live shares it
    const two = repairSharing(sectionsWith({ prepare: own({ sameAs: 'live', runsOn: 'openai' }), live: own({ sameAs: 'prepare', runsOn: 'custom', baseUrl: GW }), notes: own({}), transcription: tx }))
    expect(two.repaired).toEqual(['prepare'])
    expect(two.sections.prepare).toMatchObject({ sameAs: null, runsOn: 'custom', baseUrl: GW })
    expect(resolveSection(two.sections, 'live')).toMatchObject({ from: 'prepare', runsOn: 'custom', baseUrl: GW })
  })
  it('after a repair nothing points at a section that shares; settings with nothing to repair are left as they are', () => {
    const all = ['prepare', 'live', 'notes', 'transcription'] as const
    for (const a of all) for (const b of all) for (const c of all) {
      const { sections } = repairSharing(sectionsWith({ prepare: own({ sameAs: a }), live: own({ sameAs: b, runsOn: 'custom', baseUrl: GW }), notes: own({ sameAs: c }), transcription: tx }))
      expect(sections.prepare.sameAs).toBeNull()
      for (const id of all) { const to = sections[id].sameAs; if (to) expect(sections[to].sameAs).toBeNull() }
    }
    expect(repairSharing(NEW_SECTIONS)).toEqual({ sections: NEW_SECTIONS, repaired: [] })
  })
})

describe('models are per section', () => {
  it('each section keeps its own model, also while it shares a connection; the defaults are per section', () => {
    const store = memory({ oleAssistant: 'openai' })
    const p = setProviders(store, { sections: { live: { model: 'gpt-5.6-mini' }, notes: { model: 'gpt-5.6-sol' }, transcription: { runsOn: 'openai', model: 'gpt-transcribe', liveModel: 'gpt-live-transcribe-2' } } })
    expect(['prepare', 'live', 'notes'].map(id => modelFor(resolveSection(p.sections, id as 'prepare')))).toEqual(['gpt-5.6-terra', 'gpt-5.6-mini', 'gpt-5.6-sol'])
    expect(modelFor(resolveSection(p.sections, 'transcription'))).toBe('gpt-transcribe')
    expect(modelFor(resolveSection(p.sections, 'transcription'), 'liveModel')).toBe('gpt-live-transcribe-2')
    // an empty model is the default: OpenAI's for the section, or the server's own on a Custom server
    const s = sectionsWith({ prepare: own({ model: '' }), live: own({ runsOn: 'custom', baseUrl: GW, model: '' }), transcription: own({ model: '', liveModel: '' }) })
    expect(modelFor(resolveSection(s, 'prepare'))).toBe('gpt-5.6-terra')
    expect(modelFor(resolveSection(s, 'live'))).toBe('default')
    expect(modelFor(resolveSection(s, 'transcription'))).toBe('gpt-transcribe')
    expect(modelFor(resolveSection(s, 'transcription'), 'liveModel')).toBe('gpt-live-transcribe')
  })
})

describe('keys and commands', () => {
  it('one cached runner per distinct command, shared when two sections use the same command', async () => {
    let runs = 0
    const run = vi.fn<RunCommand>(async () => ({ stdout: `tok-${++runs}`, stderr: '' }))
    vi.spyOn(console, 'info').mockImplementation(() => {})
    const store = memory({ oleSections: {
      prepare: own({ runsOn: 'custom', baseUrl: GW, keySource: 'command', keyCommand: CMD }),
      live: own({ sameAs: 'prepare' }), notes: own({ sameAs: 'prepare' }),
      // its own connection to another server, with the same command
      transcription: own({ runsOn: 'custom', baseUrl: 'https://audio.example.com/v1', keySource: 'command', keyCommand: CMD }),
    } as never })
    const keys = createProviderKeys({ settings: store, secrets: secretsOf({}) })
    const fresh = createProviderKeys({ settings: store, secrets: secretsOf({}), run })
    const got = await Promise.all((['prepare', 'live', 'notes', 'transcription'] as const).map(id => fresh.key(id)))
    expect(new Set(got)).toEqual(new Set(['tok-1']))
    expect(run).toHaveBeenCalledTimes(1)
    expect(fresh.runnerCount()).toBe(1)
    // another command for Transcription: a second runner, and Prepare's key is untouched
    store.patch({ oleSections: { ...store.get().oleSections, transcription: own({ runsOn: 'custom', baseUrl: 'https://audio.example.com/v1', keySource: 'command', keyCommand: '~/bin/other' }) } as never })
    expect(await fresh.key('transcription')).toBe('tok-2')
    expect(await fresh.key('live')).toBe('tok-1')
    expect(fresh.runnerCount()).toBe(2)
    expect(keys.runnerCount()).toBe(0)
  })
  it("a section's own OpenAI key wins; without one it uses the key saved for Prepare, and a server key only goes to its own address", async () => {
    const s = sectionsWith({ live: own({ runsOn: 'openai' }), notes: own({ runsOn: 'custom', baseUrl: GW }), transcription: own({ runsOn: 'custom', baseUrl: 'https://other.example.com/v1' }) })
    const store = memory({ oleSections: s as never })
    const keys = createProviderKeys({ settings: store, secrets: secretsOf({ openai: 'sk-prepare', 'custom:notes': 'gw-key' }) })
    expect(await keys.key('live')).toBe('sk-prepare')
    expect(await keys.key('notes')).toBe('gw-key')
    // another address never gets the gateway's key
    expect(await keys.key('transcription')).toBe('')
    const mine = createProviderKeys({ settings: store, secrets: secretsOf({ openai: 'sk-prepare', 'openai:live': 'sk-live' }) })
    expect(await mine.key('live')).toBe('sk-live')
    // OpenAI with no key at all says so instead of sending none
    await expect(createProviderKeys({ settings: store, secrets: secretsOf({}) }).key('live')).rejects.toThrow('Add an OpenAI key')
  })
  it('peek gives the key without waiting (the Realtime socket), and starts a run when a command has none yet', async () => {
    let n = 0
    const store = memory({ oleSections: sectionsWith({ transcription: own({ runsOn: 'custom', baseUrl: GW, keySource: 'command', keyCommand: CMD }) }) as never })
    const keys = createProviderKeys({ settings: store, secrets: secretsOf({}), command: createKeyCommand({ run: async () => ({ stdout: `tok-${++n}`, stderr: '' }), log: () => {} }) })
    expect(keys.peek('transcription')).toBeNull()
    await vi.waitFor(() => expect(keys.peek('transcription')).toBe('tok-1'))
    keys.renew('transcription')
    await vi.waitFor(() => expect(keys.peek('transcription')).toBe('tok-2'))
  })
  it("Home names Transcription when its server refuses the audio, and a success clears it", () => {
    const store = memory({ oleAssistant: 'openai', oleTranscription: 'openai' })
    const keys = createProviderKeys({ settings: store, secrets: secretsOf({ openai: 'sk' }) })
    keys.report('transcription', KEY_REFUSED_403)
    // "Same as Prepare": the connection is Prepare's, so every section on it says the same
    expect(keys.problem()).toBe("The server refused the key (403). If it needs a VPN, check that you're connected")
    const own403 = createProviderKeys({ settings: memory({ oleAssistant: 'custom', oleCustomBaseUrl: GW, oleTranscription: 'openai' }), secrets: secretsOf({ openai: 'sk' }) })
    own403.report('transcription', KEY_REFUSED_403)
    expect(own403.problem()).toBe("Transcription: The server refused the key (403). If it needs a VPN, check that you're connected")
    own403.report('transcription', null)
    expect(own403.problem()).toBeNull()
  })
})

describe('Ask outside calls (library chat) follows Live only when Live can run', () => {
  it('a new install with no OpenAI key runs it on this computer; with a key, or on a Custom server, Live\'s connection', () => {
    // a new install: Live "Same as Prepare" on OpenAI, no key yet
    expect(createProviderKeys({ settings: memory({}), secrets: secretsOf({}) }).ready('live')).toBe(false)
    expect(createProviderKeys({ settings: memory({}), secrets: secretsOf({ openai: 'sk' }) }).ready('live')).toBe(true)
    // Live off: this computer, whatever keys exist
    expect(createProviderKeys({ settings: memory({ oleAssistant: 'local' }), secrets: secretsOf({ openai: 'sk' }) }).ready('live')).toBe(false)
    // a Custom server: needs its address, not a key; a command source needs the command
    expect(createProviderKeys({ settings: memory({ oleAssistant: 'custom', oleCustomBaseUrl: GW }), secrets: secretsOf({}) }).ready('live')).toBe(true)
    expect(createProviderKeys({ settings: memory({ oleAssistant: 'custom' }), secrets: secretsOf({}) }).ready('live')).toBe(false)
    expect(createProviderKeys({ settings: memory({ oleAssistant: 'custom', oleCustomBaseUrl: GW, oleCustomKeySource: 'command' }), secrets: secretsOf({}) }).ready('live')).toBe(false)
    expect(createProviderKeys({ settings: memory({ oleAssistant: 'custom', oleCustomBaseUrl: GW, oleCustomKeySource: 'command', oleCustomKeyCommand: CMD }), secrets: secretsOf({}) }).ready('live')).toBe(true)
  })
})

describe('Transcription on a Custom server', () => {
  it('the REST URL and the derived wss URL', () => {
    expect(transcriptionsUrlOf(GW)).toBe('https://agw.example.com/v1/audio/transcriptions')
    expect(transcriptionsUrlOf(`${GW}/`)).toBe('https://agw.example.com/v1/audio/transcriptions')
    expect(realtimeUrlOf(GW)).toBe('wss://agw.example.com/v1/realtime?intent=transcription')
    expect(realtimeUrlOf('https://agw.example.com:8443/openai/v1/')).toBe('wss://agw.example.com:8443/openai/v1/realtime?intent=transcription')
    expect(realtimeUrlOf('https://api.openai.com/v1')).toBe('wss://api.openai.com/v1/realtime?intent=transcription')
  })
  it('the chunked transcriber posts to the server with the section key, retries once with a fresh command key, and says a 403 on Home', async () => {
    const calls: Array<{ url: string; auth?: string }> = []
    let status = 403
    const f = vi.fn<typeof fetch>(async (u, init) => { calls.push({ url: String(u), auth: (init?.headers as Record<string, string>).Authorization }); return new Response(JSON.stringify({ text: 'hello there' }), { status }) })
    const report = vi.fn()
    let n = 0
    const t = createOpenAITranscriber({ key: async () => `tok-${++n}`, refresh: async () => `tok-${++n}`, report, model: () => 'gpt-transcribe', fetch: f, baseUrl: GW })
    const chunk = { track: 'them' as const, startMs: 0, samples: new Float32Array(16000) }
    await expect(t(chunk)).rejects.toThrow(KEY_REFUSED_403)
    expect(calls.map(c => [c.url, c.auth])).toEqual([[`${GW}/audio/transcriptions`, 'Bearer tok-1'], [`${GW}/audio/transcriptions`, 'Bearer tok-2']])
    expect(report).toHaveBeenLastCalledWith(KEY_REFUSED_403)
    status = 200
    expect(await t(chunk)).toEqual([{ track: 'them', startMs: 0, endMs: 1000, text: 'hello there' }])
    expect(report).toHaveBeenLastCalledWith(null)
  })
  it('the stream opens the derived wss URL with the bearer, asks for the live model, and renews a command key when a connection fails', () => {
    const opened: Array<{ url: string; auth: string }> = []
    const sent: string[] = []
    const ws = (url: string, headers: Record<string, string>): WsLike => {
      opened.push({ url, auth: headers.Authorization })
      const sock: WsLike = { readyState: 0, send: (d) => { sent.push(d) }, close: () => {}, onopen: null, onmessage: null, onerror: null, onclose: null }
      queueMicrotask(() => { sock.onopen?.({}); sock.onclose?.({ code: 1006 }) })
      return sock
    }
    const renew = vi.fn()
    const s = createOpenAIStreaming({ key: () => 'tok-1', fallback: async () => [], ws, url: realtimeUrlOf(GW), model: 'gpt-live-transcribe', renew })
    const loud = new Float32Array(1600).map((_, i) => Math.sin(i / 3) * 0.5)
    for (let i = 0; i < 20; i++) s.push('them', i * 100, loud)
    expect(opened[0]).toEqual({ url: 'wss://agw.example.com/v1/realtime?intent=transcription', auth: 'Bearer tok-1' })
    return new Promise<void>((done) => queueMicrotask(() => queueMicrotask(() => {
      expect(sent[0]).toContain('"model":"gpt-live-transcribe"')
      expect(renew).toHaveBeenCalled()
      s.close(); done()
    })))
  })
  it('a section summary never shows the command or the whole address', () => {
    const s = sectionsWith({ prepare: own({ runsOn: 'custom', baseUrl: GW, keySource: 'command', keyCommand: CMD }) })
    expect(connectionSummary(resolveSection(s, 'prepare'))).toBe('Custom server · agw…/v1 · command')
    expect(connectionSummary(resolveSection(NEW_SECTIONS, 'live'))).toBe('OpenAI · key')
  })
})

describe('the notes model per section', () => {
  it('reads the section key, address and model per job', async () => {
    const f = vi.fn<typeof fetch>(async () => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'notes' } }] })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const m = createOpenAIModel({ key: () => null, auth: () => ({ get: async () => 'gw-key', refresh: async () => null }), model: () => 'gpt-5.6-luna', baseUrl: () => GW, fetch: f })
    const llm = await m.llm()
    expect(await llm.chat('summarize', () => {})).toBe('notes')
    const [url, init] = f.mock.calls[0]
    expect(url).toBe(`${GW}/chat/completions`)
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer gw-key')
    expect(JSON.parse(String(init?.body)).model).toBe('gpt-5.6-luna')
  })
})

describe("each section's Test", () => {
  const models = (ids: string[]) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: ids.map(id => ({ id })) }), { status: 200 }))
  const auth = (key = 'k') => ({ get: async () => key, refresh: async () => null, report: vi.fn() })
  it('Prepare, Live and Notes: connected with the model, a missing model, 401, and 403 with the VPN hint', async () => {
    const r = resolveSection(sectionsWith({ live: own({ runsOn: 'custom', baseUrl: GW, model: 'gpt-5.6-luna' }) }), 'live')
    expect(await testChatSection({ r, auth: auth(), fetch: models(['gpt-5.6-luna']) })).toEqual({ ok: true, text: 'Connected · gpt-5.6-luna available' })
    expect(await testChatSection({ r, auth: auth(), fetch: models(['other']) })).toEqual({ ok: false, text: "gpt-5.6-luna isn't available on this server" })
    expect((await testChatSection({ r, auth: auth(), fetch: vi.fn<typeof fetch>(async () => new Response('{}', { status: 401 })) })).text).toBe('The server rejected the key')
    expect((await testChatSection({ r, auth: auth(), fetch: vi.fn<typeof fetch>(async () => new Response('{}', { status: 403 })) })).text).toBe(KEY_REFUSED_403)
    const openai = resolveSection(NEW_SECTIONS, 'prepare')
    expect(await testChatSection({ r: openai, auth: auth(), fetch: models(['gpt-5.6-luna']) })).toEqual({ ok: false, text: "gpt-5.6-terra isn't available to this key" })
  })
  it('Transcription: a short tone to /audio/transcriptions and the live stream opened briefly; a 403 on audio says so with the VPN hint', async () => {
    const r = resolveSection(sectionsWith({ transcription: own({ runsOn: 'custom', baseUrl: GW, model: 'gpt-transcribe', liveModel: 'gpt-live-transcribe' }) }), 'transcription')
    const posted: string[] = []
    const ok = vi.fn<typeof fetch>(async (u, init) => { posted.push(String(u)); const form = init?.body as FormData; expect(form.get('model')).toBe('gpt-transcribe'); expect((form.get('file') as Blob).size).toBeGreaterThan(1000); return new Response(JSON.stringify({ text: '' }), { status: 200 }) })
    const sockets: Array<{ url: string; auth: string; sent: string[] }> = []
    const ws = (answer: 'ready' | 'model' | 'refuse') => (url: string, headers: Record<string, string>): TestWs => {
      const rec = { url, auth: headers.Authorization, sent: [] as string[] }
      sockets.push(rec)
      const sock: TestWs = { send: (d) => { rec.sent.push(d) }, close: () => {}, onopen: null, onmessage: null, onerror: null, onclose: null }
      queueMicrotask(() => {
        if (answer === 'refuse') return sock.onclose?.({ code: 1006 })
        sock.onopen?.({})
        sock.onmessage?.({ data: JSON.stringify(answer === 'ready' ? { type: 'session.updated' } : { type: 'error', error: { code: 'model_not_found', param: 'session.audio.input.transcription.model' } }) })
      })
      return sock
    }
    const good = await testTranscription({ r, auth: auth('gw'), streaming: true, fetch: ok, ws: ws('ready') })
    expect(good).toMatchObject({ ok: true, saved: { ok: true }, live: { ok: true } })
    expect(posted).toEqual([`${GW}/audio/transcriptions`])
    expect(sockets[0]).toMatchObject({ url: 'wss://agw.example.com/v1/realtime?intent=transcription', auth: 'Bearer gw' })
    expect(sockets[0].sent[0]).toContain('"model":"gpt-live-transcribe"')
    const noModel = await testTranscription({ r, auth: auth(), streaming: true, fetch: ok, ws: ws('model') })
    expect(noModel.live).toEqual({ ok: false, model: 'gpt-live-transcribe', text: "gpt-live-transcribe isn't available on this server" })
    // a gateway that allows chat but not audio: both paths refused, said plainly, and Home hears it
    const a = auth()
    const refused = await testTranscription({ r, auth: a, streaming: true, fetch: vi.fn<typeof fetch>(async () => new Response('{}', { status: 403 })), ws: ws('refuse') })
    expect(refused.ok).toBe(false)
    expect(refused.saved.text).toBe(KEY_REFUSED_403)
    expect(refused.live?.text).toContain("If it needs a VPN, check that you're connected.")
    expect(a.report).toHaveBeenCalledWith(KEY_REFUSED_403)
    const missing = await testTranscription({ r, auth: auth(), streaming: false, fetch: vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ error: { code: 'model_not_found' } }), { status: 404 })) })
    expect(missing).toMatchObject({ ok: false, text: "Saved: gpt-transcribe isn't available on this server" })
    expect(missing.live).toBeUndefined()
  })
})
