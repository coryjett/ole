import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { Note } from '../../src/renderer/src/screens/Note'
import { OleCallSources, OleTabLabel, OleTabPanels } from '../../src/renderer/src/ole/OleNoteTabs'
import { OleAskColumn, OleAskPanel } from '../../src/renderer/src/ole/OleAsk'
import { OleCallInsights } from '../../src/renderer/src/ole/OleCallPanel'
import { appendQuickNote, callElapsedMs, callTime, fitTab, oleTabs, unseenCount, withoutQuickNote } from '../../src/renderer/src/ole/oleTabs'
import type { MeetingView, NoteView, OleLiveState } from '../../src/shared/types'

describe("Ole's tabs, pure parts (#108)", () => {
  const none = { bullets: 0, answers: 0, lists: 0, briefing: false }
  // changed by #184: Commitments joins Live and Briefing, and stays on a finished note Ole was part of
  it('Live, Briefing and Commitments during a call; after it only Commitments, when Ole was part of the call (#170, #184)', () => {
    expect(oleTabs(true, null)).toEqual(['live', 'briefing', 'commitments'])
    expect(oleTabs(false, null)).toEqual([])
    expect(oleTabs(false, none)).toEqual([])
    expect(oleTabs(false, { bullets: 2, answers: 1, lists: 3, briefing: true })).toEqual(['commitments'])
  })
  it('an Ole tab that is gone becomes its counterpart, else My notes', () => {
    expect(fitTab('live', ['context', 'briefing'])).toBe('context')
    expect(fitTab('context', ['live', 'briefing'])).toBe('live')
    expect(fitTab('live', ['briefing'])).toBe('notes')
    expect(fitTab('briefing', [])).toBe('notes')
    expect(fitTab('transcript', [])).toBe('transcript')
    expect(fitTab('briefing', ['briefing'])).toBe('briefing')
  })
  it('counts bullets not seen yet', () => {
    expect(unseenCount(['a', 'b', 'c'], new Set(['a']))).toBe(2)
    expect(unseenCount([], new Set())).toBe(0)
  })
  it('reads the call time from the recorder clock, as mm:ss', () => {
    expect(callElapsedMs({ kind: 'recording', elapsedMs: 60_000, at: 1_000 }, 6_500)).toBe(65_500)
    expect(callElapsedMs({ kind: 'recording', paused: true, elapsedMs: 60_000, at: 1_000 }, 99_000)).toBe(60_000)
    expect(callElapsedMs(null, 5)).toBe(0)
    expect(callTime(65_500)).toBe('01:05')
    expect(callTime(0)).toBe('00:00')
    expect(callTime(75 * 60_000 + 3_000)).toBe('75:03')
  })
  it('appends `- [mm:ss] text` as the last line of My notes, keeping what is there', () => {
    expect(appendQuickNote('', 'Send the deck', 65_000)).toBe('- [01:05] Send the deck')
    expect(appendQuickNote('# Notes\nTyped so far ', 'Send the deck', 5_000)).toBe('# Notes\nTyped so far \n- [00:05] Send the deck')
    expect(appendQuickNote('- one\n\n', '  two\nlines  ', 0)).toBe('- one\n- [00:00] two lines')
  })
  it('does nothing with empty text', () => {
    expect(appendQuickNote('kept', '', 0)).toBeNull()
    expect(appendQuickNote('kept', '   \n ', 0)).toBeNull()
  })
  it('Undo on a chat note takes out the last line it added, and nothing else (#185)', () => {
    expect(withoutQuickNote('Typed so far\n- [01:05] Send the deck', 'Send the deck')).toBe('Typed so far')
    expect(withoutQuickNote('- [00:01] x\n- [00:02] y\n- [00:03] x', ' x ')).toBe('- [00:01] x\n- [00:02] y')
    expect(withoutQuickNote('- [75:03] two lines', 'two\nlines')).toBe('')
    expect(withoutQuickNote('Send the deck', 'Send the deck')).toBeNull()
    expect(withoutQuickNote('- [01:05] Send the deck later', 'Send the deck')).toBeNull()
    expect(withoutQuickNote('kept', '  ')).toBeNull()
  })

})

// The note page with its effects and handlers run, without a browser (the harness of resumeRequest.test.ts).
const hooks = vi.hoisted(() => ({ values: [] as unknown[], refs: [] as { current: unknown }[],
  memos: [] as unknown[], effects: [] as { deps?: unknown[]; run: () => void | (() => void); cleanup?: () => void; pending: boolean }[],
  state: 0, ref: 0, memo: 0, effect: 0 }))
