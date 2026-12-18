// Ole: where each section runs (Prepare, Live, Notes, Transcription, sections.ts), with its connection and model, plus
// the warm-up instructions and the other Ole settings. Pure: reads and patches the host's settings through a
// SettingsStore. Settings saved before sections (0.1.5 and 0.1.6-rc.4: one Assistant, a Transcription choice, "Prepare
// runs on", the Custom server and the OpenAI models) are read into sections until the first save writes `oleSections`;
// the old fields stay in the file and readable for one release.
import type { OleSettings, SettingsStore } from './host'
import type { AssistantChoice, OleProviders, ProviderChoice, TranscribeModelSwitch } from './types'
import { TRANSCRIBE_SUCCESSOR, migrateTranscribeModel } from './transcribeModels'
import { retentionDaysOf } from './accountStore'
import { inRange, RETENTION_DAYS, RETENTION_DAYS_RANGE } from './limits'
import { cleanTerms } from './terms'
import { cleanCommand, KEY_REFRESH_DEFAULT_SEC, KEY_REFRESH_RANGE } from './keyCommand'
import {
  canShare, DEFAULT_MODELS, isRemote, isSectionId, LIVE_TRANSCRIBE_MODEL, NEW_SECTIONS, repairSharing, RUNS_ON, SECTION_IDS, shareTargets,
  type KeySource, type OleSections, type RunsOn, type SectionConfig, type SectionId,
} from './sections'

/** as read from a file that may have been edited by hand: any string */
type OleProviderSettings = Omit<OleSettings, 'oleTranscription' | 'oleAssistant' | 'olePrepareOn' | 'oleCustomKeySource' | 'oleSections'> & {
  oleTranscription?: string
  oleAssistant?: string
  oleTranscribeModel?: string
  oleChatModel?: string
  olePrepareModel?: string
  oleCustomBaseUrl?: string
  oleCustomModel?: string
  oleCustomKeySource?: string
  oleCustomKeyCommand?: string
  oleCustomKeyRefreshSec?: number
  oleWarmupInstructions?: string
  olePrepareOn?: string
  oleSections?: unknown
}

export const PROVIDER_DEFAULTS: OleProviders = {
  sections: NEW_SECTIONS,
  legacyCustomUrl: '',
  transcribeModelSwitched: null,
  openaiStreaming: true,
  warmupInstructions: '',
  hideWhileSharing: false,
  autoPrepare: true,
  trayMeetingName: true,
  autoPrepareLead: 10,
  prefetchRetentionDays: RETENTION_DAYS,
  productTerms: [],
  competitorTerms: [],
}

export const AUTO_PREPARE_LEADS = [5, 10, 15] as const

export const MAX_WARMUP_INSTRUCTIONS = 8000

/** trimmed, cut to 8000 characters; anything not a string is '' */
const warmupOf = (v: unknown): string => (typeof v === 'string' ? v.trim().slice(0, MAX_WARMUP_INSTRUCTIONS).trim() : '')

export const isProviderChoice = (v: unknown): v is ProviderChoice => v === 'local' || v === 'openai'
export const isAssistantChoice = (v: unknown): v is AssistantChoice => isProviderChoice(v) || v === 'custom'

/** an https base URL without credentials, at most 300 characters (#17) */
export function isValidBaseUrl(v: string): boolean {
  if (v.length > 300 || /\s/.test(v)) return false
  try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password } catch { return false }
}

/** a whole number of seconds from 5 to 3600, else null */
const refreshSecOf = (v: unknown): number | null =>
  typeof v === 'number' && Number.isInteger(v) && v >= KEY_REFRESH_RANGE.min && v <= KEY_REFRESH_RANGE.max ? v : null

function isValidModelName(v: string): boolean {
  if (v.length === 0 || v.length > 100) return false
  return /^[A-Za-z0-9._:-]+$/.test(v)
}
/** a model name, or '' (the default: OpenAI's for the section, or the server's own); null when malformed */
const modelOrEmpty = (v: unknown): string | null => {
  if (typeof v !== 'string') return null
  const m = v.trim()
  return m === '' || isValidModelName(m) ? m : null
}

