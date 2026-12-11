import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { KeyboardEvent, MouseEvent } from 'react'
import type { WidgetView } from '../src/shared/types'
import { useRecorder } from '../src/renderer/src/recorder'
import { useSwapGuard } from '../src/renderer/src/useSwapGuard'

const hooks = vi.hoisted(() => ({ states: [] as unknown[], refs: [] as { current: unknown }[], effects: [] as (() => void | (() => void))[], state: 0, ref: 0 }))
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const i = hooks.state++
    if (!(i in hooks.states)) hooks.states[i] = initial
    return [hooks.states[i], (next: unknown) => { hooks.states[i] = next }]
  },
  useRef: (initial: unknown) => hooks.refs[hooks.ref++] ?? (hooks.refs[hooks.ref - 1] = { current: initial }),
  useEffect: (effect: () => void) => { hooks.effects.push(effect) },
}))
const render = <T>(fn: () => T) => { hooks.state = 0; hooks.ref = 0; return fn() }
const view = (id = 'first', paused = false): WidgetView => ({ kind: 'recording', meetingId: id, title: 'Planning', elapsedMs: 222_000, at: 0, note: null, crashed: false, paused: paused || undefined })
let changed: (value: WidgetView | null) => void
let initial: (value: WidgetView | null) => void
const stop = vi.fn(), off = vi.fn()
beforeEach(() => {
  hooks.states = []; hooks.refs = []; hooks.effects = []; vi.clearAllMocks()
  vi.stubGlobal('window', { yogurt: {
    meetings: { stop },
    widget: { state: () => new Promise(resolve => { initial = resolve }), onState: (cb: typeof changed) => { changed = cb; return off } },
  } })
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

it('keeps one live snapshot, ignores a stale initial read, and shows paused recording as active', async () => {
  expect(render(useRecorder).view).toBeUndefined()
  const cleanup = hooks.effects[0]()
  changed(view()); initial(null); await Promise.resolve()
  expect(render(useRecorder)).toMatchObject({ recording: true, view: { meetingId: 'first' } })
  changed(view('first', true))
  expect(render(useRecorder)).toMatchObject({ recording: true, view: { paused: true } })
  cleanup?.(); expect(off).toHaveBeenCalledOnce()
})

it('releases the recorder immediately on Stop, refuses a second Stop, and accepts a later session', () => {
  render(useRecorder); hooks.effects[0](); changed(view())
  const active = render(useRecorder)
  expect(active.stop('other', true)).toBe(false)
  expect(active.stop('first', false)).toBe(true)
  expect(active.stop('first', false)).toBe(false)
  expect(render(useRecorder)).toMatchObject({ recording: false, stopped: { id: 'first', pointer: false } })
  changed(view()) // An already queued recording snapshot cannot resurrect the stopped control.
  expect(render(useRecorder).recording).toBe(false)
  changed(null); changed(view())
  expect(render(useRecorder)).toMatchObject({ recording: true, stopped: undefined })
  expect(stop).toHaveBeenCalledExactlyOnceWith('first')
})

it('blocks double clicks at 90 and 260 ms after a swap and permits the action at 300 ms', () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000)
  render(() => useSwapGuard('recording'))
  const click = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as MouseEvent
  const next = render(() => useSwapGuard('resume'))
  for (const elapsed of [90, 260]) {
    clock.mockReturnValue(1_000 + elapsed); next.onClickCapture(click)
  }
  expect(click.preventDefault).toHaveBeenCalledTimes(2)
  expect(click.stopPropagation).toHaveBeenCalledTimes(2)
  clock.mockReturnValue(1_300); next.onClickCapture(click)
  expect(click.preventDefault).toHaveBeenCalledTimes(2)
  // Rendering the unchanged action does not restart the guard.
  render(() => useSwapGuard('resume')).onClickCapture(click)
  expect(click.preventDefault).toHaveBeenCalledTimes(2)
})

it('allows immediate recording controls after start or reload, but guards the replacement after Stop', () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(1_000)
  const click = { preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as MouseEvent
  render(() => useSwapGuard(false, true))
  render(() => useSwapGuard(true, false)).onClickCapture(click)
  expect(click.preventDefault).not.toHaveBeenCalled()
  clock.mockReturnValue(1_050)
  const stopped = render(() => useSwapGuard(false, true))
  clock.mockReturnValue(1_310)
  stopped.onClickCapture(click)
  expect(click.preventDefault).toHaveBeenCalledOnce()
  clock.mockReturnValue(1_350)
  stopped.onClickCapture(click)
  expect(click.preventDefault).toHaveBeenCalledOnce()
})

it.each(['Enter', ' '])('held %s cannot activate a replacement control, even after the click guard expires', key => {
  const guard = render(() => useSwapGuard('resume'))
  const event = { key, repeat: true, preventDefault: vi.fn() } as unknown as KeyboardEvent
  guard.onKeyDownCapture(event)
  expect(event.preventDefault).toHaveBeenCalledOnce()
  guard.onKeyDownCapture({ ...event, repeat: false } as KeyboardEvent)
  expect(event.preventDefault).toHaveBeenCalledOnce()
})