// the recorder's session for the page (Yogurt's top bar reads it through context since 0.3.116)
const recorder = vi.hoisted(() => ({ session: { view: null as unknown, recording: false, stop: () => true } }))
vi.mock('react', async original => ({ ...await original<typeof import('react')>(), useContext: () => recorder.session,
  useState: (initial: unknown) => {
    const i = hooks.state++
    if (!(i in hooks.values)) hooks.values[i] = typeof initial === 'function' ? initial() : initial
    return [hooks.values[i], (next: unknown) => { hooks.values[i] = typeof next === 'function' ? next(hooks.values[i]) : next }]
  },
  useRef: (initial: unknown) => hooks.refs[hooks.ref++] ?? (hooks.refs[hooks.ref - 1] = { current: initial }),
  useMemo: (make: () => unknown) => { const i = hooks.memo++; return hooks.memos[i] ?? (hooks.memos[i] = make()) },
  useLayoutEffect: () => {},
  useEffect: (run: () => void | (() => void), deps?: unknown[]) => {
    const i = hooks.effect++, prev = hooks.effects[i]
    hooks.effects[i] = { run, deps, cleanup: prev?.cleanup, pending: !prev || !deps || deps.some((dep, index) => dep !== prev.deps?.[index]) }
  },
}))
// the note view's width, as the Ask column's ResizeObserver would report it (#148)
const view = vi.hoisted(() => ({ wide: false }))
vi.mock('../../src/renderer/src/ole/oleAskColumn', async original => ({
  ...await original<typeof import('../../src/renderer/src/ole/oleAskColumn')>(), useAskColumnWide: () => ({ ref: () => {}, wide: view.wide }),
}))
vi.mock('react-dom', async original => ({ ...await original<typeof import('react-dom')>(), createPortal: (node: unknown) => node }))
vi.mock('../../src/renderer/src/motion', async original => ({ ...await original<typeof import('../../src/renderer/src/motion')>(), useReducedMotion: () => true }))

type El = ReactElement<Record<string, unknown>>
// each test gets its own meeting: the page remembers tabs per meeting for the session
let mid = 'm0', run = 0
let meeting: MeetingView, notes: NoteView, tree: ReactNode
let oleState: OleLiveState, oleChanged: (s: OleLiveState) => void
let saved: { bullets: unknown[]; answers: unknown[]; call: unknown; briefing: string }
const setMine = vi.fn()
const unmount = () => { hooks.effects.forEach(effect => effect.cleanup?.()); hooks.values = []; hooks.refs = []; hooks.memos = []; hooks.effects = [] }
async function render() {
  hooks.state = 0; hooks.ref = 0; hooks.memo = 0; hooks.effect = 0
  tree = Note({ id: mid, onTitleChange: vi.fn(), onSource: vi.fn() })
  for (const effect of hooks.effects) if (effect.pending) {
    effect.cleanup?.()
    effect.cleanup = effect.run() || undefined
    effect.pending = false
  }
  for (let i = 0; i < 6; i++) await Promise.resolve()
}
const settle = async () => { await render(); await render(); await render() }
function find(node: ReactNode, match: (el: El) => boolean): El | undefined {
  if (Array.isArray(node)) return node.map(child => find(child, match)).find(Boolean)
  if (!isValidElement<Record<string, unknown>>(node)) return
  return match(node) ? node : find(node.props.children as ReactNode, match)
}
const byId = (id: string) => find(tree, el => el.props['data-testid'] === id || el.props.testId === id)
const byType = (type: unknown) => find(tree, el => el.type === type)
const click = async (id: string) => { (byId(id)!.props.onClick as (e: { detail: number }) => void)({ detail: 0 }); await render(); await render() }
const selected = (id: string) => byId(id)?.props['aria-selected']
const badge = () => (find(tree, el => el.type === OleTabLabel && el.props.tab === 'live')?.props.unseen as number | undefined) ?? 0
const bullet = (id: string, at: number, act = true) => ({ id, text: `Bullet ${id}`, source: 'call', at, ...(act ? { act: true as const } : {}) })

