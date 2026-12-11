import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ meeting: null as null | { id: string; title: string; eventId?: string }, paused: false, change: () => {}, recording: (_e: { t: string; code?: string }) => {}, language: () => {}, quit: () => {}, trays: [] as any[] }))
vi.mock('electron', () => ({
  app: { quit: vi.fn(), on: vi.fn((event: string, fn: () => void) => { if (event === 'will-quit') state.quit = fn }), getSystemLocale: vi.fn(() => 'en-US') },
  shell: { openExternal: vi.fn(async () => {}) },
  systemPreferences: { getUserDefault: vi.fn(() => false) },
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  Menu: { buildFromTemplate: (items: unknown) => items },
  nativeTheme: { get shouldUseDarkColors() { return false }, on: vi.fn(), off: vi.fn() },
  nativeImage: { createFromPath: (path: string) => ({ path, setTemplateImage: vi.fn() }) },
  Tray: class {
    on = vi.fn()
    destroy = vi.fn()
    setContextMenu = vi.fn()
    setTitle = vi.fn()
    setToolTip = vi.fn()
    setImage = vi.fn()
    image: any
    constructor(image: any) { this.image = image; state.trays.push(this) }
  },
}))
vi.mock('../src/main/meeting', () => ({ activeMeeting: () => state.meeting, onMeetingChange: (fn: () => void) => { state.change = fn } }))
vi.mock('../src/main/capture', () => ({ recordingPaused: () => state.paused, onRecordingEvent: (fn: typeof state.recording) => { state.recording = fn } }))
vi.mock('../src/shared/i18n', () => ({ language: () => 'en', t: (text: string, values?: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (_, k) => String(values?.[k] ?? '')), onLanguage: (fn: () => void) => { state.language = fn } }))
const quitByUser = vi.hoisted(() => vi.fn())
vi.mock('../src/main/quitByUser', () => ({ quitByUser }))
const basename = (p: string) => p.split(/[\\/]/).at(-1)
import { app, nativeTheme } from 'electron'
import { createTray } from '../src/main/tray'
import type { MicsView } from '../src/shared/types'

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() })
beforeEach(() => { vi.useFakeTimers(); state.trays = []; state.meeting = null; state.paused = false })
const actions = () => ({ open: vi.fn(), newNote: vi.fn(), stop: vi.fn(), pause: vi.fn(), ask: vi.fn(), settings: vi.fn(), openNote: vi.fn(), events: vi.fn(async () => [] as import('../src/main/calendar').CalEvent[]), event: vi.fn(async () => {}), recent: () => [], elapsed: () => 723000,
  mics: { read: vi.fn(async (): Promise<MicsView> => ({ devices: [], choice: null, using: null, defaultName: null })), setMic: vi.fn((_id: unknown) => true), onChange: vi.fn((_fn: () => void) => vi.fn()) },
})

it('builds native radio items and uses the shared setting for Auto and a device', async () => {
  const d = actions(), devices = [{ id: 'usb', name: 'USB microphone', isDefault: true }]
  let choice: string | null = null
  d.mics.read.mockImplementation(async () => ({ devices, choice, using: 'USB microphone', defaultName: 'USB microphone' }))
  d.mics.setMic.mockImplementation((id: unknown) => { choice = id as string | null; d.mics.onChange.mock.calls[0][0](); return true })
  const tray = createTray({ show: true, ...d })
  await tray.refreshMics()
  const menu = () => state.trays[0].setContextMenu.mock.lastCall[0].find((item: { label: string }) => item.label === 'Microphone').submenu
  expect(menu()[0]).toMatchObject({ label: 'Auto', sublabel: 'USB microphone', type: 'radio', checked: true, enabled: true })
  menu()[1].click()
  await vi.waitFor(() => expect(menu()[1].checked).toBe(true))
  expect(d.mics.setMic).toHaveBeenLastCalledWith('usb')
  expect(menu()[0].checked).toBe(false)
  menu()[0].click()
  await vi.waitFor(() => expect(menu()[0].checked).toBe(true))
  expect(d.mics.setMic).toHaveBeenLastCalledWith(null)
  expect(d.newNote).not.toHaveBeenCalled()
  expect(d.stop).not.toHaveBeenCalled()
  const off = d.mics.onChange.mock.results[0].value
  state.quit()
  expect(off).toHaveBeenCalledOnce()
})

