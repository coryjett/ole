// Ole on Yogurt (#200): Google Calendar as a direct calendar source. Events for the asked range come from the Google
// Calendar API (read-only scope) for the primary calendar and any others named in Settings, mapped to Yogurt's
// CalEvent so the tray, the Agenda and attendee matching don't change. The order of sources: Google first, then the Mac
// calendar and calendar links (a meeting both have becomes one entry, merged by iCalUID). No MCP server is ever a
// calendar source. The refresh token is sealed by the host (googleCalendarIpc.ts);
// this module never logs it, never puts it in a status, and keeps the access token in memory only.
import { createHash } from 'node:crypto'
import type { CalEvent, CalendarSource } from '../../calendar'
import { eventIds, inviteOf, meetingLink } from '../../calendar'
import type { Settings } from '../../settings'
import type { GoogleCalendarStatus } from '../core/types'
import { authUrl, chooseClient, exchangeCode, GoogleAuthError, listenLoopback, pkcePair, randomState, refreshAccess, revokeToken, type Client, type ClientSource, type Fetch } from '../core/googleOAuth'
import { errorForLog } from '../core/logSafe'

export const GOOGLE_API = 'https://www.googleapis.com/calendar/v3'
export const GOOGLE_EVENT_PREFIX = 'google:'
export const GOOGLE_CALENDAR_PREFIX = 'google:'
/** the calendar cadence: the tray and call detection read about once a minute, so Google is asked at most that often per range */
export const GOOGLE_CACHE_MS = 60_000
const MAX_CALENDARS = 10
const MAX_PAGES = 4

type Keep = 'link-event' | ((event: CalEvent) => boolean)
type GoogleSettings = Pick<Settings, 'oleGoogleClientId' | 'oleGoogleClientSecret' | 'oleGoogleCalendarIds' | 'oleGoogleReconnect' | 'oleGoogleAccount' | 'oleGoogleTokenClient' | 'hiddenCalendarIds' | 'hideEventsWithoutCallLink'>

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)
/** an id Google gives (base32hex, at most 1024 characters) as-is when it is plain, else a fixed-length hash of it */
const safeId = (id: string) => /^[a-z0-9_-]{1,200}$/i.test(id) ? id : createHash('sha256').update(id).digest('hex').slice(0, 32)
const safeText = (t: string, max: number) => t.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, '').replace(/\s+/g, ' ').trim().slice(0, max)
/** a call link only when it is https and one Yogurt knows starts a call */
const callLink = (text: string | null): string | null => { const l = meetingLink(text); return l && /^https:\/\//i.test(l) ? l : null }

/** Google event types that are statuses, not meetings: never read as events */
const SKIPPED_TYPES = new Set(['workingLocation', 'focusTime', 'outOfOffice'])

/** Google's start or end: a time, or for an all-day event a date, taken as local midnight like the Mac calendar does */
function when(v: unknown): number {
  const o = (v ?? {}) as { dateTime?: unknown; date?: unknown }
  if (typeof o.dateTime === 'string') return Date.parse(o.dateTime)
  if (typeof o.date === 'string') {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(o.date)
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : NaN
  }
  return NaN
}

/** the call link of a Google event: conferenceData's video entry (Meet, or a Zoom or Teams add-on), then the old hangoutLink, then the location and description (#186) */
export function googleCallLink(raw: Record<string, unknown>): string | null {
  const conf = (raw.conferenceData ?? {}) as { entryPoints?: unknown }
  const entries = Array.isArray(conf.entryPoints) ? conf.entryPoints as Array<Record<string, unknown>> : []
  for (const e of entries) if (e?.entryPointType === 'video') { const l = callLink(str(e.uri)); if (l) return l }
  return callLink(str(raw.hangoutLink)) ?? callLink(str(raw.location)) ?? callLink(str(raw.description))
}

/**
 * One Google event as a Yogurt event, or null for a cancelled or unreadable one. Like the Mac helper, the person
 * themselves (the `self` attendee) is left out of the attendees and given as ownEmail; rooms and people who declined are
 * left out too.
 */
export function googleEvent(raw: unknown, calendar: CalendarSource, account?: string | null): CalEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = str(r.id)
  if (!id || r.status === 'cancelled') return null
  // a working location ("Home", "Office"), focus time or out of office is a status, not a meeting
  if (typeof r.eventType === 'string' && SKIPPED_TYPES.has(r.eventType)) return null
  const start = when(r.start), end = when(r.end)
  if (Number.isNaN(start) || Number.isNaN(end)) return null
  let ownEmail: string | null = null
  const attendees = (Array.isArray(r.attendees) ? r.attendees as Array<Record<string, unknown>> : []).flatMap((a) => {
    if (!a || typeof a !== 'object' || a.resource === true) return []
    const email = str(a.email)?.toLowerCase() ?? null
    if (a.self === true) { ownEmail = email; return [] }
    if (a.responseStatus === 'declined') return []
    const name = str(a.displayName) ? safeText(a.displayName as string, 200) : null
    return name || email ? [{ name: name || email!, email }] : []
  }).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) || (a.email ?? '').localeCompare(b.email ?? ''))
  const own = ownEmail ?? ((r.organizer as { self?: unknown; email?: unknown } | undefined)?.self === true ? str((r.organizer as { email?: unknown }).email)?.toLowerCase() ?? null : null) ?? account ?? null
  const uid = str(r.iCalUID)
  const allDay = typeof (r.start as { dateTime?: unknown } | undefined)?.dateTime !== 'string'
  return {
    id: `${GOOGLE_EVENT_PREFIX}${safeId(id)}`, title: safeText(str(r.summary) ?? '', 200), start, end, attendees,
    url: googleCallLink(r), calendar, ...(own ? { ownEmail: own } : {}), ...(uid ? { uid } : {}), ...(allDay ? { allDay: true as const } : {}),
    // the invite's text, for matching the meeting to a record only (inviteHints.ts); never past the main process
    ...inviteOf(str(r.description), str(r.location)),
  }
}

