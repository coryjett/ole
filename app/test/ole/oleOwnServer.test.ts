import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OleSettings, SettingsStore } from '../../src/main/ole/core/host'
import { adoptOpenAI, providersOf, setProviders } from '../../src/main/ole/core/providers'
import { NEW_SECTIONS, resolveSection } from '../../src/main/ole/core/sections'
import { onboardingStep } from '../../src/main/ole/core/usage'
import {
  canContinueOwn, isTranscriptionModelId, ownServerPatch, ownServerReducer, OWN_SERVER_START, restorePatch, transcriptionModelsOf, transcriptionStaysLine,
} from '../../src/renderer/src/ole/oleOwnServer'
import { oleProgress } from '../../src/renderer/src/ole/oleOnboarding'
import { stepOutcome } from '../../src/renderer/src/ole/oleUsageSteps'
import { OleOpenAIStep } from '../../src/renderer/src/ole/OleOpenAIStep'

const memory = (s: OleSettings = {}): SettingsStore => ({ get: () => s, patch: (p) => (s = { ...s, ...p }) })
const GW = 'https://gateway.example.com/v1'

/** first run as the own server form leaves it before Continue: Prepare on the server, its address and command saved */
const formSaved = () => {
  const store = memory()
  setProviders(store, { sections: { prepare: { sameAs: null, runsOn: 'custom', model: '' } } })
  setProviders(store, { sections: { prepare: { baseUrl: GW, keySource: 'command', keyCommand: '~/bin/key-helper token' } } })
  return store
}

describe('first run, "Use my own server instead": the step state', () => {
  it('Continue only after a passing Test; any change clears the Test', () => {
    let s = ownServerReducer(OWN_SERVER_START, { type: 'mode', mode: 'own' })
    expect(canContinueOwn(s)).toBe(false)
    s = ownServerReducer(s, { type: 'tested', result: { ok: false, text: 'The server answered 401' } })
    expect(canContinueOwn(s)).toBe(false)
    s = ownServerReducer(s, { type: 'tested', result: { ok: true, text: 'Connected' } })
    expect(canContinueOwn(s)).toBe(true)
    s = ownServerReducer(s, { type: 'edited' })
    expect(s.test).toBeNull()
    expect(canContinueOwn(s)).toBe(false)
  })
  it('switching forms forgets the Test, and the OpenAI form never continues through it', () => {
    let s = ownServerReducer({ mode: 'own', test: { ok: true, text: 'Connected' } }, { type: 'mode', mode: 'openai' })
    expect(s).toEqual({ mode: 'openai', test: null })
    s = ownServerReducer(s, { type: 'tested', result: { ok: true, text: 'Connected' } })
    expect(canContinueOwn(s)).toBe(false)
  })
  it('transcription models by name', () => {
    for (const id of ['gpt-transcribe', 'gpt-live-transcribe', 'whisper-1', 'openai/whisper-1', 'my-Transcribe-v2']) expect(isTranscriptionModelId(id)).toBe(true)
    for (const id of ['fake-model', 'gpt-5.6-luna', 'whisper-large', 'tts-1']) expect(isTranscriptionModelId(id)).toBe(false)
    expect(transcriptionModelsOf(['fake-model'])).toBeNull()
    expect(transcriptionModelsOf(['fake-model', 'gpt-live-transcribe', 'gpt-transcribe'])).toEqual({ model: 'gpt-transcribe', liveModel: 'gpt-live-transcribe' })
    expect(transcriptionModelsOf(['whisper-1'])).toEqual({ model: 'whisper-1', liveModel: '' })
    expect(transcriptionModelsOf(['gpt-live-transcribe'])).toEqual({ model: '', liveModel: 'gpt-live-transcribe' })
  })
  it('the line when Transcription stays on this computer names no vendor', () => {
    expect(transcriptionStaysLine('This Mac')).toBe('Your server lists no transcription model, so transcription stays on this Mac. You can change this in Settings.')
  })
  it('the progress bar: the own server form is the same screen, one segment either way', () => {
    const o = { stage: 'openai' as const, intro: true, needsOpenAI: true, needsServers: true, screens: 4, i: 0, granola: false }
    expect(oleProgress(o)).toEqual({ n: 1, total: 7 })
  })
})

