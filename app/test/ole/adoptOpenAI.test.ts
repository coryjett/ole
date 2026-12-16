import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, safeStorage: { isEncryptionAvailable: () => false } }))
const { adoptOpenAI, revertOpenAI, setProviders, providersOf } = await import('../../src/main/ole/yogurt/providers')
const { loadSettings, updateSettings } = await import('../../src/main/settings')
const { ownSecretName, resolveSection, secretCandidates } = await import('../../src/main/ole/core/sections')

let file = ''
beforeEach(() => { file = join(mkdtempSync(join(tmpdir(), 'ole-adopt-')), 'settings.json') })
const runsOn = (id: 'notes' | 'transcription' | 'prepare' | 'live') => resolveSection(providersOf(loadSettings(file)).sections, id).runsOn
const sameAs = (id: 'notes' | 'transcription') => providersOf(loadSettings(file)).sections[id].sameAs

describe('an OpenAI key moves untouched sections to OpenAI (#10, sections)', () => {
  it('moves Notes and Transcription when neither was chosen, "Same as Prepare", and says which', () => {
    const r = adoptOpenAI(file)
    expect(r.switched).toEqual(['notes', 'transcription'])
    expect([runsOn('notes'), runsOn('transcription')]).toEqual(['openai', 'openai'])
    expect([sameAs('notes'), sameAs('transcription')]).toEqual(['prepare', 'prepare'])
    // Prepare was already on OpenAI and Live the same as it: one key and you're done. The first-run step saves the key
    // as 'openai', which is Prepare's own (sections.ownSecretName), so every section reads that one key
    expect([runsOn('prepare'), runsOn('live')]).toEqual(['openai', 'openai'])
    expect(ownSecretName('prepare', 'openai')).toBe('openai')
    const sections = providersOf(loadSettings(file)).sections
    for (const id of ['live', 'notes', 'transcription'] as const) expect(secretCandidates(sections, resolveSection(sections, id))).toEqual(['openai'])
  })
  it('with Prepare on a Custom server, they get OpenAI of their own (the key is an OpenAI key)', () => {
    setProviders(file, { sections: { prepare: { runsOn: 'custom', baseUrl: 'https://models.example.com/v1' } } })
    adoptOpenAI(file)
    expect([runsOn('notes'), sameAs('notes'), runsOn('transcription'), sameAs('transcription')]).toEqual(['openai', null, 'openai', null])
  })
  it('never moves a section the person chose', () => {
    setProviders(file, { sections: { transcription: { runsOn: 'local' } } })
    expect(adoptOpenAI(file).switched).toEqual(['notes'])
    expect(runsOn('transcription')).toBe('local')
  })
  it('undo puts them back and keeps this computer as the choice, so a new key does not move them again', () => {
    adoptOpenAI(file)
    expect(revertOpenAI(file, { undo: true }).reverted).toEqual(['notes', 'transcription'])
    expect([runsOn('notes'), runsOn('transcription')]).toEqual(['local', 'local'])
    expect(adoptOpenAI(file).switched).toEqual([])
  })
  it('removing the key puts back only what the key moved', () => {
    setProviders(file, { sections: { notes: { runsOn: 'openai' } } })
    adoptOpenAI(file)
    expect(revertOpenAI(file, { undo: false }).reverted).toEqual(['transcription'])
    expect([runsOn('notes'), runsOn('transcription')]).toEqual(['openai', 'local'])
  })
  it("a change after the move makes that section the person's own", () => {
    adoptOpenAI(file)
    setProviders(file, { sections: { transcription: { runsOn: 'openai' } } })
    expect(revertOpenAI(file, { undo: false }).reverted).toEqual(['notes'])
  })
  it("'assistant', as the key's move was saved before sections, is read as Notes", () => {
    updateSettings(file, { oleAssistant: 'openai', oleAutoSwitched: ['assistant'] })
    expect(revertOpenAI(file, { undo: false }).reverted).toEqual(['notes'])
    expect(runsOn('notes')).toBe('local')
  })
})
