import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { formatTrayTime, hasTrayHost, nextTrayEvent, trayItems, trayLook, trayTitle, updateItems } from '../src/main/trayMenu'
import { traySchedule } from '../src/main/ole/yogurt/traySchedule'
import { setLanguage } from '../src/shared/i18n'
import { brand, PRODUCT_NAME } from '../src/shared/brand'
import type { MicsView } from '../src/shared/types'
const now = new Date(2026, 10, 9, 13).getTime()
const event = { id: 'event', title: 'Launch planning', start: now + 3600000, end: now + 7200000, attendees: [], url: 'https://example.com/call' }
const mics: MicsView = { choice: null, using: 'Built-in microphone', defaultName: 'Built-in microphone', devices: [
  { id: 'built-in', name: 'Built-in microphone', isDefault: true }, { id: 'usb', name: 'USB microphone', isDefault: false },
] }
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); setLanguage('en') })
afterEach(() => vi.useRealTimers())
it('idle has recording, the microphone, Ask, disabled empty Recent and navigation in the approved order', () => {
  const items = trayItems(null)
  expect(items.map(i => i.id)).toEqual(['new', 'sep', 'microphone', 'sep', 'ask', 'recent', 'sep', 'open', 'settings', 'sep', 'quit'])
  expect(items[0]).toMatchObject({ label: 'New recording', enabled: true })
  expect(items.find(i => i.id === 'recent')).toMatchObject({ enabled: false, submenu: [] })
  expect(items.find(i => i.id === 'settings')?.accelerator).toBe('Command+,')
})
it('Ole: the schedule sits above the usual items, with Join for the top meeting when it has a call link', () => {
  const items = trayItems(null, [], now, 'darwin', traySchedule([event], now))
  expect(items.map(i => i.id)).toEqual(['heading', 'event:event', 'join', 'sep', 'new', 'sep', 'microphone', 'sep', 'ask', 'recent', 'sep', 'open', 'settings', 'sep', 'quit'])
  expect(items[0].label).toBe('Starts in 1h')
  const personal = { ...event, url: null }
  expect(trayItems(null, [], now, 'darwin', traySchedule([personal], now)).map(i => i.id)).toEqual(['new', 'sep', 'microphone', 'sep', 'ask', 'recent', 'sep', 'open', 'settings', 'sep', 'quit'])
})
it('recording has pause and Stop; paused has Resume; neither shows Start', () => {
  for (const paused of [false, true]) {
    const items = trayItems({ title: 'Standup', paused })
    expect(items.map(i => i.id)).toEqual(['status', 'pause', 'stop', 'sep', 'microphone', 'sep', 'ask', 'open', 'recent', 'settings', 'sep', 'quit'])
    expect(items[0]).toMatchObject({ enabled: false, label: `${paused ? 'Paused' : 'Recording'} · Standup` })
    expect(items[1].label).toBe(paused ? 'Resume recording' : 'Pause recording')
    expect(items[2].label).toBe('Stop recording')
  }
})
it('the falling-behind warning sits under the recording status', () => {
  const items = trayItems({ title: 'Standup', fallingBehind: true })
  expect(items[1]).toMatchObject({ id: 'warning', enabled: false, label: brand('Yogurt is falling behind. Some lines may be missing.') })
})
it.each([null, { title: 'Notes', paused: false }, { title: 'Notes', paused: true }])('puts microphone choices after the recording group for %j', active => {
  const items = trayItems(active, [], now, 'darwin', undefined, undefined, mics)
  const at = items.findIndex(i => i.id === 'microphone')
  expect(items.slice(at - 2, at + 3).map(i => i.id)).toEqual([active ? 'stop' : 'new', 'sep', 'microphone', 'sep', 'ask'])
  expect(items[at]).toMatchObject({ label: 'Microphone', enabled: true, submenu: [
    { id: 'mic:', label: 'Auto', sublabel: 'Built-in microphone', checked: true, enabled: true },
    { id: 'mic:built-in', label: 'Built-in microphone', checked: false, enabled: true },
    { id: 'mic:usb', label: 'USB microphone', checked: false, enabled: true },
  ] })
})
it('checks only the chosen microphone and keeps Auto available without devices', () => {
  const choices = (view?: MicsView) => trayItems(null, [], now, 'darwin', undefined, undefined, view).find(i => i.id === 'microphone')!.submenu!
  expect(choices({ ...mics, choice: 'usb', using: 'USB microphone' }).filter(i => i.checked).map(i => i.id)).toEqual(['mic:usb'])
  expect(choices({ devices: [], choice: null, using: null, defaultName: null })).toEqual([
    { id: 'mic:', label: 'Auto', sublabel: undefined, checked: true, enabled: true },
  ])
  expect(choices()[0].enabled).toBe(false)
})
it.each(['win32', 'linux'])('%s keeps Auto’s resolved device in its label without native subtitles', os => {
  const auto = trayItems(null, [], now, os, undefined, undefined, mics).find(i => i.id === 'microphone')!.submenu![0]
  expect(auto).toMatchObject({ label: 'Auto · Built-in microphone', checked: true })
})
it('Recent keeps the last five by start, with reusable dates and note targets', () => {
  const recent = Array.from({ length: 7 }, (_, i) => ({ id: String(i), title: `Note ${i}`, startedAt: now - i * 86400000 })).reverse()
  const submenu = trayItems(null, recent).find(i => i.id === 'recent')!.submenu!
  expect(submenu).toHaveLength(5)
  expect(submenu[0]).toMatchObject({ id: 'note:0', label: 'Note 0 · Today' })
  expect(submenu[1].label).toBe('Note 1 · Yesterday')
  expect(submenu[4].label).toBe('Note 4 · Nov 5')
})
it('formats the running timer and names the paused state', () => {
  expect(trayTitle(null)).toBe('')
  expect(trayTitle({ elapsedMs: 723999, paused: false })).toBe('12:03')
  expect(trayTitle({ elapsedMs: 723999, paused: true })).toBe('Paused')
  expect(trayTitle({ elapsedMs: 3661000, paused: false })).toBe('1:01:01')
})
it("Yogurt's next-meeting helpers still read the calendar (Ole's menu uses its own schedule)", () => {
  const personal = { ...event, attendees: [], url: null }
  expect(nextTrayEvent([personal], now)).toBeUndefined()
  expect(nextTrayEvent([{ ...event, end: now }], now)).toBeUndefined()
  expect(nextTrayEvent([event, { ...event, id: 'live', start: now - 1000 }], now)?.id).toBe('live')
  const start = new Date(2026, 10, 20, 14, 30).getTime()
  expect(formatTrayTime(start, true, 'en-US@rg=eszzzz')).toBe('20 Nov 14:30')
  expect(formatTrayTime(start, false, 'en-US', false)).toBe('14:30')
})

