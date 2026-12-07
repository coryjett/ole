// A Right now card's actions on hover and keyboard focus (#198): Pin, Go deeper and More inline, and More's menu with
// Helpful, Not helpful and Add note, each calling the same handler the old icons did. Hooks are stubbed, as in
// askColumnInteractions.test.ts, so the host and the menu run without a DOM.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useContext, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import type { OleBullet } from '../../src/main/ole/core/types'
import { ActionHost, BulletControls } from '../../src/renderer/src/ole/OleBullets'
import { OleRightNow } from '../../src/renderer/src/ole/OleRightNow'

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(), useState: vi.fn(), useRef: vi.fn(), useEffect: vi.fn(), useContext: vi.fn(),
}))
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks() })

type Reveal = { shown: boolean; touch: boolean; menu: boolean; setMenu: (open: boolean) => void }
const b: OleBullet = { id: 'c1', text: 'SSO is enterprise only', source: 'docs', at: 1, act: true }

function find(node: ReactNode, testId: string): ReactElement<any> | undefined {
  if (Array.isArray(node)) return node.map(n => find(n, testId)).find(Boolean)
  if (!node || typeof node !== 'object' || !('props' in node)) return
  const el = node as ReactElement<any>
  if (el.props['data-testid'] === testId) return el
  return find(el.props.children, testId)
}
function findAll(node: ReactNode, pick: (el: ReactElement<any>) => boolean, out: ReactElement<any>[] = []): ReactElement<any>[] {
  if (Array.isArray(node)) { node.forEach(n => findAll(n, pick, out)); return out }
  if (!node || typeof node !== 'object' || !('props' in node)) return out
  const el = node as ReactElement<any>
  if (pick(el)) out.push(el)
  findAll(el.props.children, pick, out)
  return out
}

/** the host with its state kept between renders; the context it gives its children is read off the Provider */
function host() {
  const states: unknown[] = []
  vi.mocked(useContext).mockImplementation(() => false)
  const render = () => {
    let i = 0
    vi.mocked(useState).mockImplementation((initial?: unknown): [unknown, (next: unknown) => void] => {
      const at = i++
      if (!(at in states)) states[at] = initial
      return [states[at], next => { states[at] = next }]
    })
    const li = ActionHost({ 'data-testid': 'ole-card', children: 'Fact' }) as ReactElement<any>
    const reveal = (li.props.children as ReactElement<any>).props.value as Reveal
    return { li, reveal }
  }
  return render
}

/** the controls against a given reveal state; refs kept between renders, the last effect runnable */
function controls(reveal: Partial<Reveal>, props: Partial<Parameters<typeof BulletControls>[0]> = {}) {
  const refs: { current: unknown }[] = []
  const more = { focus: vi.fn() }
  const items = [{ focus: vi.fn() }, { focus: vi.fn() }, { focus: vi.fn() }]
  const handlers = { onPin: vi.fn(), onRate: vi.fn(), onNote: vi.fn(), onDeeper: vi.fn(), ...props }
  const setMenu = vi.fn()
  const render = (r: Partial<Reveal> = reveal) => {
    let ref = 0
    vi.mocked(useContext).mockImplementation(() => ({ shown: false, touch: false, menu: false, setMenu, ...r }))
    vi.mocked(useRef).mockImplementation(initial => refs[ref++] ??= { current: initial })
    vi.mocked(useEffect).mockClear()
    const tree = BulletControls({ b, ...handlers }) as ReactNode
    const moreEl = find(tree, 'ole-bullet-more')
    if (moreEl) moreEl.props.ref.current = more
    // the menu's buttons hand their elements to the refs, as React would
    findAll(tree, el => typeof el.props.role === 'string' && el.props.role.startsWith('menuitem')).forEach((el, i) => el.props.ref(items[i]))
    return tree
  }
  const effect = () => vi.mocked(useEffect).mock.calls.at(-1)![0]()
  return { render, effect, handlers, setMenu, more, items }
}
const key = (k: string, target?: unknown) => ({ key: k, target, preventDefault: vi.fn(), stopPropagation: vi.fn() })

