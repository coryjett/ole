import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { recorderSnapshot, swapRecorderLabel, swapRecorder, observeToolbar, useRecorderSwap } from '../src/renderer/src/useRecorderSwap'
import { motion } from '../src/renderer/src/motion'

const hooks = vi.hoisted(() => ({ reduced: false, effect: () => undefined as void | (() => void) }))
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useLayoutEffect: (effect: typeof hooks.effect) => { hooks.effect = effect },
}))
vi.mock('../src/renderer/src/motion', async original => ({ ...await original<typeof import('../src/renderer/src/motion')>(), useReducedMotion: () => hooks.reduced }))

function part(width: number, children: any[] = []): any {
  return { computed: { color: 'rgb(255, 255, 255)', borderColor: 'rgba(255, 255, 255, 0.15)', opacity: '1' },
    style: { setProperty: vi.fn(), removeProperty: vi.fn(), inlineSize: '', opacity: '', transition: '' },
    classList: { add: vi.fn() }, dataset: {}, inert: false,
    getBoundingClientRect: () => ({ width }), querySelectorAll: () => children, querySelector: () => null, children,
    removeAttribute: vi.fn(), setAttribute: vi.fn(), remove: vi.fn(),
    animate: vi.fn(() => ({ cancel: vi.fn() })),
  }
}
function setup(from = 198, to = 145) {
  const oldGlyph = part(0), glyph = part(0), copyGlyph = part(0)
  const old = part(from, [oldGlyph]), current = part(to, [glyph]), picture = part(from, [copyGlyph])
  old.cloneNode = vi.fn(() => picture)
  const slot = part(from)
  slot.querySelector = (selector: string) => selector.includes(':not') ? old : null
  const snapshot = recorderSnapshot(slot)!
  slot.getBoundingClientRect = () => ({ width: to }); slot.querySelector = () => current; slot.append = vi.fn()
  return { slot, snapshot, old, current, picture, glyph, copyGlyph }
}
beforeEach(() => {
  vi.useFakeTimers(); hooks.reduced = false
  vi.stubGlobal('getComputedStyle', (element: any) => element.computed)
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('crossfades the distinct live control immediately over 180 ms, retaining one inert, unnamed picture only during the swap', () => {
  const { slot, snapshot, current, picture, glyph, copyGlyph } = setup()
  const cleanup = swapRecorder(slot, snapshot)
  expect(slot.dataset.recorderSwap).toBe('in')
  expect(slot.style.inlineSize).toBe('145px')
  expect(slot.style.setProperty).toHaveBeenCalledWith('--recorder-reach', '53px')
  expect(picture.inert).toBe(true)
  expect(picture.setAttribute).toHaveBeenCalledWith('aria-hidden', 'true')
  for (const element of [picture, copyGlyph]) for (const attribute of ['id', 'data-testid']) expect(element.removeAttribute).toHaveBeenCalledWith(attribute)
  expect(picture.animate).toHaveBeenCalledWith([{ color: 'rgb(255, 255, 255)' }, { color: 'transparent' }], { duration: 180, easing: motion.ease, fill: 'forwards' })
  expect(copyGlyph.animate.mock.calls[0][0][1]).toEqual({ color: 'transparent', borderColor: 'transparent' })
  expect(current.animate).toHaveBeenCalledWith([{ color: 'transparent' }, { color: 'rgb(255, 255, 255)' }], { duration: 180, easing: motion.ease, fill: 'backwards' })
  vi.advanceTimersByTime(179); expect(picture.remove).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1); expect(picture.remove).toHaveBeenCalledOnce()
  expect(slot.dataset.recorderSwap).toBeUndefined()
  for (const element of [picture, copyGlyph, current, glyph]) expect(element.animate.mock.results[0].value.cancel).toHaveBeenCalledOnce()
  expect(slot.style.removeProperty).toHaveBeenCalledWith('inline-size')
  cleanup()
})

it('a reversal takes the drawn width, opacity and partial glyphs instead of flashing them at full strength', () => {
  const { slot, old, current, picture } = setup(145, 198)
  const fading = part(198); fading.computed.opacity = '0.38'
  slot.dataset.recorderSwap = 'out'
  slot.getBoundingClientRect = () => ({ width: 171 })
  slot.querySelector = (selector: string) => selector.includes(':not') ? old : fading
  old.computed = { ...old.computed, color: 'rgba(255, 255, 255, 0.16)', opacity: '0.62' }
  const snapshot = recorderSnapshot(slot)!
  expect(snapshot).toMatchObject({ width: 171, control: .62, underneath: .38 })
  slot.getBoundingClientRect = current.getBoundingClientRect; slot.querySelector = () => current
  const cleanup = swapRecorder(slot, snapshot)
  expect(slot.dataset.recorderSwap).toBe('out')
  expect(picture.animate.mock.calls[0][0][0]).toEqual({ color: 'rgba(255, 255, 255, 0.16)' })
  cleanup()
  expect(picture.remove).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(300)
  expect(picture.remove).toHaveBeenCalledOnce()
})

it('never delays incoming live glyphs while the recorder makes room', () => {
  const { slot, snapshot, current } = setup(111, 220)
  const cleanup = swapRecorder(slot, snapshot)
  expect(current.animate.mock.calls[0][1]).toEqual({ duration: 180, easing: motion.ease, fill: 'backwards' })
  vi.advanceTimersByTime(180)
  expect(slot.dataset.recorderSwap).toBeUndefined()
  cleanup()
})

function toolbar() {
  let current: any, group: any, update!: () => void
  const notes = Object.assign(new EventTarget(), part(0))
  notes.querySelector = (selector: string) => selector.includes(':scope>') ? group : null
  const header = { dataset: { note: 'false' }, computed: { columnGap: '12px', direction: 'ltr' }, querySelector: (selector: string) => selector === '#workspace-note-actions' ? notes : null }
  const slot = part(0)
  const widthsRead: string[] = []
  slot.parentElement = header; slot.append = vi.fn()
  slot.querySelector = (selector: string) => selector === '[aria-busy=true]' ? current?.busy ? current : null : selector.includes(':not') ? current : null
  slot.getBoundingClientRect = () => { widthsRead.push(slot.style.inlineSize); return { width: current?.getBoundingClientRect().width ?? 0 } }
  const observer = { observe: vi.fn(), disconnect: vi.fn() }
  vi.stubGlobal('MutationObserver', class { constructor(callback: () => void) { update = callback; return observer } })
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1)); vi.stubGlobal('cancelAnimationFrame', vi.fn())
  const set = (label: string | null, width = 100, busy = false) => {
    current = label === null ? undefined : part(width)
    if (current) {
      current.busy = busy
      current.matches = () => label === 'live'
      current.querySelector = (selector: string) => selector.includes(':not') ? { textContent: label } : null
      current.cloneNode = () => ({ ...part(width), wasBusy: busy })
    }
    update?.()
  }
  const showNote = () => {
    group = part(96); group.cloneNode = () => part(96); notes.children = [group]
    update()
    return group
  }
  return { slot, set, observer, widthsRead, notes, showNote }
}

