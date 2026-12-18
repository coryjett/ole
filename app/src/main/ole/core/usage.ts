// Ole: anonymous usage stats, opt-in only, sent to PostHog. The events and their fields are an allowlist: each event has
// one typed builder here, and every payload is checked against USAGE_SCHEMA before it is queued, so a field nobody
// listed can never leave the computer. Numbers, enums and Ole's own settings only: never a transcript, a title, a
// name, an email, attendees, briefing or card text, an MCP server's address or name, a tool's name or arguments, a
// file path or a meeting id. The client batches, sends with a short timeout, and drops on any failure. "See what's sent"
// lists a batch only once PostHog accepted it (a 2xx); a refusal or a network error leaves one log line with the status.
import type { OleBullet, OleCallTiming, OleProviders } from './types'
import { isRemote, modelFor, resolveSection, type ResolvedSection, type SectionId } from './sections'
import type { SettingsStore } from './host'

/** where PostHog lives unless the build says otherwise */
export const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com'

/** 'int?': a count or ms that can be unmeasured, sent as null (a call with no card has no first card) */
type FieldType = 'int' | 'int?' | 'bool' | 'text' | readonly string[]

export const DURATION_BUCKETS = ['under_5m', '5_15m', '15_30m', '30_60m', 'over_60m'] as const
export const ONBOARDING_STEPS = ['welcome', 'openai', 'own_server', 'servers', 'calendar', 'record', 'notifications', 'accessibility'] as const
export const ERROR_SOURCES = ['uncaught', 'rejection', 'warn'] as const
/**
 * the call's briefing at its end: ready, a briefing matched the call; auto_picked, Ole prepared for a name heard on the
 * call; chosen, the person picked who the call is with; held_internal, an internal meeting held the title's match back;
 * none, no briefing matched
 */
export const BRIEFING_STATUSES = ['ready', 'none', 'auto_picked', 'chosen', 'held_internal'] as const
export type BriefingStatus = (typeof BRIEFING_STATUSES)[number]

/**
 * every event and every field it may carry; anything else fails validation and is never sent. Every event also carries
 * COMMON_FIELDS, which the client adds itself.
 */
export const USAGE_SCHEMA = {
  app_started: { os_version: 'text', arch: 'text', preview_builds: 'bool' },
  call_ended: {
    duration_bucket: DURATION_BUCKETS, card_count: 'int', card_p50_ms: 'int', card_p95_ms: 'int', right_now_count: 'int',
    model_p50_ms: 'int', model_p95_ms: 'int', lookup_p50_ms: 'int', lookup_p95_ms: 'int', first_card_ms: 'int?',
    helpful_count: 'int', not_helpful_count: 'int', pin_count: 'int', go_deeper_count: 'int', ask_count: 'int',
    lookup_timeouts: 'int', mcp_servers: 'int', mcp_tools: 'int', briefing_status: BRIEFING_STATUSES,
    title_cards_dropped: 'int', logistics_cards_dropped: 'int', email_cards_dropped: 'int',
    assistant_mode: ['local', 'openai', 'custom'], chat_model: 'text', prepare_model: 'text', transcription_mode: ['local', 'openai', 'custom'], transcribe_model: 'text',
    notes_mode: ['local', 'openai', 'custom'], notes_model: 'text',
    ask_followups_rewritten: 'int', ask_thread_turns: 'int', ask_reworks: 'int',
  },
  library_ask: { library_ask_server_lookups: 'int' },
  onboarding_step: { step: ONBOARDING_STEPS, outcome: ['done', 'skipped'] },
  error: { source: ERROR_SOURCES, error_class: 'text', message: 'text' },
} as const satisfies Record<string, Record<string, FieldType>>

/** on every event, added by the client: Ole's version, PostHog's library field, and no geoip lookup */
export const COMMON_FIELDS = ['app_version', '$lib', '$geoip_disable', '$process_person_profile'] as const

