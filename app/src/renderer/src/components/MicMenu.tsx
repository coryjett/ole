import { usePopoverPresence } from '../motion'
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Check, ChevronDown, ChevronRight, Mic, Pause } from './Icons'
import type { MicsView } from '../../../shared/types'
import { dirOf, language, t } from '../../../shared/i18n'
import { Swap } from './Swap'
import { Menu } from '@base-ui/react/menu'
import { toasts } from './TrashToast'
import { PopupLayer } from './PopupLayer'

/** while the menu is open, mics plugged in or out show up this soon */
const OPEN_REFRESH_MS = 1500
/** while recording, the mic in use is read again this often (the Mac's sound settings can change Auto's) */
const RECORDING_REFRESH_MS = 15_000
/** how long the note about a mic that went away stays */
const FELL_BACK_MS = 8000

/**
 * The mic under the note's bar, as a menu: Auto (the mic the Mac is set to) or any mic on this Mac, the one in use checked.
 * Choosing switches the recording without stopping it, and is remembered for the next one.
 */
export function MicMenu({ recording, paused, placement = 'above', compact = false }: { recording: boolean; paused?: boolean; placement?: 'above' | 'below'; compact?: boolean }) {
  const [view, setView] = useState<MicsView>()
  const [open, setOpen] = useState<false | 'pointer' | 'keyboard'>(false)
  const presence = usePopoverPresence(open)
  /** the mic that went away, for the note saying Auto took over */
  const [lost, setLost] = useState<string | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const shown = useRef<MicsView | undefined>(undefined)
  const load = useCallback(() => window.yogurt.audio.mics().then((v) => { shown.current = v; setView(v) }).catch(() => {}), [])

  useEffect(() => {
    void load()
    window.addEventListener('focus', load)
    const timer = recording ? setInterval(load, RECORDING_REFRESH_MS) : undefined
    const off = window.yogurt.audio.onMics(({ fellBack }) => {
      if (fellBack) setLost(shown.current?.using ?? '')
      void load()
    })
    return () => { window.removeEventListener('focus', load); clearInterval(timer); off() }
  }, [recording, load])
  useEffect(() => {
    if (lost === null) return
    const timer = setTimeout(() => setLost(null), FELL_BACK_MS)
    return () => clearTimeout(timer)
  }, [lost])
  useEffect(() => { if (!recording) setLost(null) }, [recording])

  useEffect(() => {
    if (!open) return
    void load()
    const timer = setInterval(load, OPEN_REFRESH_MS)
    const away = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node) && !menu.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', away)
    return () => { clearInterval(timer); document.removeEventListener('mousedown', away) }
  }, [open, load])
  const mountMenu = useCallback((el: HTMLDivElement | null) => {
    menu.current = el
    if (open) (el?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]') ?? el?.querySelector<HTMLButtonElement>('[role="menuitemradio"]'))?.focus({ preventScroll: true })
  }, [open])

  const choose = async (id: string | null) => {
    setOpen(false); setLost(null); button.current?.focus()
    if (view) setView({ ...view, choice: id, using: id ? view.devices.find((d) => d.id === id)?.name ?? view.using : view.defaultName })
    await window.yogurt.audio.setMic(id).catch(() => false)
    void load()
  }
  const onKey = (e: KeyboardEvent) => {
    const list = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])
    const at = list.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); button.current?.focus() }
    else if (e.key === 'ArrowDown') { e.preventDefault(); list[(at + 1) % list.length]?.focus() }
    else if (e.key === 'ArrowUp') { e.preventDefault(); list[(at - 1 + list.length) % list.length]?.focus() }
    else if (e.key === 'Home') { e.preventDefault(); list[0]?.focus() }
    else if (e.key === 'End') { e.preventDefault(); list.at(-1)?.focus() }
    else if (e.key === 'Tab') { setOpen(false); button.current?.focus({ preventScroll: true }) }
  }

  const name = view?.using ?? t('No microphone')
  const row = 'workspace-menu-row'
  const tick = (on: boolean) => <Check size={15} aria-hidden="true" className={`ms-auto shrink-0 ${on ? '' : 'invisible'}`} />
  const notice = lost !== null && <span data-testid="rec-mic-note" role="status" className={compact ? 'recorder-mic-notice text-ink' : 'text-ink'}>
    {t('The selected microphone is unavailable, so recording is using your system microphone.')}
  </span>
  return (
    <div ref={root} className={compact ? 'recorder-mic-menu' : 'relative flex min-w-0 items-center gap-1.5'}>
      <button ref={button} data-testid="rec-mic-chip" aria-haspopup="menu" aria-expanded={!!open} title={t('Microphone')} aria-label={t('Microphone')}
        onClick={(e) => setOpen((o) => o ? false : e.detail > 0 ? 'pointer' : 'keyboard')}
        className={compact ? 'note-record-action recorder-choices' : 'bar-btn flex max-w-[220px] items-center gap-1.5 rounded-md px-1.5 py-0.5 hover:text-ink aria-expanded:text-ink'}>
        {!compact && <Swap show={paused ? 'paused' : 'mic'} options={{ mic: <Mic size={11} />, paused: <Pause className="flex-none" size={11} fill="currentColor" strokeWidth={0} /> }} />}
        <span data-testid="rec-mic" className={compact ? 'sr-only' : 'truncate'}>{paused ? t('Recording paused') : name}</span>
        <ChevronDown size={compact ? 13 : 11} aria-hidden="true" className="shrink-0" />
      </button>
      {compact && notice ? <PopupLayer anchor={button} side={placement === 'below' ? 'bottom' : 'top'} align={placement === 'below' ? 'end' : 'start'}>{notice}</PopupLayer> : notice}
      {presence.value && view && (
        <PopupLayer anchor={button} side={placement === 'below' ? 'bottom' : 'top'} align={placement === 'below' ? 'end' : 'start'} offset={placement === 'below' ? 4 : 8}>
        <div ref={mountMenu} data-testid="mic-menu" {...presence.props} data-anchor={placement === 'below' ? 'end' : 'bottom-start'} role="menu" aria-label={t('Microphone')} onKeyDown={onKey}
          className={`menu-entry workspace-menu ${placement === 'below' ? 'max-h-64 overflow-y-auto' : ''}`}>
          <button role="menuitemradio" aria-checked={view.choice === null} data-testid="mic-auto" onClick={() => void choose(null)} className={row}>
            <span className="flex min-w-0 flex-col">
              <span className="flex items-center gap-1.5">
                {t('Auto')}
              </span>
              {view.defaultName && <span data-testid="mic-auto-name" className="truncate text-xs text-muted">{view.defaultName}</span>}
            </span>
            {tick(view.choice === null)}
          </button>
          {view.devices.length > 0 && <div role="separator" className="workspace-menu-divider" />}
          {view.devices.map((d) => (
            <button key={d.id} role="menuitemradio" aria-checked={view.choice === d.id} data-testid="mic-option" data-id={d.id} onClick={() => void choose(d.id)} className={row}>
              <span className="truncate">{d.name}</span>
              {tick(view.choice === d.id)}
            </button>
          ))}
        </div>
        </PopupLayer>
      )}
    </div>
  )
}

