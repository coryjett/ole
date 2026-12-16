// Ole: where each part of Ole runs (0.1.6). Settings › Ole has four sections, each with its own place to run, its own
// connection (or "Same as" another section's) and its own model:
//   Prepare        the briefing before a call
//   Live           Right now cards, live context, chat and Ask during a call; Ask outside calls follows it
//   Notes          the summary and notes after the call, the running summary and the topics
//   Transcription  live streaming and the saved (chunked) transcription
// Pure, no imports with side effects: the renderer reads the same rules to show Settings. Reading and saving the
// settings is providers.ts; the keys are providerKeys.ts.

export type SectionId = 'prepare' | 'live' | 'notes' | 'transcription'
export const SECTION_IDS: readonly SectionId[] = ['prepare', 'live', 'notes', 'transcription']
export const isSectionId = (v: unknown): v is SectionId => typeof v === 'string' && (SECTION_IDS as readonly string[]).includes(v)

/** where a section runs: OpenAI, an OpenAI-compatible server, this computer's own model, or not at all */
export type RunsOn = 'openai' | 'custom' | 'local' | 'off'
export type KeySource = 'key' | 'command'

/** the places each section can run: live cards never run locally, and only Prepare and Live can be off */
export const RUNS_ON: Readonly<Record<SectionId, readonly RunsOn[]>> = {
  prepare: ['openai', 'custom', 'local', 'off'],
  live: ['openai', 'custom', 'off'],
  notes: ['openai', 'custom', 'local'],
  transcription: ['openai', 'custom', 'local'],
}

export const SECTION_TITLES: Readonly<Record<SectionId, string>> = { prepare: 'Prepare', live: 'Live', notes: 'Notes', transcription: 'Transcription' }

/**
 * One section's settings. The connection fields (runsOn, baseUrl, keySource, keyCommand, keyRefreshSec) are its own
 * and are kept while it is "Same as" another, so switching back finds them as they were. model is the chat model
 * (Prepare, Live, Notes) or the saved transcription model; liveModel is Transcription's streaming model ('' elsewhere).
 */
export type SectionConfig = {
  /** share another section's connection (where it runs, the address, the key or command); null: its own */
  sameAs: SectionId | null
  runsOn: RunsOn
  /** the Custom server's OpenAI-compatible base URL (https, ends at /v1); '' until set */
  baseUrl: string
  keySource: KeySource
  /** a program and its arguments that print the key (keyCommand.ts); '' until set */
  keyCommand: string
  /** seconds between runs for a key that is not a JWT */
  keyRefreshSec: number
  model: string
  liveModel: string
}
export type OleSections = Record<SectionId, SectionConfig>

export const OPENAI_BASE = 'https://api.openai.com/v1'
export const KEY_REFRESH_DEFAULT = 60
export const LIVE_TRANSCRIBE_MODEL = 'gpt-live-transcribe'
export const SAVED_TRANSCRIBE_MODEL = 'gpt-transcribe'

/** the model each section asks of OpenAI unless the person picks another */
export const DEFAULT_MODELS: Readonly<Record<SectionId, string>> = {
  prepare: 'gpt-5.6-terra', live: 'gpt-5.6-luna', notes: 'gpt-5.6-luna', transcription: SAVED_TRANSCRIBE_MODEL,
}

const own = (runsOn: RunsOn, model: string, liveModel = ''): SectionConfig =>
  ({ sameAs: null, runsOn, baseUrl: '', keySource: 'key', keyCommand: '', keyRefreshSec: KEY_REFRESH_DEFAULT, model, liveModel })

/**
 * A new install: Prepare on OpenAI with its own key, and Live "Same as Prepare", so one key is all it takes. Notes and
 * Transcription stay on this computer until a working OpenAI key is saved (adoptOpenAI, providers.ts), which moves them
 * to "Same as Prepare" unless the person chose otherwise.
 */
export const NEW_SECTIONS: OleSections = {
  prepare: own('openai', DEFAULT_MODELS.prepare),
  live: { ...own('openai', DEFAULT_MODELS.live), sameAs: 'prepare' },
  notes: own('local', DEFAULT_MODELS.notes),
  transcription: own('local', DEFAULT_MODELS.transcription, LIVE_TRANSCRIBE_MODEL),
}

export const isRemote = (r: RunsOn): r is 'openai' | 'custom' => r === 'openai' || r === 'custom'

/**
 * whether a section uses its own connection: it shares none, or the one it names can't be shared (on this computer or
 * off), so it falls back to its own. A section that shares a working connection is never shared in turn: no chains
 */
const usesOwn = (sections: OleSections, id: SectionId): boolean => {
  const to = sections[id].sameAs
  return to === null || to === id || !isRemote(sections[to].runsOn)
}

/** whether `target` can be shared: a different section with a connection of its own that runs on OpenAI or a server */
export function canShare(sections: OleSections, section: SectionId, target: SectionId): boolean {
  if (target === section) return false
  return usesOwn(sections, target) && isRemote(sections[target].runsOn)
}

/** the sections `section` may be "Same as", in Settings' order */
export const shareTargets = (sections: OleSections, section: SectionId): SectionId[] => SECTION_IDS.filter(t => canShare(sections, section, t))