export type UsageEventName = keyof typeof USAGE_SCHEMA
type Value<T> = T extends 'int' ? number : T extends 'int?' ? number | null : T extends 'bool' ? boolean : T extends 'text' ? string : T extends readonly (infer U)[] ? U : never
export type UsageProps<E extends UsageEventName> = { [K in keyof (typeof USAGE_SCHEMA)[E]]: Value<(typeof USAGE_SCHEMA)[E][K]> }
export type UsageEventOf<E extends UsageEventName> = { event: E; properties: UsageProps<E> }
export type UsageEvent = { [E in UsageEventName]: UsageEventOf<E> }[UsageEventName]

/** text fields are short and plain: no spaces, slashes only inside a version or model name */
const TEXT_MAX = 200
const TOKEN = /^[A-Za-z0-9._:+-]{1,64}$/

/** throws unless the event is in the schema with exactly its fields, each of the right type */
export function validateUsage(e: { event: string; properties: Record<string, unknown> }): void {
  const schema = (USAGE_SCHEMA as Record<string, Record<string, FieldType>>)[e.event]
  if (!schema) throw new Error(`unknown usage event ${e.event}`)
  const props = e.properties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('usage properties must be an object')
  for (const k of Object.keys(props)) if (!(k in schema)) throw new Error(`field ${k} is not allowed on ${e.event}`)
  for (const [k, type] of Object.entries(schema)) {
    const v = props[k]
    const ok = type === 'int' ? Number.isInteger(v) && (v as number) >= 0
      : type === 'int?' ? v === null || (Number.isInteger(v) && (v as number) >= 0)
      : type === 'bool' ? typeof v === 'boolean'
        : type === 'text' ? typeof v === 'string' && v.length <= TEXT_MAX
          : (type as readonly string[]).includes(v as string)
    if (!ok) throw new Error(`field ${k} on ${e.event} has the wrong type`)
  }
}

const count = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0
/** a version, model or architecture as a short token; anything else reads 'other' */
const token = (v: unknown, none = 'unknown') => typeof v !== 'string' || !v.trim() ? none : TOKEN.test(v.trim()) ? v.trim() : 'other'

/** Ole's version as every event carries it (app_version, a common field) */
export const appVersionOf = (v: unknown): string => token(v)

export function appStarted(o: { osVersion: string; arch: string; previewBuilds: boolean }): UsageEventOf<'app_started'> {
  return { event: 'app_started', properties: { os_version: token(o.osVersion), arch: token(o.arch), preview_builds: !!o.previewBuilds } }
}

export function durationBucket(ms: number): (typeof DURATION_BUCKETS)[number] {
  const min = Math.max(0, ms) / 60_000
  return min < 5 ? 'under_5m' : min < 15 ? '5_15m' : min < 30 ? '15_30m' : min < 60 ? '30_60m' : 'over_60m'
}

/**
 * the modes and models of Ole's sections (sections.ts): assistant_mode and chat_model are Live's, prepare_model
 * Prepare's, notes_mode and notes_model Notes', transcription_mode and transcribe_model Transcription's (the saved
 * model). 'local' for this computer's models, and for Live off as Local was before sections; 'off' for Prepare off.
 * Only a model name's short token, never an address or a command
 */
function models(p: OleProviders) {
  const r = (id: SectionId) => resolveSection(p.sections, id)
  const mode = (x: ResolvedSection): 'local' | 'openai' | 'custom' => isRemote(x.runsOn) ? x.runsOn : 'local'
  const model = (x: ResolvedSection) => x.runsOn === 'openai' ? token(modelFor(x)) : x.runsOn === 'custom' ? token(x.model, 'default') : x.runsOn === 'off' ? 'off' : 'local'
  const live = r('live'), prepare = r('prepare'), notes = r('notes'), transcription = r('transcription')
  return {
    assistant_mode: mode(live), chat_model: live.runsOn === 'off' ? 'local' : model(live), prepare_model: model(prepare),
    transcription_mode: mode(transcription), transcribe_model: model(transcription),
    notes_mode: mode(notes), notes_model: model(notes),
  }
}

