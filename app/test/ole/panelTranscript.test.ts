// The side panel's transcript collapses to one "Transcript" line, and the choice is remembered on this Mac (#184), the
// way the Ask column's collapsed state is (ASK_COLUMN_KEY). Hooks are stubbed, as in askColumnInteractions.test.ts.
import { afterEach, expect, it, vi } from 'vitest'
import { useEffect, useState, type ReactElement, type ReactNode } from 'react'
import { OleLiveTranscript } from '../../src/renderer/src/ole/OleCallPanel'
import { PANEL_TRANSCRIPT_KEY, readPanelTranscriptCollapsed, withLine, writePanelTranscriptCollapsed, PANEL_TRANSCRIPT_LINES } from '../../src/renderer/src/ole/olePanelTranscript'

vi.mock('react', async original => ({ ...await original<typeof import('react')>(), useState: vi.fn(), useEffect: vi.fn() }))
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

function renderer(component: () => ReactNode) {
  const states: unknown[] = []
  const render = () => {
    let state = 0
    vi.mocked(useState).mockImplementation((initial?: unknown): [unknown, (next: unknown) => void] => {
      const i = state++
      if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    })
    vi.mocked(useEffect).mockClear()
    return component()
  }
  /** the component's effect run, returning its cleanup */
  const effect = () => vi.mocked(useEffect).mock.calls[0][0]() as (() => void) | undefined
  return { render, effect }
}
/** the pure view the component hands its props to */
const view = (tree: ReactNode) => tree as ReactElement<{ collapsed: boolean; onToggle: () => void; lines: Array<{ text: string }> }>

function rig(stored: Record<string, string> = {}) {
  const data = new Map(Object.entries(stored))
  vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v) } })
  return data
}

it('collapsing the transcript is remembered, and a new panel opens collapsed; opening it is remembered too', () => {
  const data = rig()
  let r = renderer(() => OleLiveTranscript({ meetingId: 'm1' }))
  expect(view(r.render()).props.collapsed).toBe(false)
  view(r.render()).props.onToggle()
  expect(view(r.render()).props.collapsed).toBe(true)
  expect(data.get(PANEL_TRANSCRIPT_KEY)).toBe('1')
  // another call, another panel: it starts collapsed
  r = renderer(() => OleLiveTranscript({ meetingId: 'm2' }))
  expect(view(r.render()).props.collapsed).toBe(true)
  view(r.render()).props.onToggle()
  expect(view(r.render()).props.collapsed).toBe(false)
  expect(data.get(PANEL_TRANSCRIPT_KEY)).toBe('0')
})

it('a storage that throws just does not remember', () => {
  const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('full') } }
  expect(readPanelTranscriptCollapsed(broken)).toBe(false)
  expect(() => writePanelTranscriptCollapsed(true, broken)).not.toThrow()
})

it("follows this call's lines as they are saved, newest kept, and never another call's", async () => {
  rig()
  let onSegment: (s: { meetingId: string; track: 'me' | 'them'; speaker: string | null; text: string; startMs: number }) => void = () => {}
  const off = vi.fn()
  vi.stubGlobal('window', { yogurt: { transcript: {
    get: vi.fn(async () => [{ meetingId: 'm1', track: 'them', speaker: 'Dana', text: 'Saved before', startMs: 1, endMs: 2, id: 1 }]),
    onSegment: (cb: typeof onSegment) => { onSegment = cb; return off }, onSpeakers: () => vi.fn(),
  } } })
  const r = renderer(() => OleLiveTranscript({ meetingId: 'm1' }))
  r.render()
  const cleanup = r.effect()
  await Promise.resolve(); await Promise.resolve()
  expect(view(r.render()).props.lines.map(l => l.text)).toEqual(['Saved before'])
  onSegment({ meetingId: 'other', track: 'them', speaker: null, text: 'Not ours', startMs: 5 })
  onSegment({ meetingId: 'm1', track: 'me', speaker: null, text: 'Ours', startMs: 6 })
  expect(view(r.render()).props.lines.map(l => l.text)).toEqual(['Saved before', 'Ours'])
  cleanup?.()
  expect(off).toHaveBeenCalled()
  const many = Array.from({ length: 30 }, (_, i) => ({ track: 'them' as const, speaker: null, text: `l${i}`, startMs: i }))
  expect(many.reduce(withLine, [] as ReturnType<typeof withLine>)).toHaveLength(PANEL_TRANSCRIPT_LINES)
})
