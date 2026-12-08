// A lookup tool that keeps timing out during a call sits out the live turns for a while (#198), then comes back.
import { describe, expect, it, vi } from 'vitest'
import { BENCH_MS, BENCH_TIMEOUTS, createToolBench } from '../../src/main/ole/core/toolBench'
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
})
