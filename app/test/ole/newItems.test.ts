// Ole 0.1.6: new items on the Live tab and in Right now. New means it arrived after the panel first rendered for the
// call, tracked by id: what a note opens with is not new, and a re-render never makes an old item new.
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createNewItems, NEW_FADE_MS, newChip, textId } from '../../src/renderer/src/ole/oleNewTracker'
import { OleNutshell } from '../../src/renderer/src/ole/OleNutshell'
import { OleRightNow } from '../../src/renderer/src/ole/OleRightNow'
import type { OleLiveState } from '../../src/shared/types'
import type { OleBullet } from '../../src/main/ole/core/types'

describe('the new-item tracker', () => {
  it('nothing is new on the first update (what the note opened with)', () => {
    const t = createNewItems()
    t.update(['a', 'b'], 0)
    expect(t.count()).toBe(0)
    expect(t.fresh('a', 0)).toBe(false)
    expect(t.unseen('a')).toBe(false)
  })

  it('an id that arrives later is fresh for the fade and unseen until seen; a re-render changes nothing', () => {
    const t = createNewItems()
    t.update(['a'], 0)
    t.update(['c', 'a'], 1_000)
    // the same ids again, in another order: still one new, by id, not by place
    t.update(['a', 'c'], 2_000)
    expect(t.count()).toBe(1)
    expect(t.unseen('c')).toBe(true)
    expect(t.unseen('a')).toBe(false)
    expect(t.fresh('c', 1_000 + NEW_FADE_MS - 1)).toBe(true)
    expect(t.fresh('c', 1_000 + NEW_FADE_MS)).toBe(false)
    expect(t.nextFade(2_000)).toBe(1_000 + NEW_FADE_MS)
    expect(t.nextFade(1_000 + NEW_FADE_MS)).toBeNull()
    expect(t.seen('c')).toBe(true)
    expect(t.seen('c')).toBe(false)
    expect(t.count()).toBe(0)
    // seen stays seen however often the list renders
    t.update(['a', 'c'], 3_000)
    expect(t.unseen('c')).toBe(false)
  })

  it('counts per list, including items not on screen, and clears them together (Show all)', () => {
    const t = createNewItems()
    t.update([], 0)
    t.update(['x', 'y', 'z'], 10)
    expect(t.count(['x', 'y'])).toBe(2)
    expect(t.count()).toBe(3)
    expect(t.seenAll(['x', 'y'])).toBe(true)
    expect(t.count()).toBe(1)
    expect(t.seenAll()).toBe(true)
    expect(t.seenAll()).toBe(false)
  })

  it('an item that leaves is no longer counted, and coming back does not make it new', () => {
    const t = createNewItems()
    t.update(['a'], 0)
    t.update(['a', 'b'], 1)
    t.update(['a'], 2)
    expect(t.count()).toBe(0)
    t.update(['a', 'b'], 3)
    expect(t.unseen('b')).toBe(false)
  })

  it('ids from words, and the header chip', () => {
    expect(textId('  Pilot   in January ')).toBe(textId('pilot in january'))
    expect(newChip(0)).toBe('')
    expect(newChip(2)).toBe('2 new')
  })
})

const state = (o: Partial<OleLiveState> = {}): OleLiveState => ({ meetingId: 'm', bullets: [], topics: [{ id: 't-a', title: 'Gateway rollout', at: 1000, bulletIds: [] }],
  decisions: ['Pilot in January'], openQuestions: ['Which regions?'], answeredQuestions: [], keyStatements: [{ who: 'Dana', what: 'Budget approved', at: 2000 }], commitments: [], ...o } as unknown as OleLiveState)
const card = (id: string, at: number): OleBullet => ({ id, text: `Card ${id}`, source: 'Acme CRM', at, act: true, type: 'say' })

describe('a panel that opens with items shows nothing new', () => {
  it('the Live tab: no dot, no fresh highlight, no chip on first render', () => {
    const html = renderToStaticMarkup(createElement(OleNutshell, { state: state() }))
    expect(html).toContain('Gateway rollout')
    expect(html).not.toContain('ole-new-dot')
    expect(html).not.toContain('data-new-item')
    expect(html).not.toContain('ole-new-chip')
  })
  it('Right now: no dot, no chip on first render', () => {
    const html = renderToStaticMarkup(createElement(OleRightNow, { bullets: [card('b1', 1), card('b2', 2)], meetingId: 'm' }))
    expect(html).toContain('Card b1')
    expect(html).not.toContain('ole-new-dot')
    expect(html).not.toContain('ole-now-new')
  })
})