it.each(['darwin', 'win32', 'linux'])('%s refreshes devices when its menu opens and ignores stale microphone reads', async os => {
  const d = actions(), tray = createTray({ show: true, os, ...d })
  await tray.refreshMics()
  let finish!: (view: MicsView) => void
  d.mics.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const old = tray.refreshMics()
  d.mics.read.mockResolvedValue({ devices: [{ id: 'usb', name: 'USB microphone', isDefault: true }], choice: 'usb', using: 'USB microphone', defaultName: 'USB microphone' })
  const icon = state.trays[0]
  icon.on.mock.calls.find(([event]: [string]) => event === (os === 'darwin' ? 'mouse-down' : 'right-click'))[1]()
  const menu = () => icon.setContextMenu.mock.lastCall[0].find((item: { label: string }) => item.label === 'Microphone').submenu
  await vi.waitFor(() => expect(menu()).toHaveLength(2))
  finish({ devices: [], choice: null, using: null, defaultName: null }); await old
  expect(menu()[1]).toMatchObject({ label: 'USB microphone', checked: true })
  d.mics.read.mockResolvedValue({ devices: [], choice: null, using: null, defaultName: null })
  d.mics.onChange.mock.calls[0][0]()
  await vi.waitFor(() => expect(menu()).toHaveLength(1))
  expect(menu()[0]).toMatchObject({ label: 'Auto', checked: true })
})

it('keeps microphone failures from interrupting other tray actions', async () => {
  const d = actions(), warning = vi.spyOn(console, 'warn').mockImplementation(() => {}), error = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const tray = createTray({ show: true, ...d })
    await tray.refreshMics()
    d.mics.read.mockRejectedValue(new Error('Unavailable'))
    await tray.refreshMics()
    expect(warning).toHaveBeenCalled()
    d.mics.setMic.mockImplementation(() => { throw new Error('Read-only settings') })
    tray.click('mic:usb')
    expect(error).toHaveBeenCalled()
    tray.click('open')
    expect(d.open).toHaveBeenCalledOnce()
    await Promise.resolve()
  } finally { warning.mockRestore(); error.mockRestore() }
})

it('creates by default, destroys immediately, and recreates with the current recording state', () => {
  const tray = createTray({ show: true, ...actions() })
  expect(state.trays).toHaveLength(1)
  tray.setVisible(false)
  tray.setVisible(false)
  expect(state.trays[0].destroy).toHaveBeenCalledTimes(1)
  state.meeting = { id: 'm1', title: 'Standup' }
  state.change(); state.language(); state.recording({ t: 'paused' })
  expect(state.trays).toHaveLength(1)
  tray.setVisible(true)
  tray.setVisible(true)
  expect(state.trays).toHaveLength(2)
  expect(state.trays[1].setTitle).toHaveBeenLastCalledWith('12:03', { fontType: 'monospacedDigit' })
  expect(state.trays[1].setContextMenu).toHaveBeenCalled()
})

it('Quit Yogurt is the person quitting, so an AI app won\'t start Yogurt again (#147)', () => {
  const tray = createTray({ show: true, ...actions() })
  tray.click('quit')
  expect(quitByUser).toHaveBeenCalledOnce()
  expect(app.quit).not.toHaveBeenCalled()
})

