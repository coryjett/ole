import { language, t } from '../shared/i18n'
import { PRODUCT_NAME } from '../shared/brand'
import { dayLabel, daysAgo } from '../shared/dates'
import { formatElapsed } from '../shared/wave'
import type { CalEvent } from './calendar'
import type { MicsView, UpdateStatus } from '../shared/types'
import { scheduleItems, type TraySchedule } from './ole/yogurt/traySchedule'

export type TrayItem = { id: 'status' | 'warning' | 'open' | 'new' | 'stop' | 'pause' | 'ask' | 'next' | 'record' | 'join' | 'recent' | 'settings' | 'quit' | 'sep' | 'heading' | 'more' | 'recording-note' | 'version' | 'check-updates' | 'restart-update' | 'microphone' | `mic:${string}` | `note:${string}` | `event:${string}`
  label: string; enabled: boolean; eventId?: string; accelerator?: string; submenu?: TrayItem[]
  /** a second line under the label (a meeting's times, the default mic; macOS only) */
  sublabel?: string; checked?: boolean }
type Recent = { id: string; title: string; startedAt: number }
/** Ole: the updater as the menu shows it (updates.ts), and whether a call records (no restart then) */
export type TrayUpdate = UpdateStatus & { recording: boolean }

/** Include the full seventh local date so next week's meeting can be seen all day. */
export function trayWindowEnd(now: number): number {
  const end = new Date(now)
  end.setDate(end.getDate() + 8)
  end.setHours(0, 0, 0, 0)
  return end.getTime()
}

export function nextTrayEvent(events: CalEvent[], now = Date.now()): CalEvent | undefined {
  const end = trayWindowEnd(now)
  return events.filter(e => !e.declined && e.end > now && e.start < end && (e.attendees.length > 0 || !!e.url?.trim()))
    .sort((a, b) => a.start - b.start)[0]
}

const MINUTE = 60_000
const TITLE_LIMIT = 22
const graphemes = new Intl.Segmenter()

function shortMeetingTitle(raw: string): string {
  const title = raw.replace(/[\s\p{Cc}]+/gu, ' ').trim() || t('Meeting')
  let length = 0
  for (const { index, segment } of graphemes.segment(title)) {
    if (++length === TITLE_LIMIT && index + segment.length < title.length) return title.slice(0, index).trimEnd() + '…'
  }
  return title
}

/** The system's locale can end in keywords, which Intl rejects as a language tag: a Mac with a Region different from its
 * language reports en-US@rg=eszzzz. Keep the language, and take the region the keyword names (Spain here) for the clock and dates. */
function intlLocale(id: string): string {
  const [tag, keywords = ''] = id.split('@')
  const region = /(?:^|;)rg=([a-z]{2})zzzz(?:;|$)/i.exec(keywords)?.[1]
  return region ? new Intl.Locale(tag, { region: region.toUpperCase() }).toString() : tag
}

export function formatTrayTime(start: number, dated: boolean, locale: string = language(), hour12?: boolean): string {
  const date = new Date(start), tag = intlLocale(locale)
  const time = date.toLocaleTimeString(tag, { hour: 'numeric', minute: '2-digit', hour12 })
  return dated ? `${date.toLocaleDateString(tag, { month: 'short', day: 'numeric' })} ${time}` : time
}

export function trayTitle(active: { elapsedMs: number; paused: boolean } | null, next?: CalEvent, now = Date.now(), clock = formatTrayTime): string {
  if (active) return active.paused ? t('Paused') : formatElapsed(active.elapsedMs)
  if (!next || next.end <= now) return ''
  const title = shortMeetingTitle(next.title)
  if (next.start <= now) return t('Now · {title}', { title })
  const dated = daysAgo(next.start, now) !== 0
  const minutes = Math.ceil((next.start - now) / MINUTE)
  if (dated || minutes > 60) return `${title} · ${clock(next.start, dated)}`
  const time = new Intl.NumberFormat(language(), { style: 'unit', unit: minutes === 60 ? 'hour' : 'minute', unitDisplay: 'narrow' }).format(minutes === 60 ? 1 : minutes)
  return t('{title} · in {time}', { title, time })
}

/**
 * Ole: the version, then Check for updates, what the check is doing, or Restart to update once a version is ready.
 * Only the version in a build that never updates, and while updates are turned off (unless one is already ready).
 */
export function updateItems(u?: TrayUpdate): TrayItem[] {
  if (!u) return []
  const version: TrayItem = { id: 'version', label: t('Yogurt {version}', { version: u.version }), enabled: false }
  if (u.state === 'ready' && u.next) return [version, { id: 'restart-update', label: t('Restart to update to {version}', { version: u.next }), enabled: !u.recording }]
  if (!u.available || !u.on) return [version]
  if (u.state === 'checking') return [version, { id: 'check-updates', label: t('Checking for updates…'), enabled: false }]
  if (u.state === 'downloading') return [version, { id: 'check-updates', label: u.next ? t('Downloading version {version}…', { version: u.next }) : t('Checking for updates…'), enabled: false }]
  if (u.state === 'latest') return [version, { id: 'check-updates', label: t('Latest version'), enabled: false }]
  return [version, { id: 'check-updates', label: t('Check for updates'), enabled: true }]
}