beforeEach(() => {
  vi.clearAllMocks()
  view.wide = false
  mid = `m${++run}`
  meeting = { id: mid, title: 'Kickoff', startedAt: 1, endedAt: null, eventId: 'event', app: null, attendees: [], state: 'recording', language: null, titleSource: 'calendar' } as MeetingView
  notes = { meetingId: mid, mine: '', enhanced: null, edited: false, status: 'idle', draft: '', peopleChanged: false }
  oleState = { meetingId: mid, preparing: false, error: null, blocked: null, unavailable: [], answers: [], bullets: [], openQuestions: [], commitments: [],
    prepared: { meetingTitle: 'Kickoff', focus: null, preparedAt: 1, text: '## Who\n- Someone' } } as unknown as OleLiveState
  saved = { bullets: [], answers: [], call: null, briefing: '' }
  // the recorder's clock for the call time of a chat note, as the top bar's session gives it
  recorder.session.view = { kind: 'recording', paused: true, meetingId: mid, title: 'Kickoff', elapsedMs: 65_000, at: 0, note: null, crashed: false }
  setMine.mockImplementation(async (_id: string, _text: string, revision: number) => ({ revision, status: 'saved' }))
  // Yogurt's floating Ask is portalled into the page body
  vi.stubGlobal('document', { body: {}, getElementById: () => null, querySelector: () => null, dispatchEvent: vi.fn() })
  vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn(), matchMedia: () => ({ matches: true }), yogurt: {
    preCall: { state: async () => null, onChange: () => vi.fn(), cancel: vi.fn() },
    meetings: { get: async () => meeting, onChange: () => vi.fn(), resume: vi.fn(), stop: vi.fn() },
    notes: { stop: vi.fn(), setMine, get: async () => notes, onChange: () => vi.fn() },
    transcript: { get: async () => [], onSegment: () => vi.fn(), onSpeakers: () => vi.fn() },
    setup: { state: async () => ({ phase: 'ready', fraction: 1 }), onState: () => vi.fn() },
    audio: { tracks: async () => [], onDeleted: () => vi.fn() },
    widget: { state: async () => ({ kind: 'recording', paused: true, meetingId: mid, title: 'Kickoff', elapsedMs: 65_000, at: 0, note: null, crashed: false }), onState: () => vi.fn() },
    ole: {
      state: async () => oleState, onState: (cb: typeof oleChanged) => { oleChanged = cb; return vi.fn() },
      bullets: async () => saved.bullets, answers: async () => saved.answers, call: async () => saved.call, briefing: async () => saved.briefing,
    },
  } })
})
afterEach(() => { unmount(); vi.unstubAllGlobals() })

describe("Ole's tabs on the note page (#108)", () => {
  it('a call opens on Live, with Briefing beside Transcript and My notes', async () => {
    await settle()
    expect(byId('note-ole-live-tab')).toBeDefined()
    expect(byId('note-ole-briefing-tab')).toBeDefined()
    expect(byId('note-ole-context-tab')).toBeUndefined()
    expect(selected('note-ole-live-tab')).toBe(true)
    expect(selected('note-transcript-toggle')).toBe(false)
    expect(selected('note-notes-tab')).toBe(false)
    expect(byType(OleTabPanels)?.props.tab).toBe('live')
  })
  it('the tabs take part in the tab bar: click moves, keyboard order starts with Ole', async () => {
    await settle()
    await click('note-ole-briefing-tab')
    expect(selected('note-ole-briefing-tab')).toBe(true)
    expect(byType(OleTabPanels)?.props.tab).toBe('briefing')
    await click('note-notes-tab')
    expect(selected('note-notes-tab')).toBe(true)
    expect(byType(OleTabPanels)?.props.tab).toBeNull()
    expect(byId('note-ole-live-tab')?.props.tabIndex).toBe(-1)
    expect(byId('note-notes-tab')?.props.tabIndex).toBe(0)
  })
  it('a saved meeting has no Ole tabs when Ole kept nothing', async () => {
    meeting = { ...meeting, state: 'done', endedAt: 2 }
    await settle()
    expect(byId('note-ole-live-tab')).toBeUndefined()
    expect(byId('note-ole-context-tab')).toBeUndefined()
    expect(byId('note-ole-briefing-tab')).toBeUndefined()
    expect(byType(OleTabPanels)).toBeUndefined()
    expect(selected('note-notes-tab')).toBe(true)
  })
  it('after the call the sources sit under the Summary, not under My notes (#170)', async () => {
    meeting = { ...meeting, state: 'done', endedAt: 2 }
    notes = { ...notes, enhanced: '## Summary\n- Ship Tuesday', status: 'done' }
    saved = { ...saved, bullets: [bullet('a', 1)] }
    await settle()
    await click('note-summary-tab')
    expect(byType(OleCallSources)).toBeDefined()
    await click('note-notes-tab')
    expect(byType(OleCallSources)).toBeUndefined()
  })
  it('a saved meeting has no Ole tabs, even with bullets and a briefing (#170)', async () => {
    meeting = { ...meeting, state: 'done', endedAt: 2 }
    saved = { ...saved, bullets: [bullet('a', 1)], briefing: '## Who\n- Someone' }
    await settle()
    expect(byId('note-ole-context-tab')).toBeUndefined()
    expect(byId('note-ole-briefing-tab')).toBeUndefined()
    expect(byId('note-ole-live-tab')).toBeUndefined()
  })
  it('background bullets never raise the Live badge; only act ones do (#172)', async () => {
    oleState = { ...oleState, bullets: [] }
    await settle()
    await click('note-transcript-toggle')
    oleChanged({ ...oleState, bullets: [bullet('bg', 1, false), bullet('bg2', 2, false)] }); await render()
    expect(badge()).toBe(0)
    oleChanged({ ...oleState, bullets: [bullet('bg', 1, false), bullet('bg2', 2, false), bullet('a', 3)] }); await render()
    expect(badge()).toBe(1)
  })
  it('Live counts bullets that came while another tab was shown, and clears when shown', async () => {
    oleState = { ...oleState, bullets: [bullet('a', 1)] }
    await settle()
    expect(badge()).toBe(0)
    await click('note-transcript-toggle')
    oleChanged({ ...oleState, bullets: [bullet('a', 1), bullet('b', 2), bullet('c', 3)] }); await render()
    expect(badge()).toBe(2)
    await click('note-ole-live-tab')
    expect(badge()).toBe(0)
    await click('note-notes-tab')
    expect(badge()).toBe(0)
    oleChanged({ ...oleState, bullets: [bullet('a', 1), bullet('b', 2), bullet('c', 3), bullet('d', 4)] }); await render()
    expect(badge()).toBe(1)
  })
})

