import { t } from '../shared/i18n'
import { PRODUCT_NAME } from '../shared/brand'
import { dayLabel, eventTimeRange, timeOf } from '../shared/dates'
import { formatElapsed } from '../shared/wave'
import type { CalEvent } from './calendar'

export type TrayItem = { id: 'status' | 'open' | 'new' | 'stop' | 'pause' | 'ask' | 'next' | 'join' | 'recent' | 'settings' | 'quit' | 'sep' | 'heading' | 'more' | `note:${string}` | `event:${string}`; label: string; enabled: boolean; accelerator?: string; submenu?: TrayItem[] }
type Recent = { id: string; title: string; startedAt: number }

/** The menu's day sections (#186): the rest of today after the next meeting, and tomorrow */
export type TrayAgenda = { today: CalEvent[]; tomorrow: CalEvent[] }
/** how many meetings a day's section lists before "N more" */
export const AGENDA_LIMIT = 6
/** how long a meeting's name may run beside a Mac's icon before it is cut */
export const TITLE_MAX = 24

const midnight = (now: number, days: number) => { const d = new Date(now); d.setHours(24 * days, 0, 0, 0); return d.getTime() }
/** meeting-shaped: someone else is in it, or it has a call link (a lunch block or a reminder is not a meeting) */
const meetingShaped = (e: CalEvent) => e.attendees.length > 0 || !!e.url?.trim()

/** The agenda's meeting-shaped events only, still happening or starting later today. */
export function nextTrayEvent(events: CalEvent[], now = Date.now()): CalEvent | undefined {
  const end = midnight(now, 1)
  return events.filter(e => e.end > now && e.start < end && meetingShaped(e))
    .sort((a, b) => a.start - b.start)[0]
}

/** The meeting on right now: the next one, once it has started */
export function currentTrayEvent(events: CalEvent[], now = Date.now()): CalEvent | undefined {
  const next = nextTrayEvent(events, now)
  return next && next.start <= now ? next : undefined
}

/** Today's meetings after the next one (it has its own place at the top of the menu) and tomorrow's, earliest first */
export function trayAgenda(events: CalEvent[], now = Date.now()): TrayAgenda {
  const next = nextTrayEvent(events, now)
  const todayEnd = midnight(now, 1), tomorrowEnd = midnight(now, 2)
  const shaped = events.filter(e => e.end > now && meetingShaped(e)).sort((a, b) => a.start - b.start)
  return {
    today: shaped.filter(e => e.start < todayEnd && e !== next),
    tomorrow: shaped.filter(e => e.start >= todayEnd && e.start < tomorrowEnd),
  }
}

/** whole minutes until the meeting ends, rounded up: the last minute reads 1, never 0 */
export const minutesLeft = (event: CalEvent, now = Date.now()): number => Math.max(1, Math.ceil((event.end - now) / 60_000))

/** "Standup · 7 min left": beside a Mac's icon (the tooltip elsewhere) while a calendar meeting is on and nothing records */
export function meetingTitle(event: CalEvent, now = Date.now()): string {
  const name = event.title?.trim() || t('Meeting')
  const short = name.length > TITLE_MAX ? `${name.slice(0, TITLE_MAX - 1).trimEnd()}…` : name
  return `${short} · ${t('{minutes} min left', { minutes: minutesLeft(event, now) })}`
}

export const trayTitle = (active: { elapsedMs: number; paused: boolean } | null): string =>
  active ? `${active.paused ? '' : '● '}${formatElapsed(active.elapsedMs)}` : ''

/** a day's section: a separator, its heading, its first AGENDA_LIMIT meetings (time, then name), then "N more" opening the app */
function daySection(heading: string, events: CalEvent[]): TrayItem[] {
  if (events.length === 0) return []
  const shown = events.slice(0, AGENDA_LIMIT)
  return [
    { id: 'sep', label: '', enabled: true },
    { id: 'heading', label: heading, enabled: false },
    ...shown.map(e => ({ id: `event:${e.id}` as const, label: `${timeOf(e.start)}  ${e.title || t('Meeting')}`, enabled: true })),
    ...(events.length > shown.length ? [{ id: 'more' as const, label: t('{count} more', { count: events.length - shown.length }), enabled: true }] : []),
  ]
}

