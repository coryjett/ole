// Ole: the Live tab as the call in a nutshell so far (#198 part 2). One screen, no expanding sections and no feed of
// per-moment bullets: the topics so far with the time each came up, decisions, open questions (unanswered first), the
// commitments count (it opens the Commitments tab) and key statements by who said them. Everything comes from the
// running record the summary keeps up to date about every 30 s, so the page changes in place as the call goes.
import type { OleCommitment, OleStatement } from '../../../main/ole/core/types'
import type { OleLiveState } from '../../../shared/types'
import { callTime } from './oleTabs'
import { shownTopics } from './oleTopics'
import type { ReactNode } from 'react'

const heading = 'mb-1 text-[11px] font-semibold uppercase leading-[16px] tracking-wide'
const item = 'flex items-baseline gap-2 text-[13px] leading-[19px]'

/** the Commitments tab's button on the note page (Note.tsx gives it this id); the count opens it */
export const COMMITMENTS_TAB_ID = 'note-ole-commitments-tab'

/** opens the note's Commitments tab, the way clicking it does */
export function openCommitmentsTab(): void {
  try { (document.getElementById(COMMITMENTS_TAB_ID) as HTMLButtonElement | null)?.click() } catch { /* no note page here */ }
}

/** the commitments line (#198): how many are open and how many were done during the call */
export function commitmentsLine(commitments: readonly OleCommitment[]): string {
  const open = commitments.filter(c => !c.done).length, done = commitments.length - open
  if (!commitments.length) return 'No commitments yet'
  return `${open} open${done ? `, ${done} done` : ''}`
}

/** open questions, unanswered first, then those answered since (#198), each tagged */
export function questionsInOrder(open: readonly string[] = [], answered: readonly string[] = []): Array<{ text: string; answered: boolean }> {
  return [...open.map(text => ({ text, answered: false })), ...answered.map(text => ({ text, answered: true }))]
}

function Section({ id, title, children, empty }: { id: string; title: string; children: ReactNode[]; empty: string }) {
  return <section data-testid={`ole-nutshell-${id}`} aria-label={title} className="ole-call-card min-w-0">
    <p className={heading} style={{ color: 'var(--muted)' }}>{title}</p>
    {children.length ? <ul role="list" className="flex flex-col gap-1">{children}</ul>
      : <p className="text-[12px] leading-[17px]" style={{ color: 'var(--muted)' }}>{empty}</p>}
  </section>
}

const Who = ({ who }: { who: string }) => who ? <><span className="ole-who">{who}</span> </> : null

/** the call in a nutshell (#198): every section on one screen, each saying so when it has nothing yet */
export function OleNutshell({ state }: { state: OleLiveState }) {
  const topics = shownTopics(state.topics)
  const questions = questionsInOrder(state.openQuestions, state.answeredQuestions)
  const statements: OleStatement[] = state.keyStatements ?? []
  return <div data-testid="ole-nutshell" className="flex flex-col gap-2">
    <button data-testid="ole-nutshell-commitments" className="text-action self-start text-[12px]" onClick={openCommitmentsTab}
      title="Open the Commitments tab">Commitments: {commitmentsLine(state.commitments ?? [])}</button>
    <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))' }}>
      <Section id="topics" title="Topics so far" empty="None yet">
        {topics.map(t => <li key={t.id} data-testid="ole-nutshell-topic" className={item} dir="auto">
          <time className="shrink-0 tabular-nums text-[11px]" style={{ color: 'var(--muted)', minWidth: 34 }}>{callTime(t.at)}</time>
          <span className="min-w-0">{t.title}</span>
        </li>)}
      </Section>
      <Section id="decisions" title="Decisions" empty="None yet">
        {(state.decisions ?? []).map((d, i) => <li key={i} data-testid="ole-nutshell-decision" className={item} dir="auto"><span className="ole-mark" aria-hidden="true">✓</span><span className="min-w-0">{d}</span></li>)}
      </Section>
      <Section id="questions" title="Open questions" empty="None yet">
        {questions.map((q, i) => q.answered
          ? <li key={i} data-testid="ole-nutshell-answered" className={item} style={{ color: 'var(--muted)' }} dir="auto">
            <span className="ole-mark" aria-hidden="true">✓</span><span className="sr-only">Answered: </span><span className="min-w-0 line-through">{q.text}</span></li>
          : <li key={i} data-testid="ole-nutshell-question" className={item} dir="auto"><span className="ole-mark" aria-hidden="true">?</span><span className="min-w-0">{q.text}</span></li>)}
      </Section>
      <Section id="statements" title="Key statements" empty="None yet">
        {statements.map((k, i) => <li key={i} data-testid="ole-nutshell-statement" className={item} dir="auto"><span className="min-w-0"><Who who={k.who} />{k.what}</span></li>)}
      </Section>
    </div>
  </div>
}