/** a stored switch notice, or null when it is missing or malformed (the file may have been edited by hand) */
function switchOf(v: unknown): TranscribeModelSwitch | null {
  if (!v || typeof v !== 'object') return null
  const { from, to, retires } = v as Record<string, unknown>
  return typeof from === 'string' && typeof to === 'string' && typeof retires === 'string' && isValidModelName(from) && isValidModelName(to) && /^\d{4}-\d{2}-\d{2}$/.test(retires)
    ? { from, to, retires } : null
}

type Connection = Pick<SectionConfig, 'runsOn' | 'baseUrl' | 'keySource' | 'keyCommand' | 'keyRefreshSec'>
const connectionOf = (c: SectionConfig): Connection => ({ runsOn: c.runsOn, baseUrl: c.baseUrl, keySource: c.keySource, keyCommand: c.keyCommand, keyRefreshSec: c.keyRefreshSec })

/**
 * Sections from the settings saved before them (0.1.5, 0.1.6-rc.4), tested in sections.test.ts:
 * - Prepare, Live and Notes come from the Assistant: its provider, the Custom server's address, key source, command and
 *   model. On OpenAI, Prepare takes the Prepare model and Live and Notes the chat model; on a Custom server all three keep
 *   the Custom server model. Live and Notes are "Same as Prepare".
 * - "Prepare runs on This Mac" is Prepare on this computer; Live then has the Assistant's connection as its own and
 *   Notes is "Same as Live".
 * - Assistant Local, as chosen: Prepare and Live off (live context was off and the MCP servers were never called, #11),
 *   Notes on this computer. Never set at all is a new install (NEW_SECTIONS).
 * - Transcription comes from the Transcription choice and its model (a retiring one moved, #89), with OpenAI's own key:
 *   "Same as Prepare" when Prepare is on OpenAI with its own connection, else its own.
 */
export function migrateSections(s: OleSettings): OleSections {
  const o = s as OleProviderSettings
  const assistant = isAssistantChoice(o.oleAssistant) ? o.oleAssistant : undefined
  const transcription = isProviderChoice(o.oleTranscription) ? o.oleTranscription : 'local'
  const prepareLocal = o.olePrepareOn === 'local'
  const base = (o.oleCustomBaseUrl ?? '').trim()
  const custom: Connection = {
    runsOn: 'custom', baseUrl: isValidBaseUrl(base) ? base : '',
    keySource: o.oleCustomKeySource === 'command' ? 'command' : 'key',
    keyCommand: cleanCommand(o.oleCustomKeyCommand) ?? '',
    keyRefreshSec: refreshSecOf(o.oleCustomKeyRefreshSec) ?? KEY_REFRESH_DEFAULT_SEC,
  }
  const openai: Connection = { runsOn: 'openai', baseUrl: '', keySource: 'key', keyCommand: '', keyRefreshSec: KEY_REFRESH_DEFAULT_SEC }
  const modelOf = (v: unknown, fallback: string) => { const m = typeof v === 'string' ? v.trim() : ''; return isValidModelName(m) ? m : fallback }
  const chatModel = modelOf(o.oleChatModel, DEFAULT_MODELS.live)
  const prepareModel = modelOf(o.olePrepareModel, DEFAULT_MODELS.prepare)
  const cm = (o.oleCustomModel ?? '').trim()
  const customModel = isValidModelName(cm) ? cm : ''
  const tm = typeof o.oleTranscribeModel === 'string' ? o.oleTranscribeModel.trim() : ''
  const savedTranscribe = isValidModelName(tm) ? migrateTranscribeModel(tm).model : TRANSCRIBE_SUCCESSOR
  const cfg = (c: Connection, model: string, sameAs: SectionId | null = null, liveModel = ''): SectionConfig => ({ ...c, sameAs, model, liveModel })
  const at = (c: Connection, runsOn: RunsOn): Connection => ({ ...c, runsOn })

  let prepare: SectionConfig, live: SectionConfig, notes: SectionConfig
  if (assistant === 'openai' || assistant === 'custom') {
    const conn = assistant === 'openai' ? openai : custom
    const chat = assistant === 'openai' ? chatModel : customModel
    const briefing = assistant === 'openai' ? prepareModel : customModel
    prepare = cfg(prepareLocal ? at(conn, 'local') : conn, briefing)
    live = cfg(conn, chat, prepareLocal ? null : 'prepare')
    notes = cfg(conn, chat, prepareLocal ? 'live' : 'prepare')
  } else if (assistant === undefined) {
    prepare = prepareLocal ? { ...NEW_SECTIONS.prepare, runsOn: 'local' } : NEW_SECTIONS.prepare
    live = prepareLocal ? { ...NEW_SECTIONS.live, sameAs: null } : NEW_SECTIONS.live
    notes = NEW_SECTIONS.notes
  } else {
    prepare = cfg(at(openai, prepareLocal ? 'local' : 'off'), prepareModel)
    live = cfg(at(openai, 'off'), chatModel)
    notes = cfg(at(openai, 'local'), chatModel)
  }
  const prepareOnOpenAI = prepare.sameAs === null && prepare.runsOn === 'openai'
  const transcriptionCfg = transcription === 'openai'
    ? cfg(openai, savedTranscribe, prepareOnOpenAI ? 'prepare' : null, LIVE_TRANSCRIBE_MODEL)
    : cfg(at(openai, 'local'), savedTranscribe, null, LIVE_TRANSCRIBE_MODEL)
  return { prepare, live, notes, transcription: transcriptionCfg }
}