it('finishes the note toolbar entrance on focus so an immediately opened keyboard menu has an unclipped anchor', () => {
  const { slot, set, notes, showNote } = toolbar()
  set('Record')
  const cleanup = observeToolbar(slot)
  const group = showNote()
  expect(notes.dataset.toolbarSwap).toBe('true')
  const animation = group.animate.mock.results[0].value
  expect(animation.cancel).not.toHaveBeenCalled()
  notes.dispatchEvent(new Event('focusin'))
  expect(notes.dataset.toolbarSwap).toBeUndefined()
  expect(animation.cancel).toHaveBeenCalledOnce()
  expect(notes.style.removeProperty).toHaveBeenCalledWith('inline-size')
  expect(group.remove).not.toHaveBeenCalled()
  vi.advanceTimersByTime(180)
  cleanup()
  notes.dispatchEvent(new Event('focusin'))
  expect(animation.cancel).toHaveBeenCalledOnce()
})

it('starts only on a changed populated toolbar, not first paint, delayed portal mounting or elapsed ticks', () => {
  const { slot, set, observer, widthsRead } = toolbar()
  const cleanup = observeToolbar(slot)
  set(null); set('Take notes · Planning', 220)
  expect(slot.append).not.toHaveBeenCalled()
  set('Take notes · Planning', 220)
  expect(slot.append).not.toHaveBeenCalled()
  set(null); set('live', 110)
  expect(slot.append).toHaveBeenCalledOnce()
  expect(widthsRead).toContain('220px') // Start at the previous label's width, before the portal replaced it.
  vi.advanceTimersByTime(180)
  set('Record', 198)
  expect(slot.append).toHaveBeenCalledTimes(2)
  set('Record', 198)
  expect(slot.append).toHaveBeenCalledTimes(2)
  cleanup()
  expect(observer.disconnect).toHaveBeenCalledOnce()
  expect(slot.dataset.recorderSwap).toBeUndefined()
})