/**
 * Keep native and hidden-test menus identical; only the native icon is optional.
 * Ole: the schedule (ole/yogurt/traySchedule.ts) above the usual items, while recording too, in place of Yogurt's next
 * meeting, and the updater near the end. Yogurt's microphone menu and falling-behind warning as Yogurt has them.
 */
export function trayItems(active: { id?: string; title: string; paused?: boolean; eventId?: string | null; fallingBehind?: boolean } | null, recent: Recent[] = [], now = Date.now(), os = 'darwin', schedule?: TraySchedule, update?: TrayUpdate, mics?: MicsView): TrayItem[] {
  const sep: TrayItem = { id: 'sep', label: '', enabled: true }
  const open: TrayItem = { id: 'open', label: t('Open Yogurt'), enabled: true }
  const ask: TrayItem = { id: 'ask', label: t('Ask Yogurt'), enabled: true }
  const settings: TrayItem = { id: 'settings', label: t('Settings…'), accelerator: os === 'darwin' ? 'Command+,' : 'Ctrl+,', enabled: true }
  const quit: TrayItem = { id: 'quit', label: t('Quit Yogurt'), enabled: true }
  const microphone: TrayItem = { id: 'microphone', label: t('Microphone'), enabled: true, submenu: [
    { id: 'mic:', label: os !== 'darwin' && mics?.defaultName ? `${t('Auto')} · ${mics.defaultName}` : t('Auto'),
      sublabel: os === 'darwin' ? mics?.defaultName ?? undefined : undefined, checked: !mics?.choice, enabled: !!mics },
    ...(mics?.devices.map(device => ({ id: `mic:${device.id}` as const, label: device.name, checked: mics.choice === device.id, enabled: true })) ?? []),
  ] }
  const history: TrayItem = { id: 'recent', label: t('Recent'), enabled: recent.length > 0, submenu: [...recent].sort((a, b) => b.startedAt - a.startedAt).slice(0, 5)
    .map(m => ({ id: `note:${m.id}`, label: `${m.title || t('Untitled meeting')} · ${dayLabel(m.startedAt)}`, enabled: true })) }
  const days = schedule ? scheduleItems(schedule, now, os, active ? { eventId: active.eventId } : undefined) : []
  const plan = days.length ? [...days, sep] : []
  const updates = updateItems(update)
  const tail = updates.length ? [sep, ...updates, sep, quit] : [sep, quit]
  if (!active) return [...plan, { id: 'new', label: t('New recording'), enabled: true }, sep, microphone, sep, ask, history, sep, open, settings, ...tail]
  return [
    { id: 'status', label: active.paused ? t('Paused · {title}', { title: active.title }) : t('Recording · {title}', { title: active.title }), enabled: false },
    ...(active.fallingBehind ? [{ id: 'warning' as const, label: t('Yogurt is falling behind. Some lines may be missing.'), enabled: false }] : []),
    { id: 'pause', label: active.paused ? t('Resume recording') : t('Pause recording'), enabled: true },
    { id: 'stop', label: t('Stop recording'), enabled: true }, sep,
    ...plan, microphone, sep, ask, open, history, settings, ...tail,
  ]
}

/**
 * How the icon looks. A Mac: the template mark (the system tints it) with the timer beside it, except while Yogurt's
 * pill or notch is on screen showing the recording (indicatorShown): one live timer on screen.
 * Windows and Linux have no text beside a tray icon: a color mark, a recording one while it records, the time in the tooltip.
 * Ole: not recording and a meeting on or within the hour (`meeting`, from traySchedule's trayMeetingTitle) takes the timer's place.
 */
export function trayLook(os: string, active: { paused: boolean; indicatorShown?: boolean } | null, elapsedMs: number, meeting?: string): { icon: 'tray' | 'tray-titled' | 'tray-color' | 'tray-recording'; template: boolean; title: string | null; tooltip: string } {
  const idleMeeting = !active && meeting ? meeting : undefined
  const tooltip = active?.paused ? t('Recording paused') : active ? t('Yogurt is recording') : idleMeeting ? `${PRODUCT_NAME} · ${idleMeeting}` : PRODUCT_NAME
  const title = idleMeeting ?? trayTitle(active ? { elapsedMs, paused: active.paused } : null)
  if (os === 'darwin') {
    const shown = active?.indicatorShown ? '' : title
    // The titled template adds 1 pt between the mark and the native title.
    return { icon: shown ? 'tray-titled' : 'tray', template: true, title: shown, tooltip }
  }
  const recording = active && !active.paused
  // Linux: a tooltip that changes every second makes Electron send the whole menu again each time, and GNOME redraws an
  // open menu, so it blinked once a second while recording (#265). The recording icon already says it's recording.
  if (recording && os === 'linux') return { icon: 'tray-recording', template: false, title: null, tooltip }
  return { icon: recording ? 'tray-recording' : 'tray-color', template: false, title: null, tooltip: recording ? `● ${title}` : active ? title : tooltip }
}

/** dbus-send's answer to NameHasOwner org.kde.StatusNotifierWatcher: is there a tray to show an icon in? */
export const hasTrayHost = (stdout: string): boolean => /\bboolean true\b/.test(stdout)
