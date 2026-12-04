// The live call's side panel (#184, #198 part 3): Right now cards only, typed and actionable, no topics, open
// questions or transcript (they are on the Live tab, so nothing shows twice); nothing for another meeting's call.
// The Live tab (#198 part 2) is the call in a nutshell: topics with their times, decisions, open questions unanswered
// first, the commitments count and key statements by who said them, on one screen with no bullet feed.
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OleBullet, OleCommitment, OleTopic } from '../../src/main/ole/core/types'
import type { OleLiveState } from '../../src/shared/types'
import { OleCallInsights, OleMainTopics } from '../../src/renderer/src/ole/OleCallPanel'
import { OleCallSources, OleLiveTab, OleTabLabel } from '../../src/renderer/src/ole/OleNoteTabs'
import { OleCommitmentsView, openCommitments } from '../../src/renderer/src/ole/OleCallLists'
import { COMMITMENTS_TAB_ID, commitmentsLine, questionsInOrder } from '../../src/renderer/src/ole/OleNutshell'
import { oleTabName, oleTabs } from '../../src/renderer/src/ole/oleTabs'

const MID = 'm-184'
const act = (i: number): OleBullet => ({ id: `n${i}`, text: `Act bullet ${i}`, source: 'call', at: 10_000 + i, act: true })
const quiet = (i: number, extra: Partial<OleBullet> = {}): OleBullet => ({ id: `e${i}`, text: `Earlier bullet ${i}`, source: 'call', at: i, ...extra })
const topic = (i: number, bulletIds: string[] = []): OleTopic => ({ id: `t-topic-${i}`, title: `Topic ${i}`, at: i * 60_000, bulletIds })
const live = (o: Partial<OleLiveState> = {}): OleLiveState => ({
  meetingId: MID, preparing: false, error: null, blocked: null, unavailable: [], answers: [], bullets: [], openQuestions: [], commitments: [], prepared: null, ...o,
})
const count = (html: string, needle: string) => html.split(needle).length - 1
const six: OleCommitment[] = Array.from({ length: 6 }, (_, i) => ({ who: i % 2 ? 'Me' : 'Dana', what: `Commitment ${i}` }))

describe('the side panel during a call (#184, #198)', () => {
  const state = live({
    bullets: [act(1), act(2), ...Array.from({ length: 25 }, (_, i) => quiet(i))],
    topics: [topic(1, ['e1']), topic(2), topic(3), topic(4)],
    openQuestions: ['Who owns the pilot?'],
    decisions: ['Pilot starts in January'],
    commitments: six,
  })
  it('Right now cards only: no topics, no open questions, no transcript, no background bullets', () => {
    const html = renderToStaticMarkup(createElement(OleCallInsights, { state, meetingId: MID }))
    expect(count(html, 'data-testid="ole-card"')).toBe(2)
    expect(html).toContain('data-testid="ole-now"')
    expect(html).not.toContain('data-testid="ole-main-topics"')
    expect(html).not.toContain('Topic 1')
    expect(html).not.toContain('Who owns the pilot?')
    expect(html).not.toContain('data-testid="ole-open-questions"')
    expect(html).not.toContain('Pilot starts in January')
    expect(html).not.toContain('data-testid="ole-panel-transcript"')
    expect(html).not.toContain('Earlier')
    expect(html).not.toContain('Earlier bullet')
    expect(html).not.toContain('Commitment 0')
  })
  it('the narrow bottom dock shows the same cards', () => {
    const html = renderToStaticMarkup(createElement(OleCallInsights, { state, meetingId: MID, compact: true }))
    expect(html).toContain('data-testid="ole-dock-insights"')
    expect(count(html, 'data-testid="ole-card"')).toBe(2)
    expect(html).not.toContain('data-testid="ole-main-topics"')
    expect(html).not.toContain('Who owns the pilot?')
  })
  it('the finished note shows the final topics, under the Summary (a finished note has no Live tab, #170)', () => {
    const call = { summary: 's', openQuestions: [], commitments: [], topics: [topic(1), topic(2)] }
    const ole = { state: null, saved: { meetingId: MID, bullets: [], answers: [], call, briefing: '' }, tabs: ['commitments' as const], unseen: 0 }
    const html = renderToStaticMarkup(createElement(OleCallSources, { meetingId: MID, ole }))
    expect(html).toContain('data-testid="ole-final-topics"')
    expect(count(html, 'data-testid="ole-main-topic"')).toBe(2)
    expect(renderToStaticMarkup(createElement(OleMainTopics, {}))).toBe('')
  })
  it("another meeting's call: nothing", () => {
    expect(renderToStaticMarkup(createElement(OleCallInsights, { state: live({ meetingId: 'other', bullets: [act(1)] }), meetingId: MID }))).toBe('')
  })
})