it('reduced motion never subscribes or animates', () => {
  const { slot, observer } = toolbar()
  hooks.reduced = true
  useRecorderSwap({ current: slot }); hooks.effect()
  expect(observer.observe).not.toHaveBeenCalled()
  expect(slot.append).not.toHaveBeenCalled()
})

it('keeps the ready label through the brief disabled Start or Resume state', () => {
  const { slot, set } = toolbar()
  set('Resume recording', 173)
  const cleanup = observeToolbar(slot)
  set('Resume recording', 173, true)
  set('live', 198)
  expect(slot.append.mock.calls[0][0].wasBusy).toBe(false)
  cleanup()
})

it('crossfades only the label and cancels cleanly, leaving the button, mic and chevron untouched', () => {
  const oldText = part(40), newText = part(90), label = part(90, [newText])
  const mic = part(14), chevron = part(13), button = part(150, [mic, label]), slot = part(178, [button, chevron])
  label.querySelector = () => newText; label.append = vi.fn()
  slot.querySelector = () => label
  const stop = swapRecorderLabel(slot, { width: 40, parts: [{ picture: oldText, opacity: '1' }] })!
  expect(label.animate).toHaveBeenCalledWith([{ inlineSize: '40px' }, { inlineSize: '90px' }], { duration: 180, easing: motion.ease, fill: 'both' })
  expect(oldText.animate).toHaveBeenCalledWith([{ opacity: '1' }, { opacity: 0 }], { duration: 180, easing: motion.ease, fill: 'both' })
  expect(newText.animate).toHaveBeenCalledWith([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: motion.ease, fill: 'both' })
  for (const element of [slot, button, mic, chevron]) {
    expect(element.animate).not.toHaveBeenCalled()
    expect(element.remove).not.toHaveBeenCalled()
  }
  expect(oldText.setAttribute).toHaveBeenCalledWith('aria-hidden', 'true')
  vi.advanceTimersByTime(180)
  expect(oldText.remove).toHaveBeenCalledOnce()
  expect(slot.dataset.labelSwap).toBeUndefined()
  stop()
})

it.each([false, true])('follows the recorder width through Pause, Resume, Stop and Resume recording (reduced=%s)', reduced => {
  const css = readFileSync(new URL('../src/renderer/src/workspace.css', import.meta.url), 'utf8')
  const rule = (selector: string) => [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)].find(([, head]) => head.trim().endsWith(selector))?.[2] ?? ''
  const px = (body: string, name: string, fallback = 0) => Number(body.match(new RegExp(`(?:^|;)\\s*${name}:(-?[\\d.]+)(?:px)?(?:;|$)`))?.[1] ?? fallback)
  const icon = rule('.recording-return-icon'), pausedIcon = rule('.workspace-recorder[data-paused=true] .recording-return-icon')
  const pausedMargin = px(rule('.workspace-recorder[data-paused=true]'), 'margin-inline-start')
  const pausedWidth = 198 - px(icon, 'inline-size') + px(pausedIcon, 'inline-size', px(icon, 'inline-size')) + px(pausedIcon, 'margin-inline-start')
  const widths: number[] = [], controls: number[] = []
  const { slot, set } = toolbar()
  set('live', 198)
  const cleanup = reduced ? undefined : observeToolbar(slot)
  for (const state of ['record', 'pause', 'resume', 'pause', 'stop', 'resume recording']) {
    const control = state === 'stop' ? 173.40625 : state === 'pause' ? pausedWidth : 198
    const width = control + (state === 'pause' ? pausedMargin : 0)
    set(state === 'stop' ? 'Resume recording' : 'live', control)
    expect(width).toBe(control) // No reserved blank space outside the recorder.
    widths.push(width); controls.push(control)
    if (state === 'stop' || state === 'resume recording') {
      if (reduced) expect(slot.dataset.recorderSwap).toBeUndefined()
      else expect(slot.style.inlineSize).toBe(`${control}px`)
    }
    vi.advanceTimersByTime(180)
  }
  cleanup?.()
  expect(widths).toEqual([198, 174, 198, 174, 173.40625, 198])
  expect(controls).toEqual(widths)
  expect(slot.append).toHaveBeenCalledTimes(reduced ? 0 : 2)
  expect(css).toContain('transition:inline-size var(--dur-base) var(--ease-out)')
  expect(css).toMatch(/@media \(prefers-reduced-motion:reduce\)\s*\{\s*\.workspace-recorder,\.recording-return-icon,\.workspace-recorder \.swap>\* \{ transition:none; \}/)
})
