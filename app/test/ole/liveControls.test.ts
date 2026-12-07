import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { OleActionsOpen, OleBullets } from '../../src/renderer/src/ole/OleBullets'
import { OleAnswers } from '../../src/renderer/src/ole/OleAsk'
import { CallRows } from '../../src/renderer/src/ole/OleSettings'

const b = { id: 'b1', text: 'Renewal is in March', source: 'opportunity: Renewal', at: 1 }

describe('bullet controls (#54, #55)', () => {
  it('a live bullet offers pin and thumbs; pressed state shows', () => {
    // held open (#198: at rest a live bullet shows only its pin mark); the thumbs are More's Helpful and Not helpful
    const html = renderToStaticMarkup(createElement(OleActionsOpen.Provider, { value: true }, createElement(OleBullets, { bullets: [{ ...b, pinned: true, rating: 'down' as const }], prepared: null, onPin: vi.fn(), onRate: vi.fn() })))
    expect(html).toContain('data-testid="ole-bullet-pin"')
    expect(html).toMatch(/data-testid="ole-bullet-pin"[^>]*aria-pressed="true"/)
    expect(html).toMatch(/data-testid="ole-bullet-down"[^>]*aria-checked="true"/)
    expect(html).toMatch(/data-testid="ole-bullet-up"[^>]*aria-checked="false"/)
    const rest = renderToStaticMarkup(createElement(OleBullets, { bullets: [{ ...b, pinned: true, rating: 'down' as const }], prepared: null, onPin: vi.fn(), onRate: vi.fn() }))
    expect(rest).not.toContain('ole-bullet-pin"')
    expect(rest).not.toContain('ole-bullet-down"')
    expect(rest).toContain('data-testid="ole-bullet-pinned"')
  })
  it('a saved meeting shows the pin mark but no buttons', () => {
    const html = renderToStaticMarkup(createElement(OleBullets, { bullets: [{ ...b, pinned: true }], prepared: null }))
    expect(html).not.toContain('ole-bullet-pin"')
    expect(html).toContain('data-testid="ole-bullet-pinned"')
  })
})

describe('Ask answers (#53)', () => {
  it('shows each question with its answer and a linked source; a pending one says so', () => {
    const html = renderToStaticMarkup(createElement(OleAnswers, { answers: [
      { id: 'a2', question: 'who signs?', text: '', at: 2, pending: true },
      { id: 'a1', question: 'when is the renewal?', text: 'March.', source: 'opportunity: Renewal', url: 'https://crm.example/o/9', at: 1 },
    ] }))
    expect(html).toContain('who signs?')
    expect(html).toContain('Looking…')
    expect(html).toContain('March.')
    expect(html).toContain('href="https://crm.example/o/9"')
  })
})

describe('call settings (#51, #52)', () => {
  it('shows the sharing and auto-prepare controls with their values', () => {
    const html = renderToStaticMarkup(createElement(CallRows, { hideWhileSharing: true, autoPrepare: true, trayMeetingName: true, autoPrepareLead: 10, disabled: false, patch: vi.fn() }))
    expect(html).toContain('Hide Ole while sharing your screen')
    expect(html).toContain('Prepare before calendar meetings')
    expect(html).toMatch(/<option value="10" selected="">10 minutes before<\/option>/)
  })

  it("says each computer's own words (#183): the menu bar and macOS only on a Mac", () => {
    const rows = (platform: string) => renderToStaticMarkup(createElement(CallRows, { hideWhileSharing: true, autoPrepare: true, trayMeetingName: true, autoPrepareLead: 10, disabled: false, patch: vi.fn(), platform }))
    expect(rows('darwin')).toContain('Show the meeting name in the menu bar')
    expect(rows('darwin')).toContain('macOS')
    for (const platform of ['win32', 'linux']) {
      expect(rows(platform)).not.toMatch(/\bMac\b|macOS|menu bar|Finder|System Settings/)
      expect(rows(platform)).toContain('tooltip')
    }
  })
})
