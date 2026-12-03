// Ole: the chat shortcut (#178, after #185). During a call a system-wide key brings Ole to the front on the recording
// call's note and focuses the call's chat box, even when the call app is in front. The key is registered only while a
// call records, so it never takes the combination from another app the rest of the time. No Electron here: the key,
// the window and the renderer are injected, so the logic is tested on its own (chatShortcutHook.ts wires Electron).

/** ⌥⌘N on a Mac, Ctrl+Alt+N elsewhere: free in the common call apps and browsers */
export const CHAT_SHORTCUT = 'CommandOrControl+Alt+N'

/**
 * How long a press waits for the chat to claim it. The note page may still be opening when the key is pressed, so the
 * chat asks for the request once it is on screen; a request older than this is dropped, so a chat opened much later
 * doesn't grab focus.
 */
export const CHAT_FOCUS_WAIT_MS = 15_000

export type ChatShortcutDeps = {
  /** Electron's globalShortcut, or a test double */
  shortcuts: { register(accelerator: string, fn: () => void): boolean; unregister(accelerator: string): void }
  /** the call recording now, or null */
  meeting: () => string | null
  /** bring the main window forward (restored, shown) on this meeting's note, opening it if another page shows */
  present: (meetingId: string) => void
  /** tell the renderer a chat focus is waiting for this meeting (`ole:chat:focus`) */
  focus: (meetingId: string) => void
  now?: () => number
  log?: (message: string) => void
}

export function createChatShortcut(d: ChatShortcutDeps) {
  const now = d.now ?? Date.now
  let registered = false
  /** the press waiting for the chat to focus its box */
  let pending: { meetingId: string; at: number } | null = null
  /** the key: nothing without a recording call */
  const press = (): boolean => {
    const id = d.meeting()
    if (!id) return false
    pending = { meetingId: id, at: now() }
    d.present(id)
    d.focus(id)
    return true
  }
  return {
    /** a call started (true) or ended (false): the key is held only while one records */
    setActive(active: boolean) {
      if (active && !registered) {
        registered = d.shortcuts.register(CHAT_SHORTCUT, press)
        if (!registered) d.log?.(`chat shortcut: ${CHAT_SHORTCUT} is taken by another app`)
      } else if (!active) {
        pending = null
        if (registered) { d.shortcuts.unregister(CHAT_SHORTCUT); registered = false }
      }
    },
    /**
     * The chat of a call asks whether a press is waiting for it (on the event, and when it comes on screen). True once
     * per press, for that call only, within CHAT_FOCUS_WAIT_MS; the input is unchecked (it comes from the renderer).
     */
    take(meetingId: unknown): boolean {
      if (!pending || typeof meetingId !== 'string' || pending.meetingId !== meetingId) return false
      const fresh = now() - pending.at <= CHAT_FOCUS_WAIT_MS
      pending = null
      return fresh
    },
    /** whether the key is held now */
    registered: () => registered,
    /** the key, for tests */
    press,
  }
}
