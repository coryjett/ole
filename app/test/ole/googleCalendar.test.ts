// Google Calendar as a direct calendar source (#200). The Google API is a stand-in: no network.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { get as httpGet } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const handlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>())
vi.mock('electron', () => ({
  app: { getPreferredSystemLanguages: () => ['en-US'] },
  ipcMain: { handle: (name: string, fn: (...args: any[]) => any) => handlers.set(name, fn) },
  shell: { openExternal: vi.fn() },
  BrowserWindow: {}, nativeTheme: {},
  // reversible stand-in for the keystore: reversed bytes, so the plain text never appears as is
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from([...Buffer.from(s)].reverse()),
    decryptString: (b: Buffer) => Buffer.from([...b].reverse()).toString(),
  },
}))

import type { CalEvent, CalendarSource } from '../../src/main/calendar'
import { createGoogleCalendar, googleEvent, mergeCalendars, type GoogleCalendarDeps } from '../../src/main/ole/yogurt/googleCalendar'
import { createFileGoogleCalendar, hookGoogleCalendar } from '../../src/main/ole/yogurt/googleCalendarIpc'
import { authUrl, builtInClient, chooseClient, GOOGLE_SCOPE, listenLoopback, pkcePair, type Fetch } from '../../src/main/ole/core/googleOAuth'
import { createServerCalendar } from '../../src/main/ole/yogurt/serverCalendar'
import { hookOleProviders } from '../../src/main/ole/yogurt/providers'
import { loadSettings, updateSettings, type Settings } from '../../src/main/settings'
import { NO_CLIENT_TEXT, OleGoogleCalendar, RECONNECT_TEXT } from '../../src/renderer/src/ole/OleGoogleCalendar'
import type { GoogleCalendarStatus } from '../../src/main/ole/core/types'

const T0 = Date.parse('2026-12-03T15:00:00Z')
const HOUR = 3600_000
const REFRESH = 'rt-SECRET-refresh-token-1234567890'
const ACCESS = 'at-SECRET-access-token-abcdef'
const primary: CalendarSource = { id: 'google:primary', name: 'me@example.com', source: 'Google' }

const gEvent = (o: Record<string, unknown> = {}) => ({
  id: 'evt1', status: 'confirmed', summary: 'Weekly sync', iCalUID: 'uid-1@google.com',
  start: { dateTime: new Date(T0).toISOString() }, end: { dateTime: new Date(T0 + HOUR).toISOString() },
  attendees: [
    { email: 'me@example.com', self: true, responseStatus: 'accepted' },
    { email: 'Ana@Example.com', displayName: 'Ana Diaz', responseStatus: 'accepted' },
    { email: 'bo@example.com', responseStatus: 'needsAction' },
    { email: 'cy@example.com', displayName: 'Cy', responseStatus: 'declined' },
    { email: 'room-1@resource.calendar.google.com', displayName: 'Room 1', resource: true },
  ],
  ...o,
})