/** The same input choice in recorder menus; onClose bridges the custom note and row menus. */
export function MicrophoneSubmenu({ onClose }: { onClose?: () => void } = {}) {
  const [view, setView] = useState<MicsView>()
  const actions = useRef<Menu.Root.Actions | null>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const mountTrigger = useCallback((element: HTMLElement | null) => { trigger.current = element }, [])
  useEffect(() => {
    let active = true
    const load = () => { void window.yogurt.audio.mics().then(value => { if (active) setView(value) }).catch(() => {}) }
    load()
    const off = window.yogurt.audio.onMics(load), timer = setInterval(load, OPEN_REFRESH_MS)
    return () => { active = false; off(); clearInterval(timer) }
  }, [])
  const choose = async (id: string | null) => {
    try {
      if (!await window.yogurt.audio.setMic(id)) throw new Error('Microphone unavailable')
      setView(await window.yogurt.audio.mics())
    } catch { toasts.add({ title: t("Yogurt couldn't make that change. Try again.") }) }
  }
  const Root = onClose ? Menu.Root : Menu.SubmenuRoot
  const Trigger = onClose ? Menu.Trigger : Menu.SubmenuTrigger
  const openKey = dirOf(language()) === 'rtl' ? 'ArrowLeft' : 'ArrowRight'
  return <Root actionsRef={actions} {...(onClose && { modal: false })}>
    <Trigger ref={mountTrigger} role="menuitem" openOnHover data-submenu="" data-testid="recording-mic-choice" className="flex items-center gap-2" aria-label={t('Microphone')}
      onKeyDown={onClose ? event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') event.preventBaseUIHandler()
        else if (event.key === openKey) { event.preventDefault(); event.currentTarget.click() }
      } : undefined}>
      <Mic size={15} aria-hidden="true" className="flex-none" /><span className="min-w-0 flex-1 truncate">{view?.using ?? t('No microphone')}</span><ChevronRight size={14} aria-hidden="true" />
    </Trigger>
    <Menu.Portal><Menu.Positioner side="left" align="start" sideOffset={6} collisionPadding={12} className="ask-menu-positioner">
      <Menu.Popup data-testid="recording-mic-menu" data-submenu="" aria-label={t('Microphone')} className="menu-entry workspace-menu recording-menu"
        onPointerDown={onClose ? event => event.stopPropagation() : undefined} onMouseDown={onClose ? event => event.stopPropagation() : undefined}
        onKeyDown={onClose ? event => {
          event.stopPropagation()
          if (event.key === (openKey === 'ArrowRight' ? 'ArrowLeft' : 'ArrowRight')) { event.preventDefault(); actions.current?.close(); trigger.current?.focus() }
          else if (event.key === 'Tab') onClose()
        } : undefined}>
        <Menu.RadioGroup value={view?.choice ?? ''} onValueChange={value => void choose(value || null)}>
          <Menu.RadioItem value="" disabled={!view} className="flex items-center gap-2">
            <span className="flex-1">{t('Auto')}{view?.defaultName && <small className="block text-muted">{view.defaultName}</small>}</span>
            <Menu.RadioItemIndicator><Check size={14} aria-hidden="true" /></Menu.RadioItemIndicator>
          </Menu.RadioItem>
          {view?.devices.map(device => <Menu.RadioItem key={device.id} value={device.id} className="flex items-center gap-2">
            <span className="flex-1">{device.name}</span><Menu.RadioItemIndicator><Check size={14} aria-hidden="true" /></Menu.RadioItemIndicator>
          </Menu.RadioItem>)}
        </Menu.RadioGroup>
      </Menu.Popup>
    </Menu.Positioner></Menu.Portal>
  </Root>
}
