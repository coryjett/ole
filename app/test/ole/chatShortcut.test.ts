// The chat shortcut (#178): the key is held only while a call records, a press brings the recording call's note
// forward and asks its chat to focus, and the chat claims that press once. No Electron: everything is injected.
import { describe, expect, it, vi } from 'vitest'
import { CHAT_FOCUS_WAIT_MS, CHAT_SHORTCUT, createChatShortcut } from '../../src/main/ole/yogurt/chatShortcut'

const ID = '00000000-0000-4000-8000-000000000001'
const OTHER = '00000000-0000-4000-8000-000000000002'

function setup(o: { free?: boolean; meeting?: string | null } = {}) {
  const keys = new Map<string, () => void>()
  const shortcuts = {
    register: vi.fn((a: string, fn: () => void) => { if (o.free === false) return false; keys.set(a, fn); return true }),
    unregister: vi.fn((a: string) => { keys.delete(a) }),
  }
  let meeting: string | null = o.meeting === undefined ? ID : o.meeting
  let clock = 1_000
  const present = vi.fn(), focus = vi.fn(), log = vi.fn()
  const cs = createChatShortcut({ shortcuts, meeting: () => meeting, present, focus, log, now: () => clock })
  const key = () => keys.get(CHAT_SHORTCUT)!()
  return { cs, keys, key, shortcuts, present, focus, log, setMeeting: (m: string | null) => { meeting = m }, tick: (ms: number) => { clock += ms } }
}

describe('the chat shortcut (#178)', () => {
  it('is ⌥⌘N on a Mac and Ctrl+Alt+N elsewhere', () => {
    expect(CHAT_SHORTCUT).toBe('CommandOrControl+Alt+N')
  })

  it('is held only while a call records', () => {
    const { cs, keys, shortcuts } = setup()
    expect(keys.size).toBe(0)
    cs.setActive(true)
    expect(shortcuts.register).toHaveBeenCalledWith(CHAT_SHORTCUT, expect.any(Function))
    expect(cs.registered()).toBe(true)
    cs.setActive(true)
    expect(shortcuts.register).toHaveBeenCalledTimes(1)
    cs.setActive(false)
    expect(shortcuts.unregister).toHaveBeenCalledWith(CHAT_SHORTCUT)
    expect(cs.registered()).toBe(false)
    expect(keys.size).toBe(0)
    cs.setActive(false)
    expect(shortcuts.unregister).toHaveBeenCalledTimes(1)
  })

  it('a key another app holds is logged, and nothing breaks', () => {
    const { cs, log, shortcuts } = setup({ free: false })
    cs.setActive(true)
    expect(cs.registered()).toBe(false)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('taken by another app'))
    cs.setActive(false)
    expect(shortcuts.unregister).not.toHaveBeenCalled()
  })

  it('a press brings the recording call forward and asks its chat to focus', () => {
    const { cs, key, present, focus } = setup()
    cs.setActive(true)
    key()
    expect(present).toHaveBeenCalledWith(ID)
    expect(focus).toHaveBeenCalledWith(ID)
    expect(present.mock.invocationCallOrder[0]).toBeLessThan(focus.mock.invocationCallOrder[0])
  })

  it('with no call recording the key does nothing', () => {
    const { cs, key, present, focus, setMeeting } = setup()
    cs.setActive(true)
    setMeeting(null)
    key()
    expect(present).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()
    expect(cs.take(ID)).toBe(false)
  })

  it('the chat of that call claims a press once; another call, a non-string or no press claims nothing', () => {
    const { cs, key } = setup()
    cs.setActive(true)
    expect(cs.take(ID)).toBe(false)
    key()
    expect(cs.take(OTHER)).toBe(false)
    expect(cs.take(42)).toBe(false)
    expect(cs.take(ID)).toBe(true)
    expect(cs.take(ID)).toBe(false)
  })

  it('a press nobody claims in time is dropped, so a chat opened much later does not grab focus', () => {
    const { cs, key, tick } = setup()
    cs.setActive(true)
    key()
    tick(CHAT_FOCUS_WAIT_MS + 1)
    expect(cs.take(ID)).toBe(false)
    key()
    tick(CHAT_FOCUS_WAIT_MS)
    expect(cs.take(ID)).toBe(true)
  })

  it('the end of the call drops a waiting press', () => {
    const { cs, key } = setup()
    cs.setActive(true)
    key()
    cs.setActive(false)
    expect(cs.take(ID)).toBe(false)
  })

  it('pressing again while the chat has focus asks again, which only refocuses the box', () => {
    const { cs, key, present, focus } = setup()
    cs.setActive(true)
    key(); expect(cs.take(ID)).toBe(true)
    key(); expect(cs.take(ID)).toBe(true)
    expect(present).toHaveBeenCalledTimes(2)
    expect(focus).toHaveBeenCalledTimes(2)
  })
})
