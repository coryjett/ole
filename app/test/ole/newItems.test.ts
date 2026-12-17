// Ole 0.1.6: new items on the Live tab and in Right now. New means it arrived after the panel first rendered for the
// call, tracked by id: what a note opens with is not new, and a re-render never makes an old item new.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createAttention, createNewItems, createSeenWatch, MIN_UNSEEN_MS, NEW_FADE_MS, newChip, SEEN_AFTER_MS, SEEN_RATIO, textId } from '../../src/renderer/src/ole/oleNewTracker'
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
    expect(t.seen('c', 1_000 + MIN_UNSEEN_MS)).toBe(true)
    expect(t.seen('c', 1_000 + MIN_UNSEEN_MS)).toBe(false)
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
    const later = 10 + MIN_UNSEEN_MS
    expect(t.seenAll(['x', 'y'], later)).toBe(true)
    expect(t.count()).toBe(1)
    expect(t.seenAll(undefined, later)).toBe(true)
    expect(t.seenAll(undefined, later)).toBe(false)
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

  it('hover after the minimum marks one item seen, whatever the focus, and leaves the others unseen', () => {
    const t = createNewItems()
    t.update([], 0)
    t.update(['a', 'b'], 1)
    expect(t.seen('a', 1 + MIN_UNSEEN_MS)).toBe(true)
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

// the person often keeps Ole up and focused during a call: a dot lasts MIN_UNSEEN_MS whatever happens, then the rules above
describe('a new item stays marked for at least 30 s', () => {
  afterEach(() => { vi.useRealTimers() })

  /** a list with one item 'a' arriving now, and a watch on it as useSeenOnView makes one */
  const arrive = (looking: boolean) => {
    const t = createNewItems()
    t.update([], Date.now())
    t.update(['a'], Date.now())
    const seen = vi.fn(() => t.seen('a', Date.now()))
    const w = createSeenWatch(seen, looking, (t.seenFrom('a') ?? 0) - Date.now())
    return { t, w, seen }
  }

  it('the minimum is 30 s; the wash still fades at 20 s', () => {
    expect(MIN_UNSEEN_MS).toBe(30_000)
    expect(NEW_FADE_MS).toBe(20_000)
    const t = createNewItems()
    t.update([], 0)
    t.update(['a'], 100)
    expect(t.seenFrom('a')).toBe(100 + MIN_UNSEEN_MS)
    expect(t.seenFrom('nope')).toBeNull()
    expect(t.fresh('a', 100 + NEW_FADE_MS)).toBe(false)
    expect(t.unseen('a')).toBe(true)
  })

  it('a focused, on-screen item keeps its dot for 30 s, then clears about a second later, with no new event', () => {
    vi.useFakeTimers()
    const { t, w, seen } = arrive(true)
    w.onScreen(true)
    vi.advanceTimersByTime(MIN_UNSEEN_MS)
    expect(seen).not.toHaveBeenCalled()
    expect(t.unseen('a')).toBe(true)
    expect(t.count()).toBe(1)
    vi.advanceTimersByTime(SEEN_AFTER_MS - 1)
    expect(t.unseen('a')).toBe(true)
    vi.advanceTimersByTime(1)
    expect(seen).toHaveBeenCalledTimes(1)
    expect(t.unseen('a')).toBe(false)
    expect(t.count()).toBe(0)
  })

  it('hover at 5 s does not clear it; hover after 30 s does', () => {
    vi.useFakeTimers()
    const { t } = arrive(false)
    vi.advanceTimersByTime(5_000)
    expect(t.seen('a', Date.now())).toBe(false)
    expect(t.unseen('a')).toBe(true)
    expect(t.count()).toBe(1)
    vi.advanceTimersByTime(MIN_UNSEEN_MS - 5_000)
    expect(t.seen('a', Date.now())).toBe(true)
    expect(t.count()).toBe(0)
  })

  it('an unfocused window keeps the dot past 30 s', () => {
    vi.useFakeTimers()
    const { t, w, seen } = arrive(false)
    w.onScreen(true)
    vi.advanceTimersByTime(MIN_UNSEEN_MS * 3)
    expect(seen).not.toHaveBeenCalled()
    expect(t.unseen('a')).toBe(true)
    expect(t.count()).toBe(1)
  })

  it('focus gained before 30 s does not clear it early; focus gained after 30 s clears it about a second later', () => {
    vi.useFakeTimers()
    const doc = new FakeDoc()
    const win = new EventTarget()
    const attention = createAttention(doc, win)
    const t = createNewItems()
    t.update([], Date.now())
    t.update(['a', 'b'], Date.now())
    const watch = (id: string) => {
      const seen = vi.fn(() => t.seen(id, Date.now()))
      const w = createSeenWatch(seen, attention.looking(), (t.seenFrom(id) ?? 0) - Date.now())
      attention.subscribe(v => w.attention(v))
      w.onScreen(true)
      return seen
    }
    const a = watch('a')
    vi.advanceTimersByTime(5_000)
    // focus at 5 s, lost again at 10 s: nothing clears
    focus(doc, win, true)
    vi.advanceTimersByTime(5_000)
    focus(doc, win, false)
    expect(a).not.toHaveBeenCalled()
    vi.advanceTimersByTime(MIN_UNSEEN_MS)
    expect(a).not.toHaveBeenCalled()
    expect(t.count()).toBe(2)
    // focus at 40 s: seen a second later
    focus(doc, win, true)
    vi.advanceTimersByTime(SEEN_AFTER_MS)
    expect(a).toHaveBeenCalledTimes(1)
    expect(t.unseen('a')).toBe(false)
    // 'b' has no watch (off screen): still counted
    expect(t.count()).toBe(1)
  })

  it('Show all clears only items older than 30 s; younger ones keep their dot and count, then clear once on screen and focused', () => {
    vi.useFakeTimers()
    const t = createNewItems()
    t.update([], Date.now())
    t.update(['old'], Date.now())
    vi.advanceTimersByTime(MIN_UNSEEN_MS + 1_000)
    t.update(['old', 'young'], Date.now())
    vi.advanceTimersByTime(10_000)
    expect(t.count(['old', 'young'])).toBe(2)
    // Show all opened: the old one is seen, the young one (10 s) keeps its dot
    expect(t.seenAll(['old', 'young'], Date.now())).toBe(true)
    expect(t.unseen('old')).toBe(false)
    expect(t.unseen('young')).toBe(true)
    expect(t.count(['old', 'young'])).toBe(1)
    // the open list shows it, in a focused window: seen a second after its 30 s
    const seen = vi.fn(() => t.seen('young', Date.now()))
    const w = createSeenWatch(seen, true, (t.seenFrom('young') ?? 0) - Date.now())
    w.onScreen(true)
    vi.advanceTimersByTime(MIN_UNSEEN_MS - 10_000)
    expect(t.unseen('young')).toBe(true)
    vi.advanceTimersByTime(SEEN_AFTER_MS)
    expect(seen).toHaveBeenCalledTimes(1)
    expect(t.count()).toBe(0)
  })

  it('a stopped watch never calls, even once its minimum is over', () => {
    vi.useFakeTimers()
    const { w, seen } = arrive(true)
    w.onScreen(true)
    w.stop()
    vi.advanceTimersByTime(MIN_UNSEEN_MS * 2)
    expect(seen).not.toHaveBeenCalled()
  })
})
