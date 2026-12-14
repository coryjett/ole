// Ole: anonymous usage stats, opt-in only, sent to PostHog. The events and their fields are an allowlist: each event has
// one typed builder here, and every payload is checked against USAGE_SCHEMA before it is queued, so a field nobody
// listed can never leave the computer. Numbers, enums and Ole's own settings only: never a transcript, a title, a
// name, an email, attendees, briefing or card text, an MCP server's address or name, a tool's name or arguments, a
// file path or a meeting id. The client batches, sends with a short timeout, and drops on any failure. "See what's sent"
// lists a batch only once PostHog accepted it (a 2xx); a refusal or a network error leaves one log line with the status.
import type { OleBullet, OleCallTiming, OleProviders } from './types'
import type { SettingsStore } from './host'

/** where PostHog lives unless the build says otherwise */
export const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com'

type FieldType = 'int' | 'bool' | 'text' | readonly string[]

export const DURATION_BUCKETS = ['under_5m', '5_15m', '15_30m', '30_60m', 'over_60m'] as const
export const ONBOARDING_STEPS = ['welcome', 'openai', 'servers', 'calendar', 'record', 'notifications', 'accessibility'] as const
export const ERROR_SOURCES = ['uncaught', 'rejection', 'warn'] as const

/** every event and every field it may carry; anything else fails validation and is never sent */
export const USAGE_SCHEMA = {
  app_started: { app_version: 'text', os_version: 'text', arch: 'text', preview_builds: 'bool' },
  call_ended: {
    duration_bucket: DURATION_BUCKETS, card_count: 'int', card_p50_ms: 'int', card_p95_ms: 'int', right_now_count: 'int',
    helpful_count: 'int', not_helpful_count: 'int', lookup_timeouts: 'int', mcp_servers: 'int', mcp_tools: 'int',
    assistant_mode: ['local', 'openai', 'custom'], chat_model: 'text', prepare_model: 'text', transcription_mode: ['local', 'openai'], transcribe_model: 'text',
  },
  onboarding_step: { step: ONBOARDING_STEPS, outcome: ['done', 'skipped'] },
  error: { source: ERROR_SOURCES, error_class: 'text', message: 'text' },
} as const satisfies Record<string, Record<string, FieldType>>

export type UsageEventName = keyof typeof USAGE_SCHEMA
type Value<T> = T extends 'int' ? number : T extends 'bool' ? boolean : T extends 'text' ? string : T extends readonly (infer U)[] ? U : never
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
      : type === 'bool' ? typeof v === 'boolean'
        : type === 'text' ? typeof v === 'string' && v.length <= TEXT_MAX
          : (type as readonly string[]).includes(v as string)
    if (!ok) throw new Error(`field ${k} on ${e.event} has the wrong type`)
  }
}

const count = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0
/** a version, model or architecture as a short token; anything else reads 'other' */
const token = (v: unknown, none = 'unknown') => typeof v !== 'string' || !v.trim() ? none : TOKEN.test(v.trim()) ? v.trim() : 'other'

export function appStarted(o: { appVersion: string; osVersion: string; arch: string; previewBuilds: boolean }): UsageEventOf<'app_started'> {
  return { event: 'app_started', properties: { app_version: token(o.appVersion), os_version: token(o.osVersion), arch: token(o.arch), preview_builds: !!o.previewBuilds } }
}

export function durationBucket(ms: number): (typeof DURATION_BUCKETS)[number] {
  const min = Math.max(0, ms) / 60_000
  return min < 5 ? 'under_5m' : min < 15 ? '5_15m' : min < 30 ? '15_30m' : min < 60 ? '30_60m' : 'over_60m'
}

/** the models Ole's own settings use, by mode: 'local' for this computer's models */
function models(p: OleProviders) {
  const remote = (m: string) => p.assistant === 'openai' ? token(m) : p.assistant === 'custom' ? token(p.customModel, 'default') : 'local'
  return {
    assistant_mode: p.assistant, chat_model: remote(p.openaiChatModel), prepare_model: p.prepareOn === 'local' ? 'local' : remote(p.openaiPrepareModel),
    transcription_mode: p.transcription, transcribe_model: p.transcription === 'openai' ? token(p.openaiTranscribeModel) : 'local',
  }
}

/**
 * The end of a live call, from what the end-of-call "ole timing:" line measures (latency.ts): Right now cards' p50 and
 * p95, lookups that timed out; plus counts of the call's cards, ratings and the MCP servers and tools in use
 */
export function callEnded(o: { durationMs: number; bullets: readonly OleBullet[]; timing: OleCallTiming | undefined; servers: number; tools: number; providers: OleProviders }): UsageEventOf<'call_ended'> {
  const c = o.timing?.cards
  return {
    event: 'call_ended',
    properties: {
      duration_bucket: durationBucket(o.durationMs), card_count: o.bullets.length, card_p50_ms: count(c?.p50Ms), card_p95_ms: count(c?.p95Ms), right_now_count: count(c?.count),
      helpful_count: o.bullets.filter(b => b.rating === 'up').length, not_helpful_count: o.bullets.filter(b => b.rating === 'down').length,
      lookup_timeouts: (o.timing?.mcp ?? []).reduce((n, m) => n + count(m.timeouts), 0), mcp_servers: count(o.servers), mcp_tools: count(o.tools),
      ...models(o.providers),
    },
  }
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
        // no IP, no location, no person profile: an anonymous event
        queue.push({ event: e.event, distinct_id: distinct, timestamp: new Date(d.now()).toISOString(),
          properties: { ...e.properties, $ip: null, $geoip_disable: true, $process_person_profile: false, $lib: 'ole' } })
        if (queue.length >= BATCH_MAX) void flush()
        else if (!cancel) cancel = d.after(d.batchMs ?? 30_000, () => { cancel = null; void flush() })
      } catch { /* an event that fails the schema is dropped */ }
    },
    flush,
  }
}