/** one stored section, each field checked; a missing or malformed one is taken from `fallback` */
function cleanSection(id: SectionId, raw: unknown, fallback: SectionConfig): SectionConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fallback
  const r = raw as Record<string, unknown>
  const runsOn = typeof r.runsOn === 'string' && (RUNS_ON[id] as readonly string[]).includes(r.runsOn) ? r.runsOn as RunsOn : fallback.runsOn
  const sameAs = r.sameAs === undefined ? fallback.sameAs : isSectionId(r.sameAs) && r.sameAs !== id ? r.sameAs : null
  const url = typeof r.baseUrl === 'string' ? r.baseUrl.trim() : null
  const baseUrl = url !== null && (url === '' || isValidBaseUrl(url)) ? url : fallback.baseUrl
  const keySource: KeySource = r.keySource === 'command' || r.keySource === 'key' ? r.keySource : fallback.keySource
  const keyCommand = r.keyCommand === '' ? '' : cleanCommand(r.keyCommand) ?? fallback.keyCommand
  const keyRefreshSec = refreshSecOf(r.keyRefreshSec) ?? fallback.keyRefreshSec
  const model = modelOrEmpty(r.model) ?? fallback.model
  const liveModel = id === 'transcription' ? modelOrEmpty(r.liveModel) ?? fallback.liveModel : ''
  return { sameAs, runsOn, baseUrl, keySource, keyCommand, keyRefreshSec, model, liveModel }
}

const storedSectionsOf = (s: OleSettings): Record<string, unknown> | null => {
  const stored = (s as OleProviderSettings).oleSections
  return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as Record<string, unknown> : null
}

/** the sharing repairs already logged, so a repaired file read again and again (until the next save) logs once */
const repairsLogged = new Set<string>()
let logRepair = (line: string) => console.info(line)
/** for tests: where the repair line goes */
export const setRepairLog = (fn: (line: string) => void) => { logRepair = fn; repairsLogged.clear() }

/**
 * the sections as they apply: the saved ones, or those read from the settings before sections (migrateSections), with
 * any chain or cycle in "Same as" (from rc.5, or a file edited by hand) made one level (sections.repairSharing). The
 * repair is saved with the next write
 */
export function sectionsOf(s: OleSettings): OleSections {
  const migrated = migrateSections(s)
  const saved = storedSectionsOf(s)
  const cleaned = {} as OleSections
  for (const id of SECTION_IDS) cleaned[id] = saved ? cleanSection(id, saved[id], migrated[id]) : migrated[id]
  const { sections: out, repaired } = repairSharing(cleaned)
  if (repaired.length) {
    const what = repaired.map(id => `${id} (was "Same as" ${cleaned[id].sameAs})`).join(', ')
    if (!repairsLogged.has(what)) { repairsLogged.add(what); logRepair(`ole sections: "Same as" made one level: ${what} now use the connection as their own`) }
  }
  // a retiring transcription model is read as its successor, and saved that way on the next write (#89)
  if (out.transcription.model) out.transcription = { ...out.transcription, model: migrateTranscribeModel(out.transcription.model).model }
  return out
}

