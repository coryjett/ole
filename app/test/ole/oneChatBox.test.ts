// The chat box (#185): sending goes through ole:chat; a note the message took lands in My notes as `- [mm:ss] text`;
// Undo takes it back out and asks the session to undo the rest; 📝 on a bullet focuses the chat with it prefilled.
// Hooks are stubbed, as in askDockRouting.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement, useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { OleAskPanel, storeNotes, useAskBox, type ChatNotes } from '../../src/renderer/src/ole/OleAsk'
import { OleActionsOpen, OleBullets } from '../../src/renderer/src/ole/OleBullets'
import { oleChatAbout, registerOleAskDock } from '../../src/renderer/src/ole/oleAskDock'
import type { OleAnswer, OleChatResult } from '../../src/main/ole/core/types'
import type { OleLiveState } from '../../src/shared/types'

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(), useState: vi.fn(), useRef: vi.fn(), useEffect: vi.fn(), useLayoutEffect: vi.fn(),
}))
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

function renderer<T>(component: () => T) {
  const states: unknown[] = [], refs: { current: unknown }[] = []
  return () => {
    let state = 0, ref = 0
    vi.mocked(useState).mockImplementation((initial?: unknown): [unknown, (next: unknown) => void] => {
      const i = state++
      if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    })
    vi.mocked(useRef).mockImplementation(initial => refs[ref++] ??= { current: initial })
    vi.mocked(useEffect).mockClear()
    vi.mocked(useLayoutEffect).mockClear()
    return component()
  }
}
function find(node: ReactNode, testId: string): ReactElement<any> | undefined {
  if (Array.isArray(node)) return node.map(n => find(n, testId)).find(Boolean)
  if (!node || typeof node !== 'object' || !('props' in node)) return
  const el = node as ReactElement<any>
  return el.props['data-testid'] === testId ? el : find(el.props.children, testId)
}
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }

const live = (o: Partial<OleLiveState> = {}): OleLiveState => ({
  meetingId: 'm1', preparing: false, error: null, blocked: null, unavailable: [], bullets: [], openQuestions: [], commitments: [], prepared: null, answers: [], ...o,
})
const noted: OleAnswer = { id: 'a1', question: 'note: send the deck', text: '', at: 1, ok: true,
  actions: [{ id: 'x1', kind: 'note', text: 'Added to your notes', note: 'Send the deck', callMs: 65_000 }] }

describe('the chat box (#185)', () => {
  it('a note the message took goes to My notes once; Undo takes it out and undoes in the session', async () => {
    const chat = vi.fn(async (): Promise<OleChatResult> => ({ state: live({ answers: [noted] }), entry: noted }))
    const undoChat = vi.fn(async () => live())
    vi.stubGlobal('window', { yogurt: { ole: { chat, undoChat, cancelAsk: vi.fn() } } })
    const notes: ChatNotes = { add: vi.fn(() => true), remove: vi.fn(() => true) }
    const box = renderer(() => useAskBox(live(), 'm1', notes))
    box().setQ('note: send the deck')
    box().ask()
    await flush()
    expect(chat).toHaveBeenCalledWith('note: send the deck', expect.any(String), 'm1', undefined)
    expect(notes.add).toHaveBeenCalledTimes(1)
    expect(notes.add).toHaveBeenCalledWith('Send the deck', 65_000)
    box().undo(noted, noted.actions![0])
    expect(notes.remove).toHaveBeenCalledWith('Send the deck')
    expect(undoChat).toHaveBeenCalledWith('a1', 'x1', 'm1')
    // a second Undo never removes another line
    box().undo(noted, noted.actions![0])
    expect(notes.remove).toHaveBeenCalledTimes(1)
  })

  it('away from the note page, the note reaches My notes through the notes store with the call time', async () => {
    const get = vi.fn(async () => ({ mine: 'Typed so far', saves: { mine: { revision: 4, status: 'saved' } } }))
    const setMine = vi.fn(async (_id: string, _md: string, revision: number) => ({ revision, status: 'saved' }))
    vi.stubGlobal('window', { yogurt: { notes: { get, setMine } } })
    expect(await storeNotes('m1').add('Send the deck', 65_000)).toBe(true)
    expect(setMine).toHaveBeenCalledWith('m1', 'Typed so far\n- [01:05] Send the deck', 5)
    get.mockResolvedValueOnce({ mine: 'Typed so far\n- [01:05] Send the deck', saves: { mine: { revision: 5, status: 'saved' } } })
    expect(await storeNotes('m1').remove('Send the deck')).toBe(true)
    expect(setMine).toHaveBeenLastCalledWith('m1', 'Typed so far', 6)
  })

  it('the reply shows one line per action with Undo, then the answer', () => {
    const entry: OleAnswer = { id: 'a2', question: 'note it; Dana not Donna; when?', text: 'March.', at: 1, ok: true, actions: [
      { id: 'x1', kind: 'note', text: 'Added to your notes', note: 'n' },
      { id: 'x2', kind: 'correct', text: "Fixed: 'Donna' → 'Dana' in 1 commitment and 2 bullets", undone: true },
    ] }
    const html = renderToStaticMarkup(createElement(OleAskPanel, { state: live({ answers: [entry] }), docked: true, meetingId: 'm1' }))
    expect(html.indexOf('Added to your notes')).toBeLessThan(html.indexOf('Fixed:'))
    expect(html.indexOf('Fixed:')).toBeLessThan(html.indexOf('March.'))
    expect(html.match(/data-testid="ole-chat-undo"/g)).toHaveLength(1)
    expect(html).toContain('Undone')
    expect(html).toContain('placeholder="Chat with Ole about this call…"')
  })
})

