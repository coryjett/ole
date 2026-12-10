// Ole: when each item on the Live tab first came up on the call (#262): open and answered questions and decisions keep
// their times beside the lists, matched by their words the way the running summary matches items across updates.
// Pure and without imports, so the renderer reads the times with the same matching.
import type { OleItemTime } from './types'

/** an item's words, case, spacing and punctuation aside: the same item across summary updates */
export const sameWords = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/** the call time (ms from its start) an item first came up; undefined when it has none (a record saved before #262) */
export function timeOf(times: readonly OleItemTime[] | undefined, text: string): number | undefined {
  if (!times?.length) return undefined
  const k = sameWords(text)
  return times.find(t => sameWords(t.text) === k)?.at
}
