// Ole: the call's side panel (#184), above the chat: Right now cards (#198 part 3: typed, actionable only, with pin,
// thumbs, note and Go deeper), then the chat itself (OleAsk.tsx). Main topics and open questions are on the Live tab
// (#198 part 2), so nothing shows twice; no transcript, the note's Transcript tab has it. The bottom dock of a narrow
// note shows the same cards.
import type { OleTopic } from '../../../main/ole/core/types'
import type { OleLiveState } from '../../../shared/types'
import { OleRightNow } from './OleRightNow'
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
 * What the call's side panel shows above the chat (#184), for this note's call only: the Right now cards (#198).
 * compact: the bottom dock of a narrow note, which shows the same cards.
 */
export function OleCallInsights({ state, meetingId, compact = false }: { state: OleLiveState; meetingId: string; compact?: boolean }) {
  if (state.meetingId !== meetingId) return null
  return <div data-testid={compact ? 'ole-dock-insights' : 'ole-call-insights'} className="flex flex-col gap-3">
    <OleRightNow bullets={state.bullets} meetingId={meetingId} callStartedAt={state.callStartedAt} />
  </div>
}
