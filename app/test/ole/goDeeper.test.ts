import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { DEEPER_QUESTION_MAX, deeperQuestion } from '../../src/renderer/src/ole/oleTabs'
import { OleActionsOpen, OleBullets } from '../../src/renderer/src/ole/OleBullets'
import { goDeeper } from '../../src/renderer/src/ole/OleNoteTabs'
import { registerOleAskDock } from '../../src/renderer/src/ole/oleAskDock'

const bullet = { id: 'b1', text: 'SSO is enterprise only', at: 0, source: 'ticket: SUP-1234' }
const ID = '00000000-0000-4000-8000-000000000001'

describe('Go deeper on a bullet (#177)', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('asks for the detail behind the bullet, naming its source when it has one', () => {
    const q = deeperQuestion(bullet)
    expect(q).toContain('Go deeper on: SSO is enterprise only.')
    expect(q).toContain('It came from ticket: SUP-1234.')
    expect(q).toMatch(/the ticket, the docs, and how it was resolved\?$/)
    expect(deeperQuestion({ text: 'x', source: null })).not.toContain('It came from')
  })

  it('stays under the length Ask keeps, however long the bullet', () => {
    const q = deeperQuestion({ text: 'word '.repeat(400), source: 's'.repeat(400) })
    expect(q.length).toBeLessThanOrEqual(DEEPER_QUESTION_MAX)
  })

  it('a live bullet shows Go deeper; a saved one (no handler) does not', () => {
    const props = { bullets: [bullet], prepared: null, onPin: () => {}, onRate: () => {} }
    // the actions held open: at rest they are hidden (#198)
    const open = (p: Parameters<typeof OleBullets>[0]) => renderToStaticMarkup(createElement(OleActionsOpen.Provider, { value: true }, createElement(OleBullets, p)))
    expect(open({ ...props, onDeeper: () => {} })).toContain('data-testid="ole-bullet-deeper"')
    expect(open(props)).not.toContain('ole-bullet-deeper')
  })

  it('sends the question for this call and opens the call\'s Ask', async () => {
    const ask = vi.fn(async () => ({}))
    vi.stubGlobal('window', { yogurt: { ole: { ask } } })
    const focus = vi.fn()
    const off = registerOleAskDock(ID, focus)
    goDeeper(bullet, ID)
    expect(ask).toHaveBeenCalledWith(deeperQuestion(bullet), expect.any(String), ID)
    expect(focus).toHaveBeenCalledTimes(1)
    off()
  })

  it('without a live call id it still asks, and opens nothing', () => {
    const ask = vi.fn(async () => ({}))
    vi.stubGlobal('window', { yogurt: { ole: { ask } } })
    goDeeper(bullet, null)
    expect(ask).toHaveBeenCalledWith(deeperQuestion(bullet), expect.any(String), undefined)
  })
})