/** the transcription model as saved (in sections, or before them) was a retiring one: the notice of its move (#89) */
function savedTranscribeSwitch(s: OleSettings): TranscribeModelSwitch | null {
  const saved = storedSectionsOf(s)
  const t = saved?.transcription as { model?: unknown } | undefined
  const raw = saved ? (t && typeof t === 'object' ? t.model : undefined) : (s as OleProviderSettings).oleTranscribeModel
  const m = typeof raw === 'string' ? raw.trim() : ''
  return isValidModelName(m) ? switchOf(migrateTranscribeModel(m).switched) : null
}

export function providersOf(s: OleSettings): OleProviders {
  const settings = s as OleProviderSettings
  const sections = sectionsOf(s)
  const base = (settings.oleCustomBaseUrl ?? '').trim()
  const legacyCustomUrl = isValidBaseUrl(base) ? base : ''
  // the notice reaches the renderer over IPC: validated whether it was just made or read back from the file
  const transcribeModelSwitched = savedTranscribeSwitch(s) ?? switchOf(settings.oleTranscribeModelSwitched)
  const warmupInstructions = warmupOf(settings.oleWarmupInstructions)
  const openaiStreaming = s.oleTranscribeStreaming !== false
  const hideWhileSharing = s.oleHideWhileSharing === true
  const autoPrepare = s.oleAutoPrepare !== false
  const trayMeetingName = s.oleTrayMeetingName !== false
  const autoPrepareLead = (AUTO_PREPARE_LEADS as readonly number[]).includes(s.oleAutoPrepareLead ?? -1) ? s.oleAutoPrepareLead! : PROVIDER_DEFAULTS.autoPrepareLead
  // as the purge reads it: a hand-edited value outside Settings' range is shown as it applies
  const prefetchRetentionDays = retentionDaysOf(s)
  // the term lists as they apply (terms.ts): a hand-edited email, domain or URL is not shown, and is dropped on the next save
  const productTerms = cleanTerms(s.oleProductTerms, 'product')
  const competitorTerms = cleanTerms(s.oleCompetitorTerms, 'competitor')
  return { sections, legacyCustomUrl, transcribeModelSwitched, openaiStreaming, warmupInstructions, hideWhileSharing, autoPrepare, trayMeetingName, autoPrepareLead, prefetchRetentionDays, productTerms, competitorTerms }
}

/** a patch to one section from Settings, unchecked */
export type SectionPatch = Partial<SectionConfig>
/** what Settings sends: sections by id, and the other Ole settings */
export type ProvidersPatch = Partial<Omit<OleProviders, 'sections' | 'legacyCustomUrl'>> & { sections?: Partial<Record<SectionId, SectionPatch>> }

/** the fields a patch from before sections may carry; a test or an older window may still send them (one release) */
const LEGACY_KEYS = ['transcription', 'assistant', 'prepareOn', 'customBaseUrl', 'customModel', 'customKeySource', 'customKeyCommand', 'customKeyRefreshSec', 'openaiChatModel', 'openaiPrepareModel', 'openaiTranscribeModel'] as const
type LegacyPatch = Partial<Record<(typeof LEGACY_KEYS)[number], unknown>>

/** the sections a working OpenAI key moves off this computer when the person never chose where they run (#10) */
export type AdoptKind = 'notes' | 'transcription'
const ADOPT_KINDS: AdoptKind[] = ['notes', 'transcription']
/** the chosen flag of a section the OpenAI key may move (#10): Notes keeps the Assistant's, Transcription its own */
const chosenKey = (k: AdoptKind) => k === 'transcription' ? 'oleTranscriptionChosen' as const : 'oleAssistantChosen' as const

/**
 * Applies one section's patch to `next` (all sections), each field checked. Choosing where it runs makes the connection
 * its own unless the patch says "Same as" too; "Same as" is only what Settings offers (sections.shareTargets: never for
 * Prepare or a section others share, only to a section with its own connection), so there are no chains or cycles. Sections that shared this one follow it: to the section
 * it now shares, or with its old connection copied as their own when it has none to share any more, so nothing changes
 * where they run. Returns whether the person chose where it runs (a valid place or "Same as").
 */
