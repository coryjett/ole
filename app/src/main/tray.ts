import { app, Menu, nativeImage, nativeTheme, powerMonitor, shell, Tray, type MenuItemConstructorOptions } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { activeMeeting, onMeetingChange } from './meeting'
import { execFile } from 'node:child_process'
import { hasTrayHost, trayItems, trayLook, type TrayItem } from './trayMenu'
import { onLanguage } from '../shared/i18n'
import { onRecordingEvent, recordingPaused } from './capture'
import { matchesEvent, type CalEvent } from './calendar'
import { quitByUser } from './quitByUser'
import type { hookMics } from './mics'
import type { MicsView, UpdateStatus } from '../shared/types'
import { callLink, nearSomething, nextToday, trayMeetingTitle, traySchedule } from './ole/yogurt/traySchedule'

function iconPath(name = 'tray'): string {
  const candidates = [
    process.resourcesPath && join(process.resourcesPath, `${name}.png`),
    join(__dirname, `../../resources/${name}.png`),
  ].filter((x): x is string => !!x)
  return candidates.find((c) => existsSync(c)) ?? candidates.at(-1)!
}

/** Linux: is there a tray (a StatusNotifier host) to show the icon in? GNOME has one only with its AppIndicator extension. */
export const linuxTrayHost = (): Promise<boolean> => new Promise((done) => {
  execFile('dbus-send', ['--session', '--print-reply', '--dest=org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus.NameHasOwner', 'string:org.kde.StatusNotifierWatcher'],
    { timeout: 3000 }, (error, stdout) => done(!error && hasTrayHost(stdout)))
})

/**
 * Yogurt in the menu bar (the notification area on Windows, the tray on Linux): it keeps running there with its window closed, so it still notices calls.
 * The menu says what is recording. Tests run without it on screen (show: false) and read the menu through items().
 */
