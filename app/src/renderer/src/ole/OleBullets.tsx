// Ole: the live context bullets, newest first, each with its source. The list has a fixed height and scrolls, and only
// the newest few are open; older ones fold behind "Show N earlier", so a long call never pushes the notes away (#38).
import { useState } from 'react'
import type { OleBullet } from '../../../main/ole/core/types'
import { httpsHref, shownSource } from '../../../main/ole/core/links'

export type OlePrepared = { meetingTitle: string | null; focus: string | null }

/** bullets shown before the rest fold away */
export const BULLETS_OPEN = 4
/** how long a new bullet stays highlighted */
export const NEW_MS = 8000

/**
 * The source, as a link when Ole has a verified one (#42); links open in the browser. The label is cleaned and capped
 * by the core's own functions (#102, #107, #111), and the link is checked again here: https only.
 */
export function SourceName({ b }: { b: Pick<OleBullet, 'source' | 'url'> }) {
  const label = shownSource(b.source)
  const href = httpsHref(b.url)
  return href ? <a data-testid="ole-bullet-link" href={href} target="_blank" rel="noreferrer" style={{ textDecoration: 'underline', color: 'inherit' }}>{label}</a> : <>{label}</>
}

/** pin (#54) and thumbs (#55): small text buttons that say when they are on */
export function BulletControls({ b, onPin, onRate, onNote, onDeeper }: { b: OleBullet; onPin: (id: string, on: boolean) => void; onRate: (id: string, r: 'up' | 'down' | null) => void
  /** 📝 (#174): the chat, prefilled with this bullet (#185) */
  onNote?: () => void
  /** ask Ole for the detail behind it (#177) */
  onDeeper?: () => void }) {
  const btn = (on: boolean) => `text-[12px] leading-none ${on ? 'opacity-100' : 'opacity-50 hover:opacity-90'}`
  return <span className="ml-2 inline-flex gap-2 align-middle">
    <button data-testid="ole-bullet-pin" aria-pressed={!!b.pinned} title={b.pinned ? 'Unpin' : 'Pin: keep it in the notes and summary'} className={btn(!!b.pinned)} onClick={() => onPin(b.id, !b.pinned)}>📌</button>
    <button data-testid="ole-bullet-up" aria-pressed={b.rating === 'up'} title="Useful" className={btn(b.rating === 'up')} onClick={() => onRate(b.id, b.rating === 'up' ? null : 'up')}>👍</button>
    <button data-testid="ole-bullet-down" aria-pressed={b.rating === 'down'} title="Not useful: nothing more on this topic this call, and fewer like it later" className={btn(b.rating === 'down')} onClick={() => onRate(b.id, b.rating === 'down' ? null : 'down')}>👎</button>
    {onNote && <button data-testid="ole-bullet-note" title="Note on this: opens the chat about it" aria-label="Note on this bullet" className={btn(!!b.note)} onClick={onNote}>📝</button>}
    {onDeeper && <button data-testid="ole-bullet-deeper" title="Go deeper: ask Ole for the detail behind this (the ticket, the docs, how it was resolved)" aria-label="Go deeper" className={btn(false)} onClick={onDeeper}>🔎</button>}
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
  const item = (b: OleBullet, o: { className?: string; quiet?: boolean } = {}) => <li key={b.id} data-testid="ole-bullet" data-new={now - b.at < NEW_MS || undefined} className={o.className ?? 'widget-preview-bubble text-[13px] leading-[18px]'} dir="auto"
    style={{ ...(now - b.at < NEW_MS && !o.className ? { boxShadow: 'inset 3px 0 0 #6cc463' } : {}), ...(o.quiet ? { opacity: 0.7 } : {}) }}>
    <span>{b.pinned && !onPin && <span data-testid="ole-bullet-pinned" title="Pinned">📌 </span>}{b.text}</span>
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
  </li>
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