describe('the Live tab: the call in a nutshell (#198)', () => {
  const state = live({
    bullets: [act(1), act(2), ...Array.from({ length: 102 }, (_, i) => quiet(i))],
    topics: [topic(1), topic(2), topic(3)],
    decisions: ['Pilot starts in January', 'Okta for SSO'],
    openQuestions: ['Who owns the pilot?'],
    answeredQuestions: ['Which regions?'],
    keyStatements: [{ who: 'Dana', what: 'Budget is approved for Q1' }, { who: '', what: 'Security review takes two weeks' }],
    commitments: six.map((c, i) => i === 0 ? { ...c, done: true } : c),
  })
  const html = renderToStaticMarkup(createElement(OleLiveTab, { state }))
  it('topics so far with the time each came up, oldest first', () => {
    expect(count(html, 'data-testid="ole-nutshell-topic"')).toBe(3)
    expect(html.indexOf('Topic 1')).toBeLessThan(html.indexOf('Topic 3'))
    expect(html).toContain('03:00')
  })
  it('decisions, key statements by who said them, and the commitments count', () => {
    expect(count(html, 'data-testid="ole-nutshell-decision"')).toBe(2)
    expect(html).toContain('Okta for SSO')
    expect(count(html, 'data-testid="ole-nutshell-statement"')).toBe(2)
    expect(html).toContain('<span class="ole-who">Dana</span> Budget is approved for Q1')
    expect(html).toContain('Security review takes two weeks')
    expect(html).toContain('data-testid="ole-nutshell-commitments"')
    expect(html).toContain('Commitments: 5 open, 1 done')
    // the commitments themselves are on their own tab
    expect(html).not.toContain('Commitment 1')
  })
  it('open questions, unanswered first, then the answered ones marked', () => {
    expect(html.indexOf('Who owns the pilot?')).toBeLessThan(html.indexOf('Which regions?'))
    expect(count(html, 'data-testid="ole-nutshell-question"')).toBe(1)
    expect(count(html, 'data-testid="ole-nutshell-answered"')).toBe(1)
    expect(html).toContain('Answered: </span>')
    expect(questionsInOrder(['b'], ['a'])).toEqual([{ text: 'b', answered: false }, { text: 'a', answered: true }])
  })
  it('no per-moment bullet feed, no Earlier, no expanding sections, no answers', () => {
    expect(html).not.toContain('data-testid="ole-bullet"')
    expect(html).not.toContain('Earlier')
    expect(html).not.toContain('Act bullet')
    expect(html).not.toContain('aria-expanded')
    expect(html).not.toContain('<details')
    expect(html).not.toContain('data-testid="ole-answers"')
  })
  it('early in the call every section is there and says so', () => {
    const empty = renderToStaticMarkup(createElement(OleLiveTab, { state: live() }))
    for (const id of ['topics', 'decisions', 'questions', 'statements']) expect(empty).toContain(`data-testid="ole-nutshell-${id}"`)
    expect(count(empty, 'None yet')).toBe(4)
    expect(empty).toContain('Commitments: No commitments yet')
    expect(empty).not.toContain('role="alert"')
  })
  it('the count reads plainly and points at the Commitments tab the note renders', () => {
    expect(commitmentsLine([])).toBe('No commitments yet')
    expect(commitmentsLine([{ who: '', what: 'x' }])).toBe('1 open')
    expect(COMMITMENTS_TAB_ID).toBe('note-ole-commitments-tab')
  })
})

describe('commitments on their own tab (#184)', () => {
  it('a live call with 6 commitments lists none on the Live tab or the side panel', () => {
    const state = live({ commitments: six, openQuestions: ['Who owns the pilot?'], bullets: [act(1)] })
    for (const html of [renderToStaticMarkup(createElement(OleLiveTab, { state })), renderToStaticMarkup(createElement(OleCallInsights, { state, meetingId: MID }))]) {
      expect(html).not.toContain('Commitment ')
      expect(html).not.toContain('data-testid="ole-commitments"')
    }
  })
  it('the Commitments tab lists all 6 with its count label; marking one done updates the count', () => {
    const html = renderToStaticMarkup(createElement(OleCommitmentsView, { commitments: six }))
    expect(count(html, 'data-testid="ole-commitment-open"')).toBe(6)
    expect(html).toContain('<span class="ole-who">Dana</span> Commitment 0')
    expect(oleTabs(true, null)).toContain('commitments')
    expect(renderToStaticMarkup(createElement(OleTabLabel, { tab: 'commitments', count: openCommitments(six) }))).toContain('Commitments (6)')
    const oneDone = six.map((c, i) => i === 2 ? { ...c, done: true } : c)
    expect(openCommitments(oneDone)).toBe(5)
    expect(renderToStaticMarkup(createElement(OleTabLabel, { tab: 'commitments', count: openCommitments(oneDone) }))).toContain('Commitments (5)')
    // the done one stays, checked and struck through, as OleCallLists shows it
    const after = renderToStaticMarkup(createElement(OleCommitmentsView, { commitments: oneDone }))
    expect(count(after, 'data-testid="ole-commitment-open"')).toBe(5)
    expect(count(after, 'data-testid="ole-commitment-done"')).toBe(1)
  })
  it('with no commitments the tab still shows, saying so', () => {
    expect(renderToStaticMarkup(createElement(OleCommitmentsView, { commitments: [] }))).toContain('No commitments yet')
    expect(oleTabName('commitments', 0)).toBe('Commitments')
  })
  it('a finished note Ole was part of shows the tab too; one Ole kept nothing for does not', () => {
    expect(oleTabs(false, { bullets: 0, answers: 0, lists: 0, briefing: false, call: true })).toEqual(['commitments'])
    expect(oleTabs(false, { bullets: 3, answers: 0, lists: 0, briefing: false })).toEqual(['commitments'])
    expect(oleTabs(false, { bullets: 0, answers: 0, lists: 0, briefing: false })).toEqual([])
    expect(oleTabs(false, null)).toEqual([])
  })
})
