// Ole: the quick-note shortcut (#178). During a call a system-wide key opens a one-line input over whatever app is in
// front, so a note or a "> direction" goes in without switching windows. The key is registered only while a call
// records, so it never takes the combination from another app the rest of the time.
import { quickNoteTarget } from '../../../renderer/src/ole/oleTabs'

/** ⌥⌘N on a Mac, Ctrl+Alt+N elsewhere: free in the common call apps and browsers */
export const QUICK_NOTE_SHORTCUT = 'CommandOrControl+Alt+N'

/** what the small window needs to be: shown, hidden, asked whether it shows */
export type QuickNoteWindow = { show(): void; hide(): void; isVisible(): boolean }

export type QuickNoteDeps = {
  /** Electron's globalShortcut, or a test double */
  shortcuts: { register(accelerator: string, fn: () => void): boolean; unregister(accelerator: string): void }
  /** the window, created the first time it is asked for */
  window: () => QuickNoteWindow
  /** the call recording now, or null */
  meeting: () => string | null
  /** a "> direction" for the rest of the call (#176) */
  steer: (text: string) => void
  /** a note for the call's My notes */
  note: (meetingId: string, text: string) => void
  log?: (message: string) => void
}

export function createQuickNote(d: QuickNoteDeps) {
  let registered = false
  let win: QuickNoteWindow | null = null
  const get = () => (win ??= d.window())
  // never creates the window just to hide it
  const hide = () => { win?.hide() }
  const toggle = () => {
    if (!d.meeting()) return
    const w = get()
    if (w.isVisible()) w.hide(); else w.show()
  }
  return {
    /** a call started (true) or ended (false): the key is held only while one records */
    setActive(active: boolean) {
      if (active && !registered) {
        registered = d.shortcuts.register(QUICK_NOTE_SHORTCUT, toggle)
        if (!registered) d.log?.(`quick note: ${QUICK_NOTE_SHORTCUT} is taken by another app`)
      } else if (!active && registered) {
        d.shortcuts.unregister(QUICK_NOTE_SHORTCUT)
        registered = false
        hide()
      }
    },
    /** Enter in the window: "> ..." steers Ole, anything else goes to My notes; the window closes either way */
    submit(text: unknown): 'steer' | 'note' | null {
      hide()
      const id = d.meeting()
      if (!id || typeof text !== 'string') return null
      const to = quickNoteTarget(text.slice(0, 500))
      if (!to) return null
      if ('steer' in to) { d.steer(to.steer); return 'steer' }
      d.note(id, to.note)
      return 'note'
    },
    /** Esc, or the window losing focus */
    close: hide,
    /** whether the key is held now (tests, and Settings could say so) */
    registered: () => registered,
    /** the key, for tests */
    toggle,
  }
}
