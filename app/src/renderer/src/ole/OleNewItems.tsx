// Ole: new-item marks on the Live tab's tiles and the Right now cards (0.1.6, oleNewTracker.ts). A new item gets a soft
// accent wash that fades over about 20 s (instant and plain with reduced motion) and a small dot that stays at least
// 30 s (MIN_UNSEEN_MS) whatever the focus or hover, and after that until the person looks: it is hovered, or it has been
// on screen about a second while Ole's window has focus (gaining focus counts for every item on screen then). A window
// beside the call, visible but not focused, never clears a dot, so a header counts its unseen items ("2 new") until the
// person comes back. No sound, no pulsing. Theme tokens only
// (styles.css: .ole-new-dot, .ole-new-chip, [data-new-item]).
import { createContext, useContext, useEffect, useLayoutEffect, useReducer, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createAttention, createNewItems, createSeenWatch, MIN_UNSEEN_MS, newChip, SEEN_RATIO, type Attention, type NewItems } from './oleNewTracker'

/** a list's new items as a component reads them; seen and seenAll re-render the list when they change anything */
export type NewItemsView = {
  fresh(id: string): boolean
  unseen(id: string): boolean
  /** when an unseen item may be seen (MIN_UNSEEN_MS after it arrived); null when it is not unseen */
  seenFrom(id: string): number | null
  count(ids?: readonly string[]): number
  /** marks one seen, unless it is still within MIN_UNSEEN_MS */
  seen(id: string): void
  /** marks these (or all) seen, leaving those still within MIN_UNSEEN_MS */
  seenAll(ids?: readonly string[]): void
}

/**
 * MIN_UNSEEN_MS, or in fake mode (the e2e runs) a shorter one a spec sets on window.__oleMinUnseenMs before the list
 * first renders, so a spec does not wait 30 s
 */
export function minUnseenMs(): number {
  if (typeof window === 'undefined' || !window.yogurt?.fake) return MIN_UNSEEN_MS
  const v = (window as unknown as { __oleMinUnseenMs?: unknown }).__oleMinUnseenMs
  return typeof v === 'number' && v >= 0 ? v : MIN_UNSEEN_MS
}

/**
 * The new items of one list, tracked from this component's first render: the ids it held then are the baseline. A
 * re-render with the same ids changes nothing; the list re-renders when a highlight's fade ends, so it comes off.
 */
export function useNewItems(ids: readonly string[]): NewItemsView {
  const ref = useRef<NewItems | null>(null)
  if (!ref.current) ref.current = createNewItems(minUnseenMs())
  const items = ref.current
  const [, rerender] = useReducer((n: number) => n + 1, 0)
  // during render, so the first paint already has the marks; the same ids again change nothing (StrictMode's double
  // render included)
  items.update(ids, Date.now())
  const next = items.nextFade(Date.now())
  useEffect(() => {
    if (next === null) return
    const t = setTimeout(rerender, Math.max(0, next - Date.now()) + 20)
    return () => clearTimeout(t)
  }, [next])
  return {
    fresh: id => items.fresh(id, Date.now()),
    unseen: id => items.unseen(id),
    seenFrom: id => items.seenFrom(id),
    count: list => items.count(list),
    seen: id => { if (items.seen(id, Date.now())) rerender() },
    seenAll: list => { if (items.seenAll(list, Date.now())) rerender() },
  }
}

let shared: Attention | null = null
/** the window's attention, one for the whole renderer; null outside a browser (a server render) */
const windowAttention = (): Attention | null =>
  typeof document === 'undefined' || typeof window === 'undefined' ? null : (shared ??= createAttention(document, window))

/**
 * calls onSeen once the element has been on screen (SEEN_RATIO of it) for SEEN_AFTER_MS while the window has focus and
 * is shown, while active, counted from no earlier than seenFrom (the item's MIN_UNSEEN_MS over); on screen in a window
 * that is not focused never counts (createSeenWatch)
 */
export function useSeenOnView(ref: RefObject<Element | null>, active: boolean, seenFrom: number | null, onSeen: () => void): void {
  const latest = useRef(onSeen)
  latest.current = onSeen
  useEffect(() => {
    const el = ref.current
    const attention = windowAttention()
    if (!active || !el || !attention || typeof IntersectionObserver === 'undefined') return
    const watch = createSeenWatch(() => latest.current(), attention.looking(), seenFrom === null ? 0 : seenFrom - Date.now())
    const off = attention.subscribe(v => watch.attention(v))
    const io = new IntersectionObserver(entries => {
      const e = entries[entries.length - 1]
      if (e) watch.onScreen(e.isIntersecting && e.intersectionRatio >= SEEN_RATIO)
    }, { threshold: [0, SEEN_RATIO, 1] })
    io.observe(el)
    return () => { io.disconnect(); off(); watch.stop() }
  }, [ref, active, seenFrom])
}

