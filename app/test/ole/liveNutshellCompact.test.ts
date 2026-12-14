// The Live tab kept to one screen on a long call (#198): open questions show only the unanswered ones, newest first,
// with the answered ones folded into one "N answered" line; each column shows a few items until "Show all (N)"; the
// Before you join strip folds to one line once the call is underway, remembered per call.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OleTopic } from '../../src/main/ole/core/types'
import type { OleLiveState } from '../../src/shared/types'
import { NUTSHELL_CAP, NUTSHELL_COLUMNS, OleNutshell, callUnderway, cappedItems, questionsSplit } from '../../src/renderer/src/ole/OleNutshell'
import { BeforeYouJoinStrip, STRIP_KEY, readStripCollapsed, writeStripCollapsed } from '../../src/renderer/src/ole/OleBriefing'
import { OleLiveTab } from '../../src/renderer/src/ole/OleNoteTabs'

const live = (o: Partial<OleLiveState> = {}): OleLiveState => ({
  meetingId: 'm-1', preparing: false, error: null, blocked: null, unavailable: [], answers: [], bullets: [], openQuestions: [], commitments: [], prepared: null, ...o,
})
const topic = (i: number): OleTopic => ({ id: `t-topic-${i}`, title: `Topic ${i}`, at: i * 60_000, bulletIds: [] })
const count = (html: string, needle: string) => html.split(needle).length - 1
const memory = () => {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v) } }
}
const briefing = '## Before you join\n- Kickoff moves POC to production\n- Bedrock fix still owed\n- They want one place for policy'

afterEach(() => { vi.unstubAllGlobals() })

describe('capping a column (#198)', () => {
  const ten = Array.from({ length: 10 }, (_, i) => i)
  it('chronological lists show the newest few; newest-first lists the first few', () => {
    expect(cappedItems(ten, { expanded: false, newest: 'last' })).toEqual({ shown: [5, 6, 7, 8, 9], hidden: 5 })
    expect(cappedItems(ten, { expanded: false, newest: 'first' })).toEqual({ shown: [0, 1, 2, 3, 4], hidden: 5 })
  })
  it('expanded, or within the cap, everything', () => {
    expect(cappedItems(ten, { expanded: true, newest: 'last' }).shown).toHaveLength(10)
    expect(cappedItems([1, 2], { expanded: false, newest: 'last' })).toEqual({ shown: [1, 2], hidden: 0 })
  })
  it('a new item keeps the shown count the same, so the column does not grow while items stream in', () => {
    const more = [...ten, 10]
    expect(cappedItems(more, { expanded: false, newest: 'last' }).shown).toHaveLength(cappedItems(ten, { expanded: false, newest: 'last' }).shown.length)
    expect(cappedItems(more, { expanded: false, newest: 'last' }).shown.at(-1)).toBe(10)
  })
})

describe('open questions on a long call (#198)', () => {
  const open = ['First open?', 'Second open?']
  const answered = Array.from({ length: 10 }, (_, i) => `Answered ${i}?`)
  const state = live({ openQuestions: open, answeredQuestions: answered })
  it('only the unanswered ones, newest first, with one "10 answered" line folded', () => {
    expect(questionsSplit(open, answered).open).toEqual(['Second open?', 'First open?'])
    const html = renderToStaticMarkup(createElement(OleNutshell, { state }))
    expect(count(html, 'data-testid="ole-nutshell-question"')).toBe(2)
    expect(html.indexOf('Second open?')).toBeLessThan(html.indexOf('First open?'))
    expect(count(html, 'data-testid="ole-nutshell-answered"')).toBe(0)
    expect(html).toMatch(/<button[^>]*data-testid="ole-nutshell-answered-toggle"[^>]*aria-expanded="false"[^>]*aria-controls="ole-nutshell-answered-list"/)
    expect(html).toContain('10 answered')
  })
  it('expanded, the answered ones are listed newest first, struck through and read as answered', () => {
    const html = renderToStaticMarkup(createElement(OleNutshell, { state, expanded: { answered: true } }))
    expect(count(html, 'data-testid="ole-nutshell-answered"')).toBe(10)
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('id="ole-nutshell-answered-list"')
    expect(html.indexOf('Answered 9?')).toBeLessThan(html.indexOf('Answered 0?'))
    expect(html).toContain('Answered: </span>')
  })
  it('every question answered: "None open" and the line', () => {
    const html = renderToStaticMarkup(createElement(OleNutshell, { state: live({ answeredQuestions: ['Done?'] }) }))
    expect(html).toContain('None open')
    expect(html).toContain('1 answered')
  })
  it('no answered ones: no line', () => {
    expect(renderToStaticMarkup(createElement(OleNutshell, { state: live({ openQuestions: open }) }))).not.toContain('answered')
  })
})

