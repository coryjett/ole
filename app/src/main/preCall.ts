import type { CalEvent } from './calendar'
import { matchesEvent } from '../shared/calendarIdentity'
import { callAppName, decide, type Prompt } from './detect'
import type { Reading } from './detectSignals'
import type { PreCallState } from '../shared/preCall'

export const PRE_CALL_MS = 3 * 60_000
export const PRE_CALL_WAIT_MS = 5 * 60_000
/** An unanswered reminder closes this long after the start, or at the end of a shorter meeting. */
export const PRE_CALL_LATE_MS = 10 * 60_000
const keyOf = (event: CalEvent) => `${event.id}:${event.start}`
const oneCall = (reading: Reading) => new Set(reading.micApps.flatMap(m => callAppName(m.bundleId, reading.runningApps) ?? [])).size === 1
export function preCallIneligible(event: CalEvent): string | null {
  if (event.declined) return 'declined'
  if (event.solo) return 'solo'
  if (!event.url?.startsWith('https://')) return 'no-call-link'
  if (event.end <= event.start) return 'invalid-duration'
  if (!event.attendees.some(p => !event.ownEmail || p.email?.toLowerCase() !== event.ownEmail.toLowerCase())) return 'no-other-attendee'
  return null
}
export const preCallEligible = (event: CalEvent): boolean => preCallIneligible(event) === null
const same = (a: CalEvent, b: CalEvent) => matchesEvent(a, b.id) && a.start === b.start && a.end === b.end && a.url === b.url && preCallEligible(a)

