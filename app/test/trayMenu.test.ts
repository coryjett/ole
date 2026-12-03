import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { AGENDA_LIMIT, currentTrayEvent, hasTrayHost, meetingTitle, minutesLeft, nextTrayEvent, TITLE_MAX, trayAgenda, trayItems, trayLook, trayTitle } from '../src/main/trayMenu'
import { setLanguage } from '../src/shared/i18n'
const now = new Date(2026, 10, 9, 13).getTime()
const event = { id: 'event', title: 'Launch planning', start: now + 3600000, end: now + 7200000, attendees: [], url: 'https://example.com/call' }
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); setLanguage('en') })
afterEach(() => vi.useRealTimers())
it('idle has recording, Ask, disabled empty Recent and navigation in the approved order', () => {
  const items = trayItems(null)
  expect(items.map(i => i.id)).toEqual(['new', 'ask', 'recent', 'sep', 'open', 'settings', 'sep', 'quit'])
  expect(items.find(i => i.id === 'recent')).toMatchObject({ enabled: false, submenu: [] })
  expect(items.find(i => i.id === 'settings')?.accelerator).toBe('Command+,')
})
it('shows only a current or later-today meeting-shaped event, with optional Join', () => {
  const personal = { ...event, attendees: [], url: null }
  expect(nextTrayEvent([personal], now)).toBeUndefined()
  expect(nextTrayEvent([{ ...event, start: now + 86400000 }], now)).toBeUndefined()
  expect(nextTrayEvent([{ ...event, end: now }], now)).toBeUndefined()
  expect(nextTrayEvent([event, { ...event, id: 'live', start: now - 1000 }], now)?.id).toBe('live')
  expect(trayItems(null, event).slice(0, 2).map(i => i.id)).toEqual(['next', 'join'])
  expect(trayItems(null, event)[0].label).toBe('Launch planning · 2:00 PM')
  const live = { ...event, start: now - 1000, url: null, attendees: [{ name: 'Dana', email: 'dana@example.com' }] }
  expect(trayItems(null, live)[0].label).toBe('Now · Launch planning')
  expect(trayItems(null, live).some(i => i.id === 'join')).toBe(false)
})
it('recording has pause and Finish; paused has Resume; neither shows next meeting or Start', () => {
  for (const paused of [false, true]) {
    const items = trayItems({ title: 'Standup', paused }, event)
    expect(items.map(i => i.id)).toEqual(['status', 'pause', 'stop', 'sep', 'ask', 'open', 'recent', 'settings', 'sep', 'quit'])
    expect(items[0]).toMatchObject({ enabled: false, label: `${paused ? 'Paused' : 'Recording'} · Standup` })
    expect(items[1].label).toBe(paused ? 'Resume recording' : 'Pause recording')
    expect(items[2].label).toBe('Finish recording')
  }
})
it('Recent keeps the last five by start, with reusable dates and note targets', () => {
  const recent = Array.from({ length: 7 }, (_, i) => ({ id: String(i), title: `Note ${i}`, startedAt: now - i * 86400000 })).reverse()
  const submenu = trayItems(null, undefined, recent).find(i => i.id === 'recent')!.submenu!
  expect(submenu).toHaveLength(5)
  expect(submenu[0]).toMatchObject({ id: 'note:0', label: 'Note 0 · Today' })
  expect(submenu[1].label).toBe('Note 1 · Yesterday')
  expect(submenu[4].label).toBe('Note 4 · Nov 5')
})
it('formats recording time, paused time, long recordings and idle', () => {
  expect(trayTitle(null)).toBe('')
  expect(trayTitle({ elapsedMs: 723999, paused: false })).toBe('● 12:03')
  expect(trayTitle({ elapsedMs: 723999, paused: true })).toBe('12:03')
  expect(trayTitle({ elapsedMs: 3661000, paused: false })).toBe('● 1:01:01')
})

