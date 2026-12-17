// Ole: Right now cards at the top of the call's chat panel (#198 part 3). Each is one line plus its source, typed as
// They just asked, Worth saying, Watch or Ask next, and shown only when the model marked it actionable (a card that
// only restates the call is never one, bullets.ts). At rest a card is its line and source; hover or focus shows Pin, Go
// deeper and More (Helpful, Not helpful, Add note), and a pinned card keeps a small pin. Newest first;
// each says how far into the call it came up; older cards scroll away, and anything pinned or noted is kept in the note.
// A card that arrives during the call gets a fading highlight and a dot for at least 30 s and until it is seen; while
// the column is scrolled down, the header says how many new ones wait above, and clicking it goes back to the top
// (0.1.6, OleNewItems.tsx).
import type { OleBullet, OleCardType } from '../../../main/ole/core/types'
import { cardKind, rightNow } from '../../../main/ole/core/spotlight'
import { ActionHost, BulletControls, NEW_MS, PinnedMark, SourceName } from './OleBullets'
import { newAskRequestId, oleAskTakesOver, oleChatAbout } from './oleAskDock'
import { callTime, deeperQuestion } from './oleTabs'
import { NewAbove, NewItemsScope, NewMark } from './OleNewItems'

/** what each card type says on the card (#198) */
export const CARD_LABEL: Record<OleCardType, string> = { asked: 'They just asked', say: 'Worth saying', watch: 'Watch', next: 'Ask next' }

/** each type's mark color, so the kind reads before the words */
const KIND_COLOR: Record<OleCardType, string> = { asked: 'var(--accent)', say: '#6cc463', watch: '#e5a50a', next: '#8c8cf0' }

/** Go deeper (#177): ask Ole for the detail behind a bullet; the answer lands in the chat, which is opened and focused */
export function goDeeper(b: OleBullet, meetingId: string | null): void {
  try { void window.yogurt.ole.ask(deeperQuestion(b), newAskRequestId(), meetingId ?? undefined).catch(() => {}) } catch { /* the chat shows nothing new */ }
  if (meetingId) oleAskTakesOver(meetingId)
}

/** the words a card came from, for its tooltip: what was heard and the source's own words (#39) */
const traceOf = (b: OleBullet) => [b.heard && `Heard: “${b.heard}”`, b.quote && `From the source: “${b.quote}”`].filter(Boolean).join('\n') || undefined

/** how far into the call a card came up (mm:ss), so an older card reads as older; null without a call start */
export function cardCallTime(b: Pick<OleBullet, 'at'>, callStartedAt?: number | null): string | null {
  return callStartedAt == null || b.at < callStartedAt ? null : callTime(b.at - callStartedAt)
}

function Card({ b, meetingId, now, callStartedAt }: { b: OleBullet; meetingId: string; now: number; callStartedAt?: number | null }) {
  const at = cardCallTime(b, callStartedAt)
  const kind = cardKind(b)
  const fresh = now - b.at < NEW_MS
  return <ActionHost data-testid="ole-card" data-kind={kind} data-new={fresh || undefined} className="ole-now-card ole-new-host" dir="auto" title={traceOf(b)}
    style={{ fontSize: 14, lineHeight: '20px', borderLeftColor: KIND_COLOR[kind], ...(b.rating === 'down' ? { opacity: 0.55 } : {}) }}>
    <NewMark id={b.id} className="ole-new-dot-corner" />
    <span data-testid="ole-card-kind" className="mr-1.5 text-[10px] font-semibold uppercase tracking-wide" style={{ color: KIND_COLOR[kind] }}>{CARD_LABEL[kind]}</span>
    <span>{b.text}</span>{b.pinned && <PinnedMark />}
    <BulletControls b={b} onPin={(id, on) => void window.yogurt.ole.pinBullet(id, on)} onRate={(id, r) => void window.yogurt.ole.rateBullet(id, r)}
      onNote={() => oleChatAbout(meetingId, { id: b.id, text: b.text })} onDeeper={() => goDeeper(b, meetingId)} />
    {b.note && <span data-testid="ole-bullet-your-note" className="block text-[12px] leading-[17px] font-normal">📝 {b.note}</span>}
    {/* a lookup it waited on timed out (#198): its detail fills in when the source answers */}
    {b.detail ? <span data-testid="ole-bullet-detail" className="block text-[12px] leading-[17px] font-normal">{b.detail}</span>
      : b.slow && <span data-testid="ole-bullet-slow" className="block text-[11px] leading-[16px] font-normal text-[#B8B8C0]">Source was slow: detail follows when it answers</span>}
    <span data-testid="ole-bullet-source" className="block text-[11px] leading-[16px] font-normal text-[#B8B8C0]">
      {at && <><time data-testid="ole-card-time" className="tabular-nums">{at}</time> · </>}<SourceName b={b} /></span>
  </ActionHost>
}

/** the Right now cards for this note's call (#198); "Nothing that needs you yet." while there are none */
export function OleRightNow({ bullets, meetingId, now = Date.now(), callStartedAt }: { bullets: OleBullet[]; meetingId: string; now?: number; callStartedAt?: number | null }) {
  const cards = rightNow(bullets)
  const ids = cards.map(b => b.id)
  // what arrived since the panel first rendered for this call, by card id (0.1.6); new cards come in at the top, so
  // while the column is scrolled down the header says how many wait above
  return <section data-testid="ole-now" aria-label="Right now"><NewItemsScope ids={ids}>
    <NewAbove ids={ids} testId="ole-now-new" />
    <p className="mb-1.5 text-[11px] font-semibold uppercase leading-[16px] tracking-wide" style={{ color: 'var(--accent)' }}>Right now</p>
    {cards.length ? <ul role="list" data-testid="ole-cards" className="flex flex-col gap-2">{cards.map(b => <Card key={b.id} b={b} meetingId={meetingId} now={now} callStartedAt={callStartedAt} />)}</ul>
      : <p className="text-[13px]" style={{ color: 'var(--muted)' }}>Nothing that needs you yet.</p>}
  </NewItemsScope></section>
}
