// Ole 0.1.6: new items on the Live tab and in Right now. New means it arrived after the panel first rendered for the
// call, tracked by id: what a note opens with is not new, and a re-render never makes an old item new.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createAttention, createNewItems, createSeenWatch, NEW_FADE_MS, newChip, SEEN_AFTER_MS, SEEN_RATIO, textId } from '../../src/renderer/src/ole/oleNewTracker'
import { NEW_MS } from '../../src/renderer/src/ole/OleBullets'
import { OleNutshell } from '../../src/renderer/src/ole/OleNutshell'
import { OleRightNow } from '../../src/renderer/src/ole/OleRightNow'
import type { OleLiveState } from '../../src/shared/types'
import type { OleBullet } from '../../src/main/ole/core/types'

describe('the new-item tracker', () => {
  it('nothing is new on the first update (what the note opened with)', () => {
    const t = createNewItems()
    t.update(['a', 'b'], 0)
    expect(t.count()).toBe(0)
    expect(t.fresh('a', 0)).toBe(false)
    expect(t.unseen('a')).toBe(false)
  })

  it('an id that arrives later is fresh for the fade and unseen until seen; a re-render changes nothing', () => {
    const t = createNewItems()
    t.update(['a'], 0)
    t.update(['c', 'a'], 1_000)
    // the same ids again, in another order: still one new, by id, not by place
    t.update(['a', 'c'], 2_000)
    expect(t.count()).toBe(1)
    expect(t.unseen('c')).toBe(true)
    expect(t.unseen('a')).toBe(false)
    expect(t.fresh('c', 1_000 + NEW_FADE_MS - 1)).toBe(true)
    expect(t.fresh('c', 1_000 + NEW_FADE_MS)).toBe(false)
    expect(t.nextFade(2_000)).toBe(1_000 + NEW_FADE_MS)
    expect(t.nextFade(1_000 + NEW_FADE_MS)).toBeNull()
    expect(t.seen('c')).toBe(true)
    expect(t.seen('c')).toBe(false)
    expect(t.count()).toBe(0)
    // seen stays seen however often the list renders
    t.update(['a', 'c'], 3_000)
    expect(t.unseen('c')).toBe(false)
  })

  it('counts per list, including items not on screen, and clears them together (Show all)', () => {
    const t = createNewItems()
    t.update([], 0)
    t.update(['x', 'y', 'z'], 10)
    expect(t.count(['x', 'y'])).toBe(2)
    expect(t.count()).toBe(3)
    expect(t.seenAll(['x', 'y'])).toBe(true)
    expect(t.count()).toBe(1)
    expect(t.seenAll()).toBe(true)
    expect(t.seenAll()).toBe(false)
  })

  it('an item that leaves is no longer counted, and coming back does not make it new', () => {
    const t = createNewItems()
    t.update(['a'], 0)
    t.update(['a', 'b'], 1)
    t.update(['a'], 2)
    expect(t.count()).toBe(0)
    t.update(['a', 'b'], 3)
    expect(t.unseen('b')).toBe(false)
  })

  it('ids from words, and the header chip', () => {
    expect(textId('  Pilot   in January ')).toBe(textId('pilot in january'))
    expect(newChip(0)).toBe('')
    expect(newChip(2)).toBe('2 new')
  })
})

// a window beside the call is visible but not focused: only the person coming back to Ole clears the marks
class FakeDoc extends EventTarget {
  focused = false
  visibilityState = 'visible'
  hasFocus() { return this.focused }
}
const focus = (doc: FakeDoc, win: EventTarget, on: boolean) => { doc.focused = on; win.dispatchEvent(new Event(on ? 'focus' : 'blur')) }

