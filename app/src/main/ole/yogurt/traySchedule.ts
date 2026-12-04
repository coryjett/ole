// Ole: the menu bar's schedule, the way Granola shows it. The meeting on now or the next one beside the icon, and the
// menu's top section ("Ends in 7m" or "Starts in 12m"), Today and Tomorrow. Read from the same merged calendar the app
// already reads (Google Calendar, the Mac calendar, calendar links), so hidden calendars and "Hide events without a call
// link" already apply. tray.ts and trayMenu.ts call these; nothing here reads the calendar or touches Electron.
import type { CalEvent } from '../../calendar'
import { matchesEvent } from '../../calendar'
import type { TrayItem } from '../../trayMenu'
import { t } from '../../../shared/i18n'
import { eventTimeRange, timeOf } from '../../../shared/dates'

const MIN = 60_000
/** a meeting starting within this much shows beside the icon ("Standup in 12m") */
export const NEAR_MS = 60 * MIN
/** how long a meeting's name may run beside a Mac's icon before it is cut */
export const TITLE_MAX = 28
/** how many meetings a day's section lists before "N more" */
export const AGENDA_LIMIT = 6
/** this long or longer is an all-day event (Google gives one as local midnight to midnight) or a block, not a meeting */
const ALL_DAY_MS = 12 * 60 * MIN

/** The meeting on now, the next one, and the rest of today and tomorrow, earliest first */
export type TraySchedule = {
  /** on now; with several overlapping, the one ending soonest */
  current?: CalEvent
  /** the first one still to start, today or tomorrow */
  next?: CalEvent
  /** today's meetings not shown above them (the next one only when it is today) */
  today: CalEvent[]
  tomorrow: CalEvent[]
}

const midnight = (now: number, days: number) => { const d = new Date(now); d.setHours(24 * days, 0, 0, 0); return d.getTime() }
/** meeting-shaped: someone else is in it, or it has a call link (a lunch block or a reminder is not a meeting) */
const meetingShaped = (e: CalEvent) => e.attendees.length > 0 || !!e.url?.trim()
export const isAllDay = (e: CalEvent): boolean => !!e.allDay || e.end - e.start >= ALL_DAY_MS

/** whole minutes until a time, rounded up: the last minute reads 1, never 0 */
export const minutesUntil = (at: number, now = Date.now()): number => Math.max(1, Math.ceil((at - now) / MIN))

export function traySchedule(events: CalEvent[], now = Date.now()): TraySchedule {
  const todayEnd = midnight(now, 1), tomorrowEnd = midnight(now, 2)
  const shown = events.filter(e => e.end > now && e.start < tomorrowEnd && !isAllDay(e) && meetingShaped(e))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const current = shown.filter(e => e.start <= now).sort((a, b) => a.end - b.end || b.start - a.start)[0]
  const next = shown.find(e => e.start > now)
  const top = next && next.start < todayEnd ? next : undefined
  return {
    current, next,
    today: shown.filter(e => e.start < todayEnd && e !== current && e !== top),
    tomorrow: shown.filter(e => e.start >= todayEnd),
  }
}

/** the next meeting, when it starts today: the menu's "Starts in" (or, with a meeting on, "Next:") line */
export const nextToday = (s: TraySchedule, now = Date.now()): CalEvent | undefined =>
  s.next && s.next.start < midnight(now, 1) ? s.next : undefined

/** a meeting on now, or one starting within NEAR_MS: the menu bar shows it, and checks again every 30 seconds */
export const nearSomething = (s: TraySchedule, now = Date.now()): boolean => !!s.current || (!!s.next && s.next.start - now <= NEAR_MS)

const name = (e: CalEvent) => e.title?.trim() || t('Meeting')