describe('columns capped with Show all (#198)', () => {
  const topics = Array.from({ length: 12 }, (_, i) => topic(i + 1))
  const decisions = Array.from({ length: 8 }, (_, i) => `Decision ${i + 1}`)
  const keyStatements = Array.from({ length: 6 }, (_, i) => ({ who: 'Dana', what: `Statement ${i + 1}` }))
  const state = live({ topics, decisions, keyStatements })
  it('collapsed: the newest few topics, still in call order, and a Show all (N) button', () => {
    const html = renderToStaticMarkup(createElement(OleNutshell, { state }))
    expect(count(html, 'data-testid="ole-nutshell-topic"')).toBe(NUTSHELL_CAP)
    expect(html).not.toContain('>Topic 7<')
    expect(html.indexOf('Topic 8')).toBeLessThan(html.indexOf('Topic 12'))
    expect(html).toMatch(/<button[^>]*data-testid="ole-nutshell-topics-more"[^>]*aria-expanded="false"[^>]*aria-controls="ole-nutshell-topics-list"[^>]*>Show all \(12\)/)
    expect(count(html, 'data-testid="ole-nutshell-decision"')).toBe(NUTSHELL_CAP)
    expect(html).toContain('Show all (8)')
    expect(html).toContain('Decision 8')
    expect(html).not.toContain('Decision 3<')
    expect(count(html, 'data-testid="ole-nutshell-statement"')).toBe(NUTSHELL_CAP)
    expect(html).toContain('Show all (6)')
    // items wrap in full (a narrow column cut them off at two lines); the model keeps them short instead
    expect(html).not.toContain('line-clamp')
    expect(html).toContain('title="Topic 12"')
  })
  it('expanded: every item and Show fewer', () => {
    const html = renderToStaticMarkup(createElement(OleNutshell, { state, expanded: { topics: true, decisions: true } }))
    expect(count(html, 'data-testid="ole-nutshell-topic"')).toBe(12)
    expect(count(html, 'data-testid="ole-nutshell-decision"')).toBe(8)
    expect(count(html, 'Show fewer')).toBe(2)
    expect(html.indexOf('Topic 1<')).toBeLessThan(html.indexOf('Topic 12'))
  })
  it('within the cap: no button', () => {
    const html = renderToStaticMarkup(createElement(OleNutshell, { state: live({ topics: topics.slice(0, NUTSHELL_CAP) }) }))
    expect(html).not.toContain('Show all')
    expect(count(html, 'data-testid="ole-nutshell-topic"')).toBe(NUTSHELL_CAP)
  })
})

