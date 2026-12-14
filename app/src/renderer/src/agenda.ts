import type { AgendaEvent } from '../../shared/types'

const agendaOpenKey = 'home.agendaOpen'

export function readAgendaOpen(): boolean {
  try { return window.localStorage.getItem(agendaOpenKey) !== 'false' } catch { return true }
}
export function saveAgendaOpen(open: boolean) {
  try { window.localStorage.setItem(agendaOpenKey, String(open)) } catch { /* The toggle still works for this visit. */ }
}

/** Local noon avoids shifting the selected date at daylight-saving boundaries. */
export function shiftDay(at: number, offset: number): number {
  const date = new Date(at)
  date.setHours(12, 0, 0, 0)
  date.setDate(date.getDate() + offset)
  return date.getTime()
}
export function weekDates(at: number): number[] {
  return Array.from({ length: 7 }, (_, i) => shiftDay(at, i - new Date(at).getDay()))
}
export function stepAgendaDay(selected: number, weekAnchor: number, offset: -1 | 1) {
  const next = shiftDay(selected, offset)
  return { selected: next, weekAnchor: weekDates(weekAnchor).includes(next) ? weekAnchor : next }
}
/** an all-day event (Ole) is never live: it is upcoming until its day ends */
export const eventPhase = (event: { start: number; end: number; allDay?: true }, now: number) =>
  now < (event.allDay ? event.end : event.start) ? 'upcoming' : now < event.end ? 'live' : 'past'
export function recordingChoices(events: AgendaEvent[], now: number): AgendaEvent[] {
  return events.filter(event => !event.allDay && (eventPhase(event, now) === 'live' || eventPhase(event, now) === 'upcoming' && event.start - now <= 15 * 60_000))
    .sort((a, b) => Number(eventPhase(b, now) === 'live') - Number(eventPhase(a, now) === 'live') || a.start - b.start)
}