describe('notes from the chat; no quick-note bar (#108, #185)', () => {
  const notesOf = (el: El | undefined) => el?.props.notes as { add: (t: string) => boolean; remove: (t: string) => boolean } | undefined
  const quickBar = () => find(tree, el => typeof el.props['data-testid'] === 'string' && (el.props['data-testid'] as string).startsWith('ole-quick-note'))
  it('the quick-note bar is gone from the Live view and every other tab during a call', async () => {
    await settle()
    expect(selected('note-ole-live-tab')).toBe(true)
    expect(quickBar()).toBeUndefined()
    for (const tab of ['note-ole-briefing-tab', 'note-transcript-toggle', 'note-notes-tab']) {
      await click(tab)
      expect(quickBar()).toBeUndefined()
    }
    // the chat is the one place to type, and it writes My notes through the page's own notes
    expect(notesOf(byType(OleAskPanel))).toBeDefined()
  })
  it('a note from the chat appends `- [mm:ss] text` to My notes through the notes save path, after what was typed, without leaving the tab', async () => {
    await settle()
    await click('note-notes-tab')
    ;(byId('note-mine')!.props.onChange as (md: string) => void)('Typed so far')
    await render()
    await click('note-transcript-toggle')
    expect(notesOf(byType(OleAskPanel))!.add('Send the deck')).toBe(true)
    await render(); await render()
    expect(byId('note-mine')?.props.markdown).toBe('Typed so far\n- [01:05] Send the deck')
    expect(setMine).toHaveBeenLastCalledWith(mid, 'Typed so far\n- [01:05] Send the deck', expect.any(Number))
    expect(selected('note-transcript-toggle')).toBe(true)
    // Undo takes it out the same way
    expect(notesOf(byType(OleAskPanel))!.remove('Send the deck')).toBe(true)
    await render(); await render()
    expect(byId('note-mine')?.props.markdown).toBe('Typed so far')
    expect(setMine).toHaveBeenLastCalledWith(mid, 'Typed so far', expect.any(Number))
  })
  it('the wide column writes notes the same way', async () => {
    view.wide = true
    await settle()
    expect(notesOf(byType(OleAskColumn))!.add('Ship Tuesday')).toBe(true)
    await render(); await render()
    expect(byId('note-mine')?.props.markdown).toBe('- [01:05] Ship Tuesday')
  })
  it('does nothing with empty text', async () => {
    notes = { ...notes, mine: 'Kept' }
    await settle()
    expect(notesOf(byType(OleAskPanel))!.add('   ')).toBe(false)
    await render()
    expect(setMine).not.toHaveBeenCalled()
    expect(byId('note-mine')?.props.markdown).toBe('Kept')
  })
})

