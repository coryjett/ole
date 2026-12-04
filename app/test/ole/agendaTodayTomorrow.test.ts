import { afterEach, expect, it, vi } from 'vitest'
import { createElement, useEffect, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Agenda } from '../../src/renderer/src/components/Agenda'
import { eventPhase, recordingChoices, shiftDay } from '../../src/renderer/src/agenda'
import { pickNext } from '../../src/shared/comingUp'
import { agendaNoteAction } from '../../src/shared/agendaNote'
import { matchEvent } from '../../src/main/detect'
import { traySchedule, trayMeetingTitle } from '../../src/main/ole/yogurt/traySchedule'
import type { AgendaEvent } from '../../src/shared/types'

vi.mock('react', async importOriginal => ({ ...await importOriginal<typeof import('react')>(), useEffect: vi.fn() }))
vi.mock('../../src/renderer/src/components/ScrollFade', () => ({ ScrollFade: ({ children }: { children: ReactNode }) => children }))
vi.mock('../../src/renderer/src/components/TrashToast', () => ({ toasts: { add: vi.fn(), close: vi.fn() } }))
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

const at = (h: number, m = 0, days = 0) => new Date(2026, 11, 4 + days, h, m).getTime()
const now = at(9, 48)
const event = (id: string, start: number, end: number, extra: Partial<AgendaEvent> = {}): AgendaEvent =>
  ({ id, title: id, start, end, attendees: [{ name: 'Dana', email: null }], url: null, ...extra })
// Google's working location is skipped when read (googleCalendar.test.ts); an all-day event that is a real one stays, as all-day
const holiday = event('Company holiday', at(0), at(0, 0, 1), { allDay: true, attendees: [] })

function stub(byDay: Record<number, AgendaEvent[]>) {
  const day = vi.fn(async (when: number) => ({ status: 'granted', events: byDay[new Date(when).getDate()] ?? [] }))
  vi.stubGlobal('window', {
    addEventListener: vi.fn(), removeEventListener: vi.fn(), matchMedia: () => ({ matches: true }),
    yogurt: { capabilities: {}, calendar: { day, onChange: () => () => {} }, meetings: { onChange: () => () => {} } },
  })
  return day
}
const render = (jumpTo?: { at: number }) => {
  vi.mocked(useEffect).mockClear()
  return renderToStaticMarkup(createElement(Agenda, { revision: 0, onStart: async () => {}, onOpen() {}, jumpTo }))
}
const load = () => vi.mocked(useEffect).mock.calls.find(([, deps]) => deps?.length === 3 && typeof deps[0] === 'function')![0]()

it('the default view is Today with Tomorrow below it; another day picked shows that day alone', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now)
  const day = stub({ 4: [holiday, event('PT', at(9), at(10)), event('Elliott followup', at(13), at(14))], 5: [event('GROOMING', at(7, 0, 1), at(8, 0, 1))], 8: [event('Monday sync', at(10, 0, 4), at(11, 0, 4))] })
  render(); const cleanup = load()
  await vi.waitFor(() => expect(render()).toContain('GROOMING'))
  const html = render()
  expect(html).toContain('data-testid="agenda-tomorrow"')
  expect(html.indexOf('Elliott followup')).toBeLessThan(html.indexOf('GROOMING'))
  expect(html).toMatch(/<h3>Tomorrow<\/h3><span>Dec 5<\/span>/)
  // the all-day event reads All day, never 12:00 AM
  expect(html).toContain('All day')
  expect(html).not.toContain('12:00 AM')
  expect(day.mock.calls.map(([when]) => new Date(when).getDate())).toEqual([4, 5])
  cleanup?.()

  const monday = shiftDay(at(12, 0, 4), 0)
  render({ at: monday }); const again = load()
  await vi.waitFor(() => expect(render({ at: monday })).toContain('Monday sync'))
  expect(render({ at: monday })).not.toContain('agenda-tomorrow')
  again?.()
})

it('an all-day event is never "now": not in Take notes, not the Agenda\'s next, not Take notes in its card, not call detection, not the menu bar', () => {
  const pt = event('PT', at(9, 30), at(10, 30))
  expect(eventPhase(holiday, now)).toBe('upcoming')
  expect(recordingChoices([holiday, pt], now).map(e => e.id)).toEqual(['PT'])
  expect(pickNext([holiday], now)).toBeUndefined()
  expect(agendaNoteAction(holiday, undefined, now)).toBe('prepare')
  expect(matchEvent([{ ...holiday, start: now - 60_000, end: now + 3600_000 }], now)).toBeNull()
  const s = traySchedule([{ ...holiday, url: 'https://meet.example.com/x' }], now)
  expect(s.current).toBeUndefined()
  expect(trayMeetingTitle(s, now)).toBeUndefined()
})