/** A reminder never arms capture. Only its click can prepare a note and arm one bounded start. */
export function createPreCall(d: {
  now(): number
  enabled(): boolean
  ready(): boolean | string
  diagnose?(event: CalEvent, gate: string): void
  read(): Promise<Reading>
  freshEvents(): Promise<CalEvent[]>
  available(event: CalEvent): boolean
  prepare(event: CalEvent): string | null
  valid(meetingId: string, event: CalEvent): boolean
  open(meetingId: string): void
  unavailable(): void
  join(url: string): Promise<void>
  canRecord(): Promise<boolean>
  earlyStart(): Promise<boolean>
  start(meetingId: string, app: string): boolean
  notify(event: CalEvent, accept: () => void): (call?: Prompt) => void
  observe(call: Prompt | null, reading: Reading): void
  othersPresent(): boolean
  changed(state: PreCallState | null): void
}) {
  let state: PreCallState | null = null
  let armed: CalEvent | null = null
  let notice: { event: CalEvent; close(call?: Prompt): void } | null = null
  let revision = 0, accepting = false
  let waitUntil = 0
  const offered = new Map<string, number>()
  const update = (next: PreCallState | null) => {
    if (state?.meetingId === next?.meetingId && state?.start === next?.start && state?.phase === next?.phase) return
    state = next; d.changed(state)
  }
  const closeNotice = (call?: Prompt) => { const old = notice; notice = null; old?.close(call) }
  const cancel = (phase: 'cancelled' | 'changed' | 'failed' = 'cancelled') => {
    revision++; accepting = false; armed = null; closeNotice()
    d.observe(null, { micApps: [], events: [] })
    if (state) update({ ...state, phase })
  }
  const clear = () => { cancel(); update(null) }
  const allowed = () => d.enabled() && d.ready() === true
  const still = (r: number) => revision === r && allowed()

  async function accept(event: CalEvent) {
    if (accepting || !notice || notice.event !== event || !allowed()) return
    accepting = true
    const r = ++revision
    closeNotice()
    try {
      const fresh = (await d.freshEvents()).find(e => same(e, event))
      if (!still(r)) return
      if (!fresh || d.now() >= fresh.end || !d.available(fresh)) { d.unavailable(); return }
      const id = d.prepare(fresh)
      if (!id) return
      const earlyStart = await d.earlyStart()
      if (!still(r)) return
      update({ meetingId: id, start: fresh.start, phase: 'countdown', earlyStart })
      d.open(id)
      await d.join(fresh.url!)
      if (!still(r)) return
      armed = fresh
      waitUntil = Math.min(fresh.end, Math.max(fresh.start, d.now()) + PRE_CALL_WAIT_MS)
    } catch { if (still(r)) { cancel('failed'); if (!state) d.unavailable() } }
    finally { if (revision === r) accepting = false }
  }

  return {
    state: () => state,
    armed: () => !!armed || accepting,
    cancel,
    clear,
    async tick(reading: Reading) {
      const now = d.now(), enabled = d.enabled(), ready = d.ready()
      const call = decide({ ...reading, recording: false }, now, new Set())
      for (const [key, end] of offered) if (now > end) offered.delete(key)
      for (const event of reading.events) if (now >= event.start - PRE_CALL_MS && now < event.start) {
        const gate = !enabled ? 'disabled' : ready !== true ? typeof ready === 'string' ? ready : 'not-ready'
          : accepting ? 'accepting' : armed ? 'armed' : preCallIneligible(event)
          ?? (!d.available(event) ? 'existing-note' : call ? 'call-active' : notice ? keyOf(notice.event) === keyOf(event) ? 'offered' : 'another-reminder'
            : offered.has(keyOf(event)) ? 'already-offered' : 'eligible')
        d.diagnose?.(event, gate)
      }
      if (!enabled || ready !== true) { if (armed || notice || accepting) cancel(); return }
      if (accepting) return
      if (armed && state) {
        const event = armed, pending = state
        if (!reading.events.some(e => same(e, event)) || !d.valid(pending.meetingId, event)) { cancel('changed'); return }
        if (now >= waitUntil) { cancel(); return }
        d.observe(pending.earlyStart ? call : null, reading)
        const early = now < event.start
        update({ ...pending, phase: early ? 'countdown' : 'waiting' })
        if (!call?.app || !oneCall(reading) || early && (!pending.earlyStart || !d.othersPresent())) return
        // Overlapping calls cannot be assigned from microphone use alone.
        if (reading.events.some(e => e.id !== event.id && preCallEligible(e) && e.start <= now && e.end > now)) return
        const r = revision
        try {
          const fresh = (await d.freshEvents()).find(e => same(e, event))
          if (!still(r) || armed !== event) return
          if (!fresh) { cancel('changed'); return }
          if (!await d.canRecord()) { if (still(r)) cancel('failed'); return }
          const latest = await d.read()
          if (!still(r) || armed !== event || !d.valid(pending.meetingId, event)) return
          const at = d.now()
          if (at >= waitUntil) { cancel(); return }
          const current = decide({ ...latest, recording: false }, at, new Set())
          d.observe(pending.earlyStart ? current : null, latest)
          if (!current?.app || !oneCall(latest) || current.app !== call.app || at < event.start && !d.othersPresent()) return
          if (latest.events.some(e => e.id !== event.id && preCallEligible(e) && e.start <= at && e.end > at)) return
          armed = null
          d.observe(null, { micApps: [], events: [] })
          if (d.start(pending.meetingId, current.app)) update(null)
          else cancel('failed')
        } catch { if (still(r)) cancel('failed') }
        return
      }
      if (notice && (!reading.events.some(e => same(e, notice!.event)) || now >= Math.min(notice.event.end, notice.event.start + PRE_CALL_LATE_MS))) closeNotice()
      if (notice && call) closeNotice(call)
      // A joined call keeps today's offer; it does not get a second, pre-call reminder.
      if (call || notice) return
      const candidates = reading.events.filter(e => preCallEligible(e) && d.available(e) && now >= e.start - PRE_CALL_MS && now < e.start)
        .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))
      if (!candidates.length) return
      const event = candidates[0]
      if (offered.has(keyOf(event))) return
      // One reminder for a collision. The agenda remains the place to choose another event.
      for (const e of candidates) offered.set(keyOf(e), e.end)
      notice = { event, close: d.notify(event, () => { void accept(event) }) }
    },
  }
}