describe('menu bar agenda (#186)', () => {
  const at = (h: number, m = 0, days = 0) => new Date(2026, 10, 9 + days, h, m).getTime()
  const meeting = (id: string, start: number, end: number, extra: object = {}) =>
    ({ id, title: id, start, end, attendees: [{ name: 'Dana', email: 'dana@example.com' }], url: null, ...extra })

  it('splits the rest of today after the next meeting, and tomorrow, leaving out non-meetings and past ones', () => {
    const events = [
      meeting('done', at(9), at(10)), meeting('next', at(14), at(15)), meeting('later', at(16), at(17)),
      { ...meeting('lunch', at(18), at(19)), attendees: [] }, meeting('tomorrow', at(9, 0, 1), at(10, 0, 1)), meeting('later still', at(9, 0, 2), at(10, 0, 2)),
    ]
    const agenda = trayAgenda(events, now)
    expect(agenda.today.map(e => e.id)).toEqual(['later'])
    expect(agenda.tomorrow.map(e => e.id)).toEqual(['tomorrow'])
  })

  it('idle menu: the next meeting, then Today and Tomorrow sections, then the usual items', () => {
    const next = meeting('Standup', at(14), at(15), { url: 'https://example.com/a' })
    const items = trayItems(null, next, [], now, 'darwin', { today: [meeting('Review', at(16), at(17))], tomorrow: [meeting('Grooming', at(7, 0, 1), at(8, 0, 1))] })
    expect(items.map(i => i.id)).toEqual(['next', 'join', 'sep', 'heading', 'event:Review', 'sep', 'heading', 'event:Grooming', 'sep',
      'new', 'ask', 'recent', 'sep', 'open', 'settings', 'sep', 'quit'])
    expect(items.filter(i => i.id === 'heading').map(i => i.label)).toEqual(['Today', 'Tomorrow'])
    expect(items.filter(i => i.id === 'heading').every(i => !i.enabled)).toBe(true)
    expect(items.find(i => i.id === 'event:Review')!.label).toBe('4:00 PM  Review')
  })

  it('a meeting on now shows its times and the minutes left under its name', () => {
    const live = meeting('Office hours', at(12), at(13, 7))
    const items = trayItems(null, live, [], now)
    expect(items[0].label).toBe('Now · Office hours')
    expect(items[1]).toMatchObject({ id: 'heading', enabled: false })
    expect(items[1].label).toMatch(/12:00.*1:07\s?PM · 7 min left$/)
  })

  it('caps a day at AGENDA_LIMIT meetings and adds "N more"', () => {
    const today = Array.from({ length: AGENDA_LIMIT + 3 }, (_, i) => meeting(`m${i}`, at(15, i), at(15, i + 1)))
    const items = trayItems(null, undefined, [], now, 'darwin', { today, tomorrow: [] })
    expect(items.filter(i => i.id.startsWith('event:'))).toHaveLength(AGENDA_LIMIT)
    expect(items.find(i => i.id === 'more')).toMatchObject({ label: '3 more', enabled: true })
  })

  it('no agenda leaves the idle menu as it was', () => {
    expect(trayItems(null, undefined, [], now, 'darwin', { today: [], tomorrow: [] }).map(i => i.id))
      .toEqual(['new', 'ask', 'recent', 'sep', 'open', 'settings', 'sep', 'quit'])
  })

  it('minutes left round up and never read 0', () => {
    const m = meeting('x', at(12), at(13, 7))
    expect(minutesLeft(m, at(13, 0))).toBe(7)
    expect(minutesLeft(m, at(13, 0) + 1000)).toBe(7)
    expect(minutesLeft(m, at(13, 6) + 59_000)).toBe(1)
    expect(minutesLeft(m, at(13, 7))).toBe(1)
  })

  it('the menu bar title: the meeting on now and its minutes left, a long name cut', () => {
    expect(currentTrayEvent([meeting('later', at(14), at(15))], now)).toBeUndefined()
    const on = meeting('SE Office Hours', at(12), at(13, 7))
    expect(currentTrayEvent([on], now)?.id).toBe('SE Office Hours')
    expect(meetingTitle(on, now)).toBe('SE Office Hours · 7 min left')
    const long = meetingTitle({ ...on, title: 'A very long meeting name that goes on and on' }, now)
    expect(long.split(' · ')[0]).toHaveLength(TITLE_MAX)
    expect(long.split(' · ')[0].endsWith('…')).toBe(true)
  })

  it('the title shows the meeting only while nothing records; recording keeps the timer', () => {
    const title = 'Standup · 7 min left'
    expect(trayLook('darwin', null, 0, title)).toMatchObject({ title, tooltip: `¡ole! · ${title}` })
    expect(trayLook('darwin', { paused: false }, 723000, title)).toMatchObject({ title: '● 12:03', tooltip: '¡ole! is recording' })
    expect(trayLook('win32', null, 0, title)).toMatchObject({ title: null, tooltip: `¡ole! · ${title}` })
    expect(trayLook('darwin', null, 0)).toMatchObject({ title: '', tooltip: '¡ole!' })
  })
})

describe('Windows and Linux tray', () => {
  it('Settings shows Ctrl there and ⌘ on a Mac', () => {
    const settings = (os?: string) => trayItems(null, undefined, [], Date.now(), os).find(i => i.id === 'settings')?.accelerator
    expect([settings(), settings('darwin'), settings('win32'), settings('linux')]).toEqual(['Command+,', 'Command+,', 'Ctrl+,', 'Ctrl+,'])
  })
  it('a Mac keeps its template icon and timer title', () => {
    expect(trayLook('darwin', null, 0)).toEqual({ icon: 'tray', template: true, title: '', tooltip: '¡ole!' })
    expect(trayLook('darwin', { paused: false }, 723000)).toEqual({ icon: 'tray', template: true, title: '● 12:03', tooltip: '¡ole! is recording' })
    expect(trayLook('darwin', { paused: true }, 723000)).toEqual({ icon: 'tray', template: true, title: '12:03', tooltip: 'Recording paused' })
  })
  it('elsewhere a color icon, a recording one while it records, and the time in the tooltip (no title there)', () => {
    for (const os of ['win32', 'linux']) {
      expect(trayLook(os, null, 0)).toEqual({ icon: 'tray-color', template: false, title: null, tooltip: '¡ole!' })
      expect(trayLook(os, { paused: false }, 723000)).toEqual({ icon: 'tray-recording', template: false, title: null, tooltip: '¡ole! is recording · 12:03' })
      expect(trayLook(os, { paused: true }, 723000)).toEqual({ icon: 'tray-color', template: false, title: null, tooltip: 'Recording paused · 12:03' })
    }
  })
  it('Linux has a tray only when a StatusNotifier host answers (GNOME needs its AppIndicator extension)', () => {
    expect(hasTrayHost('method return time=1 sender=org.freedesktop.DBus\n   boolean true\n')).toBe(true)
    expect(hasTrayHost('method return\n   boolean false\n')).toBe(false)
    expect(hasTrayHost('')).toBe(false)
  })
})
