// Which bullets are loud (#172) and which become Right now cards (#198): the model's actionable flag and card type,
// cards newest first and capped, a card that only restates the call never one.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BULLETS_SYSTEM, CARD_KINDS, parseBulletItem, parseBullets, restatesCall } from '../../src/main/ole/core/bullets'
import { CARDS_MAX, cardKind, loudBullets, rightNow } from '../../src/main/ole/core/spotlight'
import type { OleBullet, OleCardType } from '../../src/main/ole/core/types'
import { OleActionsOpen, OleBullets } from '../../src/renderer/src/ole/OleBullets'
import { CARD_LABEL, OleRightNow } from '../../src/renderer/src/ole/OleRightNow'

const b = (id: string, at: number, act = false, kind?: OleCardType): OleBullet => ({ id, text: `Fact ${id}`, source: 'issue #1', at, ...(act ? { act: true as const } : {}), ...(kind ? { type: kind } : {}) })
const count = (html: string, needle: string) => html.split(needle).length - 1

describe('the model marks what matters (#172) and what kind of card it is (#198)', () => {
  it('asks for "act" and keeps only an exact true', () => {
    expect(BULLETS_SYSTEM).toContain('"act": true')
    expect(parseBulletItem({ text: 'Same 429s, fixed in 2.3', source: 'issue #412', act: true })).toMatchObject({ act: true })
    expect(parseBulletItem({ text: 'Same 429s, fixed in 2.3', source: 'issue #412' })).not.toHaveProperty('act')
    expect(parseBulletItem({ text: 'Same 429s, fixed in 2.3', source: 'issue #412', act: 'yes' })).not.toHaveProperty('act')
  })
  it('asks for a "type" with each of the four types', () => {
    expect(BULLETS_SYSTEM).toContain('"type"')
    for (const k of CARD_KINDS) expect(BULLETS_SYSTEM).toContain(`"${k}"`)
    expect(CARD_KINDS).toEqual(['asked', 'say', 'watch', 'next'])
  })
  it('keeps a known kind on an actionable bullet only; an unknown kind or one on background is dropped', () => {
    for (const k of CARD_KINDS) expect(parseBulletItem({ text: 'Okta SSO since 2.1', source: 'docs', act: true, type: k })).toMatchObject({ act: true, type: k })
    expect(parseBulletItem({ text: 'Okta SSO since 2.1', source: 'docs', act: true, type: ' WATCH ' })).toMatchObject({ type: 'watch' })
    expect(parseBulletItem({ text: 'Okta SSO since 2.1', source: 'docs', act: true, type: 'shout' })).not.toHaveProperty('type')
    expect(parseBulletItem({ text: 'Okta SSO since 2.1', source: 'docs', act: true, type: 3 })).not.toHaveProperty('type')
    expect(parseBulletItem({ text: 'Okta SSO since 2.1', source: 'docs', type: 'say' })).not.toHaveProperty('type')
    expect(parseBullets(JSON.stringify({ bullets: [{ text: 'Kong named: their last gap was mTLS', source: 'call notes, 24 Nov', act: true, type: 'watch' }] }))[0]).toMatchObject({ type: 'watch' })
  })
})

describe('a card that only restates the call (#198)', () => {
  const spoken = 'We need Okta SSO for the pilot and they want it before March'
  it('every word was just said: it restates', () => {
    expect(restatesCall('They need Okta SSO for the pilot', spoken)).toBe(true)
    expect(restatesCall('Okta SSO wanted before March', spoken)).toBe(true)
  })
  it('a number, name or fact the call did not say makes it new', () => {
    expect(restatesCall('Okta SSO supported since 2.1', spoken)).toBe(false)
    expect(restatesCall('Okta setup page in the docs', spoken)).toBe(false)
    expect(restatesCall('Okta', spoken)).toBe(false)
  })
})