describe('updates in the menu (Ole)', () => {
  const status = { version: '0.1.0-alpha.49', available: true, on: true, state: 'idle' as const, recording: false }
  it('the version, then Check for updates', () => {
    expect(updateItems(status)).toEqual([
      { id: 'version', label: `${PRODUCT_NAME} 0.1.0-alpha.49`, enabled: false },
      { id: 'check-updates', label: 'Check for updates', enabled: true },
    ])
    expect(updateItems({ ...status, state: 'error' })[1]).toMatchObject({ label: 'Check for updates', enabled: true })
  })
  it('checking, downloading and up to date read as disabled lines', () => {
    expect(updateItems({ ...status, state: 'checking' })[1]).toMatchObject({ label: 'Checking for updates…', enabled: false })
    expect(updateItems({ ...status, state: 'downloading', next: '0.1.0-alpha.50' })[1]).toMatchObject({ label: 'Downloading version 0.1.0-alpha.50…', enabled: false })
    expect(updateItems({ ...status, state: 'latest' })[1]).toMatchObject({ label: 'Latest version', enabled: false })
  })
  it('a downloaded version: Restart to update, disabled while a call records', () => {
    expect(updateItems({ ...status, state: 'ready', next: '0.1.0-alpha.50' })[1]).toEqual({ id: 'restart-update', label: 'Restart to update to 0.1.0-alpha.50', enabled: true })
    expect(updateItems({ ...status, state: 'ready', next: '0.1.0-alpha.50', recording: true })[1].enabled).toBe(false)
    // turned off in Settings, a version already downloaded can still be installed (Settings' Restart can too)
    expect(updateItems({ ...status, on: false, state: 'ready', next: '0.1.0-alpha.50' }).map(i => i.id)).toEqual(['version', 'restart-update'])
  })
  it('only the version while updates are off, or in a build that never updates (development, tests)', () => {
    expect(updateItems({ ...status, on: false }).map(i => i.id)).toEqual(['version'])
    expect(updateItems({ ...status, available: false }).map(i => i.id)).toEqual(['version'])
    expect(updateItems(undefined)).toEqual([])
  })
  it('sits above Quit, idle and while recording', () => {
    expect(trayItems(null, [], now, 'darwin', undefined, status).map(i => i.id).slice(-5)).toEqual(['sep', 'version', 'check-updates', 'sep', 'quit'])
    expect(trayItems({ title: 'Standup' }, [], now, 'darwin', undefined, { ...status, recording: true }).map(i => i.id).slice(-5)).toEqual(['sep', 'version', 'check-updates', 'sep', 'quit'])
  })
})

