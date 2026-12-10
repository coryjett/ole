import { useCallback, type RefObject } from 'react'

/** The metadata cards can mount after their owner, through the shared popup portal. */
export function useNotePopover(card: RefObject<HTMLDivElement | null>, chip: RefObject<HTMLButtonElement | null>, onClose: (restore?: boolean) => void, active = true) {
  return useCallback((el: HTMLDivElement | null) => {
    card.current = el
    const anchor = chip.current
    if (!el || !anchor || !active) return
    (el.querySelector<HTMLElement>('input') ?? el.querySelector<HTMLElement>('button, [tabindex="-1"]'))?.focus({ preventScroll: true })
    const away = (e: PointerEvent) => { if (!el.contains(e.target as Node) && !anchor.contains(e.target as Node)) onClose(false) }
    document.addEventListener('pointerdown', away)
    return () => { card.current = null; document.removeEventListener('pointerdown', away) }
  }, [card, chip, onClose, active])
}