function applySection(next: OleSections, id: SectionId, raw: unknown, notice: { switched?: TranscribeModelSwitch | null }): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const p = raw as Record<string, unknown>
  const before = next[id]
  const c: SectionConfig = { ...before }
  if ('runsOn' in p && typeof p.runsOn === 'string' && (RUNS_ON[id] as readonly string[]).includes(p.runsOn)) {
    c.runsOn = p.runsOn as RunsOn
    if (!('sameAs' in p)) c.sameAs = null
  }
  if ('sameAs' in p) {
    if (p.sameAs === null) c.sameAs = null
    else if (isSectionId(p.sameAs) && shareTargets(next, id).includes(p.sameAs)) c.sameAs = p.sameAs
  }
  if ('baseUrl' in p && typeof p.baseUrl === 'string') { const u = p.baseUrl.trim(); if (u === '' || isValidBaseUrl(u)) c.baseUrl = u }
  if ('keySource' in p && (p.keySource === 'key' || p.keySource === 'command')) c.keySource = p.keySource
  if ('keyCommand' in p && typeof p.keyCommand === 'string') { const cmd = p.keyCommand.trim(); if (cmd === '') c.keyCommand = ''; else { const clean = cleanCommand(cmd); if (clean) c.keyCommand = clean } }
  if ('keyRefreshSec' in p && refreshSecOf(p.keyRefreshSec) !== null) c.keyRefreshSec = p.keyRefreshSec as number
  if ('model' in p) {
    const m = modelOrEmpty(p.model)
    // a model the person picks replaces any earlier notice; picking a retiring one still lands on the successor (#89)
    if (m !== null && id === 'transcription' && m) { const chosen = migrateTranscribeModel(m); c.model = chosen.model; notice.switched = switchOf(chosen.switched) }
    else if (m !== null) c.model = m
  }
  if (id === 'transcription' && 'liveModel' in p) { const m = modelOrEmpty(p.liveModel); if (m !== null) c.liveModel = m }
  next[id] = c

  const wasShared = before.sameAs === null && isRemote(before.runsOn)
  const shared = c.sameAs === null && isRemote(c.runsOn)
  if (wasShared && !shared) {
    for (const d of SECTION_IDS) {
      if (d === id || next[d].sameAs !== id) continue
      if (c.sameAs !== null && canShare(next, d, c.sameAs)) next[d] = { ...next[d], sameAs: c.sameAs }
      else next[d] = { ...next[d], ...connectionOf(before), sameAs: null }
    }
  }
  // the person chose where it runs, even when it is where it already ran
  return ('runsOn' in p && c.runsOn === p.runsOn) || ('sameAs' in p && c.sameAs === p.sameAs)
}

/** the sections as saved: every field, so a later release reads exactly these */
const storedSections = (x: OleSections): NonNullable<OleSettings['oleSections']> =>
  Object.fromEntries(SECTION_IDS.map(id => [id, { ...x[id] }])) as NonNullable<OleSettings['oleSections']>

