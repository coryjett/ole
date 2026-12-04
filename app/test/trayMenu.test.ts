import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { hasTrayHost, trayItems, trayLook, trayTitle, updateItems } from '../src/main/trayMenu'
import { traySchedule } from '../src/main/ole/yogurt/traySchedule'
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
it('the schedule sits above the usual items, with Join for the top meeting when it has a call link', () => {
  const items = trayItems(null, [], now, 'darwin', traySchedule([event], now))
  expect(items.map(i => i.id)).toEqual(['heading', 'event:event', 'join', 'sep', 'new', 'ask', 'recent', 'sep', 'open', 'settings', 'sep', 'quit'])
  expect(items[0].label).toBe('Starts in 1h')
  const personal = { ...event, url: null }
  expect(trayItems(null, [], now, 'darwin', traySchedule([personal], now)).map(i => i.id)).toEqual(['new', 'ask', 'recent', 'sep', 'open', 'settings', 'sep', 'quit'])
})
it('recording has pause and Finish; paused has Resume; neither shows next meeting or Start', () => {
  for (const paused of [false, true]) {
    const items = trayItems({ title: 'Standup', paused })
    expect(items.map(i => i.id)).toEqual(['status', 'pause', 'stop', 'sep', 'ask', 'open', 'recent', 'settings', 'sep', 'quit'])
    expect(items[0]).toMatchObject({ enabled: false, label: `${paused ? 'Paused' : 'Recording'} · Standup` })
    expect(items[1].label).toBe(paused ? 'Resume recording' : 'Pause recording')
    expect(items[2].label).toBe('Finish recording')
  }
})
it('Recent keeps the last five by start, with reusable dates and note targets', () => {
  const recent = Array.from({ length: 7 }, (_, i) => ({ id: String(i), title: `Note ${i}`, startedAt: now - i * 86400000 })).reverse()
  const submenu = trayItems(null, recent).find(i => i.id === 'recent')!.submenu!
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

describe('updates in the menu (Ole)', () => {
  const status = { version: '0.1.0-alpha.49', available: true, on: true, state: 'idle' as const, recording: false }
  it('the version, then Check for updates', () => {
    expect(updateItems(status)).toEqual([
      { id: 'version', label: '¡ole! 0.1.0-alpha.49', enabled: false },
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
