import { afterEach, expect, it, vi } from 'vitest'
import { createElement as h, useLayoutEffect, useRef, useState } from 'react'
import { renderToStaticMarkup as html } from 'react-dom/server'
import { autoUpdate, computePosition } from '@floating-ui/dom'
import { MeetingRow } from '../src/renderer/src/components/MeetingRow'
import { NoteMenu } from '../src/renderer/src/components/NoteMenu'
import { RecordingMenuItems, type RecordingMenuActions } from '../src/renderer/src/components/RecordingMenuItems'
import { RecordingReturn } from '../src/renderer/src/components/RecordingReturn'
import type { WidgetView } from '../src/shared/types'

vi.mock('../src/renderer/src/motion', () => ({ usePopoverPresence: () => ({ value: 'button', props: {} }) }))
vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return { ...react, useState: vi.fn(react.useState), useRef: vi.fn(react.useRef), useLayoutEffect: vi.fn() }
})
vi.mock('@floating-ui/dom', async original => ({ ...await original<typeof import('@floating-ui/dom')>(), autoUpdate: vi.fn(), computePosition: vi.fn() }))
vi.mock('../src/renderer/src/components/PopupLayer', () => ({ PopupLayer: ({ children }: { children: unknown }) => children }))
vi.mock('react-dom', async original => ({ ...await original<typeof import('react-dom')>(), createPortal: (node: unknown) => node }))
afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals() })

it.each(['recording', 'paused', 'stopped'])('both meeting overflows put the applicable controls first (%s)', state => {
  vi.stubGlobal('document', { body: {} })
  const recording = state !== 'stopped', paused = state === 'paused'
  const actions: RecordingMenuActions | undefined = recording ? { paused, busy: false, pause: vi.fn(), stop: vi.fn() } : undefined
  const row = html(h(MeetingRow, { id: 'meeting', recording, paused, selected: false, targets: ['meeting'], busy: false, memberships: {}, onSelect: vi.fn(), onClick: vi.fn(), onTrash: vi.fn(), children: (_folders, more) => more }))
  const note = html(h(NoteMenu, { recordingActions: actions, recording, onRename: vi.fn(), onDelete: vi.fn(), generation: undefined, hasSummary: false, edited: false, rewriteOpen: false, setRewriteOpen: vi.fn(), onWriteAgain: vi.fn() }))
  for (const markup of [row, note]) {
    const items = [...markup.matchAll(/<button role="menuitem"[^>]*>(.*?)<\/button>/g)].map(match => match[1].replace(/<[^>]*>/g, ''))
    expect(items.slice(0, recording ? 2 : 1)).toEqual(recording ? [paused ? 'Resume' : 'Pause', 'Stop'] : [markup === row ? 'Select' : 'Rename'])
    expect(markup.includes('data-testid="meeting-recording-pause"')).toBe(recording)
    expect(markup.includes('data-testid="meeting-recording-stop"')).toBe(recording)
    expect(markup.includes('data-testid="recording-mic-choice"')).toBe(recording)
    if (recording) expect(markup).toMatch(/role="separator" class="workspace-menu-divider"><\/div><button[^>]+aria-label="Microphone"/)
    if (recording) expect(markup).toContain(`data-icon="${paused ? 'Play' : 'Pause'}"`)
  }
})
it('ends the stopped note Resume menu with the same microphone submenu', () => {
  const markup = html(h(NoteMenu, { onResume: vi.fn(), recording: false, onRename: vi.fn(), onDelete: vi.fn(), generation: undefined, hasSummary: false, edited: false, rewriteOpen: false, setRewriteOpen: vi.fn(), onWriteAgain: vi.fn() }))
  expect(markup).toContain('Resume recording')
  expect(markup).toMatch(/role="separator" class="workspace-menu-divider"><\/div><button[^>]+aria-label="Microphone"/)
  expect(markup.indexOf('data-testid="recording-mic-choice"')).toBeGreaterThan(markup.indexOf('data-testid="note-delete"'))
})

