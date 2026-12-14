import { expect, it, vi } from 'vitest'
import { createPreCall, PRE_CALL_LATE_MS, PRE_CALL_MS, PRE_CALL_WAIT_MS, preCallEligible } from '../src/main/preCall'
import { watchIds } from '../src/main/callNames'
import { callAppName } from '../src/main/detect'
import type { CalEvent } from '../src/main/calendar'
import type { Reading } from '../src/main/detectSignals'

const event: CalEvent = { id: 'event', title: 'Planning', start: 1_000_000, end: 2_000_000, url: 'https://call.example/room', attendees: [{ name: 'Guest', email: 'guest@example.test' }] }
const bundleId = watchIds(null)[0]
const app = callAppName(bundleId)!
function fixture() {
  let now = event.start - PRE_CALL_MS, enabled = true, ready: boolean | string = true, others = false, valid = true
  let reading: Reading = { events: [{ ...event }], micApps: [] }
  let click: (() => void) | undefined
  const close = vi.fn()
  const deps = {
    now: () => now, enabled: () => enabled, ready: () => ready,
    read: vi.fn(async () => reading), freshEvents: vi.fn(async () => reading.events),
    available: vi.fn(() => true), prepare: vi.fn(() => 'note'), valid: () => valid,
    open: vi.fn(), unavailable: vi.fn(), join: vi.fn(async () => {}), canRecord: vi.fn(async () => true), earlyStart: vi.fn(async () => true), start: vi.fn(() => true),
    diagnose: vi.fn(),
    notify: vi.fn((_event: CalEvent, accept: () => void) => { click = accept; return close }),
    observe: vi.fn(), othersPresent: () => others, changed: vi.fn(),
  }
  const p = createPreCall(deps)
  return {
    p, deps, close, tick: () => p.tick(reading), click: () => click?.(),
    time: (at: number) => { now = at }, mode: (on: boolean) => { enabled = on }, ready: (on: boolean | string) => { ready = on },
    others: (on: boolean) => { others = on }, valid: (on: boolean) => { valid = on },
    events: (events: CalEvent[]) => { reading = { ...reading, events } },
    call: (on = true) => { reading = { ...reading, micApps: on ? [{ bundleId, name: app }] : [] } },
    async arm() { await p.tick(reading); click?.(); await vi.waitFor(() => expect(p.armed()).toBe(true)); await vi.waitFor(() => expect(deps.join).toHaveBeenCalled()) },
  }
}

it('keeps advance reminders opt-in and sends one in the three minute window', async () => {
  const f = fixture()
  f.mode(false); await f.tick(); expect(f.deps.notify).not.toHaveBeenCalled()
  f.mode(true); f.time(event.start - PRE_CALL_MS - 1); await f.tick(); expect(f.deps.notify).not.toHaveBeenCalled()
  f.time(event.start - PRE_CALL_MS); await f.tick(); await f.tick()
  expect(f.deps.notify).toHaveBeenCalledOnce()
  expect(f.deps.start).not.toHaveBeenCalled()
  f.time(event.start); await f.tick()
  expect(f.close).not.toHaveBeenCalled()
  f.time(event.end); await f.tick(); f.click(); await Promise.resolve()
  expect(f.close).toHaveBeenCalledOnce()
  expect(f.deps.prepare).not.toHaveBeenCalled()
})

it.each([
  { url: null }, { url: 'http://call.example/room' }, { declined: true }, { solo: true }, { attendees: [] },
  { ownEmail: 'self@example.test', attendees: [{ name: 'Self', email: 'self@example.test' }] },
])('leaves non-call or declined events to manual recording %j', patch => {
  expect(preCallEligible({ ...event, ...patch })).toBe(false)
})

it('joins and prepares only on a click, then starts the same note once at the scheduled time', async () => {
  const f = fixture(); await f.arm()
  expect(f.deps.open).toHaveBeenCalledWith('note')
  expect(f.deps.join).toHaveBeenCalledWith(event.url)
  expect(f.deps.start).not.toHaveBeenCalled()
  f.call(); await f.tick(); expect(f.deps.start).not.toHaveBeenCalled()
  f.time(event.start); await f.tick(); await f.tick()
  expect(f.deps.start).toHaveBeenCalledExactlyOnceWith('note', app)
  expect(f.p.state()).toBeNull()
})

it('can start early only with another participant and a live call', async () => {
  const f = fixture(); await f.arm(); f.others(true)
  await f.tick(); expect(f.deps.start).not.toHaveBeenCalled()
  f.call(); await f.tick(); expect(f.deps.start).toHaveBeenCalledOnce()
})

it('keeps early start off when Accessibility was not granted', async () => {
  const f = fixture(); f.deps.earlyStart.mockResolvedValue(false); await f.arm(); f.call(); f.others(true)
  await f.tick(); expect(f.deps.start).not.toHaveBeenCalled()
  expect(f.p.state()?.earlyStart).toBe(false)
  f.time(event.start); await f.tick(); expect(f.deps.start).toHaveBeenCalledOnce()
})

