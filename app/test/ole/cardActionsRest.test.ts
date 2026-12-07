// Fewer actions on a Right now card for a fast chat (#198): at rest a card is its line and its source, a pinned card
// keeps a small pin, a rated card shows nothing extra, and every card takes keyboard focus. On a screen with no hover,
// More stays visible so the actions remain reachable.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OleBullet } from '../../src/main/ole/core/types'
import { OleBullets } from '../../src/renderer/src/ole/OleBullets'
import { OleRightNow } from '../../src/renderer/src/ole/OleRightNow'

const card = (id: string, o: Partial<OleBullet> = {}): OleBullet => ({ id, text: `Fact ${id}`, source: 'docs', at: 1, act: true, ...o })
const ACTIONS = ['ole-bullet-actions', 'ole-bullet-pin', 'ole-bullet-deeper', 'ole-bullet-more', 'ole-bullet-up', 'ole-bullet-down', 'ole-bullet-note', 'ole-bullet-menu']
const count = (html: string, s: string) => html.split(s).length - 1

afterEach(() => { vi.unstubAllGlobals() })

describe('Right now cards at rest (#198)', () => {
  it('show only the line and the source: no icons, no menu', () => {
    const html = renderToStaticMarkup(createElement(OleRightNow, { bullets: [card('a'), card('b', { rating: 'up' })], meetingId: 'm1' }))
    for (const a of ACTIONS) expect(html).not.toContain(`data-testid="${a}"`)
    expect(html).not.toContain('📌')
    expect(html).not.toContain('🔎')
    expect(count(html, 'data-testid="ole-bullet-source"')).toBe(2)
  })

  it('every card takes keyboard focus', () => {
    const html = renderToStaticMarkup(createElement(OleRightNow, { bullets: [card('a'), card('b')], meetingId: 'm1' }))
    expect(count(html, 'tabindex="0"')).toBe(2)
    expect(html).toMatch(/<li[^>]*data-testid="ole-card"[^>]*tabindex="0"/)
  })

  it('a pinned card keeps a small pin mark; a rated one shows nothing extra', () => {
    const pinned = renderToStaticMarkup(createElement(OleRightNow, { bullets: [card('p', { pinned: true })], meetingId: 'm1' }))
    expect(pinned).toMatch(/data-testid="ole-bullet-pinned"[^>]*aria-label="Pinned"/)
    expect(pinned).not.toContain('data-testid="ole-bullet-pin"')
    const plain = renderToStaticMarkup(createElement(OleRightNow, { bullets: [card('a')], meetingId: 'm1' }))
    const rated = renderToStaticMarkup(createElement(OleRightNow, { bullets: [card('a', { rating: 'up' })], meetingId: 'm1' }))
    expect(rated).toBe(plain)
    expect(rated).not.toContain('ole-bullet-pinned')
  })

  it('a live bullet in the plain list follows the same pattern', () => {
    const html = renderToStaticMarkup(createElement(OleBullets, { bullets: [card('a', { pinned: true, rating: 'down' })], prepared: null, onPin: () => {}, onRate: () => {}, onDeeper: () => {} }))
    for (const a of ACTIONS) expect(html).not.toContain(`data-testid="${a}"`)
    expect(count(html, 'data-testid="ole-bullet-pinned"')).toBe(1)
    expect(html).toContain('tabindex="0"')
  })

  it('a saved bullet (no handlers) stays a plain item that takes no focus', () => {
    const html = renderToStaticMarkup(createElement(OleBullets, { bullets: [card('a', { pinned: true })], prepared: null }))
    expect(html).not.toContain('tabindex')
    expect(html).toContain('data-testid="ole-bullet-pinned"')
  })
})

describe('a screen with no hover (#198)', () => {
  it('keeps More visible at rest, and only More', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(hover: none)' }))
    const html = renderToStaticMarkup(createElement(OleRightNow, { bullets: [card('a'), card('b')], meetingId: 'm1' }))
    expect(count(html, 'data-testid="ole-bullet-more"')).toBe(2)
    expect(html).toMatch(/data-testid="ole-bullet-more"[^>]*aria-label="More"[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"/)
    for (const a of ['ole-bullet-pin', 'ole-bullet-deeper', 'ole-bullet-menu']) expect(html).not.toContain(`data-testid="${a}"`)
  })

  it('a pointer screen shows no More at rest', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }))
    expect(renderToStaticMarkup(createElement(OleRightNow, { bullets: [card('a')], meetingId: 'm1' }))).not.toContain('ole-bullet-more')
  })
})