describe('the Before you join strip folds once the call is underway (#198)', () => {
  it('underway: two sections have something', () => {
    expect(callUnderway(live())).toBe(false)
    expect(callUnderway(live({ topics: [topic(1)] }))).toBe(false)
    expect(callUnderway(live({ topics: [topic(1)], keyStatements: [{ who: '', what: 'x' }] }))).toBe(true)
    expect(callUnderway(live({ answeredQuestions: ['q'], decisions: ['d'] }))).toBe(true)
  })
  it('the choice is kept per call, and the oldest calls give way', () => {
    const s = memory()
    expect(readStripCollapsed('a', s)).toBeNull()
    writeStripCollapsed('a', true, s); writeStripCollapsed('b', false, s)
    expect(readStripCollapsed('a', s)).toBe(true)
    expect(readStripCollapsed('b', s)).toBe(false)
    for (let i = 0; i < 60; i++) writeStripCollapsed(`x${i}`, true, s)
    expect(readStripCollapsed('a', s)).toBeNull()
    expect(JSON.parse(s.getItem(STRIP_KEY)!)).toHaveLength(50)
    // a broken or throwing store reads as not chosen and never throws
    expect(readStripCollapsed('a', { getItem: () => '{not json', setItem: () => {} })).toBeNull()
    expect(() => writeStripCollapsed('a', true, { getItem: () => null, setItem: () => { throw new Error('full') } })).not.toThrow()
  })
  it('early in the call it is open; underway it folds to one line with its count', () => {
    const early = renderToStaticMarkup(createElement(OleLiveTab, { state: live({ prepared: { meetingTitle: 'Kickoff', focus: null, preparedAt: 1, text: briefing } }) }))
    expect(early).toContain('data-collapsed="false"')
    expect(early).toContain('Bedrock fix still owed')
    expect(early).toMatch(/<button[^>]*data-testid="ole-before-strip-toggle"[^>]*aria-expanded="true"/)
    const later = renderToStaticMarkup(createElement(OleLiveTab, { state: live({ prepared: { meetingTitle: 'Kickoff', focus: null, preparedAt: 1, text: briefing }, topics: [topic(1)], keyStatements: [{ who: '', what: 'x' }] }) }))
    expect(later).toContain('data-collapsed="true"')
    expect(later).toContain('Before you join (3)')
    expect(later).not.toContain('Bedrock fix still owed')
  })
  it("the person's choice for this call wins over the default", () => {
    const s = memory()
    writeStripCollapsed('m-1', false, s)
    vi.stubGlobal('localStorage', s)
    const html = renderToStaticMarkup(createElement(BeforeYouJoinStrip, { text: briefing, fold: { meetingId: 'm-1', underway: true } }))
    expect(html).toContain('data-collapsed="false"')
    expect(html).toContain('Bedrock fix still owed')
  })
  it('without fold (Home), the strip is as before', () => {
    const html = renderToStaticMarkup(createElement(BeforeYouJoinStrip, { text: briefing }))
    expect(html).not.toContain('ole-before-strip-toggle')
    expect(html).toContain('Bedrock fix still owed')
  })
})

describe('Key statements in call-time order (rc.4)', () => {
  // the record listed them out of order: 01:51, 00:42, 00:00, 06:28, then three more
  const said = (what: string, at: number) => ({ who: 'Dana', what, at })
  const keyStatements = [said('S111', 111_000), said('S42', 42_000), said('S0', 0), said('S388', 388_000), said('S400', 400_000), said('S410', 410_000)]
  const order = (html: string) => [...html.matchAll(/title="(S\d+)"/g)].map(m => m[1])
  it('the tile shows the newest few by time, oldest first', () => {
    expect(order(renderToStaticMarkup(createElement(OleNutshell, { state: live({ keyStatements }) })))).toEqual(['S42', 'S111', 'S388', 'S400', 'S410'])
  })
  it('Show all lists every one by time', () => {
    expect(order(renderToStaticMarkup(createElement(OleNutshell, { state: live({ keyStatements }), expanded: { statements: true } })))).toEqual(['S0', 'S42', 'S111', 'S388', 'S400', 'S410'])
  })
})

describe('the four tiles (rc.4)', () => {
  it('sit 2x2 (at most two columns, each at least half the width), one column when narrow', () => {
    expect(NUTSHELL_COLUMNS).toBe('repeat(auto-fit, minmax(max(240px, calc(50% - 4px)), 1fr))')
    const html = renderToStaticMarkup(createElement(OleNutshell, { state: live() }))
    expect(html).toContain('data-testid="ole-nutshell-tiles"')
    expect(html).toContain('minmax(max(240px, calc(50% - 4px)), 1fr)')
  })
})