it('waits without opening audio when the timer ends without a call and expires after five minutes', async () => {
  const f = fixture(); await f.arm(); f.time(event.start); await f.tick()
  expect(f.p.state()?.phase).toBe('waiting')
  expect(f.deps.start).not.toHaveBeenCalled()
  f.time(event.start + PRE_CALL_WAIT_MS); f.call(); await f.tick()
  expect(f.deps.start).not.toHaveBeenCalled()
  expect(f.p.state()?.phase).toBe('cancelled')
})

it('starts if the call arrives during the bounded wait', async () => {
  const f = fixture(); await f.arm(); f.time(event.start + 1); await f.tick(); f.call(); await f.tick()
  expect(f.deps.start).toHaveBeenCalledOnce()
})

it('a joined call gets no advance notification', async () => {
  const f = fixture(); f.call(); await f.tick()
  expect(f.deps.notify).not.toHaveBeenCalled()
})

it('dismissal does not prepare or arm and cannot produce a repeat reminder', async () => {
  const f = fixture(); await f.tick(); f.time(event.start); await f.tick(); f.call(); await f.tick()
  expect(f.deps.notify).toHaveBeenCalledOnce()
  expect(f.deps.prepare).not.toHaveBeenCalled()
  expect(f.deps.start).not.toHaveBeenCalled()
})

it.each(['off', 'busy', 'invalid', 'cancel'] as const)('disarms for %s without changing the note', async reason => {
  const f = fixture(); await f.arm()
  if (reason === 'off') f.mode(false)
  if (reason === 'busy') f.ready(false)
  if (reason === 'invalid') f.valid(false)
  if (reason === 'cancel') f.p.cancel()
  f.time(event.start); f.call(); await f.tick()
  expect(f.deps.start).not.toHaveBeenCalled()
  expect(f.p.armed()).toBe(false)
})

it.each(['moved', 'cancelled', 'link', 'declined'] as const)('rechecks an accepted event when it is %s', async change => {
  const f = fixture(); await f.arm(); f.call(); f.time(event.start)
  f.deps.freshEvents.mockResolvedValue(change === 'cancelled' ? [] : [{ ...event,
    ...(change === 'moved' ? { start: event.start + 60_000 } : change === 'link' ? { url: 'https://call.example/other' } : { declined: true }),
  }])
  await f.tick()
  expect(f.p.state()?.phase).toBe('changed')
  expect(f.deps.start).not.toHaveBeenCalled()
})

it('never opens a stale notification link', async () => {
  const f = fixture(); await f.tick(); f.events([]); f.click()
  await vi.waitFor(() => expect(f.p.armed()).toBe(false))
  expect(f.deps.join).not.toHaveBeenCalled()
})

it('picks one overlap consistently and leaves an ambiguous call for Start now', async () => {
  const f = fixture()
  f.events([{ ...event, id: 'z' }, event]); await f.arm()
  expect(f.deps.notify.mock.calls[0][0].id).toBe('event')
  f.time(event.start); f.call(); await f.tick()
  expect(f.deps.start).not.toHaveBeenCalled()
  f.p.cancel(); f.call(false); await f.tick()
  expect(f.deps.notify).toHaveBeenCalledOnce()
})

it('leaves an existing recording or a completed note alone', async () => {
  const f = fixture(); f.ready(false); await f.tick(); expect(f.deps.notify).not.toHaveBeenCalled()
  f.ready(true); f.deps.available.mockReturnValue(false); await f.tick(); expect(f.deps.notify).not.toHaveBeenCalled()
})

it.each(['calendar', 'permission', 'capture'] as const)('disarms on %s failure', async failure => {
  const f = fixture(); await f.arm(); f.call(); f.time(event.start)
  if (failure === 'calendar') f.deps.freshEvents.mockRejectedValue(new Error('Offline'))
  if (failure === 'permission') f.deps.canRecord.mockResolvedValue(false)
  if (failure === 'capture') f.deps.start.mockReturnValue(false)
  await f.tick(); expect(f.p.state()?.phase).toBe('failed')
  if (failure !== 'capture') expect(f.deps.start).not.toHaveBeenCalled()
})

it('a lock or setting change during refresh invalidates the in-flight start', async () => {
  const f = fixture(); await f.arm(); f.call(); f.time(event.start)
  let resolve!: (events: CalEvent[]) => void
  f.deps.freshEvents.mockImplementation(() => new Promise(done => { resolve = done }))
  const tick = f.tick(); f.p.cancel(); resolve([event]); await tick
  expect(f.deps.start).not.toHaveBeenCalled()
})

