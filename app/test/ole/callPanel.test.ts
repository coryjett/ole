// The live call's side panel (#184): Right now, then Main topics, then open questions, then the transcript; never
// "Earlier"; no topics section (and no error) when there are none; nothing for another meeting's call. The Live tab
// groups earlier bullets by topic; commitments live on their own tab.
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OleBullet, OleCommitment, OleTopic } from '../../src/main/ole/core/types'
import type { OleLiveState } from '../../src/shared/types'
import { OleCallInsights, OleMainTopics, OleTranscriptView } from '../../src/renderer/src/ole/OleCallPanel'
import { OleBullets } from '../../src/renderer/src/ole/OleBullets'
import { OleCallSources, OleLiveTab, OleTabLabel } from '../../src/renderer/src/ole/OleNoteTabs'
import { OleCommitmentsView, openCommitments } from '../../src/renderer/src/ole/OleCallLists'
import { groupByTopic } from '../../src/renderer/src/ole/oleTopics'
import { oleTabName, oleTabs } from '../../src/renderer/src/ole/oleTabs'

const MID = 'm-184'
const act = (i: number): OleBullet => ({ id: `n${i}`, text: `Act bullet ${i}`, source: 'call', at: 10_000 + i, act: true })
const quiet = (i: number, extra: Partial<OleBullet> = {}): OleBullet => ({ id: `e${i}`, text: `Earlier bullet ${i}`, source: 'call', at: i, ...extra })
const topic = (i: number, bulletIds: string[] = []): OleTopic => ({ id: `t-topic-${i}`, title: `Topic ${i}`, at: i * 60_000, bulletIds })
const live = (o: Partial<OleLiveState> = {}): OleLiveState => ({
  meetingId: MID, preparing: false, error: null, blocked: null, unavailable: [], answers: [], bullets: [], openQuestions: [], commitments: [], prepared: null, ...o,
})
const count = (html: string, needle: string) => html.split(needle).length - 1
const transcript = [
  { track: 'them' as const, speaker: 'Dana', text: 'Can we see the registry first?', startMs: 1_000 },
  { track: 'me' as const, speaker: null, text: 'Yes, governance after.', startMs: 2_000 },
]
const six: OleCommitment[] = Array.from({ length: 6 }, (_, i) => ({ who: i % 2 ? 'Me' : 'Dana', what: `Commitment ${i}` }))

