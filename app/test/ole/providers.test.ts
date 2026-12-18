import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>())
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn) } }))
import { hookOleProviders, onOleRetentionChanged, providersOf, setProviders } from '../../src/main/ole/yogurt/providers'
import { loadSettings, updateSettings, type Settings } from '../../src/main/settings'
import { NEW_SECTIONS } from '../../src/main/ole/core/sections'

let dir = ''
let file = ''
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ole-providers-')); file = join(dir, 'settings.json'); hookOleProviders({ file }) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }); handlers.clear() })

const DEFAULTS = { sections: NEW_SECTIONS, legacyCustomUrl: '', transcribeModelSwitched: null, openaiStreaming: true, warmupInstructions: '', hideWhileSharing: false, autoPrepare: true, trayMeetingName: true, autoPrepareLead: 10, prefetchRetentionDays: 90, productTerms: [] as string[], competitorTerms: [] as string[] }
/** the saved transcription model, as Settings shows it */
const tm = (p: { sections: { transcription: { model: string } } }) => p.sections.transcription.model

it('a new install: Prepare on OpenAI with the documented models, Live the same as Prepare, Notes and Transcription on this computer', () => {
  expect(providersOf({})).toEqual(DEFAULTS)
  expect(handlers.get('ole:providers:get')!()).toEqual(DEFAULTS)
})

it('saves valid choices under the ole settings keys', () => {
  updateSettings(file, { theme: 'dark' })
  const got = handlers.get('ole:providers:set')!(null, { sections: { live: { model: ' gpt-5.6-sol ' }, transcription: { runsOn: 'openai' } } })
  expect(got.sections.live).toMatchObject({ sameAs: 'prepare', model: 'gpt-5.6-sol' })
  expect(got.sections.transcription).toMatchObject({ sameAs: null, runsOn: 'openai' })
  const s = loadSettings(file) as Settings & Record<string, unknown>
  expect(s).toMatchObject({ theme: 'dark', oleSections: { live: { model: 'gpt-5.6-sol' }, transcription: { runsOn: 'openai' } } })
  // a patch from before sections still works for one release: the old fields, and sections read from them again
  const legacy = handlers.get('ole:providers:set')!(null, { transcription: 'openai', assistant: 'openai', openaiChatModel: ' gpt-5.6-sol ' })
  expect(legacy.sections.live).toMatchObject({ sameAs: 'prepare', model: 'gpt-5.6-sol' })
  expect(loadSettings(file)).toMatchObject({ oleTranscription: 'openai', oleAssistant: 'openai', oleChatModel: 'gpt-5.6-sol' })
  expect(loadSettings(file)).not.toHaveProperty('oleSections')
})

it('rejects unknown provider values', () => {
  expect(setProviders(file, { assistant: 'anthropic', transcription: 'vertex' })).toEqual(DEFAULTS)
  expect(setProviders(file, { sections: { live: { runsOn: 'local' }, notes: { runsOn: 'off' }, prepare: { runsOn: 'anthropic' }, bogus: { runsOn: 'openai' } } })).toMatchObject({ sections: NEW_SECTIONS })
  setProviders(file, { sections: { notes: { runsOn: 'custom' } } })
  expect(setProviders(file, { sections: { notes: { runsOn: 'anthropic' } } }).sections.notes.runsOn).toBe('custom')
  const bad = setProviders(file, { sections: { live: { model: 'bad model; rm', baseUrl: 'http://plain.example/v1', keyCommand: "helper 'unclosed", keyRefreshSec: 1 }, transcription: { model: 'x y' } } })
  expect(bad.sections.live).toMatchObject({ model: 'gpt-5.6-luna', baseUrl: '', keyCommand: '', keyRefreshSec: 60 })
  expect(tm(bad)).toBe('gpt-transcribe')
  expect(setProviders(file, 'openai').sections.notes.runsOn).toBe('custom')
  expect(setProviders(file, null).sections.notes.runsOn).toBe('custom')
})

it('a hand-edited file with bad values falls back to the defaults', () => {
  expect(providersOf({ oleAssistant: 'claude', oleTranscription: 7, oleChatModel: '  ' } as unknown as Settings)).toEqual(DEFAULTS)
})

