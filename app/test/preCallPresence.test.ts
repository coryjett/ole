import { expect, it, vi } from 'vitest'
import { createPreCallPresence } from '../src/main/preCallPresence'
import { watchIds, type WatchLine } from '../src/main/callNames'
import { callAppName } from '../src/main/detect'
import type { AxWindow } from '../src/main/callNames/parse'

const id = watchIds(null)[0], app = callAppName(id)!
const prompt = { key: 'call', app, event: null, title: '' }
const reading = { micApps: [{ bundleId: id, name: app, pid: 7 }], events: [] }
const windows: AxWindow[] = [{ tree: { r: 'AXWindow', k: [{ r: 'AXOutline', d: 'Participants list', k: [
  { r: 'AXRow', k: [{ r: 'AXStaticText', v: 'Rowan Vale (me)' }] }, { r: 'AXRow', k: [{ r: 'AXStaticText', v: 'Mira Lane' }] },
] }] } }]

it('requires identified self plus another participant and expires silence or errors', () => {
  let now = 10_000, line!: (value: WatchLine) => void
  const stop = vi.fn(), watch = vi.fn((_ids, onLine, _pids) => { line = onLine; return { stop } })
  const p = createPreCallPresence(watch, () => now, () => ['Rowan Vale'])
  p.update(prompt, reading)
  expect(watch).toHaveBeenCalledWith(watchIds(app), expect.any(Function), [7])
  expect(p.present()).toBe(false)
  line({ t: now, app: id, windows })
  expect(p.present()).toBe(true)
  now += 5000; expect(p.present()).toBe(false)
  line({ t: now, app: id, windows }); expect(p.present()).toBe(true)
  line({ t: now, error: 'not-trusted' }); expect(p.present()).toBe(false)
  line({ t: now - 5001, app: id, windows }); expect(p.present()).toBe(false)
  line({ t: now, app: id, windows: [{ tree: { r: 'AXOutline', d: 'Participants list', k: [{ r: 'AXRow', k: [{ r: 'AXStaticText', v: 'Rowan Vale (me)' }] }] } }] })
  expect(p.present()).toBe(false)
  p.stop(); expect(stop).toHaveBeenCalledOnce()
  line({ t: now, app: id, windows }); expect(p.present()).toBe(false)
})

it('invalidates a reading on process changes, call loss, hidden windows or read failure', () => {
  const lines: ((value: WatchLine) => void)[] = [], stop = vi.fn()
  const p = createPreCallPresence((_ids, onLine) => { lines.push(onLine); return { stop } }, () => 10_000, () => ['Rowan Vale'])
  p.update(prompt, reading); lines[0]({ t: 10_000, app: id, windows }); expect(p.present()).toBe(true)
  p.update(prompt, { ...reading, micApps: [{ bundleId: id, name: app, pid: 8 }] })
  expect(p.present()).toBe(false)
  lines[0]({ t: 10_000, app: id, windows }); expect(p.present()).toBe(false)
  lines[1]({ t: 10_000, app: id, windows, hidden: true }); expect(p.present()).toBe(false)
  lines[1]({ t: 10_000, app: id, windows }); expect(p.present()).toBe(true)
  p.update(null, reading); expect(p.present()).toBe(false)
  expect(stop).toHaveBeenCalledTimes(2)
})
