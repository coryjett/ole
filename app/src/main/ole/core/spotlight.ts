// What a call's bullets say loudly and what they keep quiet (#172), and which become Right now cards (#198). Pure, so
// every surface picks them the same way.
import type { OleBullet, OleCardKind } from './types'

/** Right now cards kept in the chat panel (#198): older ones scroll away; pinned or noted ones stay in the note */
export const CARDS_MAX = 12

/**
 * Right now cards (#198): the actionable bullets, newest first, at most CARDS_MAX. A card rated down stays (dimmed) so
 * the thumb can be taken back, but is never loud (loudBullets).
 */
export function rightNow(bullets: readonly OleBullet[]): OleBullet[] {
  return bullets.filter(b => b.act).sort((a, b) => b.at - a.at).slice(0, CARDS_MAX)
}

/** a card's type (#198); an actionable bullet from before types existed, or whose type the model left out, reads as worth saying */
export const cardKind = (b: Pick<OleBullet, 'kind'>): OleCardKind => b.kind ?? 'say'

/** the bullets that may interrupt: the floating window and the Live badge */
export function loudBullets(bullets: readonly OleBullet[]): OleBullet[] {
  return bullets.filter(b => b.act && b.rating !== 'down')
}
