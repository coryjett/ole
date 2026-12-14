import { useEffect, useRef, useState } from 'react'
import { X } from '../components/Icons'
import type { PromptAction, PromptView } from '../../../shared/types'
import { t } from '../../../shared/i18n'
import { eventTimeRange } from '../../../shared/dates'
import { AppIcon } from '../components/Logo'

/** The small card stays mounted when a calendar reminder becomes a live-call offer. */
export function Prompt() {
  const [view, setView] = useState<PromptView | null>(null)
  useEffect(() => {
    let changed = false
    const off = window.yogurt.prompt.onState(next => { changed = true; setView(next) })
    void window.yogurt.prompt.state().then(initial => { if (!changed) setView(initial) })
    return () => { changed = true; off() }
  }, [])
  return view ? <PromptCard view={view} onAction={action => window.yogurt.prompt.act(action)} /> : <div className="h-full bg-bg" />
}

/** "in 3m" before the start, "Now" for the first three minutes, then "3m ago" until the reminder closes. */
export function reminderTime(start: number, now: number): string {
  if (now < start) return t('in {count}m', { count: Math.ceil((start - now) / 60_000) })
  const late = Math.floor((now - start) / 60_000)
  return late < 3 ? t('Now') : t('{count}m ago', { count: late })
}

export function PromptCard({ view, onAction }: { view: PromptView; onAction(action: PromptAction): void }) {
  const [pinned, setPinned] = useState(false)
  const [now, setNow] = useState(Date.now)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const action = useRef(onAction)
  action.current = onAction
  const start = view.kind === 'start', reminder = view.kind === 'reminder'
  const pin = () => {
    clearTimeout(timer.current)
    setPinned(true)
  }
  useEffect(() => {
    if (!start || pinned) return
    timer.current = setTimeout(() => action.current('close'), 12_000)
    return () => clearTimeout(timer.current)
  }, [start, pinned])
  useEffect(() => {
    if (!reminder) return
    setNow(Date.now())
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [reminder])

  const name = view.title || (start && view.app ? t('{app} call', { app: view.app }) : t('Meeting'))
  return (
    <div data-testid="prompt" data-kind={view.kind} data-paused={pinned} className="call-prompt"
      onPointerEnter={pin} onFocusCapture={pin}>
      {start && <span data-testid="prompt-countdown" className="call-prompt-countdown" aria-hidden="true" />}
      <div className="call-prompt-heading">
        <AppIcon className="call-prompt-icon" />
        <div className="min-w-0 flex-1">
          <p data-testid="prompt-heading" className="call-prompt-label" title={reminder ? name : undefined}>{reminder ? name : start ? t('Take notes?') : t('Stop recording?')}</p>
          {reminder ? <p data-testid="prompt-time" className="call-prompt-title" title={eventTimeRange(view.start, view.end)}>
            <span className="call-prompt-relative" role="timer" aria-live="off">{reminderTime(view.start, now)}</span>
            {' · '}{eventTimeRange(view.start, view.end)}
          </p> : <p data-testid="prompt-title" className="call-prompt-title" title={view.title || name}>{name}</p>}
        </div>
      </div>
      <div className="call-prompt-actions">
        {reminder ? <>
          <button data-testid="prompt-join-record" className="workspace-button" onClick={() => onAction('join-record')}>
            {t('Join and record')}
          </button>
          <button data-testid="prompt-not-now" className="workspace-button" onClick={() => onAction('close')}>
            {t('Not now')}
          </button>
        </> : start ? (
          <button data-testid="prompt-take-notes" className="workspace-button" onClick={() => onAction('take-notes')}>
            {t('Start recording')}
          </button>
        ) : (
          <>
            <button data-testid="prompt-keep-going" className="workspace-button" onClick={() => onAction('keep-going')}>
              {t('Keep going')}
            </button>
            <button data-testid="prompt-stop" className="workspace-button primary" onClick={() => onAction('stop')}>
              {t('Stop')}
            </button>
          </>
        )}
      </div>
      {!reminder && <button data-testid={start ? 'prompt-close' : 'prompt-dismiss-stop'} aria-label={t(start ? 'Not now' : 'Close')} title={start ? undefined : t('Close')} className="ghost-btn workspace-icon" onClick={() => onAction('close')}>
        <X size={16} aria-hidden="true" />
      </button>}
    </div>
  )
}
