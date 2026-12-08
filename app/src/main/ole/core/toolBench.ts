// Ole: a lookup tool that keeps timing out during a call sits out the live turns for a while (#198). Each timeout cost
// a card its live budget; a tool that already timed out twice will most likely do it again. After the cooldown it is
// offered again with a clean slate. Prepare never asks the bench. Logs say which tool and how many timeouts only.
import type { McpEvent } from './latency'

/** timeouts in one call that bench a tool */
export const BENCH_TIMEOUTS = 2
/** how long a benched tool sits out, on the call's clock */
export const BENCH_MS = 5 * 60_000

export type ToolBench = {
  /** how one live lookup of the tool went (liveLookup.ts); only timeouts count */
  outcome(name: string, event: McpEvent): void
  /** the tools a live turn may offer: all but the benched ones; a tool whose cooldown ended is back */
  usable<T extends { name: string }>(tools: readonly T[]): T[]
  /** a new call: nothing benched, no timeouts counted */
  newCall(): void
}

export function createToolBench(o: { now: () => number; log?: (line: string) => void; timeouts?: number; benchMs?: number }): ToolBench {
  const limit = Math.max(1, o.timeouts ?? BENCH_TIMEOUTS), benchMs = o.benchMs ?? BENCH_MS
  const log = o.log ?? ((line: string) => console.info(line))
  let counted = new Map<string, number>()
  /** benched tools, until when */
  let out = new Map<string, number>()
  const mins = `${Math.round(benchMs / 60_000)} min`
  return {
    outcome(name, event) {
      if (event !== 'timeout' || out.has(name)) return
      const n = (counted.get(name) ?? 0) + 1
      if (n < limit) { counted.set(name, n); return }
      counted.delete(name)
      out.set(name, o.now() + benchMs)
      log(`ole tools: ${name} left out of live turns for ${mins} after ${n} timeouts`)
    },
    usable(tools) {
      const now = o.now()
      for (const [name, until] of out) if (until <= now) { out.delete(name); log(`ole tools: ${name} offered again after ${mins}`) }
      return out.size ? tools.filter(t => !out.has(t.name)) : [...tools]
    },
    newCall() { counted = new Map(); out = new Map() },
  }
}
