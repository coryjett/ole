import { describe, expect, it, vi } from 'vitest'
import { createQuickNote, QUICK_NOTE_SHORTCUT } from '../../src/main/ole/yogurt/quickNote'

const ID = '00000000-0000-4000-8000-000000000001'

function setup(o: { free?: boolean; meeting?: string | null } = {}) {
  const keys = new Map<string, () => void>()
  const shortcuts = {
    register: vi.fn((a: string, fn: () => void) => { if (o.free === false) return false; keys.set(a, fn); return true }),
    unregister: vi.fn((a: string) => { keys.delete(a) }),
  }
  let visible = false
  const win = { show: vi.fn(() => { visible = true }), hide: vi.fn(() => { visible = false }), isVisible: () => visible }
  const window = vi.fn(() => win)
  let meeting: string | null = o.meeting === undefined ? ID : o.meeting
  const steer = vi.fn(), note = vi.fn(), log = vi.fn()
  const qn = createQuickNote({ shortcuts, window, meeting: () => meeting, steer, note, log })
  return { qn, keys, shortcuts, win, window, steer, note, log, setMeeting: (m: string | null) => { meeting = m } }
}

describe('the quick-note shortcut (#178)', () => {
  it('is held only while a call records', () => {
    const { qn, keys, shortcuts, win, window } = setup()
    expect(keys.size).toBe(0)
    qn.setActive(true)
    expect(shortcuts.register).toHaveBeenCalledWith(QUICK_NOTE_SHORTCUT, expect.any(Function))
    expect(qn.registered()).toBe(true)
    qn.setActive(true)
    expect(shortcuts.register).toHaveBeenCalledTimes(1)
    qn.setActive(false)
    expect(shortcuts.unregister).toHaveBeenCalledWith(QUICK_NOTE_SHORTCUT)
    expect(qn.registered()).toBe(false)
    // never opened, so no window was made just to hide it
    expect(window).not.toHaveBeenCalled()
    expect(win.hide).not.toHaveBeenCalled()
  })

  it('the key opens the window, and again closes it; the end of the call closes it', () => {
    const { qn, keys, win } = setup()
    qn.setActive(true)
    keys.get(QUICK_NOTE_SHORTCUT)!()
    expect(win.isVisible()).toBe(true)
    keys.get(QUICK_NOTE_SHORTCUT)!()
    expect(win.isVisible()).toBe(false)
    keys.get(QUICK_NOTE_SHORTCUT)!()
    qn.setActive(false)
    expect(win.isVisible()).toBe(false)
  })

  it('"> ..." steers Ole, anything else is a note for the live call, and the window closes', () => {
    const { qn, steer, note, keys, win } = setup()
    qn.setActive(true)
    keys.get(QUICK_NOTE_SHORTCUT)!()
    expect(qn.submit('> they are on AWS')).toBe('steer')
    expect(steer).toHaveBeenCalledWith('they are on AWS')
    expect(win.isVisible()).toBe(false)
    expect(qn.submit('  follow up on SSO  ')).toBe('note')
    expect(note).toHaveBeenCalledWith(ID, 'follow up on SSO')
  })

  it('empty text, a bare ">", a non-string, or no call goes nowhere', () => {
    const { qn, steer, note, setMeeting } = setup()
    expect(qn.submit('   ')).toBeNull()
    expect(qn.submit('>')).toBeNull()
    expect(qn.submit(42)).toBeNull()
    setMeeting(null)
    expect(qn.submit('a note')).toBeNull()
    expect(steer).not.toHaveBeenCalled()
    expect(note).not.toHaveBeenCalled()
  })

  it('with no call recording the key does nothing', () => {
    const { qn, keys, window, setMeeting } = setup()
    qn.setActive(true)
    setMeeting(null)
    keys.get(QUICK_NOTE_SHORTCUT)!()
    expect(window).not.toHaveBeenCalled()
  })

  it('a key another app holds is logged, and nothing breaks', () => {
    const { qn, log, shortcuts } = setup({ free: false })
    qn.setActive(true)
    expect(qn.registered()).toBe(false)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('taken by another app'))
    qn.setActive(false)
    expect(shortcuts.unregister).not.toHaveBeenCalled()
  })

  it('long text is capped at 500 characters before it goes anywhere', () => {
    const { qn, note } = setup()
    qn.submit('x'.repeat(900))
    expect((note.mock.calls[0][1] as string).length).toBe(500)
  })
})