export function setProviders(store: SettingsStore, patch: unknown): OleProviders {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return providersOf(store.get())

  const p = patch as ProvidersPatch & LegacyPatch
  const settingsPatch: Partial<OleProviderSettings> = {}
  const auto = new Set(autoSwitchedOf(store.get()))

  // a patch from before sections: the old fields are written as before and the sections read from them again
  if (LEGACY_KEYS.some(k => k in p)) legacyPatch(store, p, settingsPatch, auto)

  if (p.sections && typeof p.sections === 'object' && !Array.isArray(p.sections)) {
    const next = sectionsOf({ ...store.get(), ...settingsPatch } as OleSettings)
    const notice: { switched?: TranscribeModelSwitch | null } = {}
    for (const id of SECTION_IDS) {
      if (!(id in p.sections)) continue
      const moved = applySection(next, id, (p.sections as Record<string, unknown>)[id], notice)
      // a section the person moved is their choice: the OpenAI key never moves it again (#10)
      if (moved && (id === 'notes' || id === 'transcription')) { settingsPatch[chosenKey(id)] = true; auto.delete(id) }
    }
    if ('switched' in notice) settingsPatch.oleTranscribeModelSwitched = notice.switched ?? undefined
    settingsPatch.oleSections = storedSections(next)
    settingsPatch.oleAutoSwitched = auto.size ? [...auto] : undefined
  }

  // a saved retiring model is written back as its successor on any write, and the notice is kept until dismissed (#89)
  const moved = savedTranscribeSwitch(store.get())
  if (moved) {
    const writesSections = settingsPatch.oleSections !== undefined || (!('oleSections' in settingsPatch) && !!storedSectionsOf(store.get()))
    if (writesSections) {
      if (!settingsPatch.oleSections) settingsPatch.oleSections = storedSections(sectionsOf(store.get()))
      if (!('oleTranscribeModelSwitched' in settingsPatch)) settingsPatch.oleTranscribeModelSwitched = moved
    } else if (!('openaiTranscribeModel' in p)) {
      settingsPatch.oleTranscribeModel = moved.to
      settingsPatch.oleTranscribeModelSwitched = moved
    }
  }
  if ('transcribeModelSwitched' in p && p.transcribeModelSwitched === null) settingsPatch.oleTranscribeModelSwitched = undefined

  if ('openaiStreaming' in p && typeof p.openaiStreaming === 'boolean') settingsPatch.oleTranscribeStreaming = p.openaiStreaming
  if ('hideWhileSharing' in p && typeof p.hideWhileSharing === 'boolean') settingsPatch.oleHideWhileSharing = p.hideWhileSharing
  if ('autoPrepare' in p && typeof p.autoPrepare === 'boolean') settingsPatch.oleAutoPrepare = p.autoPrepare
  // on is the default, saved as no value
  if ('trayMeetingName' in p && typeof p.trayMeetingName === 'boolean') settingsPatch.oleTrayMeetingName = p.trayMeetingName ? undefined : false
  if ('autoPrepareLead' in p && (AUTO_PREPARE_LEADS as readonly unknown[]).includes(p.autoPrepareLead)) settingsPatch.oleAutoPrepareLead = p.autoPrepareLead
  // a whole number of days from 1 to 365, else not saved; the default is saved as no value
  if ('prefetchRetentionDays' in p && inRange(p.prefetchRetentionDays, RETENTION_DAYS_RANGE)) settingsPatch.olePrefetchRetentionDays = p.prefetchRetentionDays === RETENTION_DAYS ? undefined : p.prefetchRetentionDays

  // the term lists replace the saved ones whole, each term checked again here (terms.ts): an email, a domain, a URL or a
  // malformed term is left out, whatever the renderer sent. An empty list is saved as no value
  if ('productTerms' in p && Array.isArray(p.productTerms)) { const terms = cleanTerms(p.productTerms, 'product'); settingsPatch.oleProductTerms = terms.length ? terms : undefined }
  if ('competitorTerms' in p && Array.isArray(p.competitorTerms)) { const terms = cleanTerms(p.competitorTerms, 'competitor'); settingsPatch.oleCompetitorTerms = terms.length ? terms : undefined }

  if ('warmupInstructions' in p && typeof p.warmupInstructions === 'string') {
    const text = warmupOf(p.warmupInstructions)
    settingsPatch.oleWarmupInstructions = text === '' ? undefined : text
  }

  return providersOf(store.patch(settingsPatch as Partial<OleSettings>))
}