describe('the card host: hover and focus show the actions (#198)', () => {
  it('rests hidden; hover shows; leaving hides', () => {
    const render = host()
    let { li, reveal } = render()
    expect(reveal.shown).toBe(false)
    expect(li.props.tabIndex).toBe(0)
    li.props.onMouseEnter()
    ;({ li, reveal } = render())
    expect(reveal.shown).toBe(true)
    expect(li.props['data-actions']).toBe('shown')
    li.props.onMouseLeave()
    expect(render().reveal.shown).toBe(false)
  })

  it('keyboard focus shows; focus moving inside keeps them; focus leaving hides them and closes the menu', () => {
    const render = host()
    let { li, reveal } = render()
    li.props.onFocus()
    ;({ li, reveal } = render())
    expect(reveal.shown).toBe(true)
    reveal.setMenu(true)
    ;({ li, reveal } = render())
    expect(reveal.menu).toBe(true)
    const inside = {}
    li.props.onBlur({ currentTarget: { contains: (n: unknown) => n === inside }, relatedTarget: inside })
    ;({ li, reveal } = render())
    expect(reveal.shown).toBe(true)
    expect(reveal.menu).toBe(true)
    li.props.onBlur({ currentTarget: { contains: () => false }, relatedTarget: null })
    ;({ reveal } = render())
    expect(reveal.shown).toBe(false)
    expect(reveal.menu).toBe(false)
  })

  it('an open menu keeps the actions out after the pointer leaves', () => {
    const render = host()
    let { li, reveal } = render()
    li.props.onMouseEnter()
    ;({ li, reveal } = render())
    reveal.setMenu(true)
    li.props.onMouseLeave()
    expect(render().reveal.shown).toBe(true)
  })
})