it('starts hidden and keeps menu hooks working during recording and pause', () => {
  const d = actions()
  const tray = createTray({ show: true, visible: false, ...d })
  expect(state.trays).toHaveLength(0)
  tray.click('open'); tray.click('new')
  expect(d.open).toHaveBeenCalledOnce(); expect(d.newNote).toHaveBeenCalledOnce()
  state.meeting = { id: 'm1', title: 'Standup' }; state.change()
  expect(tray.items()).toContain('Stop recording')
  tray.click('stop'); expect(d.stop).toHaveBeenCalledWith('m1')
  state.paused = true; state.recording({ t: 'paused' })
  expect(state.trays).toHaveLength(0)
  tray.setVisible(true)
  expect(state.trays[0].setTitle).toHaveBeenLastCalledWith('Paused', { fontType: 'monospacedDigit' })
  expect(state.trays[0].setToolTip).toHaveBeenLastCalledWith('Recording paused')
})

it('never creates a native icon in background tests, even when toggled on', () => {
  const d = actions()
  const tray = createTray({ show: false, ...d })
  tray.setVisible(false); tray.setVisible(true)
  expect(state.trays).toHaveLength(0)
  expect(tray.items()).toContain('Open Yogurt')
  tray.click('open'); expect(d.open).toHaveBeenCalledOnce()
})

it('updates the title each second and dispatches existing actions, including while hidden', async () => {
  const d = actions(), started = Date.now(), tray = createTray({ show: true, ...d, elapsed: () => Date.now() - started })
  state.meeting = { id: 'm1', title: 'Standup' }; state.change()
  state.trays[0].setTitle.mockClear()
  vi.advanceTimersByTime(3000)
  expect(state.trays[0].setTitle).toHaveBeenCalledTimes(3)
  expect(state.trays[0].setTitle).toHaveBeenLastCalledWith('0:03', { fontType: 'monospacedDigit' })
  tray.click('pause'); expect(d.pause).toHaveBeenLastCalledWith('m1', true)
  state.paused = true
  tray.click('pause'); expect(d.pause).toHaveBeenLastCalledWith('m1', false)
  tray.setVisible(false)
  tray.click('ask'); tray.click('settings'); tray.click('note:m1')
  expect(d.ask).toHaveBeenCalledOnce(); expect(d.settings).toHaveBeenCalledOnce(); expect(d.openNote).toHaveBeenCalledWith('m1')
  vi.advanceTimersByTime(3000)
  expect(state.trays).toHaveLength(1)
})

it('leaves the timer to the pill or notch while it is on screen, and takes it back at once when it is not (Y593)', () => {
  let shown = true
  const tray = createTray({ show: true, ...actions(), recordingIndicatorShown: () => shown })
  const icon = state.trays[0]
  state.meeting = { id: 'm1', title: 'Standup' }; state.change()
  vi.advanceTimersByTime(3000)
  expect(icon.setTitle).not.toHaveBeenCalledWith('12:03', expect.anything())
  expect(icon.setTitle).toHaveBeenLastCalledWith('', { fontType: 'monospacedDigit' })
  expect(basename(icon.image.path)).toBe('tray.png')
  expect(icon.setImage).not.toHaveBeenCalled()
  expect(icon.setToolTip).toHaveBeenLastCalledWith('Yogurt is recording')
  shown = false; tray.indicatorChanged()
  expect(icon.setTitle).toHaveBeenLastCalledWith('12:03', { fontType: 'monospacedDigit' })
  expect(basename(icon.setImage.mock.lastCall[0].path)).toBe('tray-titled.png')
  shown = true; tray.indicatorChanged()
  expect(icon.setTitle).toHaveBeenLastCalledWith('', { fontType: 'monospacedDigit' })
  expect(basename(icon.setImage.mock.lastCall[0].path)).toBe('tray.png')
  // paused: the notch shows the paused state, so the same rule
  state.paused = true; state.recording({ t: 'paused' })
  expect(icon.setTitle).toHaveBeenLastCalledWith('', { fontType: 'monospacedDigit' })
  expect(icon.setToolTip).toHaveBeenLastCalledWith('Recording paused')
  shown = false; tray.indicatorChanged()
  expect(icon.setTitle).toHaveBeenLastCalledWith('Paused', { fontType: 'monospacedDigit' })
})