describe('first run, "Use my own server instead": what Continue saves', () => {
  it('Prepare on the server, Live and Notes "Same connection as Prepare", Transcription too when the server lists a transcription model', () => {
    const store = formSaved()
    const { patch, transcription } = ownServerPatch({ baseUrl: GW, model: 'fake-model', models: ['fake-model', 'gpt-transcribe', 'gpt-live-transcribe'] })
    expect(transcription).toBe('same')
    const p = setProviders(store, patch)
    expect(p.sections.prepare).toMatchObject({ sameAs: null, runsOn: 'custom', baseUrl: GW, keySource: 'command', keyCommand: '~/bin/key-helper token', model: 'fake-model' })
    for (const id of ['live', 'notes', 'transcription'] as const) {
      const r = resolveSection(p.sections, id)
      expect([id, r.from, r.runsOn, r.baseUrl, r.keySource]).toEqual([id, 'prepare', 'custom', GW, 'command'])
    }
    expect(p.sections.live.model).toBe('fake-model')
    expect(p.sections.notes.model).toBe('fake-model')
    expect(p.sections.transcription).toMatchObject({ model: 'gpt-transcribe', liveModel: 'gpt-live-transcribe' })
  })
  it('Transcription stays on this computer when the server lists no transcription model', () => {
    const store = formSaved()
    const { patch, transcription } = ownServerPatch({ baseUrl: GW, model: '', models: ['fake-model'] })
    expect(transcription).toBe('local')
    const p = setProviders(store, patch)
    expect(resolveSection(p.sections, 'transcription')).toMatchObject({ from: 'transcription', runsOn: 'local' })
    expect(resolveSection(p.sections, 'notes')).toMatchObject({ from: 'prepare', runsOn: 'custom' })
  })
  it('the first-run rules never undo it: Notes and Transcription count as chosen, so an OpenAI key moves nothing later', () => {
    for (const models of [['fake-model'], ['fake-model', 'whisper-1']]) {
      const store = formSaved()
      const before = setProviders(store, ownServerPatch({ baseUrl: GW, model: 'fake-model', models }).patch)
      expect(store.get()).toMatchObject({ oleAssistantChosen: true, oleTranscriptionChosen: true })
      const after = adoptOpenAI(store)
      expect(after.switched).toEqual([])
      expect(after.providers.sections).toEqual(before.sections)
      // and read back as saved
      expect(providersOf(store.get()).sections).toEqual(before.sections)
    }
  })
  it('"Use OpenAI instead" and "Not now" put Prepare back as it was', () => {
    const store = formSaved()
    const p = setProviders(store, restorePatch(NEW_SECTIONS.prepare))
    expect(p.sections.prepare).toEqual(NEW_SECTIONS.prepare)
    expect(resolveSection(p.sections, 'live')).toMatchObject({ from: 'prepare', runsOn: 'openai' })
    // and the OpenAI key still moves Notes and Transcription as before: nothing was chosen
    expect(adoptOpenAI(store).switched).toEqual(['notes', 'transcription'])
  })
})

describe('first run, "Use my own server instead": the screen and the usage stats', () => {
  const Layout = (p: { title: string; actions: unknown }) => createElement('section', null, createElement('h1', null, p.title), p.actions as never)
  const base = { setSecret: vi.fn(async () => ({})), testOpenAI: vi.fn(async () => ({ ok: true })), adoptOpenAI: vi.fn(async () => ({})) }
  const render = (api: object) => renderToStaticMarkup(createElement(() => OleOpenAIStep({ api: api as never, Layout: Layout as never, art: null, onNext: () => {} }) as never))
  it('the OpenAI step offers it when every Settings call it needs is there', () => {
    const own = { getProviders: vi.fn(), setProviders: vi.fn(), secretStatus: vi.fn(), sectionModels: vi.fn(), testSection: vi.fn(), testKeyCommand: vi.fn(), keyCommandStatus: vi.fn() }
    const html = render({ ...base, ...own })
    expect(html).toContain('data-testid="ole-onboarding-own-server"')
    expect(html).toContain('Use my own server instead')
    expect(html).toContain('an OpenAI-compatible server or gateway, with a key or a command that prints one.')
    expect(render(base)).not.toContain('Use my own server instead')
  })
  it('own_server is an onboarding step the stats allow, done when Prepare was left on a server with an address', async () => {
    expect(onboardingStep('own_server', 'done')).toEqual({ event: 'onboarding_step', properties: { step: 'own_server', outcome: 'done' } })
    const prepare = (o: object) => ({ getProviders: async () => ({ sections: { prepare: { sameAs: null, runsOn: 'custom', baseUrl: GW, ...o } } }) })
    expect(await stepOutcome('own_server', prepare({}))).toBe('done')
    expect(await stepOutcome('own_server', prepare({ runsOn: 'openai', baseUrl: '' }))).toBe('skipped')
    expect(await stepOutcome('own_server', {})).toBe('skipped')
  })
})
