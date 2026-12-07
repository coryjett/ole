// Ole: the briefing Prepare wrote, readable on Home, from the first second of a call, and on the saved meeting (#35).
// A small markdown reader (headings, bullets, bold) rather than a dependency: the briefing is plain model output.
import { useState, type ReactNode } from 'react'

/** bold, markdown links (https only, opened in the browser) and plain text (#42) */
const inline = (text: string): ReactNode[] => text.split(/(\*\*[^*]+\*\*|\[[^\]]+\]\(https:\/\/[^)\s]+\))/g).map((part, i) => {
  if (/^\*\*[^*]+\*\*$/.test(part)) return <strong key={i}>{part.slice(2, -2)}</strong>
  const link = part.match(/^\[([^\]]+)\]\((https:\/\/[^)\s]+)\)$/)
  if (link) return <a key={i} href={link[2]} target="_blank" rel="noreferrer" style={{ textDecoration: 'underline' }}>{link[1]}</a>
  return <span key={i}>{part.replace(/(^|\s)_([^_]+)_(?=\s|$)/g, '$1$2')}</span>
})

export function BriefingText({ text }: { text: string }) {
  const lines = text.split('\n')
  return <div data-testid="ole-briefing-text" className="text-[13px] leading-[19px]" dir="auto">
    {lines.map((raw, i) => {
      const line = raw.trimEnd()
      if (!line.trim()) return <div key={i} style={{ height: 6 }} />
      const h = line.match(/^#{1,6}\s+(.*)$/)
      if (h) return <p key={i} className="mt-2 font-semibold">{inline(h[1])}</p>
      const li = line.match(/^\s*[-*•]\s+(.*)$/)
      if (li) return <p key={i} style={{ paddingLeft: 14, textIndent: -10 }}>• {inline(li[1])}</p>
      return <p key={i}>{inline(line)}</p>
    })}
  </div>
}

/** collapsible; open by default when there is nothing else to read yet */
export function OleBriefing({ text, defaultOpen, maxHeight = 360 }: { text: string; defaultOpen: boolean; /** 'none': no cap, the page around it scrolls (the note's Briefing tab, #108) */ maxHeight?: number | 'none' }) {
  const [open, setOpen] = useState(defaultOpen)
  const [copied, setCopied] = useState(false)
  if (!text.trim()) return null
  const copy = () => { void navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500) }, () => {}) }
  return <section data-testid="ole-briefing" aria-label="Briefing" className="mt-2">
    <div className="flex items-center gap-2">
      <button data-testid="ole-briefing-toggle" className="text-[13px] font-semibold" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? '▾' : '▸'} Briefing</button>
      {open && <button data-testid="ole-briefing-copy" className="text-action text-[12px]" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>}
    </div>
    {open && <div style={{ maxHeight, overflowY: 'auto', marginTop: 6 }}><BriefingText text={text} /></div>}
  </section>
}

/** the briefing's "Before you join" items (#46), for the strip pinned above the live bullets (#49) */
export function beforeYouJoin(text: string, max = 3): string[] {
  const lines = text.split('\n')
  const start = lines.findIndex(l => /^#{1,6}\s*before you join\b/i.test(l.trim()))
  if (start === -1) return []
  const out: string[] = []
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trim()
    if (/^#{1,6}\s/.test(line)) break
    const li = line.match(/^[-*•]\s+(.*)$/)
    if (li) out.push(li[1])
    if (out.length === max) break
  }
  return out
}

/** where each call's choice to fold the strip is kept on this Mac (#198), the latest STRIP_CHOICES_MAX calls */
export const STRIP_KEY = 'ole:before-strip-collapsed'
const STRIP_CHOICES_MAX = 50
type Store = Pick<Storage, 'getItem' | 'setItem'>
const store = (): Store | undefined => { try { return globalThis.localStorage ?? undefined } catch { return undefined } }
const choices = (s: Store | undefined): Array<[string, boolean]> => {
  try {
    const v: unknown = JSON.parse(s?.getItem(STRIP_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((e): e is [string, boolean] => Array.isArray(e) && typeof e[0] === 'string' && typeof e[1] === 'boolean') : []
  } catch { return [] }
}

/** the person's choice for this call's strip: true folded, false open, null not chosen (#198) */
export function readStripCollapsed(meetingId: string, s: Store | undefined = store()): boolean | null {
  return choices(s).find(([id]) => id === meetingId)?.[1] ?? null
}

/** remembers the choice for this call; a storage that throws just doesn't remember */
export function writeStripCollapsed(meetingId: string, collapsed: boolean, s: Store | undefined = store()): void {
  try { s?.setItem(STRIP_KEY, JSON.stringify([...choices(s).filter(([id]) => id !== meetingId), [meetingId, collapsed]].slice(-STRIP_CHOICES_MAX))) } catch { /* not remembered */ }
}

/**
 * the pinned strip: the few things that matter most, always in view during the call. With `fold` (the Live tab, #198)
 * it folds to one line: by itself once the call is underway, so the call so far has the room, and as the person
 * last chose for this call when they did
 */
export function BeforeYouJoinStrip({ text, fold, defaultCollapsed }: { text: string; fold?: { meetingId: string; underway: boolean }; /** tests: the first render folded */ defaultCollapsed?: boolean }) {
  const items = beforeYouJoin(text)
  const [chosen, setChosen] = useState<{ id: string; collapsed: boolean | null }>(() => ({ id: fold?.meetingId ?? '', collapsed: defaultCollapsed ?? (fold ? readStripCollapsed(fold.meetingId) : null) }))
  if (!items.length) return null
  const style = { background: 'rgba(108, 196, 99, 0.10)', boxShadow: 'inset 3px 0 0 #6cc463' }
  const list = (id?: string) => <div id={id}>{items.map((it, i) => <p key={i} dir="auto">• {inline(it)}</p>)}</div>
  if (!fold) return <div data-testid="ole-before-strip" className="mb-2 rounded-lg px-3 py-2 text-[12px] leading-[17px]" style={style}>{list()}</div>
  const mine = chosen.id === fold.meetingId ? chosen.collapsed : readStripCollapsed(fold.meetingId)
  const collapsed = mine ?? fold.underway
  const toggle = () => { writeStripCollapsed(fold.meetingId, !collapsed); setChosen({ id: fold.meetingId, collapsed: !collapsed }) }
  const listId = `ole-before-strip-${fold.meetingId}`
  return <div data-testid="ole-before-strip" data-collapsed={collapsed ? 'true' : 'false'} className="mb-2 rounded-lg px-3 py-1 text-[12px] leading-[17px]" style={style}>
    <button data-testid="ole-before-strip-toggle" className="text-action text-[12px] font-semibold" aria-expanded={!collapsed} aria-controls={listId} onClick={toggle}
      title={collapsed ? 'Show the briefing\'s Before you join items' : 'Fold to one line for the rest of this call'}>
      <span aria-hidden="true">{collapsed ? '▸' : '▾'}</span> Before you join{collapsed ? ` (${items.length})` : ''}
    </button>
    {!collapsed && <div className="pb-1">{list(listId)}</div>}
  </div>
}