export function createTray(d: { show: boolean; visible?: boolean; showNextMeeting?: boolean; recordingIndicatorVisible?(): boolean
  /** Yogurt's pill or notch is on screen now (widget.onScreen): a Mac's menu bar then leaves the timer to it */
  recordingIndicatorShown?(): boolean; open(): void; newNote(): void; stop(id: string): void
  pause(id: string, paused: boolean): void; ask(): void; settings(): void; openNote(id: string): void
  events(): Promise<CalEvent[]>; event(event: CalEvent, join: boolean): void | Promise<void>
  recent(): { id: string; title: string; startedAt: number }[]; elapsed(): number; now?: () => number
  mics: ReturnType<typeof hookMics>
  /** the computer: a Mac's template icon and timer title, a colour icon elsewhere */
  os?: string
  /** Linux: whether a tray host is there to show the icon */
  host?: () => Promise<boolean>
  /** Ole: the meeting's name beside the icon (Settings > Ole); on unless it says false */
  showName?: () => boolean
  /** Ole: a meeting's call link (http or https only); the browser or call app by default */
  link?: (url: string) => void
  /** Ole: the updater (updates.ts), once it is hooked */
  updates?: () => { status(): UpdateStatus; check(): void; restart(): boolean } | undefined
}) {
  const os = d.os ?? 'darwin'
  let visible = d.visible !== false, hosted = true, iconName = ''
  let showNextMeeting = d.showNextMeeting !== false
  let lastTitle: string | undefined, lastTooltip: string | undefined
  let clock: NodeJS.Timeout | undefined
  let tray: Tray | undefined
  let items: TrayItem[] = []
  let events: CalEvent[] = []
  let mics: MicsView | undefined, micRevision = 0
  let fallingBehindId: string | undefined
  const now = d.now ?? Date.now
  const link = d.link ?? ((url: string) => { void shell.openExternal(url).catch(error => console.error('Menu bar call link failed', error)) })
  const eventAction = (event: CalEvent, join: boolean) => { void Promise.resolve(d.event(event, join)).catch(error => console.error('Menu bar event action failed', error)) }
  // Ole: the schedule in the menu (ole/yogurt/traySchedule.ts) replaces Yogurt's next meeting; showNextMeeting off hides it
  const schedule = (at = now()) => traySchedule(showNextMeeting ? events : [], at)
  const act = (id: TrayItem['id']) => {
    const m = activeMeeting()
    if (id === 'open') d.open()
    else if (id === 'new' && !m) d.newNote()
    else if (id === 'ask') d.ask()
    else if (id === 'settings') d.settings()
    else if (id.startsWith('note:')) d.openNote(id.slice(5))
    else if (id.startsWith('mic:')) {
      try { if (!d.mics.setMic(id.slice(4) || null)) void refreshMics() }
      catch (error) { console.error('Menu bar microphone change failed', error); void refreshMics() }
    }
    else if (id === 'join' && !m) {
      const s = schedule()
      const event = s.current ?? nextToday(s, now())
      if (event) eventAction(event, true)
    }
    // Ole: a meeting in the menu opens its call link; without one, Yogurt comes forward on its note (the recording's own
    // note while it records, just the window for another meeting then). "N more" opens Yogurt
    else if (id.startsWith('event:')) {
      const event = events.find(e => e.id === id.slice(6))
      const url = event && callLink(event)
      if (!event) return
      if (url) link(url)
      else if (m && matchesEvent(event, m.eventId ?? null)) d.openNote(m.id)
      else if (m) d.open()
      else eventAction(event, false)
    }
    else if (id === 'recording-note' && m) d.openNote(m.id)
    else if (id === 'check-updates') d.updates?.()?.check()
    else if (id === 'restart-update' && !m) d.updates?.()?.restart()
    else if (id === 'more') d.open()
    else if (id === 'pause' && m) d.pause(m.id, !recordingPaused(m.id))
    else if (id === 'stop' && m) d.stop(m.id)
    else if (id === 'quit') quitByUser()
  }
  // Ole: not recording, the meeting on now or within the hour beside the icon (traySchedule's trayMeetingTitle)
  const look = (m: ReturnType<typeof activeMeeting>, at = now()) =>
    trayLook(os, m ? { paused: recordingPaused(m.id), indicatorShown: !!d.recordingIndicatorShown?.() } : null, m ? d.elapsed() : 0,
      m ? undefined : trayMeetingTitle(schedule(at), at, d.showName?.() !== false))
  const themedIcon = (name: string) => os !== 'darwin' && nativeTheme.shouldUseDarkColors ? name + '-dark' : name
  const image = (name: string) => {
    const icon = nativeImage.createFromPath(iconPath(name))
    if (os === 'darwin') icon.setTemplateImage(true)
    return icon
  }
  const updateLook = () => {
    if (!tray) return
    const m = activeMeeting(), at = now()
    const l = look(m, at)
    const name = themedIcon(l.icon)
    if (name !== iconName) { tray.setImage(image(name)); iconName = name }
    if (l.title !== null && l.title !== lastTitle) { tray.setTitle(l.title, { fontType: 'monospacedDigit' }); lastTitle = l.title }
    if (l.tooltip !== lastTooltip) { tray.setToolTip(l.tooltip); lastTooltip = l.tooltip }
  }
  const template = (list: TrayItem[]): MenuItemConstructorOptions[] => list.map(i => i.id === 'sep' ? { type: 'separator' }
    : { label: i.label, sublabel: i.sublabel, enabled: i.enabled, accelerator: i.accelerator, ...(i.checked === undefined ? {} : { type: 'radio', checked: i.checked }),
      ...(i.submenu ? { submenu: template(i.submenu) } : { click: () => act(i.id) }) })
  // Ole: every 30 seconds while a meeting is on or one starts within the hour; stopped otherwise
  let near: ReturnType<typeof setInterval> | undefined
  const watchNear = () => {
    const on = nearSomething(schedule(), now())
    if (on && !near) { near = setInterval(refresh, 30_000); near.unref?.() }
    else if (!on && near) { clearInterval(near); near = undefined }
  }
  const refresh = () => {
    const m = activeMeeting()
    const paused = !!m && recordingPaused(m.id)
    if (tray && m && !paused) clock ??= setInterval(updateLook, 1000).unref()
    else { clearInterval(clock); clock = undefined }
    const at = now()
    if (m?.id !== fallingBehindId) fallingBehindId = undefined
    const fallingBehind = !!m && fallingBehindId === m.id && d.recordingIndicatorVisible?.() === false
    const status = d.updates?.()?.status()
    items = trayItems(m ? { id: m.id, title: m.title, paused, eventId: m.eventId, fallingBehind } : null, d.recent(), at, os, showNextMeeting ? schedule(at) : undefined,
      status ? { ...status, recording: !!m } : undefined, mics)
    watchNear()
    if (!tray) return
    tray.setContextMenu(Menu.buildFromTemplate(template(items)))
    updateLook()
  }
  const refreshMics = async () => {
    const revision = ++micRevision
    try {
      const result = await d.mics.read()
      if (revision === micRevision) { mics = result; refresh() }
    } catch (error) { console.warn('Menu bar microphones unavailable', error) }
  }
  const refreshMenu = () => { refresh(); if (tray) void refreshMics() }
  const setVisible = (on: boolean) => {
    visible = on
    if (!on || !d.show) {
      tray?.destroy()
      tray = undefined
      lastTitle = lastTooltip = undefined
    } else if (!tray) {
      iconName = themedIcon(look(activeMeeting()).icon)
      tray = new Tray(image(iconName))
      tray.on('mouse-down', refreshMenu)
      if (os !== 'darwin') tray.on('right-click', refreshMenu)
      // Windows: a left click opens Yogurt and a right click shows the menu (Linux trays mostly show the menu)
      if (os !== 'darwin') tray.on('click', () => d.open())
    }
    refreshMenu()
  }
  let calendarRevision = 0
  const refreshCalendar = async () => {
    const revision = ++calendarRevision
    try {
      const result = await d.events()
      if (revision === calendarRevision) { events = result; refresh() }
    } catch (error) {
      if (revision === calendarRevision) { events = []; refresh() }
      console.warn('Menu bar calendar unavailable', error)
    }
  }
  const offMics = d.mics.onChange(() => { if (tray) void refreshMics() })
  void d.host?.().then((yes) => {
    hosted = yes
    if (!yes) console.warn('TRAY no tray host here (GNOME needs the AppIndicator extension): closing the window minimises it')
  })
  let calendar: NodeJS.Timeout
  const tick = () => {
    clearTimeout(calendar)
    calendar = setTimeout(tick, 60_000 - now() % 60_000).unref()
    updateLook()
    if (tray) void refreshMics()
    void refreshCalendar()
  }
  tick()
  setVisible(visible)
  powerMonitor.on('resume', tick)
  if (os !== 'darwin') nativeTheme.on('updated', updateLook)
  app.on('will-quit', () => {
    clearInterval(clock); clearTimeout(calendar); if (near) clearInterval(near); powerMonitor.off('resume', tick)
    offMics(); micRevision++
    if (os !== 'darwin') nativeTheme.off('updated', updateLook)
  })
  onMeetingChange(refresh)
  onLanguage(refresh)
  onRecordingEvent((e) => {
    if (e.t === 'paused') refresh()
    if (e.t === 'warn' && e.code === 'falling-behind' && !fallingBehindId) {
      fallingBehindId = activeMeeting()?.id
      if (fallingBehindId && d.recordingIndicatorVisible?.() === false) refresh()
    }
  })
  return {
    setVisible, setShowNextMeeting: (on: boolean) => { showNextMeeting = on; refresh() },
    refresh, refreshCalendar, refreshMics, items: () => { refresh(); return items.map((i) => i.label) },
    /** the pill or notch came on or went off screen: the title and icon only, so an open menu isn't rebuilt */
    indicatorChanged: updateLook,
    click: act,
    /** for tests: the menu as built, sublabels included */
    menu: () => { refresh(); return items },
    /** whether the person can see the icon (on in Settings, and a tray to show it in): closing hides the window only then */
    shown: () => visible && hosted,
    /** for tests: each item's shortcut */
    accelerators: () => Object.fromEntries(items.filter((i) => i.accelerator).map((i) => [i.label, i.accelerator])),
  }
}
