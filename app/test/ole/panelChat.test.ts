// #184 + #185 + #198 together: the call's side panel (the Right now cards) sits above the one chat box, and 📝 on a
// Right now card focuses that chat about the bullet; it never writes a note through noteBullet itself. Main topics
// are on the Live tab, not here.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OleBullet } from '../../src/main/ole/core/types'
import type { OleLiveState } from '../../src/shared/types'
import { OleCallInsights } from '../../src/renderer/src/ole/OleCallPanel'
import { OleAskColumn, OleAskPanel } from '../../src/renderer/src/ole/OleAsk'
import { BulletControls, OleActionsOpen } from '../../src/renderer/src/ole/OleBullets'
import { OleRightNow } from '../../src/renderer/src/ole/OleRightNow'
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

function findCard(node: ReactNode): ReactElement<any> | undefined {
  if (Array.isArray(node)) return node.map(findCard).find(Boolean)
  if (!isValidElement(node)) return
  const el = node as ReactElement<any>
  return el.props?.b && typeof el.type === 'function' ? el : findCard(el.props.children)
}

afterEach(() => { vi.unstubAllGlobals() })

describe('the side panel and the one chat box (#184, #185)', () => {
  it("📝 on the panel's Right now card focuses the chat about the bullet, not noteBullet", () => {
    const noteBullet = vi.fn(), pinBullet = vi.fn(), rateBullet = vi.fn()
    vi.stubGlobal('window', { yogurt: { ole: { noteBullet, pinBullet, rateBullet } } })
    const focus = vi.fn()
    const off = registerOleAskDock(MID, focus)
    try {
      const panel = findType(OleCallInsights({ state: live(), meetingId: MID }), OleRightNow)!
      // the card component inside the cards list, rendered once by hand to reach its controls
      const cardEl = findCard(OleRightNow(panel.props))!
      const controls = findType((cardEl.type as (p: unknown) => ReactNode)(cardEl.props), BulletControls)!
      controls.props.onNote()
      expect(focus).toHaveBeenCalledTimes(1)
      expect(focus).toHaveBeenCalledWith({ id: 'n1', text: 'Renewal is in March' })
      expect(noteBullet).not.toHaveBeenCalled()
    } finally { off() }
    // the panel's card offers Add note (in More, held open here; #198) but no note field of its own
    const html = renderToStaticMarkup(createElement(OleActionsOpen.Provider, { value: true }, createElement(OleCallInsights, { state: live(), meetingId: MID })))
    expect(html).toContain('data-testid="ole-bullet-note"')
    expect(html).not.toContain('ole-bullet-note-input')
  })

  it('the panel renders above the chat box, in the narrow dock and in the wide column', () => {
    const state = live()
    const dock = renderToStaticMarkup(createElement(OleAskPanel, { state, meetingId: MID, above: createElement(OleCallInsights, { compact: true, state, meetingId: MID }) }))
    const col = renderToStaticMarkup(createElement(OleAskColumn, { state, meetingId: MID, above: createElement(OleCallInsights, { state, meetingId: MID }) }))
    for (const html of [dock, col]) {
      const above = html.indexOf('data-testid="ole-ask-above"')
      const box = html.indexOf('placeholder="Chat with Ole about this call…"')
      expect(above).toBeGreaterThanOrEqual(0)
      expect(box).toBeGreaterThan(above)
      expect(html.indexOf('Renewal is in March')).toBeGreaterThan(above)
      expect(html.indexOf('Renewal is in March')).toBeLessThan(box)
      expect(html).not.toContain('data-testid="ole-main-topics"')
      // no quick-note bar anywhere: the chat is the one place to type
      expect(html).not.toContain('Add a note…')
    }
  })
})
