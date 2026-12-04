import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { callLink, duration, isAllDay, nearSomething, scheduleItems, shortTitle, TITLE_MAX, trayMeetingTitle, traySchedule } from '../../src/main/ole/yogurt/traySchedule'
import { setLanguage } from '../../src/shared/i18n'
import type { CalEvent } from '../../src/main/calendar'

const at = (h: number, m = 0, days = 0) => new Date(2026, 11, 4 + days, h, m).getTime()
const now = at(9, 48)
const meeting = (id: string, start: number, end: number, extra: Partial<CalEvent> = {}): CalEvent =>
  ({ id, title: id, start, end, attendees: [{ name: 'Dana', email: 'dana@example.com' }], url: null, ...extra })

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); setLanguage('en') })
afterEach(() => vi.useRealTimers())

describe('the title beside the icon', () => {
  it('a meeting on now: its name and the minutes left', () => {
    const s = traySchedule([meeting('Standup', at(9, 30), at(9, 55))], now)
    expect(s.current?.id).toBe('Standup')
    expect(trayMeetingTitle(s, now)).toBe('Standup • 7m left')
  })

  it('the next meeting within 60 minutes: its name and when it starts', () => {
    expect(trayMeetingTitle(traySchedule([meeting('Standup', at(10), at(10, 30))], now), now)).toBe('Standup in 12m')
    // exactly an hour away still shows; past that, nothing
    expect(trayMeetingTitle(traySchedule([meeting('Standup', at(10, 48), at(11))], now), now)).toBe('Standup in 60m')
    expect(trayMeetingTitle(traySchedule([meeting('Standup', at(10, 49), at(11))], now), now)).toBeUndefined()
  })

  it('nothing near: no title, and no 30-second updates', () => {
    const s = traySchedule([meeting('Later', at(14), at(15)), meeting('Done', at(8), at(9))], now)
    expect(trayMeetingTitle(s, now)).toBeUndefined()
    expect(nearSomething(s, now)).toBe(false)
    expect(nearSomething(traySchedule([meeting('Soon', at(10), at(11))], now), now)).toBe(true)
    expect(nearSomething(traySchedule([], now), now)).toBe(false)
  })

  it('all-day events are ignored (Google gives them as midnight to midnight); so are long blocks', () => {
    const allDay = meeting('Home', at(0), at(0, 0, 1), { url: 'https://example.com/x' })
    const block = meeting('Offsite', at(8), at(20))
    expect(isAllDay(allDay)).toBe(true)
    expect(isAllDay(block)).toBe(true)
    const s = traySchedule([allDay, block], now)
    expect(s.current).toBeUndefined()
    expect(trayMeetingTitle(s, now)).toBeUndefined()
    expect(s.today).toEqual([])
  })

  it('overlapping meetings: the one ending soonest is the current one', () => {
    const long = meeting('Workshop', at(9), at(11))
    const short = meeting('Sync', at(9, 30), at(10))
    const s = traySchedule([long, short], now)
    expect(s.current?.id).toBe('Sync')
    expect(trayMeetingTitle(s, now)).toBe('Sync • 12m left')
    // the other one still on is listed under Today
    expect(s.today.map(e => e.id)).toEqual(['Workshop'])
  })

  it('a long name is cut to TITLE_MAX characters with an ellipsis', () => {
    const long = meeting('Quarterly business review with the platform team', at(9, 30), at(9, 55))
    const cut = shortTitle(long)
    expect([...cut]).toHaveLength(TITLE_MAX)
    expect(cut.endsWith('…')).toBe(true)
    expect(trayMeetingTitle(traySchedule([long], now), now)).toBe(`${cut} • 7m left`)
    expect(shortTitle(meeting('Exactly twenty-eight chars!!', 0, 1))).toBe('Exactly twenty-eight chars!!')
  })

  it('privacy: with the name off, only the time', () => {
    expect(trayMeetingTitle(traySchedule([meeting('Board', at(9, 30), at(9, 55))], now), now, false)).toBe('7m left')
    expect(trayMeetingTitle(traySchedule([meeting('Board', at(10), at(11))], now), now, false)).toBe('in 12m')
  })

  it('minutes round up and never read 0', () => {
    const m = meeting('x', at(9), at(9, 55))
    expect(trayMeetingTitle(traySchedule([m], at(9, 54, 0) + 59_000), at(9, 54) + 59_000)).toBe('x • 1m left')
  })
})

