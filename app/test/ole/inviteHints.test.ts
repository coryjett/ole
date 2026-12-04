// A calendar invite's description and location help match a meeting to its record: only short, safe hints leave.
import { describe, expect, it, vi } from 'vitest'
import { cleanInvite, dealPhrases, HINTS_MAX, inviteDomains, inviteHints, namedAccounts, readInvite } from '../../src/main/ole/core/inviteHints'
import { createMeetingSource, meetingContextArgs } from '../../src/main/ole/core/meetingSource'
import { HINTS_PREFIX, prepareContext, type PrepareChatFn } from '../../src/main/ole/core/prepare'
import { mayGetNames } from '../../src/main/ole/core/enrich'
import { createAccountStore } from '../../src/main/ole/core/accountStore'
import { createContextDb } from '../../src/main/ole/core/contextDb'
import { openDb as openSqlite } from '../../src/main/sqlite'
import { parseEvents, withoutInvite } from '../../src/main/calendar'
import { icsEvents } from '../../src/main/calendarLink/ics'
import { googleEvent, mergeCalendars } from '../../src/main/ole/yogurt/googleCalendar'
import type { OleTool } from '../../src/main/ole/core/types'

const ZOOM = [
  'Example Co POC kickoff with the platform team.',
  'Join Zoom Meeting',
  'https://us02web.zoom.us/j/81234567890?pwd=SeCrEtToKeN123',
  'Meeting ID: 812 3456 7890',
  'Passcode: 448812',
  'One tap mobile +16465588656,,81234567890#,,,,*448812# US',
  'Dial by your location: +1 646 558 8656 US (New York)',
  'Questions: dana@example.com or call (415) 555-0134',
].join('\n')
const TEAMS = '<p>Renewal review for Partner Inc</p><p>Microsoft Teams meeting<br>Join on your computer: <a href="https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=xyz">Click here to join the meeting</a><br>Conference ID: 123 456 789#<br>+1 323-555-0100,,123456789#</p>'
const MEET = 'Evaluation sync\nJoin with Google Meet: meet.google.com/abc-defg-hij\nJoin by phone (US) +1 650-555-0199 PIN: 987 654 321#\nMore phone numbers: https://tel.meet/abc-defg-hij?pin=1234567890123'
const SECRETS = ['SeCrEtToKeN123', '812 3456 7890', '448812', '646', '555-0134', 'dana@', '123 456 789', 'meetup-join', 'abc-defg-hij', '987 654 321', 'tel.meet', 'zoom.us']

describe('cleanInvite: what is kept of an invite', () => {
  it('strips Zoom, Teams and Meet links, passcodes, meeting ids, PINs, phone numbers and email addresses', () => {
    for (const raw of [ZOOM, TEAMS, MEET]) {
      const text = cleanInvite(raw)
      for (const s of SECRETS) expect(text).not.toContain(s)
      expect(text).not.toMatch(/https?:|www\.|@|<|>/)
    }
    expect(cleanInvite(ZOOM)).toContain('Example Co POC kickoff with the platform team.')
    expect(cleanInvite(TEAMS)).toContain('Renewal review for Partner Inc')
    expect(cleanInvite(MEET)).toContain('Evaluation sync')
  })

  it('keeps a year and short numbers, drops long digit runs, one line and capped', () => {
    expect(cleanInvite('Q4 2026 renewal, 3 seats\nref 12345678')).toBe('Q4 2026 renewal, 3 seats ref')
    expect(cleanInvite('a'.repeat(10_000)).length).toBeLessThanOrEqual(2000)
    expect(cleanInvite('x‮y\u0007z')).toBe('x y z')
    expect(cleanInvite(null)).toBe('')
  })

  it('email domains only: other organizations, never personal mail or the person\'s own', () => {
    const raw = 'Attendees: pat@partner.io, sam@partner.io, kim@gmail.com, me@ourco.com, lee@example.com'
    expect(inviteDomains(raw, ['me@ourco.com'])).toEqual(['partner.io', 'example.com'])
    expect(readInvite({ description: raw }, ['me@ourco.com'])).toEqual({ text: 'Attendees: , , , ,', domains: ['partner.io', 'example.com'] })
    expect(readInvite({ description: '  ', location: null })).toBeNull()
    expect(readInvite({ location: 'https://zoom.us/j/81234567890' })).toBeNull()
  })
})