it('refreshes calendar targets without letting an older read overwrite a newer one', async () => {
  const d = actions()
  const now = Date.now(), event = { id: 'event', title: 'Next call', start: now, end: now + 3600000, url: 'https://example.com', attendees: [] }
  const tray = createTray({ show: false, ...d })
  let finish!: (events: typeof event[]) => void
  d.events.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const old = tray.refreshCalendar()
  d.events.mockResolvedValue([event]); await tray.refreshCalendar()
  finish([]); await old
  expect(tray.items().slice(0, 2)).toEqual(['Ends in 1h', 'Next call'])
  tray.click('join'); expect(d.event).toHaveBeenLastCalledWith(event, true)
  state.meeting = { id: 'm1', title: 'Standup' }; state.change()
  tray.click('join'); expect(d.event).toHaveBeenCalledTimes(1)
})

it('Windows and Linux: a color icon that turns to the recording one, the time in the tooltip, and a click opens Yogurt', () => {
  const d = actions()
  const tray = createTray({ show: true, os: 'win32', ...d })
  const icon = state.trays[0]
  expect(basename(icon.image.path)).toBe('tray-color.png')
  expect(icon.image.setTemplateImage).not.toHaveBeenCalled()
  ;(icon.on.mock.calls.find((c: any[]) => c[0] === 'click')![1] as () => void)()
  expect(d.open).toHaveBeenCalledOnce()
  state.meeting = { id: 'm1', title: 'Standup' }; state.change()
  expect(basename(icon.setImage.mock.lastCall[0].path)).toBe('tray-recording.png')
  expect(icon.setTitle).not.toHaveBeenCalled()
  expect(icon.setToolTip).toHaveBeenLastCalledWith('● 12:03')
  vi.advanceTimersByTime(1000)
  expect(icon.setToolTip).toHaveBeenLastCalledWith('● 12:03')
  state.paused = true; state.recording({ t: 'paused' })
  expect(basename(icon.setImage.mock.lastCall[0].path)).toBe('tray-color.png')
  expect(tray.accelerators()).toEqual({ 'Settings…': 'Ctrl+,' })
})

it.each(['linux', 'win32'])('updates the visible %s icon on appearance and recording changes', os => {
  const theme = vi.mocked(nativeTheme)
  const appearance = vi.spyOn(theme, 'shouldUseDarkColors', 'get')
  appearance.mockReturnValue(true)
  try {
    const tray = createTray({ show: true, os, ...actions() })
    const icon = state.trays[0]
    const update = theme.on.mock.lastCall![1] as () => void
    expect(basename(icon.image.path)).toBe('tray-color-dark.png')
    state.meeting = { id: 'm1', title: 'Standup' }; state.change()
    expect(basename(icon.setImage.mock.lastCall[0].path)).toBe('tray-recording-dark.png')
    appearance.mockReturnValue(false); update()
    expect(basename(icon.setImage.mock.lastCall[0].path)).toBe('tray-recording.png')
    tray.setVisible(false)
    appearance.mockReturnValue(true); update()
    state.paused = true; tray.setVisible(true)
    expect(basename(state.trays[1].image.path)).toBe('tray-color-dark.png')
  } finally { appearance.mockRestore() }
})

it('Linux without a tray host (GNOME without its extension) says no icon is shown, so closing minimises', async () => {
  const tray = createTray({ show: true, os: 'linux', host: async () => false, ...actions() })
  expect(tray.shown()).toBe(true)
  await vi.waitFor(() => expect(tray.shown()).toBe(false))
  tray.setVisible(false)
  const mac = createTray({ show: true, ...actions() })
  expect(mac.shown()).toBe(true)
  mac.setVisible(false)
  expect(mac.shown()).toBe(false)
})

