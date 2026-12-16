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

/** the section the others share by default; it never shares one itself */
export const BASE_SECTION: SectionId = 'prepare'

/**
 * whether `section` resolves to `target`'s connection: Prepare is the base and never shares, and `target` is a different
 * section with a connection of its own that runs on OpenAI or a server
 */
export function canShare(sections: OleSections, section: SectionId, target: SectionId): boolean {
  if (target === section || section === BASE_SECTION) return false
  return usesOwn(sections, target) && isRemote(sections[target].runsOn)
}

/** the sections that use `id`'s connection ("Same as" it), in Settings' order */
export const dependentsOf = (sections: OleSections, id: SectionId): SectionId[] =>
  SECTION_IDS.filter(d => d !== id && sections[d].sameAs === id && canShare(sections, d, id))

/**
 * the sections `section` may be "Same as", in Settings' order: none for Prepare (the base) or for a section others
 * share (it would leave them pointing at a section that shares in turn), and only sections with a connection of their
 * own on OpenAI or a server, so never one that points back at it
 */
export function shareTargets(sections: OleSections, section: SectionId): SectionId[] {
  if (section === BASE_SECTION || dependentsOf(sections, section).length) return []
  return SECTION_IDS.filter(t => sections[t].sameAs === null && canShare(sections, section, t))
}