describe('Windows and Linux tray', () => {
  it('Settings shows Ctrl there and ⌘ on a Mac', () => {
    const settings = (os?: string) => trayItems(null, [], Date.now(), os).find(i => i.id === 'settings')?.accelerator
    expect([settings(), settings('darwin'), settings('win32'), settings('linux')]).toEqual(['Command+,', 'Command+,', 'Ctrl+,', 'Ctrl+,'])
  })
  it('a Mac keeps its template icon and timer title, the titled template beside a title', () => {
    expect(trayLook('darwin', null, 0)).toEqual({ icon: 'tray', template: true, title: '', tooltip: PRODUCT_NAME })
    expect(trayLook('darwin', { paused: false }, 723000)).toEqual({ icon: 'tray-titled', template: true, title: '12:03', tooltip: brand('Yogurt is recording') })
    expect(trayLook('darwin', { paused: true }, 723000)).toEqual({ icon: 'tray-titled', template: true, title: 'Paused', tooltip: 'Recording paused' })
    // Ole: the meeting on or within the hour takes the timer's place
    expect(trayLook('darwin', null, 0, 'Standup in 12m')).toEqual({ icon: 'tray-titled', template: true, title: 'Standup in 12m', tooltip: `${PRODUCT_NAME} · Standup in 12m` })
  })
  // Each tooltip change makes Electron's Linux tray send its whole menu again, and GNOME redraws an open menu: a clock in
  // the tooltip made the open menu blink every second while recording (#265). So the Linux tooltip doesn't tick.
  it('on Linux the tooltip of a running recording stays the same from second to second', () => {
    const at = (ms: number) => trayLook('linux', { paused: false }, ms).tooltip
    expect(new Set([at(723000), at(724000), at(3_600_000)]).size).toBe(1)
  })
  it('a Mac shows only the mark while the pill or notch shows the recording: one live timer on screen', () => {
    expect(trayLook('darwin', { paused: false, indicatorShown: true }, 723000)).toEqual({ icon: 'tray', template: true, title: '', tooltip: brand('Yogurt is recording') })
    expect(trayLook('darwin', { paused: true, indicatorShown: true }, 723000)).toEqual({ icon: 'tray', template: true, title: '', tooltip: 'Recording paused' })
    expect(trayLook('darwin', { paused: false, indicatorShown: false }, 723000).title).toBe('12:03')
    for (const os of ['win32', 'linux']) expect(trayLook(os, { paused: false, indicatorShown: true }, 723000)).toEqual(trayLook(os, { paused: false }, 723000))
  })
  it('elsewhere a color icon, a recording one while it records, and the time in the tooltip (no title there)', () => {
    for (const os of ['win32', 'linux']) {
      expect(trayLook(os, null, 0)).toEqual({ icon: 'tray-color', template: false, title: null, tooltip: PRODUCT_NAME })
      expect(trayLook(os, { paused: false }, 723000)).toEqual({ icon: 'tray-recording', template: false, title: null, tooltip: os === 'linux' ? brand('Yogurt is recording') : '● 12:03' })
      expect(trayLook(os, { paused: true }, 723000)).toEqual({ icon: 'tray-color', template: false, title: null, tooltip: 'Paused' })
    }
  })
  it('Linux has a tray only when a StatusNotifier host answers (GNOME needs its AppIndicator extension)', () => {
    expect(hasTrayHost('method return time=1 sender=org.freedesktop.DBus\n   boolean true\n')).toBe(true)
    expect(hasTrayHost('method return\n   boolean false\n')).toBe(false)
    expect(hasTrayHost('')).toBe(false)
  })
})
