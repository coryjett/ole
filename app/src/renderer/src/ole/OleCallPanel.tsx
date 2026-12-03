// Ole: the call's side panel (#184), a second view of the same live state as the Live tab: Right now (the act bullets
// with pin, thumbs and notes, never "Earlier"), the call's main topics, its open questions and the transcript, which
// collapses to one "Transcript" line remembered on this Mac. The Ask column shows it above its answers; the bottom
// dock of a narrow note shows Right now and Main topics only.
import { useEffect, useState } from 'react'
import type { OleBullet, OleTopic } from '../../../main/ole/core/types'
import type { OleLiveState } from '../../../shared/types'
import { OleBullets } from './OleBullets'
import { OleCallLists } from './OleCallLists'
import { callTime } from './oleTabs'
import { shownTopics } from './oleTopics'
import { lineWho, readPanelTranscriptCollapsed, withLine, writePanelTranscriptCollapsed, PANEL_TRANSCRIPT_LINES, type PanelLine } from './olePanelTranscript'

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

/** the transcript as the panel shows it: a "Transcript" header line that collapses it, and the newest lines */
export function OleTranscriptView({ lines, collapsed, onToggle }: { lines: readonly PanelLine[]; collapsed: boolean; onToggle: () => void }) {
  return <section data-testid="ole-panel-transcript" aria-label="Transcript">
    <button data-testid="ole-panel-transcript-toggle" aria-expanded={!collapsed} className={`${heading} flex w-full items-center justify-between text-left`} style={{ color: 'var(--muted)' }} onClick={onToggle}>
      <span>Transcript</span><span aria-hidden="true">{collapsed ? '+' : '−'}</span>
    </button>
    {!collapsed && (lines.length
      ? <ol data-testid="ole-panel-transcript-lines" role="list" className="flex flex-col gap-1">
        {lines.map((l, i) => <li key={`${l.startMs}-${i}`} data-testid="ole-panel-transcript-line" className="text-[12px] leading-[17px]" dir="auto">
          <span className="font-medium" style={{ color: 'var(--muted)' }}>{lineWho(l)}</span> {l.text}
        </li>)}
      </ol>
      : <p className="text-[12px]" style={{ color: 'var(--muted)' }}>Nothing heard yet.</p>)}
  </section>
}

/** the live transcript of this note's call, newest lines, as they are saved; initial: lines to start from (tests) */
export function OleLiveTranscript({ meetingId, initial = [] }: { meetingId: string; initial?: PanelLine[] }) {
  const [lines, setLines] = useState<PanelLine[]>(initial)
  const [collapsed, setCollapsed] = useState(() => readPanelTranscriptCollapsed())
  useEffect(() => {
    const t = window.yogurt?.transcript
    if (!t) return
    let alive = true
    const load = () => {
      try {
        void t.get(meetingId, { last: PANEL_TRANSCRIPT_LINES }).then(got => { if (alive) setLines(got.filter(l => l.text.trim()).slice(-PANEL_TRANSCRIPT_LINES)) }, () => {})
      } catch { /* the panel stays as it is */ }
    }
    load()
    const offSegment = t.onSegment?.(s => { if (s.meetingId === meetingId) setLines(was => withLine(was, s)) })
    const offSpeakers = t.onSpeakers?.(id => { if (id === meetingId) load() })
    return () => { alive = false; offSegment?.(); offSpeakers?.() }
  }, [meetingId])
  const toggle = () => setCollapsed(was => { writePanelTranscriptCollapsed(!was); return !was })
  return <OleTranscriptView lines={lines} collapsed={collapsed} onToggle={toggle} />
}

/**
 * What the call's side panel shows above Ask (#184), for this note's call only: Right now, Main topics, open
 * questions, the transcript. compact (the bottom dock of a narrow note): Right now and Main topics only.
 * addNote: a note on a bullet also goes to My notes, as on the Live tab (#174).
 */
export function OleCallInsights({ state, meetingId, compact = false, addNote, transcript }: { state: OleLiveState; meetingId: string; compact?: boolean
  addNote?: (text: string) => boolean
  /** transcript lines to start from (tests) */
  transcript?: PanelLine[] }) {
  if (state.meetingId !== meetingId) return null
  return <div data-testid={compact ? 'ole-dock-insights' : 'ole-call-insights'} className="flex flex-col gap-3">
    <OleBullets bullets={state.bullets} prepared={state.prepared} maxHeight="none" header={false} spotlight earlier={false}
      onPin={(id, on) => void window.yogurt.ole.pinBullet(id, on)} onRate={(id, r) => void window.yogurt.ole.rateBullet(id, r)}
      onNote={(b: OleBullet, text) => { void window.yogurt.ole.noteBullet(b.id, text); addNote?.(`${text} (re: ${b.text})`) }} />
    <OleMainTopics topics={state.topics} />
    {!compact && <OleCallLists openQuestions={state.openQuestions} />}
    {!compact && <OleLiveTranscript meetingId={meetingId} initial={transcript} />}
  </div>
}