describe('inviteHints: short, safe hints for Prepare', () => {
  const known = ['example co', 'partner inc', 'acme']

  it('keeps known account names as the invite writes them, deal phrases and domains', () => {
    const invite = readInvite({ description: ZOOM, location: 'Room 4B' }, ['me@ourco.com'])!
    const h = inviteHints(invite, known)
    expect(h.account).toBe('Example Co')
    expect(h.text).toBe('account Example Co; "Example Co POC kickoff with the"; domain example.com')
    for (const s of SECRETS) expect(h.text).not.toContain(s)
  })

  it('names an account only on whole words; more than one named is no single account', () => {
    expect(namedAccounts('Acmeville offsite', known)).toEqual([])
    expect(namedAccounts('Example  Co and Partner Inc', known)).toEqual(['Partner Inc', 'Example Co'])
    expect(inviteHints({ text: 'Example Co and Partner Inc', domains: [] }, known).account).toBeNull()
    // a name inside a longer known name counts once
    expect(namedAccounts('Acme Labs review', ['acme', 'acme labs'])).toEqual(['Acme Labs'])
  })

  it('deal phrases: a few words either side, within one clause, at most two', () => {
    expect(dealPhrases('Agenda: review the proof of concept results. Then lunch')).toEqual(['review the proof of concept results'])
    expect(dealPhrases('Nothing to see here')).toEqual([])
    expect(dealPhrases('POC one. Renewal two. Pilot three').length).toBe(2)
  })

  it('domains the attendees already give are not repeated; the text is capped', () => {
    expect(inviteHints({ text: '', domains: ['example.com', 'partner.io'] }, [], ['example.com']).text).toBe('domain partner.io')
    const many = Array.from({ length: 40 }, (_, i) => `Org${i} Holdings`)
    const h = inviteHints({ text: many.join(' and '), domains: ['example.com'] }, many.map(n => n.toLowerCase()))
    expect(h.text.length).toBeLessThanOrEqual(HINTS_MAX)
    expect(inviteHints(null, known)).toEqual({ text: '', account: null })
  })
})

describe('each calendar source carries the invite\'s description and location', () => {
  it('the Mac helper\'s notes and location', () => {
    const [e] = parseEvents([{ id: 'E1', title: 'Sync', start: '2026-12-04T15:00:00Z', end: '2026-12-04T15:30:00Z', notes: ZOOM, location: 'Room 4B' }])
    expect(e.description).toBe(ZOOM)
    expect(e.location).toBe('Room 4B')
    expect(parseEvents([{ id: 'E2', title: 'Sync', start: '2026-12-04T15:00:00Z', end: '2026-12-04T15:30:00Z' }])[0]).not.toHaveProperty('description')
  })

  it('a calendar link\'s DESCRIPTION and LOCATION', () => {
    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:u1', 'SUMMARY:Sync', 'DTSTART:20261204T150000Z', 'DTEND:20261204T153000Z',
      'DESCRIPTION:Example Co POC kickoff\\nPasscode: 448812', 'LOCATION:Room 4B', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n')
    const [e] = parseEvents(icsEvents(ics, Date.parse('2026-12-04T00:00:00Z'), Date.parse('2026-12-05T00:00:00Z'), { id: 'l', name: 'Work' }))
    expect(e.description).toBe('Example Co POC kickoff\nPasscode: 448812')
    expect(e.location).toBe('Room 4B')
  })

  it('Google\'s description and location, kept when merged with another copy', () => {
    const cal = { id: 'google:primary', name: 'Work', source: 'Google' }
    const g = googleEvent({ id: 'g1', iCalUID: 'u1', summary: 'Sync', description: TEAMS, location: 'HQ', start: { dateTime: '2026-12-04T15:00:00Z' }, end: { dateTime: '2026-12-04T15:30:00Z' } }, cal)!
    expect(g.description).toBe(TEAMS)
    expect(g.location).toBe('HQ')
    const bare = { ...g, description: undefined, location: undefined }
    delete bare.description; delete bare.location
    const mac = { id: 'm1', uid: 'u1', title: 'Sync', start: g.start, end: g.end, attendees: [], url: null, description: 'from the Mac' }
    expect(mergeCalendars([bare], [mac])[0].description).toBe('from the Mac')
  })

  it('withoutInvite drops both before an event goes anywhere but Ole\'s matching', () => {
    const [e] = parseEvents([{ id: 'E1', title: 'Sync', start: '2026-12-04T15:00:00Z', end: '2026-12-04T15:30:00Z', notes: ZOOM, location: 'Room 4B' }])
    const plain = withoutInvite(e)
    expect(plain).not.toHaveProperty('description')
    expect(plain).not.toHaveProperty('location')
    expect(JSON.stringify(plain)).not.toContain('Passcode')
  })
})

const tool = (serverId: string, name: string, properties: Record<string, unknown> = {}, extra: Partial<OleTool> = {}): OleTool =>
  ({ name: `${serverId}__${name}`, serverId, serverName: serverId.toUpperCase(), tool: name, description: name, parameters: { type: 'object', properties }, ...extra })
const q = { title: 'Weekly sync', focus: null, startsAt: null, hints: 'account Example Co; "Example Co POC kickoff"', account: 'Example Co' }