describe('the actions: Pin, Go deeper, More (#198)', () => {
  it('shown: Pin, Go deeper and More only, labelled, More a closed menu button', () => {
    const c = controls({ shown: true })
    const tree = c.render()
    expect(find(tree, 'ole-bullet-pin')!.props['aria-label']).toBe('Pin: keep it in the notes and summary')
    expect(find(tree, 'ole-bullet-pin')!.props['aria-pressed']).toBe(false)
    expect(find(tree, 'ole-bullet-deeper')!.props['aria-label']).toBe('Go deeper')
    const more = find(tree, 'ole-bullet-more')!
    expect(more.props['aria-label']).toBe('More')
    expect(more.props['aria-haspopup']).toBe('menu')
    expect(more.props['aria-expanded']).toBe(false)
    for (const id of ['ole-bullet-up', 'ole-bullet-down', 'ole-bullet-note', 'ole-bullet-menu']) expect(find(tree, id)).toBeUndefined()
    // every action is a real button, so Enter and Space work
    for (const id of ['ole-bullet-pin', 'ole-bullet-deeper', 'ole-bullet-more']) expect(find(tree, id)!.type).toBe('button')
  })

  it('hidden: nothing at all; on a screen with no hover, More alone', () => {
    expect(controls({ shown: false }).render()).toBeNull()
    const tree = controls({ shown: false, touch: true }).render()
    expect(find(tree, 'ole-bullet-more')).toBeDefined()
    expect(find(tree, 'ole-bullet-pin')).toBeUndefined()
    expect(find(tree, 'ole-bullet-deeper')).toBeUndefined()
  })

  it('Pin and Go deeper call the same handlers as before', () => {
    const c = controls({ shown: true })
    find(c.render(), 'ole-bullet-pin')!.props.onClick()
    expect(c.handlers.onPin).toHaveBeenCalledWith('c1', true)
    find(c.render(), 'ole-bullet-deeper')!.props.onClick()
    expect(c.handlers.onDeeper).toHaveBeenCalledTimes(1)
    // a pinned card: Pin reads Unpin, pressed, and takes the pin off
    vi.mocked(useContext).mockImplementation(() => ({ shown: true, touch: false, menu: false, setMenu: vi.fn() }))
    const pin = find(BulletControls({ b: { ...b, pinned: true }, ...c.handlers }) as ReactNode, 'ole-bullet-pin')!
    expect(pin.props['aria-pressed']).toBe(true)
    expect(pin.props['aria-label']).toBe('Unpin')
    pin.props.onClick()
    expect(c.handlers.onPin).toHaveBeenLastCalledWith('c1', false)
  })

  it('More opens the menu and focuses its first item; clicking again closes it', () => {
    const c = controls({ shown: true })
    find(c.render(), 'ole-bullet-more')!.props.onClick()
    expect(c.setMenu).toHaveBeenCalledWith(true)
    const tree = c.render({ shown: true, menu: true })
    expect(find(tree, 'ole-bullet-more')!.props['aria-expanded']).toBe(true)
    expect(find(tree, 'ole-bullet-more')!.props['aria-controls']).toBe('ole-bullet-menu-c1')
    const menu = find(tree, 'ole-bullet-menu')!
    expect(menu.props.role).toBe('menu')
    expect(menu.props.id).toBe('ole-bullet-menu-c1')
    c.effect()
    expect(c.items[0].focus).toHaveBeenCalled()
    find(tree, 'ole-bullet-more')!.props.onClick()
    expect(c.setMenu).toHaveBeenLastCalledWith(false)
  })

  it('the menu has Helpful, Not helpful and Add note, the ratings as checkboxes', () => {
    const c = controls({ shown: true, menu: true })
    const items = findAll(c.render(), el => typeof el.props.role === 'string' && el.props.role.startsWith('menuitem'))
    expect(items.map(i => i.props['data-testid'])).toEqual(['ole-bullet-up', 'ole-bullet-down', 'ole-bullet-note'])
    expect(items.map(i => i.props.role)).toEqual(['menuitemcheckbox', 'menuitemcheckbox', 'menuitem'])
    expect(items.map(i => (i.props.children as ReactNode[])[1])).toEqual(['Helpful', 'Not helpful', 'Add note'])
    expect(items.map(i => i.props.tabIndex)).toEqual([-1, -1, -1])
  })

  it('each item calls the same handler as the old icon, closes the menu and returns focus to More', () => {
    const c = controls({ shown: true, menu: true })
    find(c.render(), 'ole-bullet-up')!.props.onClick()
    expect(c.handlers.onRate).toHaveBeenLastCalledWith('c1', 'up')
    expect(c.setMenu).toHaveBeenLastCalledWith(false)
    expect(c.more.focus).toHaveBeenCalledTimes(1)
    find(c.render(), 'ole-bullet-down')!.props.onClick()
    expect(c.handlers.onRate).toHaveBeenLastCalledWith('c1', 'down')
    find(c.render(), 'ole-bullet-note')!.props.onClick()
    expect(c.handlers.onNote).toHaveBeenCalledTimes(1)
    // a rating taken back: the same toggle as the thumbs
    const down = controls({ shown: true, menu: true })
    const tree = (() => { vi.mocked(useContext).mockImplementation(() => ({ shown: true, touch: false, menu: true, setMenu: down.setMenu })); return BulletControls({ b: { ...b, rating: 'down' }, ...down.handlers }) as ReactNode })()
    expect(find(tree, 'ole-bullet-down')!.props['aria-checked']).toBe(true)
    find(tree, 'ole-bullet-down')!.props.onClick()
    expect(down.handlers.onRate).toHaveBeenLastCalledWith('c1', null)
  })

  it('no note handler: no Add note', () => {
    const c = controls({ shown: true, menu: true }, { onNote: undefined, onDeeper: undefined })
    const tree = c.render()
    expect(find(tree, 'ole-bullet-note')).toBeUndefined()
    expect(find(tree, 'ole-bullet-deeper')).toBeUndefined()
  })
})

