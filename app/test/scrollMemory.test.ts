import { afterEach, expect, it, vi } from 'vitest'
import { forgetScroll, rememberedScroll, rememberScrollPositions, useScrollMemory } from '../src/renderer/src/useScrollMemory'

const effects = vi.hoisted(() => [] as (() => void | (() => void))[])
vi.mock('react', () => ({ useRef: () => ({ current: null }), useLayoutEffect: (run: () => void | (() => void)) => effects.push(run) }))
afterEach(() => { effects.length = 0; forgetScroll('notes'); forgetScroll('transcript') })

it('lets only the active panel remember the shared page viewport and forgets an explicit tab reset', () => {
  const el = Object.assign(new EventTarget(), { clientHeight: 400, scrollTop: 120 }) as unknown as HTMLElement
  const shared = { current: el }
  expect(useScrollMemory('notes', true, shared)).toBe(shared)
  const cleanup = effects.pop()!()
  el.dispatchEvent(new Event('scroll'))
  expect(rememberedScroll('notes')).toBe(120)
  useScrollMemory('transcript', false, shared)
  expect(effects.pop()!()).toBeUndefined()
  el.scrollTop = 240
  rememberScrollPositions()
  expect(rememberedScroll('notes')).toBe(240)
  expect(rememberedScroll('transcript')).toBeUndefined()
  cleanup?.()
  el.scrollTop = 0
  useScrollMemory('notes', true, shared)
  const restored = effects.pop()!()
  expect(el.scrollTop).toBe(240)
  restored?.()
  forgetScroll('notes')
  expect(rememberedScroll('notes')).toBeUndefined()
})