describe('a Google event as a CalEvent', () => {
  it('with conferenceData: the Meet link, attendees without the person, rooms or decliners, and the iCalUID', () => {
    const e = googleEvent(gEvent({ conferenceData: { entryPoints: [{ entryPointType: 'phone', uri: 'tel:+1-555' }, { entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij' }] } }), primary)
    expect(e).toEqual({
      id: 'google:evt1', title: 'Weekly sync', start: T0, end: T0 + HOUR, calendar: primary, uid: 'uid-1@google.com', ownEmail: 'me@example.com',
      url: 'https://meet.google.com/abc-defg-hij',
      attendees: [{ name: 'Ana Diaz', email: 'ana@example.com' }, { name: 'bo@example.com', email: 'bo@example.com' }],
    } satisfies CalEvent)
  })

  it('a Zoom add-on in conferenceData is the link too', () => {
    const e = googleEvent(gEvent({ conferenceData: { entryPoints: [{ entryPointType: 'video', uri: 'https://acme.zoom.us/j/123' }] } }), primary)
    expect(e?.url).toBe('https://acme.zoom.us/j/123')
  })

  it('without conferenceData: Zoom from the location, Teams from the description, else no link', () => {
    expect(googleEvent(gEvent({ location: 'Join https://acme.zoom.us/j/987?pwd=x' }), primary)?.url).toBe('https://acme.zoom.us/j/987?pwd=x')
    expect(googleEvent(gEvent({ description: '<a href="https://teams.microsoft.com/l/meetup-join/19%3a">Join</a>' }), primary)?.url).toBe('https://teams.microsoft.com/l/meetup-join/19%3a')
    expect(googleEvent(gEvent({ location: 'Room 4', description: 'Agenda: https://docs.example.com/x' }), primary)?.url).toBeNull()
  })

  it('cancelled or unreadable events are left out; an all-day event starts at local midnight', () => {
    expect(googleEvent(gEvent({ status: 'cancelled' }), primary)).toBeNull()
    expect(googleEvent(gEvent({ start: {} }), primary)).toBeNull()
    expect(googleEvent(null, primary)).toBeNull()
    const allDay = googleEvent(gEvent({ start: { date: '2026-12-03' }, end: { date: '2026-12-04' } }), primary)
    expect(allDay?.start).toBe(new Date(2026, 11, 3).getTime())
  })
})

describe('statuses and all-day events', () => {
  it('a working location ("Home"), focus time or out of office is not an event; a default one is', () => {
    const home = gEvent({ summary: 'Home', eventType: 'workingLocation', start: { date: '2026-12-04' }, end: { date: '2026-12-05' }, attendees: undefined })
    expect(googleEvent(home, primary)).toBeNull()
    expect(googleEvent(gEvent({ eventType: 'focusTime' }), primary)).toBeNull()
    expect(googleEvent(gEvent({ eventType: 'outOfOffice' }), primary)).toBeNull()
    expect(googleEvent(gEvent({ eventType: 'default' }), primary)?.id).toBe('google:evt1')
  })

  it('an all-day event is marked all-day; a timed one is not', () => {
    expect(googleEvent(gEvent({ start: { date: '2026-12-04' }, end: { date: '2026-12-05' } }), primary)?.allDay).toBe(true)
    expect(googleEvent(gEvent(), primary)?.allDay).toBeUndefined()
  })
})

// Regression (Agenda, 2026-12-04): Google's times are absolute, so a Workspace calendar in America/New_York lands on the
// clock times Google Calendar shows, recurring instances and a moved exception included. Pins today's correct behavior.
describe('America/New_York', () => {
  const tz = process.env.TZ
  beforeEach(() => { process.env.TZ = 'America/New_York' })
  afterEach(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz })
  const local = (ms: number) => { const d = new Date(ms); return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}` }

  it('dateTime with an offset, in UTC, or with a timeZone field gives the local clock time Google shows', () => {
    const a = googleEvent(gEvent({ id: 'pt', start: { dateTime: '2026-12-04T09:00:00-05:00', timeZone: 'America/New_York' }, end: { dateTime: '2026-12-04T10:00:00-05:00', timeZone: 'America/New_York' } }), primary)!
    const b = googleEvent(gEvent({ id: 'groom', start: { dateTime: '2026-12-04T15:00:00Z', timeZone: 'America/Los_Angeles' }, end: { dateTime: '2026-12-04T16:00:00Z' } }), primary)!
    expect([local(a.start), local(a.end)]).toEqual(['12/4 9:00', '12/4 10:00'])
    expect([local(b.start), local(b.end)]).toEqual(['12/4 10:00', '12/4 11:00'])
    const allDay = googleEvent(gEvent({ start: { date: '2026-12-04' }, end: { date: '2026-12-05' } }), primary)!
    expect(allDay.start).toBe(Date.parse('2026-12-04T05:00:00Z'))
  })

  it('a recurring meeting (singleEvents) with a moved exception: each instance at its own time, merged with the Mac copy of the same instance', () => {
    const instance = (id: string, start: string, end: string, extra: Record<string, unknown> = {}) =>
      googleEvent(gEvent({ id, recurringEventId: 'series', iCalUID: 'series@google.com', start: { dateTime: start, timeZone: 'America/New_York' }, end: { dateTime: end, timeZone: 'America/New_York' }, ...extra }), primary)!
    const thu = instance('series_20261203T150000Z', '2026-12-03T10:00:00-05:00', '2026-12-03T11:00:00-05:00')
    const fri = instance('series_20261204T150000Z', '2026-12-04T13:00:00-05:00', '2026-12-04T14:00:00-05:00', { originalStartTime: { dateTime: '2026-12-04T10:00:00-05:00' } })
    expect(local(thu.start)).toBe('12/3 10:00')
    expect(local(fri.start)).toBe('12/4 13:00')
    const macFri = mac({ id: 'mac-fri', uid: 'series@google.com', start: fri.start, end: fri.end })
    const merged = mergeCalendars([thu, fri], [macFri])
    expect(merged.map(e => [e.id, local(e.start)])).toEqual([['google:series_20261203T150000Z', '12/3 10:00'], ['google:series_20261204T150000Z', '12/4 13:00']])
    expect(merged[1].aliases).toEqual(['mac-fri'])
  })
})

const mac = (o: Partial<CalEvent> = {}): CalEvent => ({ id: 'mac-1', title: 'Weekly sync (Mac)', start: T0, end: T0 + HOUR, attendees: [{ name: 'Ana', email: 'ana@example.com' }], url: 'https://acme.zoom.us/j/1', uid: 'uid-1@google.com', ...o })

describe('merged by iCalUID', () => {
  it('a meeting both sources return becomes one entry: Google first, the Mac id kept as an alias', () => {
    const g = googleEvent(gEvent(), primary)!
    const merged = mergeCalendars([g], [mac({ aliases: ['mac-1b'] })])
    expect(merged).toHaveLength(1)
    expect(merged[0].id).toBe('google:evt1')
    expect(merged[0].title).toBe('Weekly sync')
    expect(merged[0].aliases).toEqual(['mac-1', 'mac-1b'])
    // Google had no call link: the Mac's fills in
    expect(merged[0].url).toBe('https://acme.zoom.us/j/1')
  })

  it('recurring occurrences share a UID but not a start, so they stay apart; events without a UID never merge', () => {
    const g = googleEvent(gEvent(), primary)!
    const merged = mergeCalendars([g], [mac({ start: T0 + 24 * HOUR, end: T0 + 25 * HOUR }), mac({ id: 'mac-2', uid: undefined })])
    expect(merged.map(e => e.id)).toEqual(['google:evt1', 'mac-1', 'mac-2'])
  })

  it('one meeting on two Google calendars is listed once', () => {
    const a = googleEvent(gEvent(), primary)!
    const b = googleEvent(gEvent({ id: 'evt1-copy' }), { id: 'google:team', name: 'Team', source: 'Google' })!
    expect(mergeCalendars([a, b], []).map(e => [e.id, e.aliases])).toEqual([['google:evt1', ['google:evt1-copy']]])
  })
})

/** a Google stand-in: the token endpoint and the events list, routed by URL */
function fakeGoogle(o: { refresh?: 'ok' | 'revoked'; events?: unknown[]; eventsStatus?: number; summary?: string } = {}) {
  const calls: string[] = []
  const fetch = vi.fn<Fetch>(async (url, init) => {
    calls.push(url)
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body })
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const body = new URLSearchParams(init?.body ?? '')
      if (body.get('grant_type') === 'authorization_code') return reply(200, { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 })
      return o.refresh === 'revoked' ? reply(400, { error: 'invalid_grant', error_description: `Token ${REFRESH} has been expired or revoked.` }) : reply(200, { access_token: ACCESS, expires_in: 3600 })
    }
    if (url.startsWith('https://oauth2.googleapis.com/revoke')) return reply(200, {})
    if (url.startsWith('https://www.googleapis.com/calendar/v3/calendars/')) {
      if (o.eventsStatus) return reply(o.eventsStatus, { error: { message: `bad token ${ACCESS}` } })
      return reply(200, { summary: o.summary ?? 'me@example.com', items: o.events ?? [gEvent()] })
    }
    throw new Error(`unexpected ${url}`)
  })
  return { fetch, calls }
}

/** a loopback stand-in: hands back the code as if the browser had come back */
const fakeListen = (code = 'the-code') => vi.fn(async () => ({ redirectUri: 'http://127.0.0.1:5555', code: Promise.resolve(code), close: vi.fn() }))

function memoryDeps(over: Partial<Omit<GoogleCalendarDeps, 'settings' | 'token'>> & { settings?: Settings; token?: string | null } = {}) {
  const { settings: start, token: first, ...rest } = over
  let settings: Settings = start ?? { oleGoogleClientId: 'cid.apps.googleusercontent.com', oleGoogleClientSecret: 'GOCSPX-x' }
  let token: string | null = first ?? null
  const { fetch } = fakeGoogle()
  const deps: GoogleCalendarDeps = {
    settings: () => settings, patch: (p) => { settings = JSON.parse(JSON.stringify({ ...settings, ...p })) },
    token: { read: () => token, write: (t) => { token = t }, remove: () => { token = null } },
    fetch, openBrowser: vi.fn(), listen: fakeListen(), now: () => T0, onChange: vi.fn(),
    ...rest,
  }
  return { deps, token: () => token, settings: () => settings }
}

describe('signing in', () => {
  it('PKCE and the browser address: S256 challenge, read-only events scope, loopback redirect', () => {
    const { verifier, challenge } = pkcePair()
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'))
    const url = new URL(authUrl({ clientId: 'cid', redirectUri: 'http://127.0.0.1:5555', challenge, state: 's1' }))
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(url.searchParams.get('scope')).toBe(GOOGLE_SCOPE)
    expect(GOOGLE_SCOPE).toBe('https://www.googleapis.com/auth/calendar.events.readonly')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:5555')
  })

  it('the loopback listens on 127.0.0.1, takes the code with the right state and refuses a wrong one', async () => {
    const hit = (u: string) => new Promise<number>((resolve, reject) => { httpGet(u, (res) => { res.resume(); resolve(res.statusCode ?? 0) }).on('error', reject) })
    const ok = await listenLoopback('state-1')
    expect(ok.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(await hit(`${ok.redirectUri}/?state=state-1&code=abc`)).toBe(200)
    await expect(ok.code).resolves.toBe('abc')
    const bad = await listenLoopback('state-2')
    expect(await hit(`${bad.redirectUri}/?state=nope&code=abc`)).toBe(400)
    await expect(bad.code).rejects.toMatchObject({ kind: 'state' })
  })

  it('no client id: Settings explains what is needed, and Connect opens nothing', async () => {
    const m = memoryDeps({ settings: {} })
    const g = createGoogleCalendar(m.deps)
    expect(g.status().state).toBe('no-client')
    await g.connect()
    expect(m.deps.openBrowser).not.toHaveBeenCalled()
    const html = renderToStaticMarkup(createElement(OleGoogleCalendar, { api: { googleStatus: vi.fn() }, initial: g.status() }))
    expect(html).toContain(NO_CLIENT_TEXT.replace(/"/g, '&quot;'))
    expect(html).toMatch(/data-testid="ole-google-connect"[^>]*disabled=""/)
  })

  it('Connect runs the browser sign-in, keeps the refresh token and names the account', async () => {
    const m = memoryDeps()
    const g = createGoogleCalendar(m.deps)
    expect(g.status().state).toBe('disconnected')
    const s = await g.connect()
    expect(m.deps.openBrowser).toHaveBeenCalledWith(expect.stringContaining('code_challenge='))
    expect(m.token()).toBe(REFRESH)
    expect(s).toMatchObject({ state: 'connected', account: 'me@example.com' })
    expect(m.deps.onChange).toHaveBeenCalled()
  })

  it('Disconnect removes the token and tells Google to forget it', async () => {
    const m = memoryDeps({ token: REFRESH })
    const g = createGoogleCalendar(m.deps)
    expect((await g.disconnect()).state).toBe('disconnected')
    expect(m.token()).toBeNull()
    expect((m.deps.fetch as ReturnType<typeof vi.fn>).mock.calls.some(([u]) => String(u).includes('/revoke'))).toBe(true)
  })
})

describe('a token Google no longer takes', () => {
  it('revoked refresh token: no events, the token dropped, and Settings shows Reconnect', async () => {
    const m = memoryDeps({ token: REFRESH, fetch: fakeGoogle({ refresh: 'revoked' }).fetch })
    const g = createGoogleCalendar(m.deps)
    expect(await g.events(T0, T0 + HOUR)).toEqual([])
    expect(m.token()).toBeNull()
    expect(g.status().state).toBe('reconnect')
    expect(g.connected()).toBe(false)
    const html = renderToStaticMarkup(createElement(OleGoogleCalendar, { api: { googleStatus: vi.fn() }, initial: g.status() }))
    expect(html).toContain('data-testid="ole-google-reconnect"')
    expect(html).toContain('Reconnect')
    expect(html).toContain(RECONNECT_TEXT)
  })

  it('an access token refused twice (401) is the same: Reconnect', async () => {
    const m = memoryDeps({ token: REFRESH, fetch: fakeGoogle({ eventsStatus: 401 }).fetch })
    const g = createGoogleCalendar(m.deps)
    expect(await g.events(T0, T0 + HOUR)).toEqual([])
    expect(g.status().state).toBe('reconnect')
  })

  it('a network failure is not a revoke: still connected, no events this time', async () => {
    const m = memoryDeps({ token: REFRESH, fetch: vi.fn(async () => { throw new Error('offline') }) })
    const g = createGoogleCalendar(m.deps)
    expect(await g.events(T0, T0 + HOUR)).toEqual([])
    expect(g.status().state).toBe('connected')
  })

  it('reconnecting clears Reconnect', async () => {
    const m = memoryDeps({ settings: { oleGoogleClientId: 'cid', oleGoogleReconnect: true } })
    const g = createGoogleCalendar(m.deps)
    expect(g.status().state).toBe('reconnect')
    expect((await g.connect()).state).toBe('connected')
  })
})

describe('source order: Google, then Mac Calendar and links, then the meetings server', () => {
  const server = vi.fn(async () => ({ serverName: 'Meetings', meetings: [{ id: 's1', title: 'From server', start: T0, end: T0 + HOUR, source: 'Meetings' }] }))

  it('connected: Google events come first and win a shared meeting; Mac-only events stay', async () => {
    const m = memoryDeps({ token: REFRESH })
    const g = createGoogleCalendar(m.deps)
    const others = vi.fn(async () => [mac(), mac({ id: 'mac-only', uid: 'other-uid', title: 'Dentist' })])
    const events = await g.read(T0, T0 + HOUR, undefined, others)
    expect(events.map(e => e.id)).toEqual(['google:evt1', 'mac-only'])
    expect(events[0].aliases).toEqual(['mac-1'])
    // the Mac read is asked unfiltered: hiding events without a call link applies to the merged list
    expect(others).toHaveBeenCalledWith(T0, T0 + HOUR, 'link-event')
  })

  it('not connected: exactly the Mac read, as before', async () => {
    const m = memoryDeps()
    const g = createGoogleCalendar(m.deps)
    const others = vi.fn(async () => [mac()])
    expect(await g.read(T0, T0 + HOUR, 'link-event', others)).toEqual([mac()])
    expect(others).toHaveBeenCalledWith(T0, T0 + HOUR, 'link-event')
    expect(m.deps.fetch).not.toHaveBeenCalled()
  })

  it('a connected Google calendar keeps the meetings server out, even with no Mac calendar', async () => {
    const m = memoryDeps({ token: REFRESH, fetch: fakeGoogle({ events: [] }).fetch })
    const g = createGoogleCalendar(m.deps)
    server.mockClear()
    const cal = createServerCalendar({
      mac: (f, t, k) => g.read(f, t, k, async () => []), status: () => (g.connected() ? 'granted' : 'denied'),
      calendars: async () => g.calendars(), server, hideWithoutLink: () => false, now: () => T0,
    })
    expect(await cal.read(T0, T0 + HOUR)).toEqual({ events: [], server: null })
    expect(server).not.toHaveBeenCalled()
  })

  it('no Google and no Mac calendar: the meetings server, last resort', async () => {
    const m = memoryDeps()
    const g = createGoogleCalendar(m.deps)
    const cal = createServerCalendar({
      mac: (f, t, k) => g.read(f, t, k, async () => []), status: () => (g.connected() ? 'granted' : 'denied'),
      calendars: async () => g.calendars(), server, hideWithoutLink: () => false, now: () => T0,
    })
    expect((await cal.read(T0, T0 + HOUR)).server).toBe('Meetings')
  })

  it('a hidden Google calendar is left out, and Google is asked at most once a minute per range', async () => {
    const { fetch } = fakeGoogle()
    const m = memoryDeps({ token: REFRESH, fetch })
    const g = createGoogleCalendar(m.deps)
    await g.events(T0, T0 + HOUR); await g.events(T0, T0 + HOUR)
    expect(fetch.mock.calls.filter(([u]) => u.includes('/events?'))).toHaveLength(1)
    m.deps.patch({ hiddenCalendarIds: ['google:primary'] })
    expect(await g.read(T0, T0 + HOUR, undefined, async () => [])).toEqual([])
  })
})

describe('the token never leaves the main process in the clear', () => {
  let dir = ''
  let file = ''
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ole-google-')); file = join(dir, 'settings.json') })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); handlers.clear(); vi.restoreAllMocks() })

  it('not in the settings file, the status, Settings exports or any log line, even when Google fails', async () => {
    const lines: string[] = []
    for (const k of ['log', 'warn', 'error', 'info', 'debug'] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')) })
    updateSettings(file, { oleGoogleClientId: 'cid.apps.googleusercontent.com', oleGoogleClientSecret: 'GOCSPX-x' })
    const google = fakeGoogle()
    // the real loopback, answered as the browser would
    const gc = createFileGoogleCalendar({
      file: () => file, fetch: google.fetch,
      openBrowser: (url) => { const u = new URL(url); httpGet(`${u.searchParams.get('redirect_uri')}/?state=${u.searchParams.get('state')}&code=c0de`, (r) => r.resume()) },
    })
    hookGoogleCalendar(gc)
    hookOleProviders({ file })
    const connected = await handlers.get('ole:google:connect')!(null)
    expect(connected.state).toBe('connected')

    const raw = readFileSync(file, 'utf8')
    expect(raw).not.toContain(REFRESH)
    expect(raw).not.toContain(ACCESS)
    expect(loadSettings(file).oleGoogleToken).toMatch(/^k:/)

    const shown = JSON.stringify([connected, await handlers.get('ole:google:status')!(null), await handlers.get('ole:providers:get')!(null), gc.status()])
    expect(shown).not.toContain(REFRESH)
    expect(shown).not.toContain(ACCESS)
    expect(shown).not.toContain('k:')

    // Google refuses the token, with the token in its error body: the log line names the failure only
    const revoked = createFileGoogleCalendar({ file: () => file, fetch: fakeGoogle({ refresh: 'revoked' }).fetch })
    expect(await revoked.events(T0, T0 + HOUR)).toEqual([])
    expect(revoked.status().state).toBe('reconnect')
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) { expect(line).not.toContain(REFRESH); expect(line).not.toContain(ACCESS); expect(line).not.toContain('c0de') }
    // the revoked token was removed from the file
    expect(loadSettings(file).oleGoogleToken).toBeUndefined()
  })

  it('Disconnect removes the sealed token from the settings file', async () => {
    updateSettings(file, { oleGoogleClientId: 'cid' })
    const gc = createFileGoogleCalendar({ file: () => file, fetch: fakeGoogle().fetch, openBrowser: vi.fn() })
    hookGoogleCalendar(gc)
    const { fileToken } = await import('../../src/main/ole/yogurt/googleCalendarIpc')
    fileToken(() => file).write(REFRESH)
    expect(gc.status().state).toBe('connected')
    const s: GoogleCalendarStatus = await handlers.get('ole:google:disconnect')!(null)
    expect(s.state).toBe('disconnected')
    expect(loadSettings(file).oleGoogleToken).toBeUndefined()
    expect(readFileSync(file, 'utf8')).not.toContain('oleGoogleToken')
  })

  it('a new client id starts over: the old token is removed', async () => {
    updateSettings(file, { oleGoogleClientId: 'cid' })
    const gc = createFileGoogleCalendar({ file: () => file, fetch: fakeGoogle().fetch, openBrowser: vi.fn() })
    const { fileToken } = await import('../../src/main/ole/yogurt/googleCalendarIpc')
    fileToken(() => file).write(REFRESH)
    expect((await gc.setClient({ clientId: 'other-cid' })).state).toBe('disconnected')
    expect(loadSettings(file).oleGoogleToken).toBeUndefined()
  })
})

const BUILT_IN = { clientId: 'ole-built-in.apps.googleusercontent.com', clientSecret: 'GOCSPX-built-in' }
/** the client id a token or refresh call sent to Google */
const sentClient = (fetch: ReturnType<typeof fakeGoogle>['fetch'], grant: string) =>
  fetch.mock.calls.map(([u, init]) => (u.startsWith('https://oauth2.googleapis.com/token') ? new URLSearchParams(init?.body ?? '') : null))
    .filter((b) => b?.get('grant_type') === grant).map((b) => b!.get('client_id'))
const html = (status: GoogleCalendarStatus) => renderToStaticMarkup(createElement(OleGoogleCalendar, { api: { googleStatus: vi.fn() }, initial: status }))

describe('the built-in OAuth client', () => {
  it('chosen: an own client wins, else the built-in one, else none', () => {
    expect(chooseClient({ clientId: ' own-cid ', clientSecret: ' own-secret ' }, BUILT_IN)).toEqual({ clientId: 'own-cid', clientSecret: 'own-secret', source: 'own' })
    expect(chooseClient({ clientSecret: 'own-secret' }, BUILT_IN)).toEqual({ ...BUILT_IN, source: 'built-in' })
    expect(chooseClient({ clientId: '  ' }, BUILT_IN)).toEqual({ ...BUILT_IN, source: 'built-in' })
    expect(chooseClient({}, null)).toBeNull()
    // the build-time constants: absent in tests, so no built-in client; empty values are none too
    expect(builtInClient()).toBeNull()
    expect(builtInClient('', 'x')).toBeNull()
    expect(builtInClient(' cid ', '')).toEqual({ clientId: 'cid' })
  })

  it('with no own client, Connect uses the built-in one and nothing needs pasting', async () => {
    const { fetch } = fakeGoogle()
    const m = memoryDeps({ settings: {}, builtIn: BUILT_IN, fetch })
    const g = createGoogleCalendar(m.deps)
    expect(g.status()).toMatchObject({ state: 'disconnected', builtIn: true, source: 'built-in', clientId: '' })
    expect((await g.connect()).state).toBe('connected')
    expect(new URL((m.deps.openBrowser as ReturnType<typeof vi.fn>).mock.calls[0][0]).searchParams.get('client_id')).toBe(BUILT_IN.clientId)
    expect(sentClient(fetch, 'authorization_code')).toEqual([BUILT_IN.clientId])
    expect(m.settings().oleGoogleTokenClient).toBe(BUILT_IN.clientId)
    // the built-in client stays out of the settings file
    expect(m.settings().oleGoogleClientId).toBeUndefined()
    expect(m.settings().oleGoogleClientSecret).toBeUndefined()
  })

  it('a saved own client overrides the built-in one', async () => {
    const { fetch } = fakeGoogle()
    const m = memoryDeps({ settings: { oleGoogleClientId: 'own-cid', oleGoogleClientSecret: 'own-secret' }, builtIn: BUILT_IN, fetch })
    const g = createGoogleCalendar(m.deps)
    expect(g.status()).toMatchObject({ builtIn: true, source: 'own', clientId: 'own-cid' })
    await g.connect()
    expect(sentClient(fetch, 'authorization_code')).toEqual(['own-cid'])
    expect(m.settings().oleGoogleTokenClient).toBe('own-cid')
  })

  it('no built-in client and no own one: no-client, as before', () => {
    const g = createGoogleCalendar(memoryDeps({ settings: {}, builtIn: null }).deps)
    expect(g.status()).toMatchObject({ state: 'no-client', builtIn: false })
    expect(g.status().source).toBeUndefined()
  })

  it('saving an own client over the built-in one, or clearing it back, starts over', async () => {
    const m = memoryDeps({ settings: { oleGoogleTokenClient: BUILT_IN.clientId }, token: REFRESH, builtIn: BUILT_IN })
    const g = createGoogleCalendar(m.deps)
    expect(g.status().state).toBe('connected')
    // only the other calendars: same client, still connected
    expect((await g.setClient({ clientId: '', calendarIds: ['team@example.com'] })).state).toBe('connected')
    expect((await g.setClient({ clientId: 'own-cid' })).state).toBe('disconnected')
    expect(m.token()).toBeNull()
  })
})

describe('a token from a different client than the one in use', () => {
  it('asks to reconnect instead of failing silently, and reads nothing from Google meanwhile', async () => {
    const { fetch } = fakeGoogle()
    // connected with an older built-in client; this release has another one
    const m = memoryDeps({ settings: { oleGoogleTokenClient: 'old-built-in', oleGoogleAccount: 'me@example.com' }, token: REFRESH, builtIn: BUILT_IN, fetch })
    const g = createGoogleCalendar(m.deps)
    expect(g.status()).toMatchObject({ state: 'reconnect', reason: 'client-changed', account: 'me@example.com' })
    expect(g.connected()).toBe(false)
    const others = vi.fn(async () => [mac()])
    expect(await g.read(T0, T0 + HOUR, undefined, others)).toEqual([mac()])
    expect(fetch).not.toHaveBeenCalled()
    const shown = html(g.status())
    expect(shown).toContain('data-testid="ole-google-reconnect"')
    expect(shown).toContain('Ole now signs in to Google with a different OAuth client. Reconnect to keep reading your Google Calendar.')
  })

  it('Reconnect signs in with the client in use, records it and lets the old token go', async () => {
    const { fetch } = fakeGoogle()
    const m = memoryDeps({ settings: { oleGoogleTokenClient: 'old-built-in' }, token: 'rt-old', builtIn: BUILT_IN, fetch })
    const g = createGoogleCalendar(m.deps)
    expect((await g.connect()).state).toBe('connected')
    expect(m.token()).toBe(REFRESH)
    expect(m.settings().oleGoogleTokenClient).toBe(BUILT_IN.clientId)
    const revoked = fetch.mock.calls.filter(([u]) => u.startsWith('https://oauth2.googleapis.com/revoke')).map(([, init]) => new URLSearchParams(init?.body ?? '').get('token'))
    expect(revoked).toEqual(['rt-old'])
  })

  it('a reconnect with the same client never revokes (that would end the new grant too)', async () => {
    const { fetch } = fakeGoogle()
    const m = memoryDeps({ settings: { oleGoogleTokenClient: BUILT_IN.clientId, oleGoogleReconnect: true }, builtIn: BUILT_IN, fetch })
    await createGoogleCalendar(m.deps).connect()
    expect(fetch.mock.calls.some(([u]) => u.includes('/revoke'))).toBe(false)
  })

  it('a token from before the client was recorded counts as the own client it came from', () => {
    const g = createGoogleCalendar(memoryDeps({ settings: { oleGoogleClientId: 'own-cid' }, token: REFRESH, builtIn: BUILT_IN }).deps)
    expect(g.status().state).toBe('connected')
  })
})

describe('Settings rows', () => {
  const base: GoogleCalendarStatus = { state: 'disconnected', builtIn: true, source: 'built-in', clientId: '', clientSecretSet: false, calendarIds: [] }

  it('built-in client: Connect is on, other calendars stay, the own client is under a closed disclosure', () => {
    const shown = html(base)
    expect(shown).toMatch(/<button data-testid="ole-google-connect"(?![^>]*disabled)[^>]*>Connect Google Calendar<\/button>/)
    expect(shown).toContain('data-testid="ole-google-calendars"')
    expect(shown).toMatch(/<details data-testid="ole-google-own-client"(?![^>]*open)[^>]*><summary[^>]*>Use your own OAuth client<\/summary>/)
    // the client fields are inside the disclosure, nowhere else
    const inside = shown.slice(shown.indexOf('<details'), shown.indexOf('</details>'))
    expect(inside).toContain('data-testid="ole-google-client-id"')
    expect(inside).toContain('data-testid="ole-google-client-secret"')
    expect(shown.split('data-testid="ole-google-client-id"')).toHaveLength(2)
    expect(shown).not.toContain(NO_CLIENT_TEXT.replace(/"/g, '&quot;'))
  })

  it('built-in client with an own client saved: the disclosure is open on it', () => {
    const shown = html({ ...base, source: 'own', clientId: 'own-cid', clientSecretSet: true })
    expect(shown).toMatch(/<details data-testid="ole-google-own-client"[^>]*open=""/)
    expect(shown).toContain('value="own-cid"')
  })

  it('no built-in client (dev and CI builds): the OAuth client row as before, no disclosure', () => {
    const shown = html({ ...base, state: 'no-client', builtIn: false, source: undefined })
    expect(shown).not.toContain('ole-google-own-client')
    expect(shown).toContain('>OAuth client<')
    expect(shown).toMatch(/data-testid="ole-google-connect"[^>]*disabled=""/)
    expect(shown).toContain('data-testid="ole-google-client-id"')
  })
})
