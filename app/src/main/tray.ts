import { app, Menu, nativeImage, shell, Tray, type MenuItemConstructorOptions } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { activeMeeting, onMeetingChange } from './meeting'
import { execFile } from 'node:child_process'
import { hasTrayHost, trayItems, trayLook, type TrayItem } from './trayMenu'
import { onLanguage } from '../shared/i18n'
import { onRecordingEvent, recordingPaused } from './capture'
import { matchesEvent, type CalEvent } from './calendar'
import type { UpdateStatus } from '../shared/types'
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
export function createTray(d: { show: boolean; visible?: boolean; open(): void; newNote(): void; stop(id: string): void
  pause(id: string, paused: boolean): void; ask(): void; settings(): void; openNote(id: string): void
  events(): Promise<CalEvent[]>; event(event: CalEvent, join: boolean): Promise<void>
  recent(): { id: string; title: string; startedAt: number }[]; elapsed(): number; now?: () => number
  /** the computer: a Mac's template icon and timer title, a color icon elsewhere */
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
  let tray: Tray | undefined
  let items: TrayItem[] = []
  let events: CalEvent[] = []
  const now = d.now ?? Date.now
  const link = d.link ?? ((url: string) => { void shell.openExternal(url).catch(error => console.error('Menu bar call link failed', error)) })
  const eventAction = (event: CalEvent, join: boolean) => void d.event(event, join).catch(error => console.error('Menu bar event action failed', error))
  const act = (id: TrayItem['id']) => {
    const m = activeMeeting()
    if (id === 'open') d.open()
    else if (id === 'new' && !m) d.newNote()
    else if (id === 'ask') d.ask()
    else if (id === 'settings') d.settings()
    else if (id.startsWith('note:')) d.openNote(id.slice(5))
    else if (id === 'join' && !m) {
      const s = traySchedule(events, now())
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
    else if (id === 'quit') app.quit()
  }
  const look = () => {
    const m = activeMeeting()
    const meeting = m ? undefined : trayMeetingTitle(traySchedule(events, now()), now(), d.showName?.() !== false)
    return trayLook(os, m ? { paused: recordingPaused(m.id) } : null, d.elapsed(), meeting)
  }
  const image = (name: string) => {
    const icon = nativeImage.createFromPath(iconPath(name))
    if (os === 'darwin') icon.setTemplateImage(true)
    return icon
  }
  // each second while recording: the timer beside a Mac's icon, the tooltip elsewhere
  const title = () => {
    const l = look()
    if (l.title !== null) tray?.setTitle(l.title, { fontType: 'monospacedDigit' })
    else tray?.setToolTip(l.tooltip)
  }
  const template = (list: TrayItem[]): MenuItemConstructorOptions[] => list.map(i => i.id === 'sep' ? { type: 'separator' }
    : { label: i.label, enabled: i.enabled, accelerator: i.accelerator, ...(i.sublabel ? { sublabel: i.sublabel } : {}), ...(i.submenu ? { submenu: template(i.submenu) } : { click: () => act(i.id) }) })
  // Ole: every 30 seconds while a meeting is on or one starts within the hour; stopped otherwise
  let near: ReturnType<typeof setInterval> | undefined
  const watchNear = () => {
    const on = nearSomething(traySchedule(events, now()), now())
    if (on && !near) { near = setInterval(refresh, 30_000); near.unref?.() }
    else if (!on && near) { clearInterval(near); near = undefined }
  }
  const refresh = () => {
    const m = activeMeeting()
    const paused = !!m && recordingPaused(m.id)
    const status = d.updates?.()?.status()
    items = trayItems(m ? { id: m.id, title: m.title, paused, eventId: m.eventId } : null, d.recent(), now(), os, traySchedule(events, now()),
      status ? { ...status, recording: !!m } : undefined)
    watchNear()
    if (!tray) return
    tray.setContextMenu(Menu.buildFromTemplate(template(items)))
    const l = look()
    if (l.icon !== iconName) { tray.setImage(image(l.icon)); iconName = l.icon }
    title()
    tray.setToolTip(l.tooltip)
  }
  const setVisible = (on: boolean) => {
    visible = on
    if (!on || !d.show) {
      tray?.destroy()
      tray = undefined
    } else if (!tray) {
      iconName = look().icon
      tray = new Tray(image(iconName))
      tray.on('mouse-down', refresh)
      // Windows: a left click opens Yogurt and a right click shows the menu (Linux trays mostly show the menu)
      if (os !== 'darwin') tray.on('click', () => d.open())
    }
    refresh()
  }
  let calendarRevision = 0
  const refreshCalendar = async () => {
    const revision = ++calendarRevision
    try {
      const result = await d.events()
      if (revision === calendarRevision) { events = result; refresh() }
    } catch (error) { console.warn('Menu bar calendar unavailable', error) }
  }
  setVisible(visible)
  void d.host?.().then((yes) => {
    hosted = yes
    if (!yes) console.warn('TRAY no tray host here (GNOME needs the AppIndicator extension): closing the window minimises it')
  })
  void refreshCalendar()
  const clock = setInterval(() => { if (tray && activeMeeting()) title() }, 1000)
  // each minute: the calendar again (Ole: a meeting coming within the hour starts the 30-second title updates)
  const calendar = setInterval(() => void refreshCalendar(), 60_000)
  clock.unref(); calendar.unref()
  app.on('will-quit', () => { clearInterval(clock); clearInterval(calendar); if (near) clearInterval(near) })
  onMeetingChange(refresh)
  onLanguage(refresh)
  onRecordingEvent((e) => { if (e.t === 'paused') refresh() })
  return {
    setVisible, refreshCalendar, items: () => { refresh(); return items.map((i) => i.label) }, click: act,
    /** Ole: build the menu and the title again (a Settings change, the updater's state) */
    refresh,
    /** for tests: the menu as built, sublabels included */
    menu: () => { refresh(); return items },
    /** whether the person can see the icon (on in Settings, and a tray to show it in): closing hides the window only then */
    shown: () => visible && hosted,
    /** for tests: each item's shortcut */
    accelerators: () => Object.fromEntries(items.filter((i) => i.accelerator).map((i) => [i.label, i.accelerator])),
  }
}
