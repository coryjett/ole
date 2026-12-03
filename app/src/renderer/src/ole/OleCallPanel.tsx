// Ole: the call's side panel (#184), a second view of the same live state as the Live tab: Right now (the act bullets
// with pin, thumbs and notes, never "Earlier"), the call's main topics and its open questions. No transcript: the
// note's Transcript tab has it (#198). The Ask column shows it above its answers; the bottom dock of a narrow note
// shows Right now and Main topics only.
import type { OleTopic } from '../../../main/ole/core/types'
import type { OleLiveState } from '../../../shared/types'
import { oleChatAbout } from './oleAskDock'
import { OleBullets } from './OleBullets'
import { OleCallLists } from './OleCallLists'
import { callTime } from './oleTabs'
import { shownTopics } from './oleTopics'

const heading = 'mb-1.5 text-[11px] font-semibold uppercase leading-[16px] tracking-wide'

/** the call's main topics, newest last, each with the call time it first came up; nothing when there are none */
export function OleMainTopics({ topics }: { topics?: OleTopic[] }) {
  const shown = shownTopics(topics)
  if (!shown.length) return null
  return <section data-testid="ole-main-topics" aria-label="Main topics">
    <p className={heading} style={{ color: 'var(--muted)' }}>Main topics</p>
    <ol role="list" className="flex flex-col gap-1">
      {shown.map(t => <li key={t.id} data-testid="ole-main-topic" className="flex items-baseline gap-2 text-[13px] leading-[19px]" dir="auto">
        <span className="min-w-0 flex-1">{t.title}</span>
        <time className="shrink-0 tabular-nums text-[11px]" style={{ color: 'var(--muted)' }}>{callTime(t.at)}</time>
      </li>)}
    </ol>
  </section>
}

/**
 * What the call's side panel shows above Ask (#184), for this note's call only: Right now, Main topics, open
 * questions. compact (the bottom dock of a narrow note): Right now and Main topics only.
 * 📝 on a Right now card focuses the chat about that bullet (#185), exactly as on the Live tab.
 */
export function OleCallInsights({ state, meetingId, compact = false }: { state: OleLiveState; meetingId: string; compact?: boolean }) {
  if (state.meetingId !== meetingId) return null
  return <div data-testid={compact ? 'ole-dock-insights' : 'ole-call-insights'} className="flex flex-col gap-3">
    <OleBullets bullets={state.bullets} prepared={state.prepared} maxHeight="none" header={false} spotlight earlier={false}
      onPin={(id, on) => void window.yogurt.ole.pinBullet(id, on)} onRate={(id, r) => void window.yogurt.ole.rateBullet(id, r)}
      onNote={b => { oleChatAbout(meetingId, { id: b.id, text: b.text }) }} />
    <OleMainTopics topics={state.topics} />
    {!compact && <OleCallLists openQuestions={state.openQuestions} />}
  </div>
}
