// The Live tab's topics read in call-time order (a list showed 00:04, 00:17, 00:04, 00:17 after Show all).
import { describe, expect, it } from 'vitest'
import { shownTopics } from '../../src/renderer/src/ole/oleTopics'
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