describe('keyboard (#198)', () => {
  it('ArrowDown on More opens on the first item, ArrowUp on the last', () => {
    const c = controls({ shown: true })
    const down = key('ArrowDown')
    find(c.render(), 'ole-bullet-more')!.props.onKeyDown(down)
    expect(down.preventDefault).toHaveBeenCalled()
    expect(c.setMenu).toHaveBeenCalledWith(true)
    c.render({ shown: true, menu: true })
    c.effect()
    expect(c.items[0].focus).toHaveBeenCalled()

    const u = controls({ shown: true })
    find(u.render(), 'ole-bullet-more')!.props.onKeyDown(key('ArrowUp'))
    u.render({ shown: true, menu: true })
    u.effect()
    expect(u.items[2].focus).toHaveBeenCalled()
    expect(u.items[0].focus).not.toHaveBeenCalled()
  })

  it('arrows, Home and End move through the items and wrap', () => {
    const c = controls({ shown: true, menu: true })
    const menu = find(c.render(), 'ole-bullet-menu')!
    menu.props.onKeyDown(key('ArrowDown', c.items[0]))
    expect(c.items[1].focus).toHaveBeenCalledTimes(1)
    menu.props.onKeyDown(key('ArrowDown', c.items[2]))
    expect(c.items[0].focus).toHaveBeenCalledTimes(1)
    menu.props.onKeyDown(key('ArrowUp', c.items[0]))
    expect(c.items[2].focus).toHaveBeenCalledTimes(1)
    menu.props.onKeyDown(key('End', c.items[0]))
    expect(c.items[2].focus).toHaveBeenCalledTimes(2)
    menu.props.onKeyDown(key('Home', c.items[2]))
    expect(c.items[0].focus).toHaveBeenCalledTimes(2)
  })

  it('Escape closes the menu and returns focus to More; Tab closes it', () => {
    const c = controls({ shown: true, menu: true })
    const menu = find(c.render(), 'ole-bullet-menu')!
    const esc = key('Escape', c.items[1])
    menu.props.onKeyDown(esc)
    expect(c.setMenu).toHaveBeenLastCalledWith(false)
    expect(c.more.focus).toHaveBeenCalledTimes(1)
    expect(esc.stopPropagation).toHaveBeenCalled()
    c.setMenu.mockClear()
    menu.props.onKeyDown(key('Tab', c.items[1]))
    expect(c.setMenu).toHaveBeenCalledWith(false)
  })
})

describe('a Right now card wires the same data paths (#198)', () => {
  it('pin, rate, note and Go deeper reach the same calls as before', () => {
    const pinBullet = vi.fn(), rateBullet = vi.fn(), ask = vi.fn(async () => ({}))
    vi.stubGlobal('window', { yogurt: { ole: { pinBullet, rateBullet, ask } } })
    const section = OleRightNow({ bullets: [b], meetingId: 'm1', now: 1 }) as ReactNode
    const cardEl = findAll(section, el => !!el.props?.b && typeof el.type === 'function')[0]
    const li = (cardEl.type as (p: unknown) => ReactElement<any>)(cardEl.props)
    expect(li.type).toBe(ActionHost)
    const ctl = findAll(li, el => el.type === BulletControls)[0]
    ctl.props.onPin('c1', true)
    expect(pinBullet).toHaveBeenCalledWith('c1', true)
    ctl.props.onRate('c1', 'down')
    expect(rateBullet).toHaveBeenCalledWith('c1', 'down')
    ctl.props.onDeeper()
    expect(ask).toHaveBeenCalledTimes(1)
    expect(typeof ctl.props.onNote).toBe('function')
  })
})