/** "Live", "Live and Notes", "Live, Notes and Transcription" */
export function sectionList(ids: readonly SectionId[]): string {
  const names = ids.map(id => SECTION_TITLES[id])
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/**
 * who shares a section's connection, said under its Runs on menu ("Live and Notes share this connection."), or '' when
 * none do. A section others share offers no "Same as" (0.1.6-rc.7: Prepare, the base, never does, and says nothing more)
 */
export function noShareReason(sections: OleSections, section: SectionId): string {
  const d = dependentsOf(sections, section)
  return d.length ? `${sectionList(d)} ${d.length === 1 ? 'shares' : 'share'} this connection.` : ''
}

/** what a section others share says while its connection is being changed, or '' when none share it */
export function dependentsNote(sections: OleSections, section: SectionId): string {
  const d = dependentsOf(sections, section)
  return d.length ? `${sectionList(d)} ${d.length === 1 ? 'uses' : 'use'} this connection too.` : ''
}

const connectionFields = (c: SectionConfig) => ({ runsOn: c.runsOn, baseUrl: c.baseUrl, keySource: c.keySource, keyCommand: c.keyCommand, keyRefreshSec: c.keyRefreshSec })

/**
 * Sharing as saved, made one level (0.1.6-rc.6): settings from rc.5 or edited by hand may have Prepare "Same as" another
 * section, a chain (a section "Same as" one that shares in turn) or a cycle. In Settings' order, Prepare first: a
 * section whose target shares in turn, or Prepare sharing at all, takes the connection its target resolves to as its
 * own, so it keeps running where it ran and those that shared it share a section with its own connection again. A
 * section "Same as" itself, or Prepare "Same as" one on this computer or off, keeps its own. Returns the sections
 * changed, [] when there was nothing to repair.
 */
export function repairSharing(sections: OleSections): { sections: OleSections; repaired: SectionId[] } {
  const out = { ...sections }
  const repaired: SectionId[] = []
  for (const id of SECTION_IDS) {
    const to = out[id].sameAs
    if (to === null) continue
    if (to === id) { out[id] = { ...out[id], sameAs: null }; repaired.push(id); continue }
    if (id !== BASE_SECTION && out[to].sameAs === null) continue
    // the connection the target resolves to: its own, or (one level) the one it shares
    const from = out[to].sameAs !== null && canShare(out, to, out[to].sameAs!) ? out[to].sameAs! : to
    const c = out[from]
    out[id] = isRemote(c.runsOn) && RUNS_ON[id].includes(c.runsOn) ? { ...out[id], ...connectionFields(c), sameAs: null } : { ...out[id], sameAs: null }
    repaired.push(id)
  }
  return { sections: out, repaired }
}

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
 * The saved keys a connection may use, first set wins. OpenAI: the section's own, then the one saved for Prepare, then
 * any other section's (an OpenAI key only ever goes to OpenAI; a section that took over another's connection when its
 * "Same as" was repaired keeps working with that section's key). A Custom server: the section's own, then any other section's key saved for the
 * same address (and the key from before sections, for the address it was saved with), so a key never goes to a server
 * it wasn't saved for.
 */
export function secretCandidates(sections: OleSections, r: ResolvedSection, legacyCustomUrl = ''): string[] {
  if (r.runsOn === 'openai') return [...new Set([ownSecretName(r.from, 'openai'), 'openai', ...SECTION_IDS.filter(id => id !== r.from).map(id => ownSecretName(id, 'openai'))])]
  if (r.runsOn !== 'custom') return []
  const out: string[] = [ownSecretName(r.from, 'custom')]
  for (const id of SECTION_IDS) if (id !== r.from && sections[id].baseUrl && sameUrl(sections[id].baseUrl, r.baseUrl)) out.push(ownSecretName(id, 'custom'))
  if (legacyCustomUrl && sameUrl(legacyCustomUrl, r.baseUrl)) out.push('custom')
  return [...new Set(out)]
}

/** a place to run in Settings' words: this computer as the platform calls it (#183) */
export const runsOnLabel = (r: RunsOn, thisComputer = 'This Mac'): string =>
  r === 'openai' ? 'OpenAI' : r === 'custom' ? 'Custom server' : r === 'local' ? thisComputer : 'Off'

/** a shared connection as a "Same as" choice names it: "OpenAI", "Custom server (agw…/v1)" */
export function connectionLabel(r: ResolvedSection, thisComputer = 'This Mac'): string {
  if (r.runsOn === 'custom') return `Custom server (${shortUrl(r.baseUrl) || 'no address yet'})`
  return runsOnLabel(r.runsOn, thisComputer)
}

/** one choice of a section's Runs on menu (0.1.6-rc.7): "Same as" a section, or a place to run with its own connection */
export type RunsOnChoice = { value: string; label: string; sameAs: SectionId | null; runsOn: RunsOn | null }

const SAME_AS = 'same:'

/**
 * A section's one Runs on menu (0.1.6-rc.7), in order: "Same as <X> · <X's connection>" for each section it may share
 * (shareTargets, so Prepare first, and none for Prepare or a section others share), then its own places to run
 * (RUNS_ON: This Mac and Off only where the section allows them). A section that shares one no longer offered (a
 * hand-edited file) still shows it, so the menu always holds what applies.
 */
export function runsOnChoices(sections: OleSections, section: SectionId, thisComputer = 'This Mac'): RunsOnChoice[] {
  const targets = shareTargets(sections, section)
  const r = resolveSection(sections, section)
  const from = r.from !== section && !targets.includes(r.from) ? [r.from] : []
  const same = [...from, ...targets].map((t): RunsOnChoice => ({
    value: `${SAME_AS}${t}`, label: `Same connection as ${SECTION_TITLES[t]} · ${connectionLabel(resolveSection(sections, t), thisComputer)}`, sameAs: t, runsOn: null,
  }))
  const own = RUNS_ON[section].map((o): RunsOnChoice => ({ value: o, label: runsOnLabel(o, thisComputer), sameAs: null, runsOn: o }))
  return [...same, ...own]
}

/** the menu's value now: "Same as" the section it resolves to, or where it runs on its own */
export function runsOnValue(sections: OleSections, section: SectionId): string {
  const r = resolveSection(sections, section)
  return r.from !== section ? `${SAME_AS}${r.from}` : r.runsOn
}

/**
 * The patch a menu choice saves: "Same as X" is sameAs X (Settings' save still takes it only from shareTargets); a place
 * to run is that place with a connection of its own (sameAs null), its own fields as they were. null for anything else
 */
export function runsOnPatch(value: string): { sameAs: SectionId } | { sameAs: null; runsOn: RunsOn } | null {
  if (value.startsWith(SAME_AS)) { const t = value.slice(SAME_AS.length); return isSectionId(t) ? { sameAs: t } : null }
  return (['openai', 'custom', 'local', 'off'] as const).includes(value as RunsOn) ? { sameAs: null, runsOn: value as RunsOn } : null
}

/** what a "Same as" section shows of the connection it shares, read-only: "Custom server · agw…/v1 · command" */
export function connectionSummary(r: ResolvedSection, thisComputer = 'This Mac'): string {
  if (r.runsOn === 'off') return 'Off'
  if (r.runsOn === 'local') return thisComputer
  const key = r.keySource === 'command' ? 'command' : 'key'
  if (r.runsOn === 'openai') return `OpenAI · ${key}`
  return `Custom server · ${shortUrl(r.baseUrl) || 'no address yet'} · ${key}`
}

/** an address short enough for a summary line: the host's first label and the path, "agw…/v1"; an IP address whole */
export function shortUrl(url: string): string {
  try {
    const u = new URL(url)
    if (/^[\d.]+$/.test(u.hostname) || u.hostname.startsWith('[')) return `${u.host}${u.pathname.replace(/\/+$/, '')}`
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
