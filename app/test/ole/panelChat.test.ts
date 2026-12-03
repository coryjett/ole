// #184 + #185 together: the call's side panel (Right now, Main topics, ...) sits above the one chat box, and 📝 on a
// Right now card in the panel focuses that chat about the bullet, exactly as on the Live tab; it never writes a note
// through noteBullet itself.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OleBullet } from '../../src/main/ole/core/types'
import type { OleLiveState } from '../../src/shared/types'
import { OleCallInsights } from '../../src/renderer/src/ole/OleCallPanel'
import { OleLiveTab } from '../../src/renderer/src/ole/OleNoteTabs'
import { OleAskColumn, OleAskPanel } from '../../src/renderer/src/ole/OleAsk'
import { OleBullets } from '../../src/renderer/src/ole/OleBullets'
import { registerOleAskDock } from '../../src/renderer/src/ole/oleAskDock'

const MID = 'm-panel-chat'
const card: OleBullet = { id: 'n1', text: 'Renewal is in March', source: 'call', at: 10_000, act: true }
const live = (o: Partial<OleLiveState> = {}): OleLiveState => ({
  meetingId: MID, preparing: false, error: null, blocked: null, unavailable: [], answers: [], bullets: [card], openQuestions: [], commitments: [], prepared: null,
  topics: [{ id: 't-1', title: 'Renewal timing', at: 60_000, bulletIds: [] }], ...o,
})

function findType(node: ReactNode, type: unknown): ReactElement<any> | undefined {
  if (Array.isArray(node)) return node.map(n => findType(n, type)).find(Boolean)
  if (!isValidElement(node)) return
  const el = node as ReactElement<any>
  return el.type === type ? el : findType(el.props.children, type)
}

afterEach(() => { vi.unstubAllGlobals() })

describe('the side panel and the one chat box (#184, #185)', () => {
  it("📝 on the panel's Right now card focuses the chat about the bullet, not noteBullet, the same as the Live tab", () => {
    const noteBullet = vi.fn(), pinBullet = vi.fn(), rateBullet = vi.fn()
    vi.stubGlobal('window', { yogurt: { ole: { noteBullet, pinBullet, rateBullet } } })
    const focus = vi.fn()
    const off = registerOleAskDock(MID, focus)
    try {
      const panel = findType(OleCallInsights({ state: live(), meetingId: MID }), OleBullets)!
      expect(panel.props.spotlight).toBe(true)
      expect(panel.props.earlier).toBe(false)
      panel.props.onNote(card)
      expect(focus).toHaveBeenCalledTimes(1)
      expect(focus).toHaveBeenCalledWith({ id: 'n1', text: 'Renewal is in March' })
      expect(noteBullet).not.toHaveBeenCalled()
      // the Live tab's 📝 does exactly the same
      const tab = findType(OleLiveTab({ state: live() }), OleBullets)!
      tab.props.onNote(card)
      expect(focus).toHaveBeenCalledTimes(2)
      expect(focus).toHaveBeenLastCalledWith({ id: 'n1', text: 'Renewal is in March' })
      expect(noteBullet).not.toHaveBeenCalled()
    } finally { off() }
    // the panel's card shows the 📝 button but no note field of its own
    const html = renderToStaticMarkup(createElement(OleCallInsights, { state: live(), meetingId: MID, transcript: [] }))
    expect(html).toContain('data-testid="ole-bullet-note"')
    expect(html).not.toContain('ole-bullet-note-input')
  })

  it('the panel renders above the chat box, in the narrow dock and in the wide column', () => {
    const state = live()
    const dock = renderToStaticMarkup(createElement(OleAskPanel, { state, meetingId: MID, above: createElement(OleCallInsights, { compact: true, state, meetingId: MID }) }))
    const col = renderToStaticMarkup(createElement(OleAskColumn, { state, meetingId: MID, above: createElement(OleCallInsights, { state, meetingId: MID, transcript: [] }) }))
    for (const html of [dock, col]) {
      const above = html.indexOf('data-testid="ole-ask-above"')
      const box = html.indexOf('placeholder="Chat with Ole about this call…"')
      expect(above).toBeGreaterThanOrEqual(0)
      expect(box).toBeGreaterThan(above)
      expect(html.indexOf('Renewal is in March')).toBeGreaterThan(above)
      expect(html.indexOf('Renewal is in March')).toBeLessThan(box)
      expect(html.indexOf('data-testid="ole-main-topics"')).toBeLessThan(box)
      // no quick-note bar anywhere: the chat is the one place to type
      expect(html).not.toContain('Add a note…')
    }
  })
})
