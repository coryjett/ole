import type { WidgetView } from '../../../shared/types'
import { t } from '../../../shared/i18n'
import { Pause, Play } from './Icons'
import { LevelBars } from './LevelBars'
import { useRecordingTime } from './RecordingTime'
import { Swap } from './Swap'
import { useRecordingControls } from '../useRecordingControls'
import { MicToggle } from './MicToggle'
import { MicMenu } from './MicMenu'
import { RecordingAction } from './RecordingAction'
import { toasts } from './TrashToast'

export function RecordingReturn({ view, go, here, stop }: { view: WidgetView; go: (route: string) => void; here?: boolean; stop: (id: string, pointer: boolean) => void }) {
  const time = useRecordingTime(view)
  const controls = useRecordingControls(view.meetingId, true, !!view.paused)
  const pause = async () => {
    if (!await controls.togglePause()) toasts.add({ title: view.paused ? t("Couldn't resume the recording. Try again.") : t("Couldn't pause the recording. Try again.") })
  }
  return <div className="workspace-recording-link workspace-recorder no-drag" data-testid="rec-bar" data-paused={!!view.paused}>
    <button className="recorder-open" data-testid="recording-return" aria-current={here ? 'page' : undefined}
      aria-label={`${view.paused ? t('Paused') : t('Recording')}, ${time}`}
      title={here ? undefined : t('Open {title}', { title: view.title })} onClick={() => { if (!here) go(`/note/${view.meetingId}`) }}>
    <span className="recording-return-icon" aria-hidden="true">
      <LevelBars testId="note-wave" height={16} paused={view.paused} />
    </span>
    <time data-testid="note-elapsed" className="recording-return-time" aria-hidden="true">{time}</time>
    </button>
    <div className="note-recording-group" data-recording="true" role="group" aria-label={t('Meeting controls')}>
      <MicToggle id={view.meetingId} state={view.micState} paused={view.paused} />
      <RecordingAction data-testid="note-pause" disabled={controls.pausing} onClick={() => { void pause() }}
        label={view.paused ? t('Resume recording') : t('Pause recording')} className="note-record-action note-pause-action">
        <Swap show={view.paused ? 'play' : 'pause'} options={{ pause: <Pause size={14} fill="currentColor" strokeWidth={0} />, play: <Play size={14} fill="currentColor" strokeWidth={0} /> }} />
      </RecordingAction>
      <RecordingAction data-testid="note-stop" onClick={e => stop(view.meetingId, e.detail > 0)} label={t('Stop recording')} className="note-record-action note-finish-action" />
      <MicMenu recording paused={view.paused} placement="below" compact />
    </div>
  </div>
}