it('warm-up instructions are trimmed, cut at 8000 characters and stored under oleWarmupInstructions', () => {
  expect(setProviders(file, { warmupInstructions: '  Lead with risks.\n' }).warmupInstructions).toBe('Lead with risks.')
  expect((loadSettings(file) as Settings & Record<string, unknown>).oleWarmupInstructions).toBe('Lead with risks.')
  expect(setProviders(file, { warmupInstructions: 'a'.repeat(9000) }).warmupInstructions).toHaveLength(8000)
  expect(setProviders(file, { warmupInstructions: 42 }).warmupInstructions).toHaveLength(8000)
  expect(setProviders(file, { warmupInstructions: '' }).warmupInstructions).toBe('')
  expect('oleWarmupInstructions' in loadSettings(file)).toBe(false)
  expect(providersOf({ oleWarmupInstructions: 7 } as unknown as Settings).warmupInstructions).toBe('')
})

it('no longer reads or writes an MCP URL', () => {
  expect(providersOf({ oleMcpUrl: 'https://x.example/mcp' } as unknown as Settings)).toEqual(DEFAULTS)
  setProviders(file, { mcpUrl: 'https://x.example/mcp' })
  expect('oleMcpUrl' in loadSettings(file)).toBe(false)
})

it('streaming is on unless turned off, saved as oleTranscribeStreaming, and ignores non-booleans (#85)', () => {
  expect(providersOf({}).openaiStreaming).toBe(true)
  expect(setProviders(file, { openaiStreaming: false }).openaiStreaming).toBe(false)
  expect((loadSettings(file) as Settings & Record<string, unknown>).oleTranscribeStreaming).toBe(false)
  expect(setProviders(file, { openaiStreaming: 'yes' } as never).openaiStreaming).toBe(false)
  expect(setProviders(file, { openaiStreaming: true }).openaiStreaming).toBe(true)
})

it('a saved retiring transcription model reads as gpt-transcribe, with a notice, without writing (#89)', () => {
  updateSettings(file, { oleTranscribeModel: 'gpt-4o-mini-transcribe' })
  const p = handlers.get('ole:providers:get')!()
  expect(tm(p)).toBe('gpt-transcribe')
  expect(p.transcribeModelSwitched).toEqual({ from: 'gpt-4o-mini-transcribe', to: 'gpt-transcribe', retires: '2027-02-26' })
  expect(loadSettings(file).oleTranscribeModel).toBe('gpt-4o-mini-transcribe')
})

it('the next write saves the successor and keeps the notice until it is dismissed (#89)', () => {
  updateSettings(file, { oleTranscribeModel: 'whisper-1' })
  const p = setProviders(file, { openaiStreaming: false })
  expect(tm(p)).toBe('gpt-transcribe')
  expect(p).toMatchObject({ openaiStreaming: false, transcribeModelSwitched: { from: 'whisper-1', to: 'gpt-transcribe', retires: '2027-02-26' } })
  expect(loadSettings(file)).toMatchObject({ oleTranscribeModel: 'gpt-transcribe', oleTranscribeModelSwitched: { from: 'whisper-1', to: 'gpt-transcribe', retires: '2027-02-26' } })
  // the stored model is no longer retiring, so the notice now comes from what was recorded
  expect(providersOf(loadSettings(file)).transcribeModelSwitched).toEqual({ from: 'whisper-1', to: 'gpt-transcribe', retires: '2027-02-26' })
  const after = setProviders(file, { transcribeModelSwitched: null })
  expect(after.transcribeModelSwitched).toBeNull()
  expect(tm(after)).toBe('gpt-transcribe')
  expect(loadSettings(file).oleTranscribeModelSwitched).toBeUndefined()
})

it('a dismiss sent while the model is still retiring saves the successor without the notice (#89)', () => {
  updateSettings(file, { oleTranscribeModel: 'gpt-4o-transcribe' })
  const p = setProviders(file, { transcribeModelSwitched: null })
  expect(tm(p)).toBe('gpt-transcribe')
  expect(p.transcribeModelSwitched).toBeNull()
  expect(loadSettings(file).oleTranscribeModel).toBe('gpt-transcribe')
})