/**
 * Google first, then the other sources. A meeting both return (the same iCalUID and start: a recurring meeting's
 * occurrences share the UID) becomes one entry: Google's, with the other copy's ids as aliases so notes linked to it
 * still match, and its call link or attendees only where Google had none. Two Google calendars with one meeting give
 * it once, too.
 */
export function mergeCalendars(google: CalEvent[], others: CalEvent[]): CalEvent[] {
  const out: CalEvent[] = []
  const at = new Map<string, number>()
  const key = (e: CalEvent) => (e.uid ? `${e.uid}\u0000${e.start}` : null)
  const absorb = (i: number, copy: CalEvent) => {
    const kept = out[i]
    const aliases = [...new Set([...(kept.aliases ?? []), ...eventIds(copy)])].filter((id) => id !== kept.id)
    out[i] = {
      ...kept, url: kept.url ?? copy.url, attendees: kept.attendees.length ? kept.attendees : copy.attendees,
      ...(kept.ownEmail ?? copy.ownEmail ? { ownEmail: kept.ownEmail ?? copy.ownEmail } : {}), ...(aliases.length ? { aliases } : {}),
      ...(kept.description ?? copy.description ? { description: kept.description ?? copy.description } : {}),
      ...(kept.location ?? copy.location ? { location: kept.location ?? copy.location } : {}),
    }
  }
  for (const e of [...google, ...others]) {
    const k = key(e)
    const i = k ? at.get(k) : undefined
    if (i !== undefined) { absorb(i, e); continue }
    if (k) at.set(k, out.length)
    out.push(e)
  }
  return out
}

export type GoogleCalendarDeps = {
  settings: () => GoogleSettings
  patch: (p: Partial<Settings>) => void
  /** the sealed refresh token: read gives it opened (or null), write seals it, remove drops it */
  token: { read(): string | null; write(plain: string): void; remove(): void }
  fetch: Fetch
  openBrowser: (url: string) => unknown
  /** the OAuth client built into this release (core/googleOAuth.ts builtInClient); null or absent when the build had none */
  builtIn?: Client | null
  listen?: typeof listenLoopback
  now?: () => number
  /** connected, disconnected, or Google stopped accepting the token: the calendar consumers read again */
  onChange?: () => void
  log?: (line: string) => void
}