describe('seen only once the person looks at Ole', () => {
  afterEach(() => { vi.useRealTimers() })

  it('the times: the wash fades over about 20 s, the bullets mark lasts as long, seen after a second on screen', () => {
    expect(NEW_FADE_MS).toBe(20_000)
    expect(NEW_MS).toBe(NEW_FADE_MS)
    expect(SEEN_AFTER_MS).toBe(1_000)
    expect(SEEN_RATIO).toBe(0.6)
    const t = createNewItems()
    t.update([], 0)
    t.update(['a'], 0)
    expect(t.fresh('a', 19_999)).toBe(true)
    expect(t.fresh('a', 20_000)).toBe(false)
    expect(t.nextFade(1)).toBe(20_000)
  })

  it('an unfocused window never marks an item seen by being on screen', () => {
    vi.useFakeTimers()
    const seen = vi.fn()
    const w = createSeenWatch(seen, false)
    w.onScreen(true)
    vi.advanceTimersByTime(60_000)
    expect(seen).not.toHaveBeenCalled()
  })

  it('a focused window marks an item seen after a second on screen, not before, and only once', () => {
    vi.useFakeTimers()
    const seen = vi.fn()
    const w = createSeenWatch(seen, true)
    w.onScreen(true)
    vi.advanceTimersByTime(SEEN_AFTER_MS - 1)
    expect(seen).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(seen).toHaveBeenCalledTimes(1)
    w.onScreen(false); w.onScreen(true)
    vi.advanceTimersByTime(5_000)
    expect(seen).toHaveBeenCalledTimes(1)
  })

  it('focus marks the items on screen seen after the delay; off screen ones wait; a blur before then restarts the wait', () => {
    vi.useFakeTimers()
    const doc = new FakeDoc()
    const win = new EventTarget()
    const attention = createAttention(doc, win)
    const watch = (onScreen: boolean) => {
      const seen = vi.fn()
      const w = createSeenWatch(seen, attention.looking())
      attention.subscribe(v => w.attention(v))
      w.onScreen(onScreen)
      return seen
    }
    const shown = [watch(true), watch(true)]
    const below = watch(false)
    vi.advanceTimersByTime(10_000)
    for (const s of [...shown, below]) expect(s).not.toHaveBeenCalled()
    focus(doc, win, true)
    vi.advanceTimersByTime(SEEN_AFTER_MS / 2)
    focus(doc, win, false)
    vi.advanceTimersByTime(10_000)
    for (const s of shown) expect(s).not.toHaveBeenCalled()
    focus(doc, win, true)
    vi.advanceTimersByTime(SEEN_AFTER_MS)
    for (const s of shown) expect(s).toHaveBeenCalledTimes(1)
    expect(below).not.toHaveBeenCalled()
  })

  it('a hidden or minimized window never marks anything seen, focus or not', () => {
    vi.useFakeTimers()
    const doc = new FakeDoc()
    const win = new EventTarget()
    const attention = createAttention(doc, win)
    doc.focused = true
    doc.visibilityState = 'hidden'
    expect(attention.looking()).toBe(false)
    const seen = vi.fn()
    const w = createSeenWatch(seen, attention.looking())
    const off = attention.subscribe(v => w.attention(v))
    w.onScreen(true)
    win.dispatchEvent(new Event('focus'))
    vi.advanceTimersByTime(10_000)
    expect(seen).not.toHaveBeenCalled()
    doc.visibilityState = 'visible'
    doc.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(SEEN_AFTER_MS)
    expect(seen).toHaveBeenCalledTimes(1)
    off()
  })

  it('a blur is never looking, even while hasFocus still says so; unsubscribing stops the calls', () => {
    const doc = new FakeDoc()
    const win = new EventTarget()
    const attention = createAttention(doc, win)
    const told: boolean[] = []
    const off = attention.subscribe(v => told.push(v))
    doc.focused = true
    win.dispatchEvent(new Event('blur'))
    win.dispatchEvent(new Event('focus'))
    off()
    win.dispatchEvent(new Event('blur'))
    expect(told).toEqual([false, true])
  })

  it('hover marks one item seen, whatever the focus, and leaves the others unseen', () => {
    const t = createNewItems()
    t.update([], 0)
    t.update(['a', 'b'], 1)
    expect(t.seen('a')).toBe(true)
    expect(t.unseen('a')).toBe(false)
    expect(t.unseen('b')).toBe(true)
    expect(t.count()).toBe(1)
  })

  it('a stopped watch (its item seen another way, or gone) never calls', () => {
    vi.useFakeTimers()
    const seen = vi.fn()
    const w = createSeenWatch(seen, true)
    w.onScreen(true)
    w.stop()
    vi.advanceTimersByTime(5_000)
    expect(seen).not.toHaveBeenCalled()
  })
})

const state = (o: Partial<OleLiveState> = {}): OleLiveState => ({ meetingId: 'm', bullets: [], topics: [{ id: 't-a', title: 'Gateway rollout', at: 1000, bulletIds: [] }],
  decisions: ['Pilot in January'], openQuestions: ['Which regions?'], answeredQuestions: [], keyStatements: [{ who: 'Dana', what: 'Budget approved', at: 2000 }], commitments: [], ...o } as unknown as OleLiveState)
const card = (id: string, at: number): OleBullet => ({ id, text: `Card ${id}`, source: 'Acme CRM', at, act: true, type: 'say' })

describe('a panel that opens with items shows nothing new', () => {
  it('the Live tab: no dot, no fresh highlight, no chip on first render', () => {
    const html = renderToStaticMarkup(createElement(OleNutshell, { state: state() }))
    expect(html).toContain('Gateway rollout')
    expect(html).not.toContain('ole-new-dot')
    expect(html).not.toContain('data-new-item')
    expect(html).not.toContain('ole-new-chip')
  })
  it('Right now: no dot, no chip on first render', () => {
    const html = renderToStaticMarkup(createElement(OleRightNow, { bullets: [card('b1', 1), card('b2', 2)], meetingId: 'm' }))
    expect(html).toContain('Card b1')
    expect(html).not.toContain('ole-new-dot')
    expect(html).not.toContain('ole-now-new')
  })
})
