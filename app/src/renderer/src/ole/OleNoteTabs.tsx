// Ole on the note page as tabs beside Transcript and My notes (#108). During a call: Live (the "Before you join"
// strip and the call in a nutshell so far, #198: topics, decisions, open questions, the commitments count, key
// statements), Briefing and Commitments (#184), which a finished note keeps. Right now cards and the chat's answers
// are in the chat panel. Questions go to Ole's chat, the one place to type during a call
// (#185): a column on the right of a wide note (#148), else docked at the bottom (#122, OleAsk.tsx). A saved
// meeting has no Ole tabs but Commitments (#170, #184); its sources sit under the Summary (OleCallSources).
import { loudBullets } from '../../../main/ole/core/spotlight'
import { useEffect, useRef, useState } from 'react'
// Yogurt's own icon set (lucide-react left the app with Yogurt 0.3.11x): Live is the sound bars, Context a speech bubble
import { AudioLines as Radio, BookOpen, ListChecks, MessageCircle as MessageSquareText } from '../components/Icons'
import type { OleAnswer, OleBullet, OleCallMemory } from '../../../main/ole/core/types'
import type { OleLiveState } from '../../../shared/types'
import { BeforeYouJoinStrip, OleBriefing } from './OleBriefing'
import { OleCommitmentsView, openCommitments } from './OleCallLists'
import { callUnderway, OleNutshell } from './OleNutshell'
import { OlePanelHeader } from './OlePanel'
import { OleMainTopics } from './OleCallPanel'
import { OleCallSourcesView, OleExportReplay, OleSavedBulletsView } from './OleSavedBullets'
import { OleCallTimingView } from './OleCallTiming'
import { oleTabName, oleTabs, unseenCount, type OleTab } from './oleTabs'
export { goDeeper } from './OleRightNow'

type Saved = { meetingId: string; bullets: OleBullet[]; answers: OleAnswer[]; call: OleCallMemory | null; briefing: string }
/** openCommitments: the open ones of this note's call, live or saved, for the Commitments tab's label (#184) */
export type OleNote = { state: OleLiveState | null; saved: Saved | null; tabs: OleTab[]; unseen: number; openCommitments?: number }

const quiet = <T,>(read: (() => Promise<T>) | undefined, fallback: T): Promise<T> => {
  try { return read ? read().catch(() => fallback) : Promise.resolve(fallback) } catch { return Promise.resolve(fallback) }
}

/**
 * What the note page needs from Ole: the live state, what a saved meeting kept, which tabs exist, and how many
 * bullets came while Live wasn't shown (liveShown: the Live tab is the one on screen).
 */
export function useOleNote(id: string, recording: boolean, liveShown: boolean): OleNote {
  const [state, setState] = useState<OleLiveState | null>(null)
  useEffect(() => {
    const ole = window.yogurt?.ole
    if (!ole?.state) return
    let alive = true
    void quiet(() => ole.state(), null).then(s => { if (alive && s) setState(s) })
    const off = ole.onState?.(s => setState(s))
    return () => { alive = false; off?.() }
  }, [])
  const [saved, setSaved] = useState<Saved | null>(null)
  useEffect(() => {
    if (recording) return
    const ole = window.yogurt?.ole
    if (!ole) return
    let alive = true
    void Promise.all([
      quiet(ole.bullets && (() => ole.bullets(id)), [] as OleBullet[]),
      quiet(ole.answers && (() => ole.answers(id)), [] as OleAnswer[]),
      quiet(ole.call && (() => ole.call(id)), null as OleCallMemory | null),
      quiet(ole.briefing && (() => ole.briefing(id)), ''),
    ]).then(([bullets, answers, call, briefing]) => {
      if (alive) setSaved({ meetingId: id, bullets: bullets ?? [], answers: answers ?? [], call: call ?? null, briefing: briefing ?? '' })
    })
    return () => { alive = false }
  }, [id, recording])
  const seen = useRef<{ id: string; ids: Set<string> }>({ id, ids: new Set() })
  if (seen.current.id !== id) seen.current = { id, ids: new Set() }
  // only act bullets count toward the badge: background ones never call you back to Live (#172)
  const live = recording && state?.meetingId === id ? loudBullets(state.bullets) : []
  useEffect(() => { if (liveShown) for (const b of live) seen.current.ids.add(b.id) })
  const mine = saved?.meetingId === id ? saved : null
  const tabs = oleTabs(recording, mine && {
    bullets: mine.bullets.length, answers: mine.answers.length, briefing: !!mine.briefing.trim(),
    lists: (mine.call?.openQuestions.length ?? 0) + (mine.call?.commitments.length ?? 0), call: !!mine.call,
  })
  // only this note's call: during a call, another meeting's note never sees its bullets or briefing (#113)
  const mineState = recording && state?.meetingId === id ? state : null
  const commitmentsOpen = openCommitments(mineState ? mineState.commitments : recording ? [] : mine?.call?.commitments ?? [])
  return { state: mineState, saved: mine, tabs, unseen: liveShown ? 0 : unseenCount(live.map(b => b.id), seen.current.ids), openCommitments: commitmentsOpen }
}

const ICON = { live: Radio, briefing: BookOpen, context: MessageSquareText, commitments: ListChecks } as const

