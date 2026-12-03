// Ole: the quick-note shortcut's window (#178): one input over whatever app is in front. Enter sends it ("> ..." tells
// Ole, anything else goes to My notes), Esc closes. Each opening starts empty and focused.
import { useEffect, useRef, useState } from 'react'
import { quickNoteKey } from './oleTabs'

export function OleQuickNoteWindow() {
  const [text, setText] = useState('')
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    input.current?.focus()
    return window.yogurt.ole.quickNote.onShown(() => { setText(''); input.current?.focus() })
  }, [])
  return <div data-testid="ole-quick-note-window" className="flex h-full items-center gap-2 bg-bg px-3">
    <span aria-hidden="true" className="text-[15px]">📝</span>
    <input ref={input} data-testid="ole-quick-note-window-input" className="settings-input w-full" autoFocus
      aria-label="Add a note to My notes, or start with > to tell Ole" placeholder="Add a note… or > to tell Ole  ·  Enter adds, Esc closes"
      value={text} maxLength={500} onChange={e => setText(e.target.value)}
      onKeyDown={e => {
        const act = quickNoteKey({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing })
        if (!act) return
        e.preventDefault()
        if (act === 'leave') { setText(''); void window.yogurt.ole.quickNote.close() }
        else if (text.trim()) { const sent = text; setText(''); void window.yogurt.ole.quickNote.send(sent) }
      }} />
  </div>
}
