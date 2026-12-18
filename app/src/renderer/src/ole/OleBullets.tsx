// Ole: the live context bullets, newest first, each with its source. The list has a fixed height and scrolls, and only
// the newest few are open; older ones fold behind "Show N earlier", so a long call never pushes the notes away (#38).
import { createContext, useContext, useEffect, useRef, useState, type KeyboardEvent, type LiHTMLAttributes } from 'react'
import { t } from '../../../shared/i18n'
import type { OleBullet } from '../../../main/ole/core/types'
import { httpsHref, shownSource } from '../../../main/ole/core/links'
import { NEW_FADE_MS } from './oleNewTracker'

export type OlePrepared = { meetingTitle: string | null; focus: string | null }

/** bullets shown before the rest fold away */
export const BULLETS_OPEN = 4
/** how long a new bullet stays highlighted: as long as a new item's wash takes to fade, so the two agree */
export const NEW_MS = NEW_FADE_MS

/**
 * The source, as a link when Ole has a verified one (#42); links open in the browser. The label is cleaned and capped
 * by the core's own functions (#102, #107, #111), and the link is checked again here: https only.
 */
export function SourceName({ b }: { b: Pick<OleBullet, 'source' | 'url'> }) {
  const label = shownSource(b.source)
  const href = httpsHref(b.url)
  return href ? <a data-testid="ole-bullet-link" href={href} target="_blank" rel="noreferrer" style={{ textDecoration: 'underline', color: 'inherit' }}>{label}</a> : <>{label}</>
}

/** where a bullet's actions live: hidden at rest, shown while the host is hovered or holds focus or its menu is open */
type Reveal = { shown: boolean; touch: boolean; menu: boolean; setMenu: (open: boolean) => void }
const RevealContext = createContext<Reveal>({ shown: false, touch: false, menu: false, setMenu: () => {} })

/** true holds every action and the More menu open, whatever the pointer does (tests, and any view that wants them out) */
export const OleActionsOpen = createContext(false)

/** a screen with no hover (touch): More stays visible at rest so the actions are reachable */
export function noHover(): boolean {
  try { return typeof globalThis.matchMedia === 'function' && globalThis.matchMedia('(hover: none)').matches } catch { return false }
}

/**
 * A card or bullet whose actions show only on hover or keyboard focus (#198): the item itself takes focus, and the
 * actions sit over its bottom corner, so nothing moves when they appear. Leaving the item (pointer and focus) hides
 * them and closes the menu.
 */
export function ActionHost({ children, className, style, ...rest }: Omit<LiHTMLAttributes<HTMLLIElement>, 'tabIndex' | 'onMouseEnter' | 'onMouseLeave' | 'onFocus' | 'onBlur'> & { 'data-testid'?: string; [data: `data-${string}`]: unknown }) {
  const forced = useContext(OleActionsOpen)
  const [hover, setHover] = useState(false)
  const [focus, setFocus] = useState(false)
  const [menu, setMenu] = useState(false)
  const reveal: Reveal = { shown: forced || hover || focus || menu, touch: noHover(), menu: forced || menu, setMenu }
  return <li {...rest} tabIndex={0} className={`relative focus-visible:outline-2 focus-visible:outline-[var(--focus)] ${className ?? ''}`} style={style}
    data-actions={reveal.shown ? 'shown' : undefined}
    onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} onFocus={() => setFocus(true)}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) { setFocus(false); setMenu(false) } }}>
    <RevealContext.Provider value={reveal}>{children}</RevealContext.Provider>
  </li>
}

/** a small pin mark a pinned bullet keeps at rest */
export function PinnedMark() {
  return <span data-testid="ole-bullet-pinned" role="img" aria-label="Pinned" title="Pinned" className="ml-1 text-[11px]">📌</span>
}

const PIN_TITLE = 'Pin: keep it in the notes and summary'
const UP_TITLE = 'Useful'
const DOWN_TITLE = 'Not useful: nothing more on this topic this call, and fewer like it later'
const NOTE_TITLE = 'Note on this: opens the chat about it'
const DEEPER_TITLE = 'Go deeper: ask Ole for the detail behind this (the ticket, the docs, how it was resolved)'

/**
 * A bullet's actions (#54, #55, #174, #177; fewer at once since #198): Pin and Go deeper inline, and More (…) with
 * Helpful, Not helpful and Add note. Shown only inside an ActionHost that is hovered or focused; on a touch screen More
 * stays visible. The menu follows the menu button pattern: arrows move, Escape closes it and returns to More.
 */
