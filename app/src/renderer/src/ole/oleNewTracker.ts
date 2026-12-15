// Ole: what is new on the Live tab and in Right now (0.1.6). An item is new when it arrived after the panel first
// rendered for this call: the items there when a note opens are not, and a re-render never makes an old item new,
// since items are tracked by id, never by their place in a list. A new item is fresh (a fading highlight) for
// NEW_FADE_MS after it arrived, and unseen (a dot, and a count in its header) until it has been on screen about
// SEEN_AFTER_MS, hovered, or its list opened in full. Pure: the React side is OleNewItems.tsx.

/** how long a new item's highlight takes to fade */
export const NEW_FADE_MS = 8_000
/** how long a new item has to be on screen to count as seen */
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

/** a list item's id when it has none of its own: its words, case and spacing aside */
export const textId = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase()

/** "3 new", the chip a header shows while items there are unseen; '' with none */
export const newChip = (n: number): string => n > 0 ? `${n} new` : ''
