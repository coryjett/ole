import { useEffect, useState } from 'react'
import { t } from '../../../shared/i18n'
import type { PreCallState } from '../../../shared/preCall'
import { TriangleAlert } from './Icons'
import { StartRecording } from './StartRecording'
import { RecordingAction } from './RecordingAction'

export function usePreCall(meetingId: string) {
  const [state, setState] = useState<PreCallState | null>(null)
  useEffect(() => {
    let alive = true, received = false
    const off = window.yogurt.preCall.onChange(value => { received = true; setState(value) })
    void window.yogurt.preCall.state().then(value => { if (alive && !received) setState(value) }).catch(() => {})
    return () => { alive = false; off() }
  }, [])
  return state?.meetingId === meetingId ? state : null
}

export function PreparedRecording({ state, starting, onStart, onCancel }: {
  state: PreCallState | null; starting: boolean; onStart(): void; onCancel(): void
}) {
  const [now, setNow] = useState(Date.now)
  const pending = state?.phase === 'countdown' || state?.phase === 'waiting'
  useEffect(() => {
    if (!pending || starting) return
    const update = () => setNow(Date.now())
    update()
    const timer = setInterval(update, 1000)
    window.addEventListener('focus', update)
    return () => { clearInterval(timer); window.removeEventListener('focus', update) }
  }, [pending, starting])
  const seconds = Math.max(0, Math.ceil(((state?.start ?? now) - now) / 1000))
  const reason = !starting && (state?.phase === 'changed' ? t('Calendar changed. Start manually.') : state?.phase === 'failed' ? t("Couldn't start automatically.") : null)
  const label = starting ? t('Starting…') : pending
    ? state.phase === 'waiting' || seconds === 0 ? t('Starts with call') : t('Starts in {time}', { time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` })
    : t('Start recording')
  const action = pending && !starting ? `${label}. ${t('Start now')}` : label
  return <StartRecording testId="note-start" primaryBusy={starting} primaryLabel={label} primaryAccessibleLabel={action}
    primaryTitle={pending && !starting ? t('Start now') : action} onPrimary={onStart} onCancelAutomatic={pending ? onCancel : undefined}
    notice={reason && <span data-testid={`pre-call-${state?.phase}`} role="status" aria-live="polite" className="pre-call-notice">
      <span className="pre-call-notice-copy">{reason}</span>
      <RecordingAction className="ghost-btn workspace-icon pre-call-warning" label={reason}><TriangleAlert size={14} aria-hidden="true" /></RecordingAction>
    </span>} />
}