it('rechecks the microphone after calendar and permission reads', async () => {
  const f = fixture(); await f.arm(); f.call(); f.time(event.start)
  f.deps.read.mockResolvedValue({ events: [event], micApps: [] })
  await f.tick(); expect(f.deps.start).not.toHaveBeenCalled()
})

it('does not assign two simultaneous call apps to one calendar event', async () => {
  const f = fixture(); await f.arm(); f.call(); f.time(event.start)
  const other = watchIds(null).find(id => callAppName(id) && callAppName(id) !== app)!
  f.deps.read.mockResolvedValue({ events: [event], micApps: [{ bundleId, name: app }, { bundleId: other, name: callAppName(other)! }] })
  await f.tick(); expect(f.deps.start).not.toHaveBeenCalled()
})

it.each([
  [{ url: null }, 'no-call-link'], [{ declined: true }, 'declined'], [{ solo: true }, 'solo'],
  [{ attendees: [] }, 'no-other-attendee'], [{ end: event.start }, 'invalid-duration'],
] as const)('diagnoses an in-window eligibility gate without opening a notification %j', async (patch, gate) => {
  const f = fixture(); f.events([{ ...event, ...patch, attendees: 'attendees' in patch ? [...patch.attendees] : event.attendees }]); await f.tick()
  expect(f.deps.diagnose).toHaveBeenCalledWith(expect.objectContaining({ id: 'event' }), gate)
  expect(f.deps.notify).not.toHaveBeenCalled()
})

it.each(['suspended', 'locked', 'onboarding', 'recording', 'background'])('treats the named %s gate as blocked', async gate => {
  const f = fixture(); f.ready(gate); await f.tick()
  expect(f.deps.diagnose).toHaveBeenLastCalledWith(event, gate)
  expect(f.deps.notify).not.toHaveBeenCalled()
})

it('diagnoses mode, active-call and existing-note gates only in the reminder window', async () => {
  const f = fixture(); f.time(event.start - PRE_CALL_MS - 1); await f.tick()
  expect(f.deps.diagnose).not.toHaveBeenCalled()
  f.time(event.start - PRE_CALL_MS); f.mode(false); await f.tick()
  expect(f.deps.diagnose).toHaveBeenLastCalledWith(event, 'disabled')
  f.mode(true); f.call(); await f.tick()
  expect(f.deps.diagnose).toHaveBeenLastCalledWith(event, 'call-active')
  f.call(false); f.deps.available.mockReturnValue(false); await f.tick()
  expect(f.deps.diagnose).toHaveBeenLastCalledWith(event, 'existing-note')
})

it('offers a moved event again even if its provider id is unchanged', async () => {
  const f = fixture(); await f.tick()
  const moved = { ...event, start: event.start + 3_600_000, end: event.end + 3_600_000 }
  f.events([moved]); f.time(moved.start - PRE_CALL_MS); await f.tick()
  expect(f.deps.notify).toHaveBeenCalledTimes(2)
  expect(f.deps.notify.mock.calls[1][0]).toEqual(moved)
})


it('hands an existing reminder to the live call once, without hiding it first', async () => {
  const f = fixture(); await f.tick(); f.call(); await f.tick(); await f.tick()
  expect(f.close).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ app }))
  expect(f.deps.notify).toHaveBeenCalledOnce()
  expect(f.deps.prepare).not.toHaveBeenCalled()
})

it.each(['moved', 'cancelled', 'declined'] as const)('closes a %s reminder before a simultaneous call offer', async reason => {
  const f = fixture(); await f.tick(); f.call()
  f.events(reason === 'cancelled' ? [] : [{ ...event, ...(reason === 'moved' ? { start: event.start + 60_000 } : { declined: true }) }])
  await f.tick()
  expect(f.close).toHaveBeenCalledExactlyOnceWith(undefined)
})

it('keeps a reminder available at now and accepts a click until it closes', async () => {
  const f = fixture(); await f.tick(); f.time(event.start); await f.tick()
  expect(f.close).not.toHaveBeenCalled()
  f.click()
  await vi.waitFor(() => expect(f.deps.join).toHaveBeenCalledWith(event.url))
})

it('a late Join and record still has a bounded wait for the call to open', async () => {
  const f = fixture(); await f.tick(); f.time(event.start + PRE_CALL_WAIT_MS + 1000); await f.tick(); f.click()
  await vi.waitFor(() => expect(f.deps.join).toHaveBeenCalled())
  f.call(); await f.tick()
  expect(f.deps.start).toHaveBeenCalledExactlyOnceWith('note', app)
})

it('closes an unanswered reminder ten minutes after the start', async () => {
  const f = fixture(); await f.tick(); f.time(event.start + PRE_CALL_LATE_MS - 1); await f.tick()
  expect(f.close).not.toHaveBeenCalled()
  f.time(event.start + PRE_CALL_LATE_MS); await f.tick()
  expect(f.close).toHaveBeenCalledOnce()
})