it.each([182, 380])('keeps the expanded row menu inside a 720x440 viewport with its trigger at y=%i', async y => {
  const position = (await import('@floating-ui/core')).computePosition
  const reference = { x: 666, y, width: 28, height: 28 }, floating = { x: 0, y: 0, width: 224, height: 228 }
  vi.mocked(computePosition).mockImplementation((anchor, popup, options) => position(anchor, popup, { ...options, platform: {
    getElementRects: async () => ({ reference, floating }), getClippingRect: async () => ({ x: 0, y: 0, width: 720, height: 440 }),
    getDimensions: async () => floating, isRTL: async () => false,
  } }))
  const stopped = vi.fn()
  vi.mocked(autoUpdate).mockImplementation((_anchor, _popup, update) => { update(); return stopped })
  vi.mocked(useState).mockImplementationOnce(() => ['button', vi.fn()])
  vi.stubGlobal('document', { body: {} })
  html(h(MeetingRow, { id: 'meeting', recording: true, paused: true, selected: false, targets: ['meeting'], busy: false, memberships: {}, onSelect: vi.fn(), onClick: vi.fn(), onTrash: vi.fn(), children: (_folders, more) => more }))
  const focus = vi.fn(), popup = { style: {} as Record<string, string>, querySelector: () => ({ focus }) }
  vi.mocked(useRef).mock.results[1].value.current = {}
  vi.mocked(useRef).mock.results[2].value.current = popup
  const cleanup = vi.mocked(useLayoutEffect).mock.calls[0][0]()
  await vi.mocked(computePosition).mock.results[0].value
  expect(Number.parseFloat(popup.style.top)).toBeGreaterThanOrEqual(8)
  expect(Number.parseFloat(popup.style.top) + floating.height).toBeLessThanOrEqual(432)
  expect(Number.parseFloat(popup.style.left)).toBeGreaterThanOrEqual(8)
  expect(Number.parseFloat(popup.style.left) + floating.width).toBeLessThanOrEqual(712)
  expect(popup.style.visibility).toBe('visible')
  expect(focus).toHaveBeenCalledOnce()
  if (typeof cleanup === 'function') cleanup()
  expect(stopped).toHaveBeenCalledOnce()
})
it('disables pending pause and publishes pause before dismissing the menu', () => {
  const calls: string[] = []
  const props = { actions: { paused: false, busy: true, pause: () => calls.push('pause'), stop: (pointer: boolean) => calls.push(`stop:${pointer}`) }, close: () => { calls.push('close') } }
  const items = RecordingMenuItems(props)!.props.children
  expect(items[0].props.disabled).toBe(true)
  items[0].props.onClick(); items[1].props.onClick({ detail: 0 })
  expect(calls).toEqual(['pause', 'close', 'close', 'stop:false'])
})
it.each([false, true].flatMap(paused => [false, true].map(here => ({ paused, here }))))('the shared recorder retains the bars for collapse and announces its state ($paused, here=$here)', ({ paused, here }) => {
  const view = { kind: 'recording', meetingId: 'meeting', title: 'Planning', elapsedMs: 37_000, at: Date.now(), paused } as WidgetView
  const markup = html(h(RecordingReturn, { view, here, go: vi.fn(), stop: vi.fn() }))
  expect(markup).toContain('workspace-recorder no-drag')
  expect(markup).toContain(`data-paused="${paused}"`)
  expect(markup).toContain(`aria-label="${paused ? 'Paused' : 'Recording'}, 0:37"`)
  expect(markup.includes('title="Open Planning"')).toBe(!here)
  expect(markup.includes('aria-current="page"')).toBe(here)
  const opener = markup.match(/<button[^>]*data-testid="recording-return"[^>]*>(.*?)<\/button>/)![1]
  expect(opener).toContain('class="recording-return-icon" aria-hidden="true"')
  expect(opener).toContain('data-testid="note-wave"')
  expect(opener).not.toContain('data-icon="Pause"')
  expect(markup).toContain(`aria-label="${paused ? 'Resume' : 'Pause'} recording"`)
  for (const id of ['note-mic', 'note-pause', 'note-stop', 'rec-mic-chip']) expect(markup).toContain(`data-testid="${id}"`)
})