export function BulletControls({ b, onPin, onRate, onNote, onDeeper }: { b: OleBullet; onPin: (id: string, on: boolean) => void; onRate: (id: string, r: 'up' | 'down' | null) => void
  /** 📝 (#174): the chat, prefilled with this bullet (#185) */
  onNote?: () => void
  /** ask Ole for the detail behind it (#177) */
  onDeeper?: () => void }) {
  const { shown, touch, menu, setMenu } = useContext(RevealContext)
  const more = useRef<HTMLButtonElement | null>(null)
  const items = useRef<(HTMLButtonElement | null)[]>([])
  const first = useRef<'first' | 'last' | null>(null)
  // the menu opened: focus its first item (its last after ArrowUp)
  useEffect(() => {
    if (!menu || !first.current) return
    const list = items.current.filter(Boolean)
    list[first.current === 'last' ? list.length - 1 : 0]?.focus()
    first.current = null
  }, [menu])
  if (!shown && !touch) return null
  const open = (at: 'first' | 'last') => { first.current = at; setMenu(true) }
  const pick = (run: () => void) => { setMenu(false); more.current?.focus(); run() }
  const entries = [
    { id: 'ole-bullet-up', label: t('Helpful'), title: UP_TITLE, checked: b.rating === 'up', run: () => onRate(b.id, b.rating === 'up' ? null : 'up') },
    { id: 'ole-bullet-down', label: t('Not helpful'), title: DOWN_TITLE, checked: b.rating === 'down', run: () => onRate(b.id, b.rating === 'down' ? null : 'down') },
    ...(onNote ? [{ id: 'ole-bullet-note', label: t('Add note'), title: NOTE_TITLE, checked: undefined, run: onNote }] : []),
  ]
  const menuKeys = (e: KeyboardEvent<HTMLElement>) => {
    const list = items.current.filter((el): el is HTMLButtonElement => !!el)
    const at = list.indexOf(e.target as HTMLButtonElement)
    const go = (i: number) => { e.preventDefault(); list[(i + list.length) % list.length]?.focus() }
    if (e.key === 'ArrowDown') go(at + 1)
    else if (e.key === 'ArrowUp') go(at - 1)
    else if (e.key === 'Home') go(0)
    else if (e.key === 'End') go(list.length - 1)
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setMenu(false); more.current?.focus() }
    else if (e.key === 'Tab') setMenu(false)
  }
  const menuId = `ole-bullet-menu-${b.id}`
  const btn = 'flex h-6 min-w-6 items-center justify-center rounded px-1 text-[12px] leading-none opacity-70 hover:opacity-100 hover:bg-[var(--control-hover)] focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-[var(--focus)]'
  return <span data-testid="ole-bullet-actions" className="absolute right-1.5 bottom-1 z-10 inline-flex items-center gap-0.5 rounded-md border border-[var(--line)] shadow-sm" style={{ background: 'var(--float)' }}>
    {shown && <button type="button" data-testid="ole-bullet-pin" aria-pressed={!!b.pinned} aria-label={b.pinned ? 'Unpin' : PIN_TITLE} title={b.pinned ? 'Unpin' : PIN_TITLE} className={btn} onClick={() => onPin(b.id, !b.pinned)}>📌</button>}
    {shown && onDeeper && <button type="button" data-testid="ole-bullet-deeper" aria-label="Go deeper" title={DEEPER_TITLE} className={btn} onClick={onDeeper}>🔎</button>}
    <button type="button" ref={more} data-testid="ole-bullet-more" aria-label={t('More')} title={t('More')} aria-haspopup="menu" aria-expanded={menu} aria-controls={menu ? menuId : undefined} className={btn}
      onClick={() => menu ? setMenu(false) : open('first')}
      onKeyDown={e => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); open(e.key === 'ArrowDown' ? 'first' : 'last') } }}>…</button>
    {menu && <div role="menu" id={menuId} data-testid="ole-bullet-menu" aria-label={t('More')} onKeyDown={menuKeys}
      className="absolute right-0 bottom-full z-20 mb-1 flex min-w-36 flex-col rounded-md border border-[var(--line)] py-1 text-[12px] font-normal shadow-md" style={{ background: 'var(--float)', color: 'var(--ink)' }}>
      {entries.map((m, i) => <button key={m.id} type="button" ref={el => { items.current[i] = el }} data-testid={m.id} tabIndex={-1} title={m.title}
        role={m.checked === undefined ? 'menuitem' : 'menuitemcheckbox'} aria-checked={m.checked}
        className="flex items-center gap-2 px-2.5 py-1 text-left whitespace-nowrap hover:bg-[var(--control-hover)] focus-visible:bg-[var(--control-hover)] focus-visible:outline-none"
        onClick={() => pick(m.run)}>
        <span aria-hidden="true" className="w-3">{m.checked ? '✓' : ''}</span>{m.label}</button>)}
    </div>}
  </span>
}