/**
 * The end of a live call, from what the end-of-call "ole timing:" line measures (latency.ts): Right now cards' p50 and
 * p95 (from the line being said to the card on screen), lookups that timed out, and the bullets turns that make the
 * cards split in two: model, a turn's time less its lookups, and lookup, the time a turn spent on lookups (turns that
 * made any). Plus counts of the call's cards, ratings, pins, Go deeper and chat questions, the MCP servers and tools in
 * use, the call time to the first Right now card (null with none), how the briefing stood at the end, and the cards
 * dropped before they showed for stating no fact (a record's title alone, scheduling from another call; 0.1.6; an
 * email's reply header, quoted line or address, rc.8). And the call's chat (0.1.8): how many follow-ups were rewritten
 * from it before their lookups, how many questions it held with an answer at the end, and how many answers were
 * reworked from it ("shorten this").
 */
export function callEnded(o: {
  durationMs: number; bullets: readonly OleBullet[]; timing: OleCallTiming | undefined; servers: number; tools: number; providers: OleProviders
  firstCardMs: number | null; goDeeper: number; asks: number; briefing: BriefingStatus
  followupsRewritten?: number; threadTurns?: number; reworks?: number
}): UsageEventOf<'call_ended'> {
  const c = o.timing?.cards, t = o.timing?.turns
  return {
    event: 'call_ended',
    properties: {
      duration_bucket: durationBucket(o.durationMs), card_count: o.bullets.length, card_p50_ms: count(c?.p50Ms), card_p95_ms: count(c?.p95Ms), right_now_count: count(c?.count),
      model_p50_ms: count(t?.model?.p50Ms), model_p95_ms: count(t?.model?.p95Ms), lookup_p50_ms: count(t?.lookups?.p50Ms), lookup_p95_ms: count(t?.lookups?.p95Ms),
      first_card_ms: typeof o.firstCardMs === 'number' && Number.isFinite(o.firstCardMs) && o.firstCardMs >= 0 ? Math.round(o.firstCardMs) : null,
      helpful_count: o.bullets.filter(b => b.rating === 'up').length, not_helpful_count: o.bullets.filter(b => b.rating === 'down').length,
      pin_count: o.bullets.filter(b => b.pinned).length, go_deeper_count: count(o.goDeeper), ask_count: count(o.asks),
      lookup_timeouts: (o.timing?.mcp ?? []).reduce((n, m) => n + count(m.timeouts), 0), mcp_servers: count(o.servers), mcp_tools: count(o.tools),
      briefing_status: (BRIEFING_STATUSES as readonly string[]).includes(o.briefing) ? o.briefing : 'none',
      title_cards_dropped: count(o.timing?.dropped?.titles), logistics_cards_dropped: count(o.timing?.dropped?.logistics), email_cards_dropped: count(o.timing?.dropped?.emails),
      ...models(o.providers),
      ask_followups_rewritten: count(o.followupsRewritten), ask_thread_turns: count(o.threadTurns), ask_reworks: count(o.reworks),
    },
  }
}

/**
 * One question to Ask outside calls on OpenAI or a Custom server (0.1.8, libraryAsk.ts): how many lookups it made in the
 * person's own sources (MCP servers). A count only: never the question, a server, a tool or what it returned.
 */
export function libraryAsked(o: { serverLookups: number }): UsageEventOf<'library_ask'> {
  return { event: 'library_ask', properties: { library_ask_server_lookups: count(o.serverLookups) } }
}

export function onboardingStep(step: unknown, outcome: unknown): UsageEventOf<'onboarding_step'> | null {
  if (!(ONBOARDING_STEPS as readonly unknown[]).includes(step) || (outcome !== 'done' && outcome !== 'skipped')) return null
  return { event: 'onboarding_step', properties: { step: step as (typeof ONBOARDING_STEPS)[number], outcome } }
}

/** an error's class: its name when it is a plain identifier, else 'Error' */
export function errorClass(error: unknown): string {
  const name = error instanceof Error ? error.name || error.constructor?.name : typeof error
  return typeof name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(name) ? name : 'Error'
}

