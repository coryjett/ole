// A lookup tool that keeps timing out during a call sits out the live turns for a while (#198), then comes back.
import { describe, expect, it, vi } from 'vitest'
import { BENCH_MS, BENCH_TIMEOUTS, createToolBench, searchGroup } from '../../src/main/ole/core/toolBench'
import { createLiveLookup, LIVE_TIMEOUT_MS } from '../../src/main/ole/core/liveLookup'
import type { OleTool } from '../../src/main/ole/core/types'

const tool = (name: string): OleTool => ({ name: `src__${name}`, serverId: 'src', serverName: 'Source', tool: name, description: '', parameters: { type: 'object' } })
const TOOLS = [tool('search_notes'), tool('get_note')]
const names = (ts: OleTool[]) => ts.map(t => t.name)

function fakeTime() {
  let t = 0
  const timers: Array<{ at: number; fn: () => void }> = []
  return {
    now: () => t,
    after: (ms: number, fn: () => void) => { timers.push({ at: t + ms, fn }) },
    advance(ms: number) { t += ms; for (const x of timers.filter(x => x.at <= t)) { timers.splice(timers.indexOf(x), 1); x.fn() } },
  }
}

describe('the tool bench', () => {
  it(`benches a tool after ${BENCH_TIMEOUTS} timeouts for ${BENCH_MS / 60_000} min, then offers it again`, () => {
    const time = fakeTime(), log = vi.fn()
    const bench = createToolBench({ now: time.now, log })
    bench.outcome('src__search_notes', 'timeout')
    expect(names(bench.usable(TOOLS))).toEqual(['src__search_notes', 'src__get_note'])
    // answers and errors never count; another tool's timeout never does
    bench.outcome('src__search_notes', 'ok'); bench.outcome('src__search_notes', 'error'); bench.outcome('src__get_note', 'timeout')
    expect(log).not.toHaveBeenCalled()
    bench.outcome('src__search_notes', 'timeout')
    expect(names(bench.usable(TOOLS))).toEqual(['src__get_note'])
    expect(log).toHaveBeenCalledExactlyOnceWith('ole tools: src__search_notes left out of live turns for 5 min after 2 timeouts')
    time.advance(BENCH_MS - 1)
    expect(names(bench.usable(TOOLS))).toEqual(['src__get_note'])
    time.advance(1)
    expect(names(bench.usable(TOOLS))).toEqual(['src__search_notes', 'src__get_note'])
    expect(log).toHaveBeenLastCalledWith('ole tools: src__search_notes offered again after 5 min')
    // logged once each way
    bench.usable(TOOLS)
    expect(log).toHaveBeenCalledTimes(2)
    // back with a clean slate: one more timeout does not bench it again
    bench.outcome('src__search_notes', 'timeout')
    expect(names(bench.usable(TOOLS))).toHaveLength(2)
  })

  it('a new call starts clean', () => {
    const time = fakeTime()
    const bench = createToolBench({ now: time.now, log: () => {} })
    bench.outcome('src__get_note', 'timeout'); bench.outcome('src__get_note', 'timeout')
    expect(names(bench.usable(TOOLS))).toEqual(['src__search_notes'])
    bench.newCall()
    expect(names(bench.usable(TOOLS))).toHaveLength(2)
    bench.outcome('src__get_note', 'timeout')
    expect(names(bench.usable(TOOLS))).toHaveLength(2)
  })

  it('logs never carry arguments or results', () => {
    const time = fakeTime(), log = vi.fn()
    const bench = createToolBench({ now: time.now, log })
    bench.outcome('src__get_note', 'timeout'); bench.outcome('src__get_note', 'timeout')
    time.advance(BENCH_MS)
    bench.usable(TOOLS)
    for (const [line] of log.mock.calls) expect(line).toMatch(/^ole tools: src__get_note (left out of live turns for 5 min after 2 timeouts|offered again after 5 min)$/)
  })

  it('live lookups that time out feed it', async () => {
    const time = fakeTime()
    const bench = createToolBench({ now: time.now, log: () => {} })
    const live = createLiveLookup({ call: () => new Promise<string>(() => {}), tools: () => TOOLS, store: () => null, account: () => null,
      now: time.now, after: time.after, onEvent: (name, event) => bench.outcome(name, event) })
    for (const q of ['a', 'b']) {
      const p = live.call('src__search_notes', JSON.stringify({ query: q }))
      time.advance(LIVE_TIMEOUT_MS)
      await p
    }
    expect(names(bench.usable(TOOLS))).toEqual(['src__get_note'])
  })

  it('options the replay grid tries (#198): never bench, a shorter bench, and never a server\'s last search tool', () => {
    const time = fakeTime()
    const twice = (b: ReturnType<typeof createToolBench>, name: string) => { b.outcome(name, 'timeout'); b.outcome(name, 'timeout') }
    const never = createToolBench({ now: time.now, log: () => {}, timeouts: Number.POSITIVE_INFINITY })
    twice(never, 'src__search_notes'); twice(never, 'src__search_notes')
    expect(names(never.usable(TOOLS))).toHaveLength(2)
    expect(never.benched('src__search_notes')).toBe(false)
    const short = createToolBench({ now: time.now, log: () => {}, benchMs: 120_000 })
    twice(short, 'src__search_notes')
    expect(short.benched('src__search_notes')).toBe(true)
    time.advance(120_000)
    expect(names(short.usable(TOOLS))).toHaveLength(2)
    // two search tools on one server: the first benched sits out, the second would leave none, so it stays offered
    const searches = [tool('search_notes'), tool('search_calls'), tool('get_note')]
    const keep = createToolBench({ now: time.now, log: () => {}, group: searchGroup })
    twice(keep, 'src__search_notes')
    expect(names(keep.usable(searches))).toEqual(['src__search_calls', 'src__get_note'])
    time.advance(1_000)
    twice(keep, 'src__search_calls')
    // both are out; the one whose cooldown ends first is offered, and a lookup tool is never kept back
    expect(names(keep.usable(searches))).toEqual(['src__search_notes', 'src__get_note'])
    twice(keep, 'src__get_note')
    expect(names(keep.usable(searches))).toEqual(['src__search_notes'])
    expect([searchGroup('src__search_calls'), searchGroup('src__get_note'), searchGroup('find_x'), searchGroup('src__search_docs')]).toEqual(['src\0search', null, '\0search', 'src\0docs'])
    // a docs search never stands in for a record search: with only docs searches left, the last record search stays
    const mixed = [tool('search_notes'), tool('search_docs')]
    const keepDocs = createToolBench({ now: time.now, log: () => {}, group: searchGroup })
    twice(keepDocs, 'src__search_notes')
    expect(names(keepDocs.usable(mixed))).toEqual(['src__search_notes', 'src__search_docs'])
  })

  it('as the app wires it (#198): a server whose two record searches both time out twice keeps one offered; another server\'s tools bench as before', () => {
    const time = fakeTime(), log = vi.fn()
    const at = (server: string, name: string): OleTool => ({ ...tool(name), name: `${server}__${name}`, serverId: server, serverName: server })
    const tools = [at('a', 'search_calls'), at('a', 'search_accounts'), at('a', 'get_record'), at('b', 'search_tickets'), at('b', 'search_notes'), at('b', 'get_ticket')]
    const bench = createToolBench({ now: time.now, log, group: searchGroup })
    for (const name of ['a__search_calls', 'a__search_accounts', 'b__search_tickets', 'b__get_ticket']) { bench.outcome(name, 'timeout'); bench.outcome(name, 'timeout') }
    const offered = names(bench.usable(tools))
    // server a: both searches are benched, the first one (its cooldown ends first) stays offered
    expect(offered.filter(n => /^a__search_/.test(n))).toEqual(['a__search_calls'])
    expect(offered).toContain('a__get_record')
    // server b: its slow search and its slow lookup sit out, its other search stays as any tool would
    expect(offered).not.toContain('b__search_tickets')
    expect(offered).not.toContain('b__get_ticket')
    expect(offered).toContain('b__search_notes')
    expect(log).toHaveBeenCalledTimes(4)
  })
})
