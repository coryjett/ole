import { createContext, useEffect, useRef, useState } from 'react'
import type { WidgetView } from '../../shared/types'

export const RecorderContext = createContext<ReturnType<typeof useRecorder> | null>(null)

/** One recording snapshot and Stop request for the title bar and the page beneath it. */
export function useRecorder() {
  const [view, setView] = useState<WidgetView | null>()
  const [stopped, setStopped] = useState<{ id: string; pointer: boolean }>()
  const stopping = useRef<string | undefined>(undefined)
  useEffect(() => {
    let active = true, updated = false, previous: WidgetView | null | undefined
    const take = (next: WidgetView | null) => {
      if (next?.kind === 'recording' && (previous?.kind !== 'recording' || previous.meetingId !== next.meetingId)) {
        stopping.current = undefined; setStopped(undefined)
      }
      previous = next; setView(next)
    }
    const off = window.yogurt.widget.onState(next => { updated = true; take(next) })
    void window.yogurt.widget.state().then(next => { if (active && !updated) take(next) })
    return () => { active = false; off() }
  }, [])
  const stop = (id: string, pointer: boolean) => {
    if (view?.kind !== 'recording' || view.meetingId !== id || stopping.current === id) return false
    window.yogurt.meetings.stop(id)
    stopping.current = id; setStopped({ id, pointer })
    return true
  }
  const recording = view?.kind === 'recording' && stopped?.id !== view.meetingId
  return { view, recording, stopped, stop }
}