/** a tab's icon, name and, on Live, the count of bullets not seen yet; on Commitments, the count of open ones (#184) */
export function OleTabLabel({ tab, unseen = 0, count }: { tab: OleTab; unseen?: number; count?: number }) {
  const Icon = ICON[tab]
  return <>
    <Icon size={14} strokeWidth={1.75} aria-hidden="true" />{oleTabName(tab, count)}
    {unseen > 0 && <span data-testid="note-ole-live-badge" className="rounded-full px-1.5 text-[10px] leading-[16px] font-semibold"
      style={{ minWidth: 16, textAlign: 'center', background: 'var(--accent)', color: 'var(--bg)' }}>
      <span aria-hidden="true">{unseen > 99 ? '99+' : unseen}</span><span className="sr-only">, {unseen} new</span></span>}
  </>
}

/**
 * Live (#198 part 2): Prepare and its warnings, the strip (foldable, #198), what the person told Ole, and the call in a
 * nutshell so far, on one screen and updated in place. No per-moment bullets and no answers: those are the chat panel's (part 3).
 */
export function OleLiveTab({ state }: { state: OleLiveState }) {
  const text = state.prepared?.text ?? ''
  return <div data-testid="ole-live-tab" className="flex flex-col gap-2">
    <OlePanelHeader state={state} />
    {/* folds to one line once the call is underway, or as the person chose for this call (#198) */}
    {text && <BeforeYouJoinStrip text={text} fold={state.meetingId ? { meetingId: state.meetingId, underway: callUnderway(state) } : undefined} />}
    {/* what the person told Ole this call (#176), so it's clear what Ole is following */}
    {(state.directions?.length ?? 0) > 0 && <div data-testid="ole-directions" className="text-[12px] leading-[17px]" style={{ color: 'var(--muted)' }}>
      <span className="font-semibold">You told Ole:</span> {state.directions!.join(' · ')}</div>}
    <OleNutshell state={state} />
  </div>
}

function BriefingTab({ text, empty }: { text: string; empty: string }) {
  if (!text.trim()) return <p data-testid="ole-briefing-empty" className="settings-description">{empty}</p>
  return <OleBriefing key={text.length} text={text} defaultOpen maxHeight="none" />
}

/**
 * The tab panel for Ole's tabs. It stays mounted while another tab shows (hidden), so a half-typed question or
 * focus is kept, the way the transcript keeps its place. askColumn (the Ask column is shown beside it, #148) no longer
 * changes the Live tab: answers are only in the chat (#198).
 */
export function OleTabPanels({ tab, meetingId, recording, ole }: { tab: OleTab | null; meetingId: string; recording: boolean; ole: OleNote; askColumn?: boolean }) {
  const { state, saved } = ole
  const live = recording && !!state && state.meetingId === meetingId
  return <section data-testid="note-ole-panel" id="note-ole-panel" role="tabpanel" aria-labelledby={tab ? `note-ole-${tab}-tab` : undefined} hidden={!tab}
    className="note-content" style={{ overflowY: 'auto', overscrollBehavior: 'contain' }}>
    <div className="note-page-width" style={{ paddingBlock: '18px 40px' }}>
      {live && <>
        <div hidden={tab !== 'live'}><OleLiveTab state={state} /></div>
        <div hidden={tab !== 'briefing'}><BriefingTab text={state.prepared?.text ?? ''} empty="No briefing for this call yet. Ole picks up who it's with from the conversation; choose a name on the Live tab to prepare now." /></div>
        <div hidden={tab !== 'commitments'}><OleCommitmentsView commitments={state.commitments} /></div>
      </>}
      {!recording && saved && <>
        <div hidden={tab !== 'context'}>
          <OleSavedBulletsView bullets={saved.bullets} answers={saved.answers} call={saved.call} />
        </div>
        <div hidden={tab !== 'briefing'}><BriefingTab text={saved.briefing} empty="" /></div>
        <div hidden={tab !== 'commitments'}><OleCommitmentsView commitments={saved.call?.commitments ?? []} /></div>
        {/* a call Ole was part of can be exported for the replay tool (#70): under Context, or Briefing when that is all there is */}
        <div hidden={tab !== (ole.tabs.includes('context') ? 'context' : 'briefing')}><OleExportReplay meetingId={meetingId} /></div>
      </>}
    </div>
  </section>
}

/** Under the Summary after a call (#170): what Ole kept, with its sources, and Export for replay */
export function OleCallSources({ meetingId, ole }: { meetingId: string; ole: OleNote }) {
  const saved = ole.saved
  if (!saved || saved.meetingId !== meetingId) return null
  const exportable = !!saved.briefing.trim() || saved.bullets.length > 0 || saved.answers.length > 0 || !!saved.call
  // the call's main topics as they stood at the end (#184): there is no Live tab after the call (#170), so they sit here
  const topics = saved.call?.topics ?? []
  return <>
    {topics.length > 0 && <div data-testid="ole-final-topics" className="settings-group" style={{ padding: 12, margin: '24px 0 0' }}><OleMainTopics topics={topics} /></div>}
    <OleCallSourcesView meetingId={meetingId} bullets={saved.bullets} answers={saved.answers} exportable={exportable} />
    {/* how fast Ole was on this call (#198), folded away */}
    <OleCallTimingView timing={saved.call?.timing} />
  </>
}
