import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CALENDAR_TEXT, CALENDAR_TEXT_MAC_ONLY, calendarStepView, OleCalendarStep, type MacCalendar } from '../../src/renderer/src/ole/OleCalendarStep'
import { oleProgress, oleScreenOrder } from '../../src/renderer/src/ole/oleOnboarding'
import { firstRunPlan, screensOf } from '../../src/shared/onboarding'
import type { GoogleCalendarStatus } from '../../src/main/ole/core/types'
import type { PermissionStatus } from '../../src/shared/types'

const google = (state: GoogleCalendarStatus['state'], extra: Partial<GoogleCalendarStatus> = {}): GoogleCalendarStatus =>
  ({ state, clientId: 'c', clientSecretSet: true, calendarIds: [], ...extra }) as GoogleCalendarStatus
const mac = (o: Partial<MacCalendar> = {}): MacCalendar => ({ phase: 'idle', on: false, allow: vi.fn(), openSettings: vi.fn(), where: 'In Calendars, turn on Ole.', ...o })
const Layout = (p: { title: string; text: string; actions: unknown; note?: unknown }) =>
  createElement('section', null, createElement('h1', null, p.title), createElement('p', null, p.text), p.actions as never, p.note as never)
const render = (status: GoogleCalendarStatus, m = mac()) =>
  renderToStaticMarkup(createElement(() => OleCalendarStep({ api: { googleStatus: vi.fn() }, Layout: Layout as never, art: null, mac: m, onNext: () => {}, initial: status }) as never))

describe('first-run calendar screen on the Mac', () => {
  it('offers Google, the Mac Calendar app and Skip', () => {
    const html = render(google('disconnected'))
    expect(html).toContain('Connect your calendar')
    expect(html).toContain(CALENDAR_TEXT)
    expect(html).toContain('data-testid="ole-onboarding-google"')
    expect(html).toContain('Connect Google Calendar')
    expect(html).toContain('Use the Mac Calendar app')
    expect(html).toContain('>Skip<')
    expect(html).not.toContain('data-testid="step-allow"')
  })
  it('while signing in: the button waits for the browser', () => {
    const html = render(google('connecting'))
    expect(html).toMatch(/data-testid="ole-onboarding-google"[^>]*disabled=""[^>]*>Waiting for the browser…/)
    expect(html).toContain('Finish signing in in your browser.')
  })
  it('Google connected: All set, the address, and Continue', () => {
    const html = render(google('connected', { account: 'me@example.com' }))
    expect(html).toContain('All set')
    expect(html).toContain('Connected as me@example.com.')
    expect(html).toContain('data-connected="google"')
    expect(html).toMatch(/data-testid="step-allow"[^>]*>Continue</)
    expect(html).not.toContain('ole-onboarding-google"')
    expect(html).not.toContain('>Skip<')
  })
  it('the Mac Calendar app chosen and allowed: All set and Continue', () => {
    const html = render(google('disconnected'), mac({ on: true }))
    expect(html).toContain('All set')
    expect(html).toContain('The Mac Calendar app is connected.')
    expect(html).toContain('data-connected="mac"')
    expect(html).toMatch(/data-testid="step-allow"[^>]*>Continue</)
  })
  it('the Mac Calendar app turned off before: System Settings, with the guide', () => {
    const html = render(google('disconnected'), mac({ phase: 'away', guide: createElement('div', { 'data-testid': 'settings-guide' }) }))
    expect(html).toContain('Turn on Ole in System Settings')
    expect(html).toContain('In Calendars, turn on Ole.')
    expect(html).toContain('Open System Settings')
    expect(html).toContain('data-testid="settings-guide"')
  })
  it('Google not set up (no OAuth client): no Google button and no client form, the Mac Calendar app stays', () => {
    const html = render(google('no-client'))
    expect(html).not.toContain('ole-onboarding-google')
    expect(html).not.toContain('ole-google-client-id')
    expect(html).toContain(CALENDAR_TEXT_MAC_ONLY)
    expect(html).toMatch(/data-testid="ole-onboarding-mac" class="ob-button primary"/)
    expect(html).toContain('>Skip<')
  })
  it('a failed sign-in says why and keeps the choices', () => {
    const html = render(google('disconnected', { error: 'Could not connect to Google Calendar. Try again.' }))
    expect(html).toContain('data-testid="ole-onboarding-google-error"')
    expect(html).toContain('Could not connect to Google Calendar. Try again.')
    expect(html).toContain('Connect Google Calendar')
  })
  it('the view: Google first when both are on, Reconnect offers Connect again', () => {
    expect(calendarStepView(google('connected'), mac({ on: true })).connected).toBe('google')
    expect(calendarStepView(google('connected'), mac()).text).toContain('Google Calendar is connected.')
    expect(calendarStepView(google('reconnect'), mac())).toMatchObject({ showGoogle: true, connected: null, googleLabel: 'Connect Google Calendar' })
    // still loading: only what is sure to work
    expect(calendarStepView(undefined, mac()).showGoogle).toBe(false)
  })
})

const all = (a: PermissionStatus[keyof PermissionStatus]): PermissionStatus => ({ mic: a, systemAudio: a, calendar: a, notifications: a, accessibility: a })

describe('first-run order and progress', () => {
  it('the calendar screen comes first after the setup screens, then the other permissions in order', () => {
    const plan = firstRunPlan({ ask: true, welcomed: false, introSeen: false, status: all('unknown') })
    expect(oleScreenOrder(screensOf(plan.steps)).map((s) => s.id)).toEqual(['calendar', 'record', 'notifications', 'accessibility'])
  })
  it('Windows and Linux: the calendar link screen takes the same place', () => {
    const plan = firstRunPlan({ ask: true, welcomed: false, introSeen: false, status: all('unknown'), kinds: ['mic', 'systemAudio', 'notifications'], calendarLink: { linked: false } })
    expect(oleScreenOrder(screensOf(plan.steps)).map((s) => s.id)).toEqual(['calendar', 'record', 'notifications'])
  })
  it('no calendar to ask (on already): the order is Yogurt\'s', () => {
    const plan = firstRunPlan({ ask: true, welcomed: false, introSeen: false, status: { ...all('unknown'), calendar: 'granted' } })
    expect(oleScreenOrder(screensOf(plan.steps)).map((s) => s.id)).toEqual(['record', 'notifications', 'accessibility'])
  })
  it('the bar: welcome, OpenAI, MCP servers, calendar, then the rest, each one step on', () => {
    const base = { intro: true, needsOpenAI: true, needsServers: true, screens: 4, i: 0, granola: false }
    const seen = [
      oleProgress({ ...base, stage: 'intro' }),
      oleProgress({ ...base, stage: 'openai' }),
      oleProgress({ ...base, stage: 'servers' }),
      ...[0, 1, 2, 3].map((i) => oleProgress({ ...base, stage: 'steps', i })),
    ]
    expect(seen.map((p) => p.n)).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(new Set(seen.map((p) => p.total))).toEqual(new Set([7]))
  })
  it('the bar leaves out what this run skips, and counts Granola last', () => {
    expect(oleProgress({ stage: 'servers', intro: false, needsOpenAI: false, needsServers: true, screens: 2, i: 0, granola: true })).toEqual({ n: 0, total: 4 })
    expect(oleProgress({ stage: 'steps', intro: true, needsOpenAI: false, needsServers: false, screens: 2, i: 0, granola: true })).toEqual({ n: 1, total: 4 })
    expect(oleProgress({ stage: 'granola', intro: true, needsOpenAI: false, needsServers: false, screens: 2, i: 0, granola: true })).toEqual({ n: 3, total: 4 })
  })
})
