// The chat shortcut on the renderer side (#178): `ole:chat:focus` reaches the chat of that call, which claims the press
// and focuses its box as ⌘J does; a chat that comes on screen after the event (the note was opening) claims it then.
// Hooks are stubbed, as in askColumnInteractions.test.ts.
import { afterEach, expect, it, vi } from 'vitest'
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { OleAskColumn } from '../../src/renderer/src/ole/OleAsk'
import { followChatShortcut, oleAskTakesOver, registerOleAskDock } from '../../src/renderer/src/ole/oleAskDock'
import { ASK_COLUMN_KEY } from '../../src/renderer/src/ole/oleAskColumn'
import type { OleLiveState } from '../../src/shared/types'

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(), useState: vi.fn(), useRef: vi.fn(), useEffect: vi.fn(), useLayoutEffect: vi.fn(),
}))
const cleanups: Array<() => void> = []
afterEach(() => { cleanups.splice(0).forEach(f => f()); vi.unstubAllGlobals(); vi.clearAllMocks() })

const flush = () => new Promise(r => setTimeout(r, 0))

/** main's side as the preload exposes it: listeners for ole:chat:focus, and presses waiting to be claimed */
function shortcutApi() {
  const listeners = new Set<(id: string) => void>()
  const waiting = new Set<string>()
  const api = {
    onChatFocus: vi.fn((cb: (id: string) => void) => { listeners.add(cb); return () => { listeners.delete(cb) } }),
    takeChatFocus: vi.fn(async (id: string) => waiting.delete(id)),
  }
  /** a press of the key for this call: it waits, and the event goes out */
  const press = (id: string) => { waiting.add(id); listeners.forEach(l => l(id)) }
  return { api, press, waiting, listeners }
}

it('the event focuses the chat of that call, once per press', async () => {
  const { api, press } = shortcutApi()
  const focus = vi.fn()
  vi.stubGlobal('window', { yogurt: { ole: api } })
  cleanups.push(registerOleAskDock('m1', focus))
  await flush()
  expect(focus).not.toHaveBeenCalled()
  press('m1')
  await flush()
  expect(focus).toHaveBeenCalledTimes(1)
  // the press was claimed: a later event for it changes nothing
  api.onChatFocus.mock.calls[0][0]('m1')
  await flush()
  expect(focus).toHaveBeenCalledTimes(1)
})

it('an event for another call is not this chat’s', async () => {
  const { api, press, waiting } = shortcutApi()
  const focus = vi.fn()
  vi.stubGlobal('window', { yogurt: { ole: api } })
  cleanups.push(registerOleAskDock('m1', focus))
  press('m2')
  await flush()
  expect(focus).not.toHaveBeenCalled()
  expect(waiting.has('m2')).toBe(true)
})

it('a chat that registers after the press (the note was still opening) claims it then', async () => {
  const { api, press } = shortcutApi()
  press('m1')
  const focus = vi.fn()
  vi.stubGlobal('window', { yogurt: { ole: api } })
  cleanups.push(registerOleAskDock('m1', focus))
  await flush()
  expect(focus).toHaveBeenCalledTimes(1)
})

it('unregistering stops following the shortcut, and a claim that lands after it focuses nothing', async () => {
  const { api, press, listeners } = shortcutApi()
  const focus = vi.fn()
  vi.stubGlobal('window', { yogurt: { ole: api } })
  const off = registerOleAskDock('m1', focus)
  expect(listeners.size).toBe(1)
  off()
  expect(listeners.size).toBe(0)
  press('m1')
  await flush()
  expect(focus).not.toHaveBeenCalled()
  // a claim in flight when the chat went away
  let grant: (v: boolean) => void = () => {}
  const slow = { onChatFocus: () => () => {}, takeChatFocus: () => new Promise<boolean>(r => { grant = r }) }
  const stop = followChatShortcut('m1', slow)
  vi.stubGlobal('window', { yogurt: { ole: {} } })
  const again = registerOleAskDock('m1', focus)
  stop()
  grant(true)
  await flush()
  expect(focus).not.toHaveBeenCalled()
  again()
})

it('without the shortcut in the preload the chat registers as before', () => {
  vi.stubGlobal('window', { yogurt: { ole: {} } })
  const focus = vi.fn()
  const off = registerOleAskDock('m1', focus)
  expect(oleAskTakesOver('m1')).toBe(true)
  expect(focus).toHaveBeenCalledTimes(1)
  off()
  expect(oleAskTakesOver('m1')).toBe(false)
})

// the column, collapsed: the shortcut opens it and focuses its box, as ⌘J does

function renderer(component: () => ReactNode) {
  const states: unknown[] = [], refs: { current: unknown }[] = []
  const render = () => {
    let state = 0, ref = 0
    vi.mocked(useState).mockImplementation((initial?: unknown): [unknown, (next: unknown) => void] => {
      const i = state++
      if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    })
    vi.mocked(useRef).mockImplementation(initial => refs[ref++] ??= { current: initial })
    vi.mocked(useEffect).mockClear()
    return component()
  }
  const effect = (i: number) => vi.mocked(useEffect).mock.calls[i][0]() as (() => void) | undefined
  return { render, effect }
}
function find(node: ReactNode, testId: string): ReactElement<any> | undefined {
  if (Array.isArray(node)) return node.map(n => find(n, testId)).find(Boolean)
  if (!node || typeof node !== 'object' || !('props' in node)) return
  const element = node as ReactElement<any>
  if (element.props['data-testid'] === testId) return element
  return find(element.props.children, testId)
}
const live = (o: Partial<OleLiveState> = {}): OleLiveState => ({
  meetingId: 'm1', preparing: false, error: null, blocked: null, unavailable: [], bullets: [], openQuestions: [], commitments: [], prepared: null, answers: [], ...o,
})

it('the shortcut opens a collapsed chat column and focuses its box', async () => {
  const data = new Map([[ASK_COLUMN_KEY, '1']])
  const { api, press } = shortcutApi()
  vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v) } })
  vi.stubGlobal('window', { matchMedia: () => ({ matches: true }), yogurt: { ole: { ...api, chat: vi.fn(), cancelAsk: vi.fn() } } })
  const r = renderer(() => OleAskColumn({ state: live(), meetingId: 'm1' }))
  let tree = r.render()
  expect(find(tree, 'ole-ask-strip')).toBeDefined()
  cleanups.push(r.effect(0)!)
  press('m1')
  await flush()
  expect(data.get(ASK_COLUMN_KEY)).toBe('0')
  tree = r.render()
  expect(find(tree, 'ole-ask-column')).toBeDefined()
  const input = { focus: vi.fn(), scrollTo: vi.fn(), scrollHeight: 0 }
  find(tree, 'ole-ask-input')!.props.ref.current = input
  r.effect(1)
  expect(input.focus).toHaveBeenCalledTimes(1)
})