describe('the menu', () => {
  it('a meeting on now: Ends in, the meeting with its times, then Next; Today and Tomorrow below', () => {
    const events = [
      meeting('SE Office Hours', at(9), at(9, 55), { url: 'https://meet.example.com/a' }),
      meeting('Customer call', at(12), at(12, 45)), meeting('Placeholder', at(12, 30), at(13, 30)),
      meeting('GROOMING', at(7, 0, 1), at(8, 0, 1)), meeting('Lunch', at(12, 15, 1), at(13, 15, 1)),
      meeting('Next week', at(9, 0, 3), at(10, 0, 3)),
    ]
    const items = scheduleItems(traySchedule(events, now), now, 'darwin')
    expect(items.map(i => i.id)).toEqual(['heading', 'event:SE Office Hours', 'event:Customer call', 'join',
      'sep', 'heading', 'event:Placeholder', 'sep', 'heading', 'event:GROOMING', 'event:Lunch'])
    expect(items[0]).toMatchObject({ label: 'Ends in 7m', enabled: false })
    expect(items[1]).toMatchObject({ label: 'SE Office Hours', enabled: true })
    expect(items[1].sublabel).toMatch(/^9:00\s?–\s?9:55\s?AM$/)
    expect(items[2].label).toBe('Next: Customer call at 12:00 PM')
    expect(items.filter(i => i.id === 'heading').map(i => i.label)).toEqual(['Ends in 7m', 'Today', 'Tomorrow'])
  })

  it('nothing on: Starts in and the next meeting; hours once it is an hour or more away', () => {
    const items = scheduleItems(traySchedule([meeting('Review', at(10), at(11))], now), now)
    expect(items.map(i => [i.id, i.label])).toEqual([['heading', 'Starts in 12m'], ['event:Review', 'Review']])
    expect(scheduleItems(traySchedule([meeting('Review', at(11, 3), at(12))], now), now)[0].label).toBe('Starts in 1h 15m')
    expect(duration(2 * 3600_000)).toBe('2h')
  })

  it('Windows and Linux: the times beside the name, no sublabel', () => {
    const [, item] = scheduleItems(traySchedule([meeting('Review', at(10), at(11))], now), now, 'win32')
    expect(item.sublabel).toBeUndefined()
    expect(item.label).toMatch(/^Review {2}10:00\s?–\s?11:00\s?AM$/)
  })

  it('the meeting being recorded is marked and offers Open note; no Join while recording', () => {
    const call = meeting('Call', at(9, 30), at(10), { url: 'https://meet.example.com/a', aliases: ['mac:1'] })
    const items = scheduleItems(traySchedule([call], now), now, 'darwin', { eventId: 'mac:1' })
    expect(items.map(i => i.id)).toEqual(['heading', 'event:Call', 'recording-note'])
    expect(items[1].sublabel).toMatch(/ · Recording$/)
    expect(items[2]).toMatchObject({ label: 'Open note', enabled: true })
    // recording something else: no mark, no Open note
    expect(scheduleItems(traySchedule([call], now), now, 'darwin', { eventId: 'other' }).map(i => i.id)).toEqual(['heading', 'event:Call'])
  })

  it('tomorrow only: no top section, Tomorrow heading first', () => {
    const items = scheduleItems(traySchedule([meeting('GROOMING', at(7, 0, 1), at(8, 0, 1))], now), now)
    expect(items.map(i => i.id)).toEqual(['heading', 'event:GROOMING'])
    expect(items[0].label).toBe('Tomorrow')
  })

  it('caps a day at six meetings and adds "N more"', () => {
    const today = Array.from({ length: 9 }, (_, i) => meeting(`m${i}`, at(13, i), at(13, i + 1)))
    const items = scheduleItems(traySchedule([meeting('first', at(10), at(11)), ...today], now), now)
    expect(items.filter(i => i.id.startsWith('event:') && i.id !== 'event:first')).toHaveLength(6)
    expect(items.at(-1)).toMatchObject({ id: 'more', label: '3 more' })
  })

  it('leaves out events with nobody else and no call link, and past ones', () => {
    const s = traySchedule([meeting('Focus', at(10), at(11), { attendees: [] }), meeting('Done', at(8), at(9))], now)
    expect(scheduleItems(s, now)).toEqual([])
  })
})

it('call links: http and https only', () => {
  const e = (url: string | null) => meeting('x', 0, 1, { url })
  expect(callLink(e(' https://meet.example.com/abc '))).toBe('https://meet.example.com/abc')
  expect(callLink(e('http://zoom.example.com/j/1'))).toBe('http://zoom.example.com/j/1')
  expect(callLink(e('javascript:alert(1)'))).toBeUndefined()
  expect(callLink(e('file:///etc/passwd'))).toBeUndefined()
  expect(callLink(e('not a url'))).toBeUndefined()
  expect(callLink(e(null))).toBeUndefined()
})
