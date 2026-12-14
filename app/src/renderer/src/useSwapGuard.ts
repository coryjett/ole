import { useRef, type KeyboardEvent, type MouseEvent } from 'react'

/** A new action under the pointer must not take the second click intended for the old one. */
export function useSwapGuard(value: unknown, active = true, route?: string) {
  const last = useRef({ value, route, until: 0 })
  // Navigating starts a new interaction; it cannot be the second click on Stop.
  if (last.current.route !== route) last.current = { value, route, until: 0 }
  else if (last.current.value !== value) last.current = { value, route, until: performance.now() + 300 }
  return {
    onClickCapture: (event: MouseEvent) => {
      if (active && performance.now() < last.current.until) { event.preventDefault(); event.stopPropagation() }
    },
    onKeyDownCapture: (event: KeyboardEvent) => {
      if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
    },
  }
}
