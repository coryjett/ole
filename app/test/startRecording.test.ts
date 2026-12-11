import { afterEach, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { RecordingButton, StartRecording } from '../src/renderer/src/components/StartRecording'
import type { WidgetView } from '../src/shared/types'

vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>()
  return { ...react, useContext: () => context, useLayoutEffect: (effect: () => unknown) => { layout = effect } }
})
vi.mock('react-dom', () => ({ createPortal: (children: unknown) => children }))
vi.mock('../src/renderer/src/components/TrashToast', () => ({ toasts: { add: vi.fn(), close: vi.fn() } }))
afterEach(() => vi.unstubAllGlobals())

const session = { view: undefined as WidgetView | null | undefined, recording: false }
let context: unknown = session, layout: () => unknown

it('keeps the last page configuration through unmount until the next page publishes', () => {
  let current: Parameters<typeof StartRecording>[0] = {}
  context = (config: typeof current) => { current = config }
  const folder = { folderId: 'design', onUploaded: vi.fn() }
  const resume = { primaryLabel: 'Resume recording', onPrimary: vi.fn(), primaryBusy: true }
  try {
    expect(StartRecording(folder)).toBeNull()
    expect(layout()).toBeUndefined() // Unmount has no cleanup that could clear the shared control.
    expect(current).toBe(folder)
    expect(StartRecording(resume)).toBeNull()
    expect(current).toBe(folder)
    layout()
    expect(current).toBe(resume)
    StartRecording({}); layout()
    expect(current).toEqual({}) // No stale resume action or folder on Ask/Meetings.
  } finally { context = session }
})

it('uses the Workspace recording snapshot on every mount, including immediately after Stop', () => {
  vi.stubGlobal('document', { getElementById: () => ({ nodeType: 1 }) })
  const render = () => renderToStaticMarkup(createElement(RecordingButton))
  session.view = undefined
  expect(render()).toBe('')
  session.view = { kind: 'recording' } as WidgetView; session.recording = true
  expect(render()).toBe('')
  session.recording = false // Stop releases the slot before the next process snapshot.
  expect(render()).toContain('<span class="recording-label-text">Record</span>')
  expect(render()).not.toContain('disabled')
  session.view = null
  expect(render()).toContain('<span class="recording-label-text">Record</span>')
})