/**
 * The plain list of bullets: Home's panel and the floating window. During a call the note page shows the actionable
 * ones as Right now cards in the chat panel instead (OleRightNow.tsx, #198), and no per-moment feed.
 */
export function OleBullets({ bullets, prepared, maxHeight = 320, now = Date.now(), onPin, onRate, onNote, onDeeper, header: showHeader = true }: { bullets: OleBullet[]; prepared: OlePrepared | null;
  /** live call only: 📝 on a bullet (#174), which focuses the chat about it (#185) */ onNote?: (b: OleBullet) => void; /** live call only: Go deeper on a bullet (#177) */ onDeeper?: (b: OleBullet) => void; /** the "Prepared for" line (#138, #140) */ header?: boolean; /** 'none': no cap, the page around it scrolls */
  maxHeight?: number | 'none'; now?: number
  /** live call only: pin (#54) and rate (#55); a saved meeting shows the marks without buttons */
  onPin?: (id: string, on: boolean) => void; onRate?: (id: string, r: 'up' | 'down' | null) => void }) {
  const [all, setAll] = useState(false)
  const header = !prepared ? 'Not prepared yet'
    : `Prepared for: ${[prepared.meetingTitle, prepared.focus].filter(Boolean).join(' · ') || 'the next call'}`
  const live = !!(onPin && onRate)
  // a live bullet takes focus and shows its actions on hover or focus (#198); a saved one is a plain item
  const Item = live ? ActionHost : 'li'
  const item = (b: OleBullet, o: { className?: string; quiet?: boolean } = {}) => <Item key={b.id} data-testid="ole-bullet" data-new={now - b.at < NEW_MS || undefined} className={o.className ?? 'widget-preview-bubble text-[13px] leading-[18px]'} dir="auto"
    style={{ ...(now - b.at < NEW_MS && !o.className ? { boxShadow: 'inset 3px 0 0 #6cc463' } : {}), ...(o.quiet ? { opacity: 0.7 } : {}) }}>
    <span>{b.pinned && !live && <span data-testid="ole-bullet-pinned" title="Pinned">📌 </span>}{b.text}{b.pinned && live && <PinnedMark />}</span>
    {onPin && onRate && <BulletControls b={b} onPin={onPin} onRate={onRate} onNote={onNote ? () => onNote(b) : undefined}
      onDeeper={onDeeper ? () => onDeeper(b) : undefined} />}
    {b.note && <span data-testid="ole-bullet-your-note" className="block text-[12px] leading-[17px]">📝 {b.note}</span>}
    {/* a lookup it waited on timed out (#198): its detail fills in when the source answers */}
    {b.detail ? <span data-testid="ole-bullet-detail" className="block text-[12px] leading-[17px]">{b.detail}</span>
      : b.slow && <span data-testid="ole-bullet-slow" className="block text-[11px] leading-[16px] text-[#B8B8C0]">Source was slow: detail follows when it answers</span>}
    {b.heard && <span data-testid="ole-bullet-heard" className="block text-[11px] leading-[16px] text-[#B8B8C0]">Heard: “{b.heard}”</span>}
    {b.quote
      ? <span data-testid="ole-bullet-source" className="block text-[11px] leading-[16px] text-[#B8B8C0]">From <SourceName b={b} />: “{b.quote}”</span>
      : <span data-testid="ole-bullet-source" className="block text-[11px] leading-[16px] text-[#B8B8C0]"><SourceName b={b} /></span>}
  </Item>
  const sorted = [...bullets].sort((a, b) => b.at - a.at)
  const shown = all ? sorted : sorted.slice(0, BULLETS_OPEN)
  const folded = sorted.length - shown.length
  return <section data-testid="ole-bullets" className="ole-bullets flex flex-col gap-2" aria-label="Context">
    {showHeader && <p data-testid="ole-bullets-header" className="widget-preview-speaker" title={header}>{header}</p>}
    {!sorted.length ? <p className="widget-preview-empty">Context will appear here as the call goes.</p>
      : <div data-testid="ole-bullets-scroll" style={{ maxHeight, overflowY: 'auto' }}>
        <ul role="list" className="flex flex-col gap-1">
          {/* a bullet from the last few seconds has a green edge, so what just changed stands out */}
          {shown.map(b => item(b))}
        </ul>
        {(folded > 0 || all) && sorted.length > BULLETS_OPEN && <button data-testid="ole-bullets-more" className="text-action mt-1 text-[12px]" onClick={() => setAll(v => !v)}>
          {all ? 'Show fewer' : `Show ${folded} earlier`}</button>}
      </div>}
  </section>
}
