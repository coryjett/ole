import { Popover } from '@base-ui/react/popover'
import { DirectionProvider } from '@base-ui/react/direction-provider'
import type { ReactNode, RefObject } from 'react'
import { dirOf, language } from '../../../shared/i18n'

/** Keep the popup's existing focus and presence logic, but paint outside the page's stacking context. */
export function PopupLayer({ anchor, side = 'bottom', align = 'end', offset = 8, children }: {
  anchor: RefObject<HTMLElement | null>; side?: 'top' | 'bottom'; align?: 'start' | 'end'; offset?: number; children: ReactNode
}) {
  return <DirectionProvider direction={dirOf(language())}><Popover.Root open modal={false}>
    <Popover.Portal>
      <Popover.Positioner anchor={anchor} side={side} align={align} sideOffset={offset} collisionPadding={12}
        positionMethod="fixed" className="popup-layer z-[80] no-drag data-[anchor-hidden]:invisible">
        {children}
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root></DirectionProvider>
}
