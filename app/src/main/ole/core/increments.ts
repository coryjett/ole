// Ole: the call's transcript in increments (#198). The bullets engine takes the lines no turn has taken yet and hands
// each such increment here once; any module can follow the call from it without reading the whole transcript again
// (proactive lookups, part 4 of #198, will subscribe here). A listener that throws never stops the others.
import type { TranscriptLine } from './bullets'

export type IncrementListener = (lines: readonly TranscriptLine[]) => void

export type IncrementFeed = {
  publish(lines: readonly TranscriptLine[]): void
  /** follows every later increment; the function it returns stops it */
  subscribe(fn: IncrementListener): () => void
}

export function createIncrementFeed(): IncrementFeed {
  const listeners = new Set<IncrementListener>()
  return {
    publish(lines) {
      if (!lines.length) return
      const copy = [...lines]
      for (const fn of [...listeners]) try { fn(copy) } catch { /* one listener never breaks another, or the turn */ }
    },
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn) } },
  }
}