it('choosing a model: a current one clears the notice, a retiring one still lands on the successor (#89)', () => {
  updateSettings(file, { oleTranscribeModel: 'gpt-4o-mini-transcribe' })
  setProviders(file, { openaiStreaming: true })
  const current = setProviders(file, { sections: { transcription: { model: 'gpt-transcribe-2027-01-01' } } })
  expect(tm(current)).toBe('gpt-transcribe-2027-01-01')
  expect(current.transcribeModelSwitched).toBeNull()
  const retiring = setProviders(file, { sections: { transcription: { model: 'gpt-4o-transcribe' } } })
  expect(tm(retiring)).toBe('gpt-transcribe')
  expect(retiring.transcribeModelSwitched).toEqual({ from: 'gpt-4o-transcribe', to: 'gpt-transcribe', retires: '2027-02-26' })
  // the same through a patch from before sections
  expect(tm(setProviders(file, { openaiTranscribeModel: 'gpt-4o-transcribe' }))).toBe('gpt-transcribe')
})

it('a malformed stored notice is ignored (#89)', () => {
  for (const bad of [{ from: 'x' }, 'notice', { from: 'whisper-1', to: 'gpt-transcribe', retires: 'soon' }, { from: 'a b', to: 'gpt-transcribe', retires: '2027-02-26' }])
    expect(providersOf({ oleTranscribeModel: 'gpt-transcribe', oleTranscribeModelSwitched: bad as never }).transcribeModelSwitched).toBeNull()
})

it('a saved or chosen model named like an object property never makes a notice (#89)', () => {
  for (const name of ['constructor', '__proto__', 'toString']) {
    expect(providersOf({ oleTranscribeModel: name }).transcribeModelSwitched).toBeNull()
    updateSettings(file, { oleTranscribeModel: name, oleTranscribeModelSwitched: undefined })
    expect(setProviders(file, { openaiStreaming: true }).transcribeModelSwitched).toBeNull()
    expect(loadSettings(file).oleTranscribeModelSwitched).toBeUndefined()
    expect(setProviders(file, { openaiTranscribeModel: name }).transcribeModelSwitched).toBeNull()
    expect(loadSettings(file).oleTranscribeModelSwitched).toBeUndefined()
  }
})

it('Keep account data for (#198): a whole number of days from 1 to 365 is saved; anything else is not', () => {
  const set = (v: unknown) => handlers.get('ole:providers:set')!(null, { prefetchRetentionDays: v })
  expect(set(30).prefetchRetentionDays).toBe(30)
  expect((loadSettings(file) as Record<string, unknown>).olePrefetchRetentionDays).toBe(30)
  for (const bad of [0, 366, 2.5, -3, '45', null, Number.NaN]) {
    expect(set(bad).prefetchRetentionDays).toBe(30)
    expect((loadSettings(file) as Record<string, unknown>).olePrefetchRetentionDays).toBe(30)
  }
  expect(set(1).prefetchRetentionDays).toBe(1)
  expect(set(365).prefetchRetentionDays).toBe(365)
  // the default is saved as no value
  expect(set(90).prefetchRetentionDays).toBe(90)
  expect(loadSettings(file)).not.toHaveProperty('olePrefetchRetentionDays')
})

it('a saved change to the retention tells the session at once; other settings do not', () => {
  const changed = vi.fn()
  onOleRetentionChanged(changed, providersOf(loadSettings(file)))
  handlers.get('ole:providers:set')!(null, { hideWhileSharing: true })
  expect(changed).not.toHaveBeenCalled()
  handlers.get('ole:providers:set')!(null, { prefetchRetentionDays: 7 })
  expect(changed).toHaveBeenCalledTimes(1)
  handlers.get('ole:providers:set')!(null, { prefetchRetentionDays: 7 })
  handlers.get('ole:providers:set')!(null, { prefetchRetentionDays: 400 })
  expect(changed).toHaveBeenCalledTimes(1)
})

it('the meeting name in the menu bar: on by default, off saved as false, on again saved as no value', () => {
  expect(providersOf({}).trayMeetingName).toBe(true)
  const changed = vi.fn()
  hookOleProviders({ file, onChange: changed })
  expect(handlers.get('ole:providers:set')!(null, { trayMeetingName: false }).trayMeetingName).toBe(false)
  expect(loadSettings(file).oleTrayMeetingName).toBe(false)
  expect(changed).toHaveBeenCalled()
  expect(handlers.get('ole:providers:set')!(null, { trayMeetingName: 'no' }).trayMeetingName).toBe(false)
  expect(handlers.get('ole:providers:set')!(null, { trayMeetingName: true }).trayMeetingName).toBe(true)
  expect(loadSettings(file)).not.toHaveProperty('oleTrayMeetingName')
})
