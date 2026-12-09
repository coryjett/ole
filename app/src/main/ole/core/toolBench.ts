// Ole: a lookup tool that keeps timing out during a call sits out the live turns for a while (#198). Each timeout cost
// a card its live budget; a tool that already timed out twice will most likely do it again. After the cooldown it is
// offered again with a clean slate. Prepare never asks the bench. Logs say which tool and how many timeouts only.
import type { McpEvent } from './latency'

/** timeouts in one call that bench a tool */
export const BENCH_TIMEOUTS = 2
/** how long a benched tool sits out, on the call's clock */
export const BENCH_MS = 5 * 60_000

/**
 * a search tool's group for `group` (keep the last search tool of each server): its server's record searches, or its
 * docs searches (the finder asks them in different tiers, so a docs search never stands in for a record search);
 * null for any other tool
 */
export function searchGroup(name: string): string | null {
  const at = name.indexOf('__')
  const tool = at === -1 ? name : name.slice(at + 2)
  if (!/^(?:search|find|lookup|query)[_-]/i.test(tool)) return null
  return `${at === -1 ? '' : name.slice(0, at)}\0${/doc|knowledge|\bkb\b|_kb|enablement|product|release/i.test(tool) ? 'docs' : 'search'}`
}

export type ToolBench = {
  /** how one live lookup of the tool went (liveLookup.ts); only timeouts count */
  outcome(name: string, event: McpEvent): void
  /** the tools a live turn may offer: all but the benched ones; a tool whose cooldown ended is back */
  usable<T extends { name: string }>(tools: readonly T[]): T[]
  /** a new call: nothing benched, no timeouts counted */
  newCall(): void
  /** whether the tool sits out now */
  benched(name: string): boolean
}

/**
 * timeouts: how many bench a tool (Infinity: never). group: tools that stand in for each other (searchGroup: a server's
 * search tools); the last of a group is never left out, so one search stays offered while the others sit out. The app
 * passes group: searchGroup (#198); the replay harness tries the others
 */
export function createToolBench(o: { now: () => number; log?: (line: string) => void; timeouts?: number; benchMs?: number; group?: (name: string) => string | null }): ToolBench {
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
      if (!out.size) return [...tools]
      const back = new Set<string>()
      if (o.group) {
        const groups = new Map<string, Array<(typeof tools)[number]>>()
        for (const t of tools) { const g = o.group(t.name); if (g !== null) groups.set(g, [...(groups.get(g) ?? []), t]) }
        // a group with every tool out keeps the one whose cooldown ends first
        for (const members of groups.values()) if (members.every(t => out.has(t.name))) back.add(members.reduce((a, b) => out.get(b.name)! < out.get(a.name)! ? b : a).name)
      }
      return tools.filter(t => !out.has(t.name) || back.has(t.name))
    },
    newCall() { counted = new Map(); out = new Map() },
    benched(name) { const until = out.get(name); return until !== undefined && until > o.now() },
  }
}
