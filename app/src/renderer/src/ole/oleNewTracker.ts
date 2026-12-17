// Ole: what is new on the Live tab and in Right now (0.1.6). An item is new when it arrived after the panel first
// rendered for this call: the items there when a note opens are not, and a re-render never makes an old item new,
// since items are tracked by id, never by their place in a list. A new item is fresh (a fading highlight) for
// NEW_FADE_MS after it arrived, and unseen (a dot, and a count in its header) until the person has looked: hovered,
// its list opened in full, or on screen about SEEN_AFTER_MS while Ole's window has focus (createSeenWatch). During a
// call the window often sits beside the call, visible but not focused; being on screen then never counts, so the dots
// and counts build up until the person comes back to Ole. Pure: the React side is OleNewItems.tsx.

/** how long a new item's highlight takes to fade (a new bullet's mark lasts as long, OleBullets' NEW_MS) */
export const NEW_FADE_MS = 20_000
/** how long a new item has to be on screen, with the window focused, to count as seen */
export const SEEN_AFTER_MS = 1_000
/** share of an item that has to be on screen for that */
export const SEEN_RATIO = 0.6

export type NewItems = {
  /** the ids a list holds now; the first call is the baseline, so nothing in it is new. Ids that left are forgotten */
  update(ids: readonly string[], now: number): void
  /** arrived after the first update, and within NEW_FADE_MS of now */
  fresh(id: string, now: number): boolean
  /** arrived after the first update and not seen yet */
  unseen(id: string): boolean
  /** marks one seen; true when that changed anything */
  seen(id: string): boolean
  /** marks these (or every) id seen; true when that changed anything */
  seenAll(ids?: readonly string[]): boolean
  /** how many of these ids (or of all) are unseen */
  count(ids?: readonly string[]): number
  /** when the next fresh item stops being fresh; null when none is */
  nextFade(now: number): number | null
}

export function createNewItems(): NewItems {
  let baseline = false
  const known = new Set<string>()
  const arrived = new Map<string, number>()
  const unseen = new Set<string>()
  return {
    update(ids, now) {
      const current = new Set(ids)
      if (!baseline) { baseline = true; for (const id of current) known.add(id); return }
      for (const id of current) {
        if (known.has(id)) continue
        known.add(id)
        arrived.set(id, now)
        unseen.add(id)
      }
      // an id that left the list is forgotten as new (it may come back, as anything known does, not new)
      for (const id of [...unseen]) if (!current.has(id)) unseen.delete(id)
      for (const id of [...arrived.keys()]) if (!current.has(id)) arrived.delete(id)
    },
    fresh(id, now) { const at = arrived.get(id); return at !== undefined && now - at < NEW_FADE_MS },
    unseen: id => unseen.has(id),
    seen: id => unseen.delete(id),
    seenAll(ids) {
      const list = ids ?? [...unseen]
      let changed = false
      for (const id of list) if (unseen.delete(id)) changed = true
      return changed
    },
    count(ids) { return ids ? ids.filter(id => unseen.has(id)).length : unseen.size },
    nextFade(now) {
      let next: number | null = null
      for (const at of arrived.values()) { const end = at + NEW_FADE_MS; if (end > now && (next === null || end < next)) next = end }
      return next
    },
  }
}

/** whether the person may be looking at Ole: its window has focus and is not hidden or minimized */
export type Attention = {
  looking(): boolean
  /** called with looking() whenever the window gains or loses focus or is shown or hidden; returns the unsubscribe */
  subscribe(cb: (looking: boolean) => void): () => void
}
type AttentionDoc = EventTarget & { hasFocus(): boolean; readonly visibilityState: string }

/** the window's attention from its document (hasFocus, visibilityState) and its focus and blur events */
export function createAttention(doc: AttentionDoc, win: EventTarget): Attention {
  const looking = () => doc.visibilityState === 'visible' && doc.hasFocus()
  const subs = new Set<(looking: boolean) => void>()
  const tell = (v: boolean) => { for (const cb of [...subs]) cb(v) }
  const onChange = () => tell(looking())
  // a blur is never looking, whatever hasFocus says during the event
  const onBlur = () => tell(false)
  return {
    looking,
    subscribe(cb) {
      if (!subs.size) {
        win.addEventListener('focus', onChange); win.addEventListener('blur', onBlur); doc.addEventListener('visibilitychange', onChange)
      }
      subs.add(cb)
      return () => {
        if (!subs.delete(cb) || subs.size) return
        win.removeEventListener('focus', onChange); win.removeEventListener('blur', onBlur); doc.removeEventListener('visibilitychange', onChange)
      }
    },
  }
}

export type Timers = { set(fn: () => void, ms: number): unknown; clear(t: unknown): void }
const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: t => clearTimeout(t as ReturnType<typeof setTimeout>) }

/** one item's way to being seen: told when it is on screen (SEEN_RATIO of it) and when the window is looked at */
export type SeenWatch = { onScreen(on: boolean): void; attention(looking: boolean): void; stop(): void }

/**
 * Calls onSeen once, after the item has been on screen AND the window looked at, both without a break, for
 * SEEN_AFTER_MS. So an item that shows while the window is not focused waits; when the window gains focus, every item
 * on screen then is seen SEEN_AFTER_MS later. Leaving the screen, a blur or the window hidden restarts the wait.
 */
export function createSeenWatch(onSeen: () => void, looking: boolean, timers: Timers = realTimers): SeenWatch {
  let on = false
  let look = looking
  let done = false
  let timer: unknown = null
  const sync = () => {
    const want = on && look && !done
    if (want && timer === null) timer = timers.set(() => { timer = null; done = true; onSeen() }, SEEN_AFTER_MS)
    else if (!want && timer !== null) { timers.clear(timer); timer = null }
  }
  return {
    onScreen(v) { on = v; sync() },
    attention(v) { look = v; sync() },
    stop() { done = true; sync() },
  }
}

/** a list item's id when it has none of its own: its words, case and spacing aside */
export const textId = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase()

/** "3 new", the chip a header shows while items there are unseen; '' with none */
export const newChip = (n: number): string => n > 0 ? `${n} new` : ''