/** the old fields from a patch made before sections; the sections are then read from them again */
function legacyPatch(store: SettingsStore, p: LegacyPatch, settingsPatch: Partial<OleProviderSettings>, auto: Set<AdoptKind>) {
  if ('transcription' in p && isProviderChoice(p.transcription)) { settingsPatch.oleTranscription = p.transcription; settingsPatch.oleTranscriptionChosen = true; auto.delete('transcription') }
  if ('assistant' in p && isAssistantChoice(p.assistant)) { settingsPatch.oleAssistant = p.assistant; settingsPatch.oleAssistantChosen = true; auto.delete('notes') }
  if ('transcription' in p || 'assistant' in p) settingsPatch.oleAutoSwitched = auto.size ? [...auto] : undefined
  if ('openaiTranscribeModel' in p) {
    const model = typeof p.openaiTranscribeModel === 'string' ? p.openaiTranscribeModel.trim() : ''
    if (isValidModelName(model)) {
      const chosen = migrateTranscribeModel(model)
      settingsPatch.oleTranscribeModel = chosen.model
      settingsPatch.oleTranscribeModelSwitched = switchOf(chosen.switched) ?? undefined
    }
  }
  if ('customBaseUrl' in p && typeof p.customBaseUrl === 'string') { const url = p.customBaseUrl.trim(); if (url === '' || isValidBaseUrl(url)) settingsPatch.oleCustomBaseUrl = url }
  if ('customModel' in p && typeof p.customModel === 'string' && (p.customModel.trim() === '' || isValidModelName(p.customModel.trim()))) settingsPatch.oleCustomModel = p.customModel.trim()
  if ('customKeySource' in p && (p.customKeySource === 'key' || p.customKeySource === 'command')) settingsPatch.oleCustomKeySource = p.customKeySource === 'key' ? undefined : 'command'
  if ('customKeyCommand' in p && typeof p.customKeyCommand === 'string') {
    const cmd = p.customKeyCommand.trim()
    if (cmd === '') settingsPatch.oleCustomKeyCommand = undefined
    else { const clean = cleanCommand(cmd); if (clean) settingsPatch.oleCustomKeyCommand = clean }
  }
  if ('customKeyRefreshSec' in p && refreshSecOf(p.customKeyRefreshSec) !== null) settingsPatch.oleCustomKeyRefreshSec = p.customKeyRefreshSec === KEY_REFRESH_DEFAULT_SEC ? undefined : p.customKeyRefreshSec as number
  if ('prepareOn' in p && (p.prepareOn === 'local' || p.prepareOn === 'assistant')) settingsPatch.olePrepareOn = p.prepareOn
  if ('openaiPrepareModel' in p) { const model = typeof p.openaiPrepareModel === 'string' ? p.openaiPrepareModel.trim() : ''; if (isValidModelName(model)) settingsPatch.olePrepareModel = model }
  if ('openaiChatModel' in p) { const model = typeof p.openaiChatModel === 'string' ? p.openaiChatModel.trim() : ''; if (isValidModelName(model)) settingsPatch.oleChatModel = model }
  // read from the old fields again: whatever sections were saved give way to them
  if (store.get().oleSections) settingsPatch.oleSections = undefined
}

/** what the key moved, read from the file: 'assistant' as saved before sections is Notes */
function autoSwitchedOf(s: OleSettings): AdoptKind[] {
  return [...new Set((s.oleAutoSwitched ?? []).map(k => k === 'assistant' ? 'notes' as const : k).filter((k): k is AdoptKind => k === 'notes' || k === 'transcription'))]
}

/**
 * A working OpenAI key was saved (first run or Settings): Notes and Transcription on this computer, never chosen by the
 * person, move to "Same as Prepare" when Prepare runs on OpenAI with its own connection, else to OpenAI of their own.
 */
export function adoptOpenAI(store: SettingsStore): { switched: AdoptKind[]; providers: OleProviders } {
  const s = store.get()
  const sections = sectionsOf(s)
  const switched = ADOPT_KINDS.filter(k => sections[k].runsOn === 'local' && sections[k].sameAs === null && !s[chosenKey(k)])
  if (!switched.length) return { switched, providers: providersOf(s) }
  const prepareShares = sections.prepare.sameAs === null && sections.prepare.runsOn === 'openai'
  for (const k of switched) sections[k] = { ...sections[k], runsOn: 'openai', sameAs: prepareShares ? 'prepare' : null }
  const patch: Partial<OleSettings> = { oleAutoSwitched: [...new Set([...autoSwitchedOf(s), ...switched])], oleSections: storedSections(sections) }
  return { switched, providers: providersOf(store.patch(patch)) }
}

/** what the key moved goes back to this computer; undo also records it as the person's choice */
export function revertOpenAI(store: SettingsStore, o: { undo: boolean }): { reverted: AdoptKind[]; providers: OleProviders } {
  const s = store.get()
  const sections = sectionsOf(s)
  const reverted = autoSwitchedOf(s).filter(k => sections[k].runsOn !== 'local' || sections[k].sameAs !== null)
  const patch: Partial<OleSettings> = { oleAutoSwitched: undefined }
  for (const k of reverted) { sections[k] = { ...sections[k], runsOn: 'local', sameAs: null }; if (o.undo) patch[chosenKey(k)] = true }
  if (reverted.length) patch.oleSections = storedSections(sections)
  return { reverted, providers: providersOf(store.patch(patch)) }
}