describe('the side panel during a call (#184)', () => {
  const state = live({
    bullets: [act(1), act(2), ...Array.from({ length: 25 }, (_, i) => quiet(i))],
    topics: [topic(1, ['e1']), topic(2), topic(3), topic(4)],
    openQuestions: ['Who owns the pilot?'],
    commitments: six,
  })
  it('2 Right now cards, then 4 topics, then the open questions, then the transcript, and no Earlier', () => {
    const html = renderToStaticMarkup(createElement(OleCallInsights, { state, meetingId: MID, transcript }))
    expect(count(html, 'class="ole-now-card"')).toBe(2)
    expect(count(html, 'data-testid="ole-main-topic"')).toBe(4)
    const order = ['data-testid="ole-now"', 'data-testid="ole-main-topics"', 'data-testid="ole-open-questions"', 'data-testid="ole-panel-transcript"']
    const at = order.map(n => html.indexOf(n))
    expect(at.every(i => i >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
    expect(html).not.toContain('Earlier')
    expect(html).not.toContain('Earlier bullet')
    expect(html).not.toContain('data-testid="ole-earlier"')
    // topics newest last, each with the time it first came up
    expect(html.indexOf('Topic 1')).toBeLessThan(html.indexOf('Topic 4'))
    expect(html).toContain('04:00')
    expect(html).toContain('Can we see the registry first?')
    // the commitments are on their own tab
    expect(html).not.toContain('Commitment 0')
    expect(html).not.toContain('data-testid="ole-commitments"')
  })
  it('the narrow bottom dock puts Right now and Main topics first, without the lists or the transcript', () => {
    const html = renderToStaticMarkup(createElement(OleCallInsights, { state, meetingId: MID, compact: true, transcript }))
    expect(html).toContain('data-testid="ole-dock-insights"')
    expect(count(html, 'class="ole-now-card"')).toBe(2)
    expect(count(html, 'data-testid="ole-main-topic"')).toBe(4)
    expect(html).not.toContain('data-testid="ole-open-questions"')
    expect(html).not.toContain('data-testid="ole-panel-transcript"')
  })
  it('no topics (Local mode with nothing reachable, or early in the call): no topics section and no error', () => {
    const html = renderToStaticMarkup(createElement(OleCallInsights, { state: live({ bullets: [act(1)], topics: [] }), meetingId: MID }))
    expect(html).not.toContain('data-testid="ole-main-topics"')
    expect(html).not.toContain('Main topics')
    expect(html).not.toContain('data-testid="ole-error"')
    expect(html).not.toContain('role="alert"')
    expect(renderToStaticMarkup(createElement(OleMainTopics, {}))).toBe('')
  })
  it('the finished note shows the final list, under the Summary (a finished note has no Live tab, #170)', () => {
    const call = { summary: 's', openQuestions: [], commitments: [], topics: [topic(1), topic(2)] }
    const ole = { state: null, saved: { meetingId: MID, bullets: [], answers: [], call, briefing: '' }, tabs: ['commitments' as const], unseen: 0 }
    const html = renderToStaticMarkup(createElement(OleCallSources, { meetingId: MID, ole }))
    expect(html).toContain('data-testid="ole-final-topics"')
    expect(count(html, 'data-testid="ole-main-topic"')).toBe(2)
  })
  it("another meeting's call: nothing", () => {
    expect(renderToStaticMarkup(createElement(OleCallInsights, { state: live({ meetingId: 'other', bullets: [act(1)] }), meetingId: MID }))).toBe('')
  })
  it('the transcript collapses to a single "Transcript" header line', () => {
    const open = renderToStaticMarkup(createElement(OleTranscriptView, { lines: transcript, collapsed: false, onToggle: () => {} }))
    expect(open).toContain('Dana</span> Can we see the registry first?')
    expect(open).toContain('You</span> Yes, governance after.')
    const shut = renderToStaticMarkup(createElement(OleTranscriptView, { lines: transcript, collapsed: true, onToggle: () => {} }))
    expect(shut).toContain('>Transcript<')
    expect(shut).toContain('aria-expanded="false"')
    expect(shut).not.toContain('registry')
  })
})

describe('the Live tab groups earlier bullets by topic (#184)', () => {
  const earlier = Array.from({ length: 102 }, (_, i) => quiet(i))
  const topics = Array.from({ length: 5 }, (_, k) => topic(k + 1, earlier.filter((_, i) => i % 6 === k).map(b => b.id)))
  const bullets = [act(1), act(2), ...earlier]
  it('102 earlier bullets and 5 topics: 5 collapsed topic lines plus Other, and no flat list', () => {
    const html = renderToStaticMarkup(createElement(OleBullets, { bullets, prepared: null, spotlight: true, header: false, maxHeight: 'none', topics }))
    expect(count(html, 'data-testid="ole-topic-toggle"')).toBe(5)
    expect(count(html, 'data-testid="ole-topic-other-toggle"')).toBe(1)
    expect(count(html, 'aria-expanded="false"')).toBe(6)
    expect(html).not.toContain('data-testid="ole-earlier"')
    expect(html).not.toContain('Earlier (')
    // collapsed: only the 2 Right now cards are bullets on screen
    expect(count(html, 'data-testid="ole-bullet"')).toBe(2)
    // a line: title, the time it first came up and the count; the 17 that fit no topic under Other
    expect(html).toContain('Topic 2 · 02:00 · 17')
    expect(html).toContain('Other (17)')
  })
  it('opening a topic shows exactly its bullets', () => {
    const { groups } = groupByTopic(earlier, topics)
    expect(groups[1].bullets.map(b => b.id).sort()).toEqual([...topics[1].bulletIds].sort())
    const html = renderToStaticMarkup(createElement(OleBullets, { bullets, prepared: null, spotlight: true, header: false, maxHeight: 'none', topics, openTopics: [topics[1].id] }))
    expect(count(html, 'data-testid="ole-bullet"')).toBe(2 + topics[1].bulletIds.length)
    for (const id of topics[1].bulletIds) expect(html).toContain(`>Earlier bullet ${id.slice(1)}<`)
    expect(html).not.toContain('>Earlier bullet 0<')
  })
  it('a pinned bullet stays visible with its topic closed', () => {
    const pinned = earlier.map(b => b.id === 'e7' ? { ...b, pinned: true } : b)
    const html = renderToStaticMarkup(createElement(OleBullets, { bullets: [act(1), ...pinned], prepared: null, spotlight: true, header: false, maxHeight: 'none', topics,
      onPin: () => {}, onRate: () => {} }))
    expect(html).toContain('>Earlier bullet 7<')
    expect(count(html, 'data-testid="ole-bullet"')).toBe(2)
  })
  // already held before #184 (the toggle is unchanged); kept to pin that it stays when there are no topics
  it("with no topics, today's Earlier (N) toggle", () => {
    const html = renderToStaticMarkup(createElement(OleBullets, { bullets, prepared: null, spotlight: true, header: false, maxHeight: 'none', topics: [] }))
    expect(html).toContain('Earlier (102)')
    expect(html).not.toContain('data-testid="ole-topic-groups"')
  })
  it('the Live tab shows them below Right now', () => {
    const html = renderToStaticMarkup(createElement(OleLiveTab, { state: live({ bullets, topics }) }))
    expect(html.indexOf('data-testid="ole-now"')).toBeLessThan(html.indexOf('data-testid="ole-topic-groups"'))
  })
})

describe('commitments on their own tab (#184)', () => {
  it('a live call with 6 commitments shows none on the Live tab or the side panel', () => {
    const state = live({ commitments: six, openQuestions: ['Who owns the pilot?'], bullets: [act(1)] })
    for (const html of [renderToStaticMarkup(createElement(OleLiveTab, { state })), renderToStaticMarkup(createElement(OleCallInsights, { state, meetingId: MID }))]) {
      expect(html).not.toContain('Commitment ')
      expect(html).not.toContain('data-testid="ole-commitments"')
      // open questions stay where they are
      expect(html).toContain('Who owns the pilot?')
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