describe('the invite\'s hints and account go to a server only under mayGetNames', () => {
  it('a tool that declares them gets them; the account fills the focus when no account argument is declared', () => {
    expect(meetingContextArgs(tool('a', 'get_meeting_context', { meeting_title: {}, invite_hints: {}, account_name: {} }), q))
      .toEqual({ meeting_title: 'Weekly sync', invite_hints: q.hints, account_name: 'Example Co' })
    expect(meetingContextArgs(tool('a', 'get_meeting_context', { meeting_title: {}, focus: {} }), q)).toEqual({ meeting_title: 'Weekly sync', focus: 'Example Co' })
    // the person's own focus wins
    expect(meetingContextArgs(tool('a', 'get_meeting_context', { focus: {} }), { ...q, focus: 'renewal' })).toEqual({ focus: 'renewal' })
    expect(meetingContextArgs(tool('a', 'get_meeting_context', { meeting_title: {} }), q)).toEqual({ meeting_title: 'Weekly sync' })
  })

  it('a tool not allowed names gets none of them', async () => {
    const props = { meeting_title: {}, focus: {}, invite_hints: {}, attendee_domains: { type: 'array' } }
    const closed = tool('crm', 'get_meeting_context', props, { openWorld: false })
    const open = tool('web', 'get_meeting_context', props, { openWorld: true })
    const call = vi.fn(async (_name: string, _args: string) => '{}')
    await createMeetingSource({ tools: () => [open, closed], call, log: () => {}, mayGetDomains: mayGetNames }).meetingContext({ ...q, domains: ['example.com'] })
    expect(call.mock.calls.map(c => [c[0], c[1]])).toEqual([
      ['web__get_meeting_context', '{"meeting_title":"Weekly sync"}'],
      ['crm__get_meeting_context', JSON.stringify({ meeting_title: 'Weekly sync', focus: 'Example Co', attendee_domains: ['example.com'], invite_hints: q.hints })],
    ])
    // without the rule, none
    call.mockClear()
    await createMeetingSource({ tools: () => [closed], call, log: () => {} }).meetingContext(q)
    expect(call.mock.calls[0][1]).toBe('{"meeting_title":"Weekly sync"}')
  })
})

describe('Prepare with an invite', () => {
  const MATCHED = JSON.stringify({ account: { name: 'Example Co' }, matchedBy: 'account' })

  it('fast path: the one known account the invite names is the match tried first, as a domain is, and the hints join the request', async () => {
    const ctx = tool('s', 'get_meeting_context', { meeting_title: {}, focus: {}, invite_hints: {} }, { openWorld: false })
    const call = vi.fn(async () => MATCHED)
    const chat = vi.fn<PrepareChatFn>().mockResolvedValueOnce({ content: '## Before you join\n- x' })
    const log = vi.fn()
    const invite = inviteHints(readInvite({ description: ZOOM })!, ['example co'])
    await prepareContext({ chat, tools: [ctx, tool('s', 'search_accounts')], call, meetingTitle: 'Weekly sync', invite, now: 0, log })
    expect(call).toHaveBeenCalledWith('s__get_meeting_context', JSON.stringify({ meeting_title: 'Weekly sync', focus: 'Example Co', invite_hints: invite.text }))
    const ask = chat.mock.calls[0][0].messages.find(m => m.role === 'user' && m.content?.startsWith('Now:'))!.content!
    expect(ask).toContain(`${HINTS_PREFIX} account Example Co;`)
    // no invite text in a log line
    const logged = log.mock.calls.flat().join('\n')
    expect(logged).not.toMatch(/Example Co|POC|kickoff|example\.com/)
    expect(logged).toContain('fast path')
  })

  it('no hints: no line, and the query is as before', async () => {
    const call = vi.fn(async () => '{}')
    const chat = vi.fn<PrepareChatFn>().mockResolvedValueOnce({ content: 'brief' })
    await prepareContext({ chat, tools: [tool('s', 'get_meeting_context', { meeting_title: {} }, { openWorld: false })], call, meetingTitle: 'Sync', invite: { text: '', account: null }, now: 0, log: () => {} })
    expect(chat.mock.calls[0][0].messages.some(m => m.content?.includes(HINTS_PREFIX))).toBe(false)
  })

  it('a failing server logs its kind only, never the hints', async () => {
    const log = vi.fn()
    const call = vi.fn(async () => { throw new Error('no account named Example Co for "Example Co POC kickoff"') })
    const chat = vi.fn<PrepareChatFn>().mockResolvedValueOnce({ content: 'brief' })
    const invite = inviteHints(readInvite({ description: ZOOM })!, ['example co'])
    await prepareContext({ chat, tools: [tool('s', 'get_meeting_context', { meeting_title: {}, invite_hints: {} }, { openWorld: false })], call, meetingTitle: 'Sync', invite, now: 0, log })
    const logged = log.mock.calls.flat().join('\n')
    expect(logged).toContain('failed (server error)')
    expect(logged).not.toMatch(/Example Co|POC|kickoff/)
  })
})

describe('the known accounts are the account store\'s', () => {
  it('names lists the kept accounts, most recently used first', () => {
    let now = 1
    const db = createContextDb({ memory: () => openSqlite(':memory:'), file: ':memory:', open: (f: string) => openSqlite(f) })
    const accounts = createAccountStore({ db, now: () => now })
    const e = { name: 's__get_account', server: 'S', tool: 'get_account', args: { id: 1 }, result: 'x', at: 0 }
    accounts.save('Example Co', [e], null); now = 2
    accounts.save('Partner Inc', [e], null)
    expect(accounts.names()).toEqual(['partner inc', 'example co'])
    db.close()
  })
})