/** a section's connection as it applies: its own, or one level to the section it is "Same as" (never a chain) */
export type ResolvedSection = {
  section: SectionId
  /** the section whose connection is used: itself, or the one it shares */
  from: SectionId
  runsOn: RunsOn
  /** the base URL requests go to: OpenAI's for OpenAI, the server's for a Custom server, '' otherwise */
  baseUrl: string
  keySource: KeySource
  keyCommand: string
  keyRefreshSec: number
  model: string
  liveModel: string
}

/**
 * The connection a section uses. "Same as" resolves one level only, and only to a section that has its own connection
 * on OpenAI or a Custom server: a chain, a cycle, or a target on this computer or off falls back to the section's own
 * connection. A section can't run where its section doesn't allow (Live on this computer is off).
 */
export function resolveSection(sections: OleSections, section: SectionId): ResolvedSection {
  const s = sections[section]
  const from = s.sameAs !== null && canShare(sections, section, s.sameAs) ? s.sameAs : section
  const c = sections[from]
  const runsOn = RUNS_ON[section].includes(c.runsOn) ? c.runsOn : 'off'
  const baseUrl = runsOn === 'openai' ? OPENAI_BASE : runsOn === 'custom' ? c.baseUrl : ''
  return { section, from, runsOn, baseUrl, keySource: c.keySource, keyCommand: c.keyCommand, keyRefreshSec: c.keyRefreshSec, model: s.model, liveModel: s.liveModel }
}

/** the model sent: a section's own, the default on OpenAI when none, and 'default' for a server that picks its own */
export function modelFor(r: ResolvedSection, which: 'model' | 'liveModel' = 'model'): string {
  const m = r[which].trim()
  if (m) return m
  if (r.runsOn === 'custom') return 'default'
  return which === 'liveModel' ? LIVE_TRANSCRIBE_MODEL : DEFAULT_MODELS[r.section]
}

/** the same address, ignoring a trailing slash and the case of the host */
export function sameUrl(a: string, b: string): boolean {
  const norm = (u: string) => { try { const x = new URL(u.trim()); return `${x.protocol}//${x.host.toLowerCase()}${x.pathname.replace(/\/+$/, '')}` } catch { return u.trim().replace(/\/+$/, '') } }
  return !!a.trim() && !!b.trim() && norm(a) === norm(b)
}

/** the keychain name a section's own key is saved under: Prepare keeps the names from before sections */
export function ownSecretName(section: SectionId, runsOn: 'openai' | 'custom'): `openai` | `custom` | `openai:${SectionId}` | `custom:${SectionId}` {
  return section === 'prepare' ? runsOn : `${runsOn}:${section}`
}

/**
 * The saved keys a connection may use, first set wins. OpenAI: the section's own, then the one saved for Prepare (an
 * OpenAI key only ever goes to OpenAI). A Custom server: the section's own, then any other section's key saved for the
 * same address (and the key from before sections, for the address it was saved with), so a key never goes to a server
 * it wasn't saved for.
 */
export function secretCandidates(sections: OleSections, r: ResolvedSection, legacyCustomUrl = ''): string[] {
  if (r.runsOn === 'openai') return [...new Set([ownSecretName(r.from, 'openai'), 'openai'])]
  if (r.runsOn !== 'custom') return []
  const out: string[] = [ownSecretName(r.from, 'custom')]
  for (const id of SECTION_IDS) if (id !== r.from && sections[id].baseUrl && sameUrl(sections[id].baseUrl, r.baseUrl)) out.push(ownSecretName(id, 'custom'))
  if (legacyCustomUrl && sameUrl(legacyCustomUrl, r.baseUrl)) out.push('custom')
  return [...new Set(out)]
}

/** what a "Same as" section shows of the connection it shares, read-only: "Custom server · agw…/v1 · command" */
export function connectionSummary(r: ResolvedSection, thisComputer = 'This Mac'): string {
  if (r.runsOn === 'off') return 'Off'
  if (r.runsOn === 'local') return thisComputer
  const key = r.keySource === 'command' ? 'command' : 'key'
  if (r.runsOn === 'openai') return `OpenAI · ${key}`
  return `Custom server · ${shortUrl(r.baseUrl) || 'no address yet'} · ${key}`
}

/** an address short enough for a summary line: the host's first label and the path, "agw…/v1" */
export function shortUrl(url: string): string {
  try {
    const u = new URL(url)
    const host = u.host.split('.')
    const path = u.pathname.replace(/\/+$/, '')
    return `${host.length > 2 ? `${host[0]}…` : u.host}${path}`
  } catch { return '' }
}

/** the Realtime WebSocket for a transcription base URL: the same host and path, wss, /realtime?intent=transcription */
export function realtimeUrlOf(baseUrl: string): string {
  const u = new URL(baseUrl.trim())
  u.protocol = u.protocol === 'http:' ? 'ws:' : 'wss:'
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/realtime`
  u.search = '?intent=transcription'
  u.hash = ''
  return u.toString()
}

/** the chunked transcription endpoint for a base URL */
export const transcriptionsUrlOf = (baseUrl: string): string => `${baseUrl.trim().replace(/\/+$/, '')}/audio/transcriptions`