describe('Ask as a column on a wide note (#148)', () => {
  it('narrow: the bottom dock, and the Live tab keeps its answers', async () => {
    await settle()
    expect(byType(OleAskPanel)?.props.docked).toBe(true)
    expect(byType(OleAskColumn)).toBeUndefined()
    expect(byType(OleTabPanels)?.props.askColumn).toBe(false)
  })
  it('wide: the column on every tab instead of the dock, and the Live tab leaves its answers to it', async () => {
    view.wide = true
    await settle()
    expect(byType(OleAskColumn)?.props.meetingId).toBe(mid)
    expect(byType(OleAskPanel)).toBeUndefined()
    expect(byType(OleTabPanels)?.props.askColumn).toBe(true)
    for (const tab of ['note-ole-briefing-tab', 'note-transcript-toggle', 'note-notes-tab']) {
      await click(tab)
      expect(byType(OleAskColumn)).toBeDefined()
      expect(byType(OleAskPanel)).toBeUndefined()
    }
  })
  it('wide but blocked, or after the call: no column, and the Live tab keeps its answers', async () => {
    view.wide = true
    oleState = { ...oleState, blocked: 'Add an OpenAI key' }
    await settle()
    expect(byType(OleAskColumn)).toBeUndefined()
    expect(byType(OleTabPanels)?.props.askColumn).toBe(false)
    unmount(); meeting = { ...meeting, state: 'done', endedAt: 2 }; saved = { ...saved, answers: [{ id: 'a', question: 'Q?', text: 'A.', at: 1 }] }
    await settle()
    expect(byType(OleAskColumn)).toBeUndefined()
    expect(byType(OleAskPanel)).toBeUndefined()
  })
})

describe('the call side panel and the Commitments tab on the note page (#184)', () => {
  const commitments = Array.from({ length: 6 }, (_, i) => ({ who: 'Dana', what: `Commitment ${i}` }))
  const label = () => find(tree, el => el.type === OleTabLabel && el.props.tab === 'commitments')?.props.count as number | undefined
  it('wide: the Ask column shows the side panel for this call above Ask', async () => {
    view.wide = true
    await settle()
    const above = byType(OleAskColumn)?.props.above as El
    expect(above.type).toBe(OleCallInsights)
    expect(above.props.meetingId).toBe(mid)
    expect(above.props.state).toBe(oleState)
    expect(above.props.compact).toBeFalsy()
  })
  it('narrow: the bottom dock puts Right now and Main topics first, from the same live state', async () => {
    await settle()
    const above = byType(OleAskPanel)?.props.above as El
    expect(above.type).toBe(OleCallInsights)
    expect(above.props.compact).toBe(true)
    expect(above.props.state).toBe(oleState)
  })
  it('a live call has a Commitments tab with the count of open ones, which follows the live state', async () => {
    oleState = { ...oleState, commitments }
    await settle()
    expect(byId('note-ole-commitments-tab')).toBeDefined()
    expect(label()).toBe(6)
    oleChanged({ ...oleState, commitments: commitments.map((c, i) => i === 0 ? { ...c, done: true } : c) }); await render()
    expect(label()).toBe(5)
    await click('note-ole-commitments-tab')
    expect(byType(OleTabPanels)?.props.tab).toBe('commitments')
  })
  it('a finished note shows the Commitments tab too, from what Ole kept', async () => {
    meeting = { ...meeting, state: 'done', endedAt: 2 }
    saved = { ...saved, call: { summary: 'x', openQuestions: [], commitments } }
    await settle()
    expect(byId('note-ole-commitments-tab')).toBeDefined()
    expect(label()).toBe(6)
    expect(byId('note-ole-live-tab')).toBeUndefined()
  })
  // the column and dock rules are #148's and already held before #184; this pins that the new panel adds nothing then
  it('with no live call, nothing changes: no side panel, no dock, no column', async () => {
    view.wide = true
    meeting = { ...meeting, state: 'done', endedAt: 2 }
    await settle()
    expect(byType(OleAskColumn)).toBeUndefined()
    expect(byType(OleAskPanel)).toBeUndefined()
    expect(find(tree, el => el.type === OleCallInsights)).toBeUndefined()
    unmount(); meeting = { ...meeting, state: 'recording', endedAt: null }; oleState = { ...oleState, meetingId: 'another-call' } as OleLiveState
    await settle()
    expect(byType(OleAskColumn)).toBeUndefined()
    expect(byType(OleAskPanel)).toBeUndefined()
  })
})