describe('Right now cards (#198)', () => {
  it('only actionable bullets, newest first, capped', () => {
    const many = Array.from({ length: CARDS_MAX + 5 }, (_, i) => b(`a${i}`, i, true))
    const cards = rightNow([b('bg', 100), ...many])
    expect(cards).toHaveLength(CARDS_MAX)
    expect(cards[0].id).toBe(`a${CARDS_MAX + 4}`)
    expect(cards.some(c => c.id === 'bg')).toBe(false)
  })
  it('no actionable bullets: no cards', () => {
    expect(rightNow([b('x', 1), b('y', 2)])).toEqual([])
  })
  it('a card without a type reads as worth saying', () => {
    expect(cardKind({})).toBe('say')
    expect(cardKind({ type: 'watch' })).toBe('watch')
  })
  it('only act bullets are loud (the floating window and the Live badge)', () => {
    expect(loudBullets([b('a', 1, true), b('bg', 2)]).map(x => x.id)).toEqual(['a'])
  })
  it('each card shows its type, its one line and its source, its actions only when open; background bullets never show', () => {
    const bullets = [b('q', 4, true, 'asked'), b('s', 3, true, 'say'), b('w', 2, true, 'watch'), b('n', 1, true, 'next'), b('bg', 5)]
    const html = renderToStaticMarkup(createElement(OleRightNow, { bullets, meetingId: 'm1' }))
    expect(count(html, 'data-testid="ole-card"')).toBe(4)
    for (const k of CARD_KINDS) expect(html).toContain(`data-kind="${k}"`)
    expect(Object.values(CARD_LABEL)).toEqual(['They just asked', 'Worth saying', 'Watch', 'Ask next'])
    for (const l of Object.values(CARD_LABEL)) expect(html).toContain(`>${l}<`)
    expect(html.indexOf('Fact q')).toBeLessThan(html.indexOf('Fact n'))
    expect(html).not.toContain('Fact bg')
    // at rest no actions (#198); held open, each card has Pin, Go deeper and More, and More's menu the other three
    for (const c of ['ole-bullet-pin', 'ole-bullet-up', 'ole-bullet-down', 'ole-bullet-note', 'ole-bullet-deeper', 'ole-bullet-more']) expect(html).not.toContain(`data-testid="${c}"`)
    const open = renderToStaticMarkup(createElement(OleActionsOpen.Provider, { value: true }, createElement(OleRightNow, { bullets, meetingId: 'm1' })))
    for (const c of ['ole-bullet-pin', 'ole-bullet-up', 'ole-bullet-down', 'ole-bullet-note', 'ole-bullet-deeper', 'ole-bullet-more']) expect(count(open, `data-testid="${c}"`)).toBe(4)
    expect(count(html, 'data-testid="ole-bullet-source"')).toBe(4)
    // one line plus a source: what was heard and the source's words go in the tooltip, not on the card
    expect(html).not.toContain('Heard:')
    expect(html).not.toContain('Earlier')
  })
  it('what was heard and quoted stays traceable in the tooltip', () => {
    const html = renderToStaticMarkup(createElement(OleRightNow, { bullets: [{ ...b('q', 1, true, 'asked'), heard: 'do you support Okta', quote: 'Okta SSO GA in 2.1' }], meetingId: 'm1' }))
    expect(html).toContain('title="Heard: “do you support Okta”')
    expect(html).toContain('From the source: “Okta SSO GA in 2.1”')
  })
  it('nothing actionable yet says so', () => {
    expect(renderToStaticMarkup(createElement(OleRightNow, { bullets: [b('bg', 1)], meetingId: 'm1' }))).toContain('Nothing that needs you yet.')
  })
  it('the plain list (Home, the floating window) has no cards', () => {
    const html = renderToStaticMarkup(createElement(OleBullets, { bullets: [b('a', 1, true), b('bg', 2)], prepared: null }))
    expect(html).not.toContain('Right now')
    expect(html).toContain('Fact bg')
  })
})

describe('proactive lookup cards (#198 part 4) in the same list', () => {
  it('render with their type and source beside the model cards, newest first', () => {
    const pro: OleBullet = { id: 'p1', text: 'Kong: their last stated gap was mTLS', source: 'call notes, 24 Nov', at: 9, act: true, type: 'watch', proactive: true }
    const html = renderToStaticMarkup(createElement(OleRightNow, { bullets: [b('m', 1, true, 'say'), pro], meetingId: 'm1' }))
    expect(count(html, 'data-testid="ole-card"')).toBe(2)
    expect(html.indexOf('Kong: their last')).toBeLessThan(html.indexOf('Fact m'))
    expect(html).toContain('data-kind="watch"')
    expect(html).toContain('call notes, 24 Nov')
  })
})