const connectError = (e: unknown, source: ClientSource): string => {
  if (e instanceof GoogleAuthError) {
    if (e.kind === 'denied') return 'Google Calendar was not connected: access was not allowed in the browser.'
    if (e.kind === 'timeout') return 'The Google sign-in took too long. Try again.'
    if (e.kind === 'state') return 'The sign-in link was out of date. Try again.'
    if (e.status === 400 || e.status === 401) return source === 'own' ? 'Google refused the sign-in. Check the client ID and client secret.' : 'Google refused the sign-in. Try again later, or use your own OAuth client.'
  }
  if (e instanceof Error && /secure storage/i.test(e.message)) return 'This computer has no secure storage, so Ole cannot keep the Google sign-in.'
  return 'Could not connect to Google Calendar. Try again.'
}

export function createGoogleCalendar(d: GoogleCalendarDeps) {
  const now = d.now ?? (() => Date.now())
  const listen = d.listen ?? listenLoopback
  const log = (what: string, e: unknown) => d.log?.(`google calendar: ${what} failed: ${errorForLog(e)}`)
  let access: { token: string; expiresAt: number } | null = null
  let connecting: Promise<GoogleCalendarStatus> | null = null
  let cancelSignIn: (() => void) | null = null
  let lastError: string | undefined
  const cache = new Map<string, { at: number; events: Promise<CalEvent[]> }>()
  const names = new Map<string, string>()

  const builtIn = d.builtIn ?? null
  /** the client in use: the person's own when one is saved, else the built-in one */
  const client = () => { const s = d.settings(); return chooseClient({ clientId: s.oleGoogleClientId, clientSecret: s.oleGoogleClientSecret }, builtIn) }
  const calendarIds = (): string[] => ['primary', ...(d.settings().oleGoogleCalendarIds ?? []).filter((id) => id && id !== 'primary')].slice(0, MAX_CALENDARS)
  const hasToken = (): boolean => { try { return !!d.token.read() } catch { return false } }
  /**
   * the stored token was issued to another client than the one now in use (the built-in client changed between
   * releases, say): Google would refuse it, so Settings asks to reconnect. A token from before the client was recorded
   * came from the person's own client, the only kind there was, and counts as that one.
   */
  const clientChanged = (): boolean => {
    const was = d.settings().oleGoogleTokenClient, c = client()
    return !!c && !!was && was !== c.clientId && hasToken()
  }
  const connected = (): boolean => !!client() && d.settings().oleGoogleReconnect !== true && hasToken() && !clientChanged()
  const invalidate = () => { cache.clear() }

  function status(): GoogleCalendarStatus {
    const s = d.settings()
    const c = client()
    const base = {
      builtIn: !!builtIn, ...(c ? { source: c.source } : {}), clientId: s.oleGoogleClientId?.trim() ?? '', clientSecretSet: !!s.oleGoogleClientSecret?.trim(),
      calendarIds: calendarIds().filter((id) => id !== 'primary'), ...(lastError ? { error: lastError } : {}),
    }
    if (!c) return { state: 'no-client', ...base }
    if (connecting) return { state: 'connecting', ...base }
    if (s.oleGoogleReconnect === true) return { state: 'reconnect', ...base, ...(s.oleGoogleAccount ? { account: s.oleGoogleAccount } : {}) }
    if (clientChanged()) return { state: 'reconnect', reason: 'client-changed', ...base, ...(s.oleGoogleAccount ? { account: s.oleGoogleAccount } : {}) }
    if (hasToken()) return { state: 'connected', ...base, ...(s.oleGoogleAccount ? { account: s.oleGoogleAccount } : {}) }
    return { state: 'disconnected', ...base }
  }

  /** Google stopped accepting the token: drop it, and Settings shows Reconnect */
  function lost() {
    access = null
    try { d.token.remove() } catch { /* nothing to drop */ }
    d.patch({ oleGoogleReconnect: true, oleGoogleTokenClient: undefined })
    invalidate()
    d.onChange?.()
  }

  async function accessToken(force = false): Promise<string> {
    if (!force && access && access.expiresAt - 60_000 > now()) return access.token
    const c = client(), refresh = d.token.read()
    if (!c || !refresh || clientChanged()) throw new GoogleAuthError('revoked')
    const t = await refreshAccess(d.fetch, c, refresh, now())
    access = { token: t.accessToken, expiresAt: t.expiresAt }
    return t.accessToken
  }

  async function get(url: string): Promise<Record<string, unknown>> {
    for (let attempt = 0; ; attempt++) {
      const token = await accessToken(attempt > 0)
      const res = await d.fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } })
      if (res.ok) return (await res.json()) as Record<string, unknown>
      // an access token Google no longer takes: one fresh one, then the grant itself is gone
      if (res.status === 401 && attempt === 0) continue
      if (res.status === 401) throw new GoogleAuthError('revoked', 401)
      throw Object.assign(new Error('Google Calendar request failed'), { name: 'GoogleApiError', status: res.status })
    }
  }

  async function fetchCalendar(id: string, fromMs: number, toMs: number): Promise<CalEvent[]> {
    const out: CalEvent[] = []
    let page: string | null = null
    for (let n = 0; n < MAX_PAGES; n++) {
      const q = new URLSearchParams({ timeMin: new Date(fromMs).toISOString(), timeMax: new Date(toMs).toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250', ...(page ? { pageToken: page } : {}) })
      const body = await get(`${GOOGLE_API}/calendars/${encodeURIComponent(id)}/events?${q}`)
      const name = str(body.summary)
      if (name) names.set(id, safeText(name, 200))
      if (id === 'primary' && name && /@/.test(name) && d.settings().oleGoogleAccount !== name) d.patch({ oleGoogleAccount: safeText(name, 200) })
      const calendar = calendarSource(id)
      const account = d.settings().oleGoogleAccount ?? null
      for (const raw of Array.isArray(body.items) ? body.items : []) { const e = googleEvent(raw, calendar, account); if (e) out.push(e) }
      page = str(body.nextPageToken)
      if (!page) break
    }
    return out
  }

  const calendarSource = (id: string): CalendarSource => ({ id: `${GOOGLE_CALENDAR_PREFIX}${id}`, name: names.get(id) ?? (id === 'primary' ? 'Google Calendar' : id), source: 'Google' })

  /** every Google event in the range, unfiltered; [] while not connected or when Google can't be reached, never a throw */
  async function events(fromMs: number, toMs: number): Promise<CalEvent[]> {
    if (!connected()) return []
    const key = `${fromMs}|${toMs}`, t = now()
    const hit = cache.get(key)
    if (hit && t - hit.at < GOOGLE_CACHE_MS) return hit.events
    const run = (async () => {
      try {
        const lists = await Promise.all(calendarIds().map((id) => fetchCalendar(id, fromMs, toMs).catch((e) => {
          // a named calendar that's gone or not shared is skipped; a token problem is for the whole account
          if (id !== 'primary' && !(e instanceof GoogleAuthError)) { log('a calendar', e); return [] }
          throw e
        })))
        return mergeCalendars(lists.flat(), [])
      } catch (e) {
        log('reading events', e)
        cache.delete(key)
        if (e instanceof GoogleAuthError && e.kind === 'revoked') lost()
        return []
      }
    })()
    cache.set(key, { at: t, events: run })
    if (cache.size > 16) cache.delete(cache.keys().next().value!)
    return run
  }

  return {
    status,
    connected,
    invalidate,
    events,
    /** the Google calendars Ole reads, for Settings > Calendars and its on and off switches; [] while not connected */
    calendars: (): CalendarSource[] => (connected() ? calendarIds().map(calendarSource) : []),
    /**
     * Yogurt's calendar read with Google in front. Not connected: exactly the Mac calendar (and links) as before.
     * Connected: Google's events (hidden calendars left out) merged with the others', then "hide events without a call
     * link" applied to the merged list, the way the Mac read applies it.
     */
    async read(fromMs: number, toMs: number, keep: Keep | undefined, others: (fromMs: number, toMs: number, keep?: Keep) => Promise<CalEvent[]>): Promise<CalEvent[]> {
      if (!connected()) return others(fromMs, toMs, keep)
      const s = d.settings(), hidden = s.hiddenCalendarIds ?? []
      const [google, rest] = await Promise.all([events(fromMs, toMs), others(fromMs, toMs, 'link-event').catch(() => [])])
      const merged = mergeCalendars(google.filter((e) => !e.calendar || !hidden.includes(e.calendar.id)), rest)
      if (keep === 'link-event' || s.hideEventsWithoutCallLink !== true) return merged
      return merged.filter((e) => e.url !== null || (typeof keep === 'function' && keep(e)))
    },
    async setClient(o: unknown): Promise<GoogleCalendarStatus> {
      const v = (o ?? {}) as { clientId?: unknown; clientSecret?: unknown; calendarIds?: unknown }
      const patch: Partial<Settings> = {}
      if (typeof v.clientId === 'string') {
        const id = v.clientId.trim()
        if (id.length > 300 || (id && !/^[\w.-]+$/.test(id))) throw new Error('Invalid client ID')
        // a token belongs to the client that asked for it: a change of the client in use (an own client saved over the
        // built-in one, or cleared back to it) starts over
        if (chooseClient({ clientId: id }, builtIn)?.clientId !== client()?.clientId) await disconnect(false)
        patch.oleGoogleClientId = id || undefined
      }
      if (typeof v.clientSecret === 'string') {
        const secret = v.clientSecret.trim()
        if (secret.length > 300 || /\s/.test(secret)) throw new Error('Invalid client secret')
        patch.oleGoogleClientSecret = secret || undefined
      }
      if (Array.isArray(v.calendarIds)) {
        const ids = [...new Set(v.calendarIds.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter((x) => x && x !== 'primary' && x.length <= 300 && !/\s/.test(x)))].slice(0, MAX_CALENDARS - 1)
        patch.oleGoogleCalendarIds = ids.length ? ids : undefined
      }
      d.patch(patch)
      invalidate()
      d.onChange?.()
      return status()
    },
    /** "Connect Google Calendar": the system browser, PKCE and a loopback redirect; resolves once it is done or failed */
    connect(): Promise<GoogleCalendarStatus> {
      if (connecting) return connecting
      const c = client()
      if (!c) return Promise.resolve(status())
      lastError = undefined
      connecting = (async () => {
        let close = () => {}
        try {
          const { verifier, challenge } = pkcePair()
          const state = randomState()
          const loop = await listen(state)
          close = loop.close
          cancelSignIn = loop.close
          await d.openBrowser(authUrl({ clientId: c.clientId, redirectUri: loop.redirectUri, challenge, state }))
          const code = await loop.code
          const t = await exchangeCode(d.fetch, c, { code, verifier, redirectUri: loop.redirectUri }, now())
          // a token another client was given is let go once the new one is in hand (never one of this client's: revoking
          // it would end the new grant too)
          let stale: string | null = null
          if (clientChanged()) try { stale = d.token.read() } catch { /* unreadable: overwritten below */ }
          d.token.write(t.refreshToken)
          access = { token: t.accessToken, expiresAt: t.expiresAt }
          d.patch({ oleGoogleReconnect: undefined, oleGoogleTokenClient: c.clientId })
          if (stale) await revokeToken(d.fetch, stale)
          invalidate()
          // names the account (the primary calendar's name is its address); a failure here leaves it unnamed
          await fetchCalendar('primary', now(), now() + 60_000).catch((e) => log('naming the account', e))
        } catch (e) {
          lastError = connectError(e, c.source)
          log('connecting', e)
        } finally {
          close()
          cancelSignIn = null
          connecting = null
        }
        d.onChange?.()
        return status()
      })()
      return connecting
    },
    disconnect: () => disconnect(true),
  }

  /** Disconnect: Google is told to forget the grant (best effort) and the sealed token is removed */
  async function disconnect(notify: boolean): Promise<GoogleCalendarStatus> {
    cancelSignIn?.()
    let refresh: string | null = null
    try { refresh = d.token.read() } catch { /* unreadable: removed below anyway */ }
    access = null
    try { d.token.remove() } catch (e) { log('removing the token', e) }
    d.patch({ oleGoogleReconnect: undefined, oleGoogleAccount: undefined, oleGoogleTokenClient: undefined })
    lastError = undefined
    invalidate()
    if (refresh) await revokeToken(d.fetch, refresh)
    if (notify) d.onChange?.()
    return status()
  }
}

export type GoogleCalendar = ReturnType<typeof createGoogleCalendar>