describe('📝 on a bullet focuses the chat with it prefilled (#185)', () => {
  it('no field of its own: the button hands the bullet over', () => {
    const onNote = vi.fn()
    const b = { id: 'b1', text: 'Renewal is in March', source: 's', at: 1 }
    const tree = renderer(() => OleBullets({ bullets: [b], prepared: null, onPin: () => {}, onRate: () => {}, onNote }))() as ReactNode
    // the controls get a plain callback for this bullet: no field opens
    const controls = (function visit(n: ReactNode): ReactElement<any> | undefined {
      if (Array.isArray(n)) return n.map(visit).find(Boolean)
      if (!n || typeof n !== 'object' || !('props' in n)) return
      const el = n as ReactElement<any>
      return typeof el.props.onNote === 'function' && el.props.b ? el : visit(el.props.children)
    })(tree)!
    controls.props.onNote()
    expect(onNote).toHaveBeenCalledWith(b)
    // the actions held open: at rest they are hidden (#198)
    const html = renderToStaticMarkup(createElement(OleActionsOpen.Provider, { value: true }, createElement(OleBullets, { bullets: [b], prepared: null, onPin: () => {}, onRate: () => {}, onNote })))
    expect(html).toContain('data-testid="ole-bullet-note"')
    expect(html).not.toContain('ole-bullet-note-input')
  })

  it("the chat gets \"About '<bullet>': \", and the message takes the bullet while the prefill is kept", async () => {
    const chat = vi.fn(async (): Promise<OleChatResult> => ({ state: live(), entry: null }))
    vi.stubGlobal('window', { yogurt: { ole: { chat, cancelAsk: vi.fn() } } })
    const box = renderer(() => useAskBox(live(), 'm1'))
    const off = registerOleAskDock('m1', about => { if (about) box().aboutBullet(about) })
    expect(oleChatAbout('m1', { id: 'b1', text: 'Renewal is in March' })).toBe(true)
    expect(oleChatAbout('m2', { id: 'b1', text: 'x' })).toBe(false)
    expect(box().q).toBe("About 'Renewal is in March': ")
    box().setQ("About 'Renewal is in March': they moved it to April")
    box().ask()
    await flush()
    expect(chat).toHaveBeenLastCalledWith("About 'Renewal is in March': they moved it to April", expect.any(String), 'm1', 'b1')
    // a message with the prefill edited away is not about the bullet
    box().aboutBullet({ id: 'b2', text: 'Other' })
    box().setQ('just a question')
    box().ask()
    await flush()
    expect(chat).toHaveBeenLastCalledWith('just a question', expect.any(String), 'm1', undefined)
    off()
  })
})