export const MESSAGE_MAX = 200

/**
 * An error message with nothing personal left: no quoted text, URLs, emails, file paths, ids or keys; one line, at most
 * 200 characters. What remains is the code's own wording around them.
 */
export function scrubMessage(text: unknown): string {
  if (typeof text !== 'string') return ''
  return text
    // quoted text, in any quote marks (an apostrophe inside a word is not a quote)
    .replace(/"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|`[^`\n]*`|«[^»\n]*»/g, '<q>')
    .replace(/(^|[\s(=:,[{])'[^'\n]*'(?=$|[\s).,:;\]}])/g, '$1<q>')
    .replace(/[^\s<>()"'@]+@[^\s<>()"'@]+/g, '<email>')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']*/gi, '<url>')
    // Windows and network paths, then Unix ones (a slash at the start of a word: "and/or" is left alone)
    .replace(/\b[A-Za-z]:[\\/][^\s<>"']*/g, '<path>')
    .replace(/\\\\[^\s<>"']+/g, '<path>')
    .replace(/(^|[\s(=:,[{])(?:~|\.{1,2})?\/[^\s<>"',)]*/g, '$1<path>')
    // a bare domain (example.com, api.example.co.uk)
    .replace(/\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|ai|dev|app|co|us|uk|de|fr|cloud|local|internal)\b/gi, '<host>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    // long tokens with a digit in them: ids, keys, hashes
    .replace(/\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{16,}\b/g, '<id>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MESSAGE_MAX)
}

export function errorEvent(source: (typeof ERROR_SOURCES)[number], error: unknown, message?: string): UsageEventOf<'error'> {
  const text = message ?? (error instanceof Error ? error.message : typeof error === 'string' ? error : '')
  return { event: 'error', properties: { source, error_class: errorClass(error), message: scrubMessage(text) } }
}

/** one event as it goes over the wire, and as "See what's sent" shows it */
export type SentEvent = { event: UsageEventName; distinct_id: string; timestamp: string; properties: Record<string, unknown> }

/** Ole's fields for the stats in the host's settings */
export type UsageSettings = { oleUsageStats?: boolean; oleUsageId?: string; oleUsageAsked?: boolean }

export type UsageClientDeps = {
  /** the PostHog project key the build carries; empty or null: stats are off and never offered */
  key: string | null
  /** Ole's version, sent on every event as app_version */
  appVersion: string
  host: string
  settings: SettingsStore
  fetch: typeof globalThis.fetch
  now: () => number
  uuid: () => string
  /** a timer that never keeps the process alive; returns a cancel */
  after: (ms: number, fn: () => void) => () => void
  /** the last payloads PostHog accepted, kept on this computer for "See what's sent" */
  recent: { read(): SentEvent[]; write(list: SentEvent[]): void; clear(): void }
  /** how long a batch waits for more events; default 30 s */
  batchMs?: number
  /** a send's timeout; default 5 s */
  timeoutMs?: number
  /** one line when a send fails: the status code or the error's class, never the key or the payload */
  log?: (line: string) => void
}

export const RECENT_MAX = 5
const BATCH_MAX = 20
const ERRORS_MAX = 10

/** asked: the person has answered the opt-in once (the welcome box, the prompt on Home, or Settings) */
export type UsageStatus = { available: boolean; on: boolean; asked: boolean; recent: SentEvent[] }

export type UsageClient = {
  /** the build carries a key: the opt-in is offered */
  available: boolean
  on(): boolean
  /** turning on makes an install id; turning off deletes it, the queue and the kept payloads at once; either marks asked */
  set(on: boolean): UsageStatus
  /** the person was offered the stats and left them as they are: never offered again */
  markAsked(): UsageStatus
  status(): UsageStatus
  /** queues an event when on; never throws */
  capture(e: UsageEvent): void
  /** sends what is queued; resolves within the timeout either way */
  flush(timeoutMs?: number): Promise<void>
}

/** a host the build may name: https, or plain http on this computer for testing */
export function usageHost(v: string | null | undefined): string | null {
  const s = (v ?? '').trim().replace(/\/+$/, '') || DEFAULT_POSTHOG_HOST
  try {
    const u = new URL(s)
    if (u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))) return s
  } catch { /* not a URL */ }
  return null
}

export function createUsageClient(d: UsageClientDeps): UsageClient {
  const key = (d.key ?? '').trim()
  const host = usageHost(d.host)
  const available = !!key && !!host
  const settings = () => d.settings.get() as UsageSettings
  const id = () => { const s = settings(); return available && s.oleUsageStats === true && typeof s.oleUsageId === 'string' && s.oleUsageId ? s.oleUsageId : null }
  let queue: SentEvent[] = []
  let cancel: (() => void) | null = null
  let errors = 0
  const seenErrors = new Set<string>()
  const recent = () => { try { return d.recent.read().slice(-RECENT_MAX) } catch { return [] } }
  const asked = () => settings().oleUsageAsked === true
  const status = (): UsageStatus => ({ available, on: !!id(), asked: asked(), recent: id() ? recent() : [] })
  const log = (line: string) => { try { (d.log ?? ((l: string) => console.warn(l)))(line) } catch { /* logging is best effort */ } }

  const send = async (batch: SentEvent[], timeoutMs: number) => {
    if (!batch.length) return
    let res: Response
    try {
      res = await d.fetch(`${host}/batch/`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: key, batch }), signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (e) {
      // offline or slow: dropped, with the error's class only
      log(`usage stats: not sent (${errorClass(e)})`)
      return
    }
    if (res.status < 200 || res.status >= 300) { log(`usage stats: not sent (status ${res.status})`); return }
    // accepted: now it shows in "See what's sent", unless the person opted out while it was on its way
    if (!id()) return
    try { d.recent.write([...recent(), ...batch].slice(-RECENT_MAX)) } catch { /* the list is a convenience */ }
  }
  const flush = async (timeoutMs = d.timeoutMs ?? 5_000) => {
    cancel?.(); cancel = null
    const batch = queue
    queue = []
    // opted out since these were queued: nothing goes
    if (!id()) return
    await send(batch, timeoutMs)
  }

  return {
    available,
    on: () => !!id(),
    status,
    set(on) {
      if (!available) return status()
      if (on) {
        if (!id()) d.settings.patch({ oleUsageStats: true, oleUsageId: d.uuid(), oleUsageAsked: true })
        else if (!asked()) d.settings.patch({ oleUsageAsked: true })
      } else {
        cancel?.(); cancel = null
        queue = []
        d.settings.patch({ oleUsageStats: undefined, oleUsageId: undefined, oleUsageAsked: true })
        try { d.recent.clear() } catch { /* gone already */ }
      }
      return status()
    },
    markAsked() {
      if (available && !asked()) d.settings.patch({ oleUsageAsked: true })
      return status()
    },
    capture(e) {
      try {
        const distinct = id()
        if (!distinct) return
        validateUsage(e as { event: string; properties: Record<string, unknown> })
        if (e.event === 'error') {
          const k = `${e.properties.error_class}\0${e.properties.message}`
          if (errors >= ERRORS_MAX || seenErrors.has(k)) return
          errors++; seenErrors.add(k)
        }
        // no location lookup and no person profile: an anonymous event. The IP the request comes from is PostHog's to
        // discard ("Discard client IP data" in the project's settings); the event itself carries none. The time is the
        // top-level timestamp only, never a property.
        queue.push({ event: e.event, distinct_id: distinct, timestamp: new Date(d.now()).toISOString(),
          properties: { ...e.properties, app_version: appVersionOf(d.appVersion), $lib: 'ole', $geoip_disable: true, $process_person_profile: false } })
        if (queue.length >= BATCH_MAX) void flush()
        else if (!cancel) cancel = d.after(d.batchMs ?? 30_000, () => { cancel = null; void flush() })
      } catch { /* an event that fails the schema is dropped */ }
    },
    flush,
  }
}