/** a long name cut to TITLE_MAX characters, the last one an ellipsis */
export function shortTitle(e: CalEvent): string {
  const chars = [...name(e)]
  return chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join('').trimEnd()}…` : chars.join('')
}

/**
 * Beside a Mac's icon (the tooltip elsewhere): "Standup • 7m left" while a meeting is on, "Standup in 12m" before one
 * within the hour, nothing otherwise. Without the name (Settings > Ole, for screen sharing): "7m left", "in 12m".
 */
export function trayMeetingTitle(s: TraySchedule, now = Date.now(), showName = true): string | undefined {
  if (s.current) {
    const left = t('{minutes}m left', { minutes: minutesUntil(s.current.end, now) })
    return showName ? `${shortTitle(s.current)} • ${left}` : left
  }
  if (s.next && s.next.start - now <= NEAR_MS) {
    const soon = t('in {minutes}m', { minutes: minutesUntil(s.next.start, now) })
    return showName ? `${shortTitle(s.next)} ${soon}` : soon
  }
  return undefined
}

/** "7m", "1h", "2h 5m" */
export function duration(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / MIN))
  if (minutes < 60) return t('{minutes}m', { minutes })
  const hours = Math.floor(minutes / 60), rest = minutes % 60
  return rest ? t('{hours}h {minutes}m', { hours, minutes: rest }) : t('{hours}h', { hours })
}

/** the meeting's call link, only when it is http or https (anything else is never opened) */
export function callLink(e: CalEvent): string | undefined {
  const raw = e.url?.trim()
  if (!raw) return undefined
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
  } catch { return undefined }
}

/** a meeting in the menu: its name, the times below it on a Mac (a sublabel), beside it elsewhere */
function meetingItem(e: CalEvent, os: string, extra?: string): TrayItem {
  const times = [eventTimeRange(e.start, e.end), extra].filter(Boolean).join(' · ')
  return os === 'darwin'
    ? { id: `event:${e.id}`, label: name(e), sublabel: times, enabled: true }
    : { id: `event:${e.id}`, label: `${name(e)}  ${times}`, enabled: true }
}

const sep: TrayItem = { id: 'sep', label: '', enabled: true }

function daySection(heading: string, events: CalEvent[], os: string): TrayItem[] {
  if (events.length === 0) return []
  const shown = events.slice(0, AGENDA_LIMIT)
  return [
    sep, { id: 'heading', label: heading, enabled: false },
    ...shown.map(e => meetingItem(e, os)),
    ...(events.length > shown.length ? [{ id: 'more' as const, label: t('{count} more', { count: events.length - shown.length }), enabled: true }] : []),
  ]
}

/**
 * The menu's schedule: "Ends in 7m" and the meeting on now (marked Recording, with Open note, when it is the one
 * recording; then "Next: <title> at <time>"), or "Starts in 12m" and the next meeting; Join and record for that top
 * meeting when it has a call link and nothing records; then Today and Tomorrow. Empty with nothing coming up.
 */
export function scheduleItems(s: TraySchedule, now = Date.now(), os = 'darwin', recording?: { eventId?: string | null }): TrayItem[] {
  const top: TrayItem[] = []
  const later = nextToday(s, now)
  if (s.current) {
    const mine = !!recording && matchesEvent(s.current, recording.eventId ?? null)
    top.push({ id: 'heading', label: t('Ends in {duration}', { duration: duration(s.current.end - now) }), enabled: false },
      meetingItem(s.current, os, mine ? t('Recording') : undefined))
    if (mine) top.push({ id: 'recording-note', label: t('Open note'), enabled: true })
    if (later) top.push({ id: `event:${later.id}`, label: t('Next: {title} at {time}', { title: name(later), time: timeOf(later.start) }), enabled: true })
  } else if (later) {
    top.push({ id: 'heading', label: t('Starts in {duration}', { duration: duration(later.start - now) }), enabled: false }, meetingItem(later, os))
  }
  const joinable = s.current ?? later
  if (!recording && joinable && callLink(joinable)) top.push({ id: 'join', label: t('Join and record'), enabled: true })
  const days = [...daySection(t('Today'), s.today, os), ...daySection(t('Tomorrow'), s.tomorrow, os)]
  if (top.length === 0) return days.slice(1)
  return [...top, ...days]
}