/** Keep native and hidden-test menus identical; only the native icon is optional. */
export function trayItems(active: { id?: string; title: string; paused?: boolean } | null, next?: CalEvent, recent: Recent[] = [], now = Date.now(), os = 'darwin', agenda: TrayAgenda = { today: [], tomorrow: [] }): TrayItem[] {
  const sep: TrayItem = { id: 'sep', label: '', enabled: true }
  const open: TrayItem = { id: 'open', label: t('Open Yogurt'), enabled: true }
  const ask: TrayItem = { id: 'ask', label: t('Ask Yogurt'), enabled: true }
  const settings: TrayItem = { id: 'settings', label: t('Settings…'), accelerator: os === 'darwin' ? 'Command+,' : 'Ctrl+,', enabled: true }
  const quit: TrayItem = { id: 'quit', label: t('Quit Yogurt'), enabled: true }
  const history: TrayItem = { id: 'recent', label: t('Recent'), enabled: recent.length > 0, submenu: [...recent].sort((a, b) => b.startedAt - a.startedAt).slice(0, 5)
    .map(m => ({ id: `note:${m.id}`, label: `${m.title || t('Untitled meeting')} · ${dayLabel(m.startedAt)}`, enabled: true })) }
  if (!active) {
    const live = !!next && next.start <= now
    const days = [...daySection(t('Today'), agenda.today), ...daySection(t('Tomorrow'), agenda.tomorrow)]
    return [
      ...(next ? [{ id: 'next' as const, label: live ? t('Now · {title}', { title: next.title || t('Meeting') }) : `${next.title || t('Meeting')} · ${timeOf(next.start)}`, enabled: true },
        // on now: its times and how long is left, under its name (#186)
        ...(live ? [{ id: 'heading' as const, label: `${eventTimeRange(next.start, next.end)} · ${t('{minutes} min left', { minutes: minutesLeft(next, now) })}`, enabled: false }] : []),
        ...(next.url?.trim() ? [{ id: 'join' as const, label: t('Join and record'), enabled: true }] : [])] : []),
      ...days, ...(days.length ? [sep] : []),
      { id: 'new', label: t('Start recording'), enabled: true }, ask, history, sep, open, settings, sep, quit,
    ]
  }
  return [
    { id: 'status', label: active.paused ? t('Paused · {title}', { title: active.title }) : t('Recording · {title}', { title: active.title }), enabled: false },
    { id: 'pause', label: active.paused ? t('Resume recording') : t('Pause recording'), enabled: true },
    { id: 'stop', label: t('Finish recording'), enabled: true }, sep,
    ask, open, history, settings, sep, quit,
  ]
}

/**
 * How the icon looks. A Mac: the template mark (the system tints it) with the timer beside it.
 * Windows and Linux have no text beside a tray icon: a color mark, a recording one while it records, the time in the tooltip.
 * #186: not recording and a calendar meeting on (`meeting`, from meetingTitle): its name and the minutes left take the timer's place.
 */
export function trayLook(os: string, active: { paused: boolean } | null, elapsedMs: number, meeting?: string): { icon: 'tray' | 'tray-color' | 'tray-recording'; template: boolean; title: string | null; tooltip: string } {
  const idleMeeting = !active && meeting ? meeting : undefined
  const tooltip = active?.paused ? t('Recording paused') : active ? t('Yogurt is recording') : idleMeeting ? `${PRODUCT_NAME} · ${idleMeeting}` : PRODUCT_NAME
  if (os === 'darwin') return { icon: 'tray', template: true, title: idleMeeting ?? trayTitle(active ? { elapsedMs, paused: active.paused } : null), tooltip }
  return { icon: active && !active.paused ? 'tray-recording' : 'tray-color', template: false, title: null, tooltip: active ? `${tooltip} · ${formatElapsed(elapsedMs)}` : tooltip }
}

/** dbus-send's answer to NameHasOwner org.kde.StatusNotifierWatcher: is there a tray to show an icon in? */
export const hasTrayHost = (stdout: string): boolean => /\bboolean true\b/.test(stdout)