/** one item's marks: the attributes its element takes, whether it shows the dot, and what hovering it does */
export function useNewItem<E extends Element>(id: string, items: NewItemsView): { ref: RefObject<E | null>; unseen: boolean; attrs: Record<string, string | undefined>; onHover: () => void } {
  const ref = useRef<E | null>(null)
  const unseen = items.unseen(id)
  useSeenOnView(ref, unseen, items.seenFrom(id), () => items.seen(id))
  return {
    ref, unseen,
    attrs: { 'data-new-item': items.fresh(id) ? 'fresh' : undefined, 'data-unseen': unseen ? 'true' : undefined },
    // within MIN_UNSEEN_MS a hover changes nothing (items.seen leaves it)
    onHover: () => { if (unseen) items.seen(id) },
  }
}

/** the dot beside a new item until it is seen */
export const NewDot = ({ className = '' }: { className?: string }) =>
  <span data-testid="ole-new-dot" className={`ole-new-dot ${className}`} aria-hidden="true" />

/** "N new" in a header; a button when it does something (Right now scrolls to the top), else a quiet label */
export function NewChip({ n, onClick, testId = 'ole-new-chip' }: { n: number; onClick?: () => void; testId?: string }) {
  if (n <= 0) return null
  const text = newChip(n)
  return onClick
    ? <button type="button" data-testid={testId} className="ole-new-chip" onClick={onClick} aria-label={`${text}: show them`}>{text}</button>
    : <span data-testid={testId} className="ole-new-chip" role="status">{text}</span>
}

const Scope = createContext<NewItemsView | null>(null)

/** a list's new items for the marks inside it (NewMark), so the list's own components stay plain functions */
export function NewItemsScope({ ids, children }: { ids: readonly string[]; children: ReactNode }) {
  return <Scope.Provider value={useNewItems(ids)}>{children}</Scope.Provider>
}

/** the new items of the NewItemsScope around a component; null outside one */
export const useScopeItems = (): NewItemsView | null => useContext(Scope)

/**
 * An item's marks from inside it (Right now's cards): the dot while unseen, and on the element it sits in the fresh
 * highlight (data-new-item), seen once MIN_UNSEEN_MS is over: on screen (about a second, the window focused) or on
 * hover. Renders nothing of its own but the dot.
 */
export function NewMark({ id, className = '' }: { id: string; className?: string }) {
  const items = useScopeItems()
  const ref = useRef<HTMLSpanElement | null>(null)
  const host = useRef<Element | null>(null)
  const unseen = !!items?.unseen(id)
  const fresh = !!items?.fresh(id)
  useLayoutEffect(() => {
    const el = ref.current?.parentElement ?? null
    host.current = el
    if (!el) return
    if (fresh) el.setAttribute('data-new-item', 'fresh'); else el.removeAttribute('data-new-item')
    if (unseen) el.setAttribute('data-unseen', 'true'); else el.removeAttribute('data-unseen')
  })
  useEffect(() => {
    const el = ref.current?.parentElement
    if (!el || !unseen || !items) return
    const hover = () => items.seen(id)
    el.addEventListener('mouseenter', hover)
    return () => el.removeEventListener('mouseenter', hover)
  }, [unseen, id, items])
  useSeenOnView(host, unseen, items?.seenFrom(id) ?? null, () => items?.seen(id))
  return <span ref={ref} className="ole-new-mark">{unseen && <NewDot className={className} />}</span>
}

/**
 * "N new" for a list whose new items come in at the top (Right now): shown only while the list's top is scrolled out of
 * view; clicking it goes back to the top. Its own 1 px marker sits where it is rendered, at the top of the list
 */
export function NewAbove({ ids, testId }: { ids: readonly string[]; testId: string }) {
  const items = useScopeItems()
  const top = useRef<HTMLDivElement | null>(null)
  const [atTop, setAtTop] = useState(true)
  useEffect(() => {
    const el = top.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(entries => { const e = entries[entries.length - 1]; if (e) setAtTop(e.isIntersecting) })
    io.observe(el)
    return () => io.disconnect()
  }, [])
  const waiting = atTop || !items ? 0 : items.count(ids)
  const toTop = () => {
    const reduce = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
    top.current?.scrollIntoView({ block: 'start', behavior: reduce ? 'auto' : 'smooth' })
  }
  return <>
    <div ref={top} aria-hidden="true" style={{ height: 1, marginBottom: -1 }} />
    {/* sticky at the top of the scrolling column, so the count shows wherever it is scrolled */}
    <div className="ole-new-sticky"><NewChip n={waiting} onClick={toTop} testId={testId} /></div>
  </>
}