describe('Ole: the schedule in the menu bar', () => {
  const MIN = 60_000
  const meeting = (id: string, start: number, end: number, url: string | null = null) =>
    ({ id, title: id, start, end, url, attendees: [{ name: 'Dana', email: 'dana@example.com' }] })

  it('the title shows the next meeting within the hour, then the time left, every 30 seconds; nothing when none is near', async () => {
    const t0 = new Date(2026, 11, 4, 9, 48).getTime()
    vi.setSystemTime(t0)
    const d = actions()
    d.events.mockResolvedValue([meeting('Standup', t0 + 12 * MIN, t0 + 42 * MIN)])
    const tray = createTray({ show: true, ...d })
    await tray.refreshCalendar()
    const icon = state.trays[0]
    expect(icon.setTitle).toHaveBeenLastCalledWith('Standup in 12m', { fontType: 'monospacedDigit' })
    vi.advanceTimersByTime(12 * MIN)
    expect(icon.setTitle).toHaveBeenLastCalledWith('Standup • 30m left', { fontType: 'monospacedDigit' })
    vi.advanceTimersByTime(23 * MIN)
    expect(icon.setTitle).toHaveBeenLastCalledWith('Standup • 7m left', { fontType: 'monospacedDigit' })
    // over, and nothing else coming: just the icon, and the 30-second updates stop
    d.events.mockResolvedValue([])
    vi.advanceTimersByTime(8 * MIN)
    await tray.refreshCalendar()
    expect(icon.setTitle).toHaveBeenLastCalledWith('', { fontType: 'monospacedDigit' })
    icon.setTitle.mockClear()
    vi.advanceTimersByTime(59_000)
    expect(icon.setTitle).not.toHaveBeenCalled()
  })

  it('privacy: with the name turned off, only the time shows', async () => {
    const t0 = new Date(2026, 11, 4, 9, 48).getTime()
    vi.setSystemTime(t0)
    const d = actions()
    let name = true
    d.events.mockResolvedValue([meeting('Board review', t0 - 5 * MIN, t0 + 7 * MIN)])
    const tray = createTray({ show: true, showName: () => name, ...d })
    await tray.refreshCalendar()
    expect(state.trays[0].setTitle).toHaveBeenLastCalledWith('Board review • 7m left', { fontType: 'monospacedDigit' })
    name = false; tray.refresh()
    expect(state.trays[0].setTitle).toHaveBeenLastCalledWith('7m left', { fontType: 'monospacedDigit' })
    expect(state.trays[0].setToolTip).toHaveBeenLastCalledWith('¡ole! · 7m left')
  })

  it('recording keeps its timer beside the icon', async () => {
    const t0 = new Date(2026, 11, 4, 9, 48).getTime()
    vi.setSystemTime(t0)
    const d = actions()
    d.events.mockResolvedValue([meeting('Standup', t0 - 5 * MIN, t0 + 7 * MIN)])
    const tray = createTray({ show: true, ...d })
    await tray.refreshCalendar()
    state.meeting = { id: 'm1', title: 'Standup' }; state.change()
    expect(state.trays[0].setTitle).toHaveBeenLastCalledWith('12:03', { fontType: 'monospacedDigit' })
    vi.advanceTimersByTime(30_000)
    expect(state.trays[0].setTitle).toHaveBeenLastCalledWith('12:03', { fontType: 'monospacedDigit' })
  })

  it('a meeting opens its call link (http or https only); without one, its note; the recording meeting gets Open note', async () => {
    const t0 = new Date(2026, 11, 4, 9, 48).getTime()
    vi.setSystemTime(t0)
    const d = actions(), link = vi.fn()
    const call = meeting('Call', t0 - 5 * MIN, t0 + 30 * MIN, 'https://meet.example.com/abc')
    const plain = meeting('Review', t0 + 60 * MIN, t0 + 90 * MIN)
    const odd = meeting('Odd', t0 + 120 * MIN, t0 + 150 * MIN, 'javascript:alert(1)')
    d.events.mockResolvedValue([call, plain, odd])
    const tray = createTray({ show: false, link, ...d })
    await tray.refreshCalendar()
    tray.click('event:Call'); expect(link).toHaveBeenLastCalledWith('https://meet.example.com/abc')
    tray.click('event:Review'); expect(d.event).toHaveBeenLastCalledWith(plain, false)
    tray.click('event:Odd'); expect(d.event).toHaveBeenLastCalledWith(odd, false)
    expect(link).toHaveBeenCalledTimes(1)
    // recording the call on now: its item says so and Open note opens the recording's note
    state.meeting = { id: 'm1', title: 'Call', eventId: 'Call' }; state.change()
    const menu = tray.menu()
    const item = menu.find(i => i.id === 'event:Call')!
    expect(item.sublabel).toMatch(/Recording$/)
    expect(menu.map(i => i.id)).toContain('recording-note')
    expect(menu.map(i => i.label)).toContain('Next: Review at 10:48 AM')
    tray.click('recording-note'); expect(d.openNote).toHaveBeenLastCalledWith('m1')
    // while recording, another meeting without a link brings the app forward rather than starting a note
    d.event.mockClear()
    tray.click('event:Review'); expect(d.event).not.toHaveBeenCalled(); expect(d.open).toHaveBeenCalled()
  })

  it('the updater: Check for updates runs the existing check, Restart to update its install, never while recording', () => {
    const d = actions()
    const controls = { status: vi.fn(() => ({ version: '1.0.0', available: true, on: true, state: 'idle' as const })), check: vi.fn(), restart: vi.fn(() => true) }
    const tray = createTray({ show: false, updates: () => controls, ...d })
    expect(tray.items()).toEqual(expect.arrayContaining(['Yogurt 1.0.0', 'Check for updates']))
    tray.click('check-updates'); expect(controls.check).toHaveBeenCalledOnce()
    controls.status.mockReturnValue({ version: '1.0.0', available: true, on: true, state: 'ready', next: '1.0.1' } as never)
    expect(tray.items()).toContain('Restart to update to 1.0.1')
    tray.click('restart-update'); expect(controls.restart).toHaveBeenCalledOnce()
    state.meeting = { id: 'm1', title: 'Standup' }; state.change()
    tray.click('restart-update'); expect(controls.restart).toHaveBeenCalledOnce()
    expect(tray.menu().find(i => i.id === 'restart-update')?.enabled).toBe(false)
  })
})

