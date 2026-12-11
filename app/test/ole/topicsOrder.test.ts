// The Live tab's topics read in call-time order (a list showed 00:04, 00:17, 00:04, 00:17 after Show all).
import { describe, expect, it } from 'vitest'
import { shownStatements, shownTopics } from '../../src/renderer/src/ole/oleTopics'
import type { OleTopic } from '../../src/main/ole/core/types'

const topic = (id: string, at: number, title = id): OleTopic => ({ id, title, at, bulletIds: [] })

describe('topics in call-time order', () => {
  it('sorts by time; equal times keep the model order; blank titles are dropped', () => {
    const shown = shownTopics([topic('a', 4_000), topic('b', 17_000), topic('c', 4_000), topic('d', 17_000), topic('e', 31_000), topic('x', 1_000, ' ')])
    expect(shown.map(t => t.id)).toEqual(['a', 'c', 'b', 'd', 'e'])
  })
  it('none yet is an empty list', () => {
    expect(shownTopics(undefined)).toEqual([])
  })
})

describe('key statements in call-time order', () => {
  const said = (what: string, at?: number) => ({ who: 'Speaker 1', what, ...(at === undefined ? {} : { at }) })
  it('sorts by time like the topics (a tile read 01:51, 00:42, 00:00, 06:28); equal times keep the record order', () => {
    const shown = shownStatements([said('a', 111_000), said('b', 42_000), said('c', 0), said('d', 388_000), said('e', 42_000), said(' ', 1)])
    expect(shown.map(k => k.what)).toEqual(['c', 'b', 'e', 'a', 'd'])
  })
  it('untimed statements stay first, in their order', () => {
    expect(shownStatements([said('t', 5_000), said('u1'), said('u2')]).map(k => k.what)).toEqual(['u1', 'u2', 't'])
    expect(shownStatements(undefined)).toEqual([])
  })
})