it('keeps the recording warning available when the pill is hidden, through pause and until stop', () => {
  let pill = true
  const tray = createTray({ show: true, showNextMeeting: false, recordingIndicatorVisible: () => pill, ...actions() })
  state.meeting = { id: 'first', title: 'Review' }; state.change()
  const warning = 'Yogurt is falling behind. Some lines may be missing.'
  state.recording({ t: 'warn', code: 'falling-behind' })
  expect(tray.items()).not.toContain(warning)
  pill = false; tray.refresh()
  const menu = () => state.trays[0].setContextMenu.mock.lastCall[0] as { label: string; enabled: boolean }[]
  expect(menu()[1]).toMatchObject({ label: warning, enabled: false })
  for (const showNext of [true, false]) {
    tray.setShowNextMeeting(showNext)
    expect(tray.items()).toContain(warning)
    expect(state.trays[0].setTitle.mock.lastCall[0]).toBe('12:03')
  }
  state.paused = true; state.recording({ t: 'paused' })
  expect(tray.items()).toContain(warning)
  state.paused = false; state.recording({ t: 'paused' })
  expect(tray.items()).toContain(warning)
  state.meeting = null; state.change()
  expect(tray.items()).not.toContain(warning)
  state.meeting = { id: 'first', title: 'Review' }; state.change()
  expect(tray.items()).not.toContain(warning)
  state.recording({ t: 'warn', code: 'falling-behind' })
  expect(menu()[1]).toMatchObject({ label: warning, enabled: false })
})
