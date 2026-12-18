// Ole: the Live tab as the call in a nutshell so far (#198 part 2). One screen and no feed of per-moment bullets: the
// topics so far with the time each came up, decisions, open questions (the answered ones folded into one line), the
// commitments count (it opens the Commitments tab) and key statements by who said them. Each column is capped at a few
// items with "Show all" so a long call never pushes Key statements off the screen; each item shows the call time it came
// up (#261) when the record has one. Everything comes from the running record the summary keeps up to date about
// every 30 s, so the page changes in place as the call goes. An item that arrives during the call gets a fading
// highlight and a dot for at least 30 s and until it is seen, and its tile's header counts the unseen ones (0.1.6,
// OleNewItems.tsx).
import type { OleCommitment, OleStatement } from '../../../main/ole/core/types'
import type { OleLiveState } from '../../../shared/types'
import { timeOf } from '../../../main/ole/core/itemTimes'
import { callTime } from './oleTabs'
import { shownStatements, shownTopics } from './oleTopics'
import { useState, type ReactNode } from 'react'
import { NewChip, NewDot, useNewItem, useNewItems, type NewItemsView } from './OleNewItems'
import { textId } from './oleNewTracker'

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

/** the four tiles' grid: each column at least 240 px and at least half the width, so 2x2, or 1 column when narrow */
export const NUTSHELL_COLUMNS = 'repeat(auto-fit, minmax(max(240px, calc(50% - 4px)), 1fr))'

/** items a column shows before "Show all (N)" (#198): about five lines each keeps Key statements on screen */
export const NUTSHELL_CAP = 5

/**
 * What a capped column shows (#198). newest 'last' (chronological lists, newest at the bottom): the newest `cap`, so a
 * new item pushes the oldest out and the height stays put; 'first' (newest at the top): the first `cap`. Expanded or
 * within the cap, everything.
 */
export function cappedItems<T>(items: readonly T[], o: { expanded: boolean; newest: 'first' | 'last'; cap?: number }): { shown: T[]; hidden: number } {
  const cap = o.cap ?? NUTSHELL_CAP
  if (o.expanded || items.length <= cap) return { shown: [...items], hidden: 0 }
  return { shown: o.newest === 'last' ? items.slice(-cap) : items.slice(0, cap), hidden: items.length - cap }
}

/** the open questions newest first, and the answered ones apart (newest first) for the one "N answered" line (#198) */
export function questionsSplit(open: readonly string[] = [], answered: readonly string[] = []): { open: string[]; answered: string[] } {
  return { open: [...open].reverse(), answered: [...answered].reverse() }
}

/** the call has moved on enough that the Before you join strip folds by itself (#198): two sections have something */
export function callUnderway(state: Pick<OleLiveState, 'topics' | 'decisions' | 'openQuestions' | 'answeredQuestions' | 'keyStatements'>): boolean {
  const filled = [state.topics, state.decisions, [...(state.openQuestions ?? []), ...(state.answeredQuestions ?? [])], state.keyStatements].filter(l => (l?.length ?? 0) > 0)
  return filled.length >= 2
}

export type NutshellList = 'topics' | 'decisions' | 'questions' | 'answered' | 'statements'

/** a tile; fresh: how many of its items arrived and are not seen yet ("2 new" beside its title) */
function Section({ id, title, fresh = 0, children }: { id: string; title: string; fresh?: number; children: ReactNode }) {
  return <section data-testid={`ole-nutshell-${id}`} aria-label={title} className="ole-call-card min-w-0">
    <p className={`${heading} flex items-center gap-1.5`} style={{ color: 'var(--muted)' }}>{title}<NewChip n={fresh} testId={`ole-nutshell-${id}-new`} /></p>
    {children}
  </section>
}

/** a tile's list item with its new-item marks: the fading highlight, and the dot until it is seen or hovered */
function Item({ id, items, testId, className, style, children }: { id: string; items: NewItemsView; testId: string; className?: string; style?: React.CSSProperties; children: ReactNode }) {
  const n = useNewItem<HTMLLIElement>(id, items)
  return <li ref={n.ref} data-testid={testId} {...n.attrs} onMouseEnter={n.onHover} className={`${item} ole-new-host ${className ?? ''}`} style={style} dir="auto">
    {children}{n.unseen && <NewDot />}
  </li>
}

const None = ({ text = 'None yet' }: { text?: string }) => <p className="text-[12px] leading-[17px]" style={{ color: 'var(--muted)' }}>{text}</p>

/**
 * A column's list, capped at NUTSHELL_CAP items with "Show all (N)" (#198). Collapsed, each item is held to two lines
 * so the column's height stays put while items stream in; the full text is in its tooltip and in Show all.
 */
function Capped<T>({ id, items, newest, expanded, onToggle, render }: { id: string; items: readonly T[]; newest: 'first' | 'last'; expanded: boolean; onToggle: () => void
  render: (item: T, i: number, clamp: string) => ReactNode }) {
  const { shown, hidden } = cappedItems(items, { expanded, newest })
  const offset = newest === 'last' && !expanded ? items.length - shown.length : 0
  const listId = `ole-nutshell-${id}-list`
  const more = items.length > NUTSHELL_CAP
  return <>
    {/* items wrap in full: a narrow column cut them off at two lines; the summary prompt keeps them short instead */}
    <ul id={listId} role="list" className="flex flex-col gap-1">{shown.map((it, i) => render(it, i + offset, ''))}</ul>
    {more && <button data-testid={`ole-nutshell-${id}-more`} className="text-action text-[12px]" aria-expanded={expanded} aria-controls={listId} onClick={onToggle}>
      {expanded ? 'Show fewer' : `Show all (${items.length})`}{!expanded && <span className="sr-only">, {hidden} more</span>}</button>}
  </>
}

/** the call time an item came up, as the topics show it (#261); nothing for an item without one (a record from before it) */
const At = ({ at }: { at: number | undefined }) => at === undefined ? null
  : <time className="shrink-0 tabular-nums text-[11px]" style={{ color: 'var(--muted)', minWidth: 34 }}>{callTime(at)}</time>

/** a key statement's id: who said it and its words */
const statementId = (k: OleStatement) => `${textId(k.who)}\u0000${textId(k.what)}`

const Who = ({ who }: { who: string }) => who ? <><span className="ole-who">{who}</span> </> : null

/**
 * the call in a nutshell (#198): every section on one screen, each saying so when it has nothing yet. Each column
 * shows at most NUTSHELL_CAP items until "Show all"; open questions show only the unanswered ones, newest first, with
 * the answered ones folded into one "N answered" line. expanded: tests, which lists start expanded
 */
export function OleNutshell({ state, expanded: initial }: { state: OleLiveState; expanded?: Partial<Record<NutshellList, boolean>> }) {
  const [expanded, setExpanded] = useState<Partial<Record<NutshellList, boolean>>>(initial ?? {})
  const topics = shownTopics(state.topics)
  const decisions = state.decisions ?? []
  const questions = questionsSplit(state.openQuestions, state.answeredQuestions)
  // in call-time order, like the topics: in the tile and in Show all
  const statements: OleStatement[] = shownStatements(state.keyStatements)
  // what arrived since the tab first showed for this call, per tile, by id (a topic's) or by its words (0.1.6)
  const ids = { topics: topics.map(t => t.id), decisions: decisions.map(textId), questions: questions.open.map(textId), statements: statements.map(statementId) }
  const fresh = { topics: useNewItems(ids.topics), decisions: useNewItems(ids.decisions), questions: useNewItems(ids.questions), statements: useNewItems(ids.statements) }
  // opening Show all shows every item, so they count as seen, except those still within MIN_UNSEEN_MS: those keep their
  // dot until it is over, then clear about a second later if on screen with the window focused (useSeenOnView)
  const toggle = (k: NutshellList) => () => {
    if (!expanded[k] && k !== 'answered') fresh[k].seenAll(ids[k])
    setExpanded(e => ({ ...e, [k]: !e[k] }))
  }
  return <div data-testid="ole-nutshell" className="flex flex-col gap-2">
    <button data-testid="ole-nutshell-commitments" className="text-action self-start text-[12px]" onClick={openCommitmentsTab}
      title="Open the Commitments tab">Commitments: {commitmentsLine(state.commitments ?? [])}</button>
    {/* two columns (2x2), one when the column is narrower than two tiles: never three with Key statements alone below */}
    <div data-testid="ole-nutshell-tiles" className="grid gap-2" style={{ gridTemplateColumns: NUTSHELL_COLUMNS }}>
      <Section id="topics" title="Topics so far" fresh={fresh.topics.count(ids.topics)}>
        {topics.length ? <Capped id="topics" items={topics} newest="last" expanded={!!expanded.topics} onToggle={toggle('topics')} render={(t, _i, clamp) =>
          <Item key={t.id} id={t.id} items={fresh.topics} testId="ole-nutshell-topic">
            <At at={t.at} />
            <span className={`min-w-0 ${clamp}`} title={t.title}>{t.title}</span>
          </Item>} /> : <None />}
      </Section>
      <Section id="decisions" title="Decisions" fresh={fresh.decisions.count(ids.decisions)}>
        {decisions.length ? <Capped id="decisions" items={decisions} newest="last" expanded={!!expanded.decisions} onToggle={toggle('decisions')} render={(d, _i, clamp) =>
          <Item key={textId(d)} id={textId(d)} items={fresh.decisions} testId="ole-nutshell-decision"><At at={timeOf(state.decisionTimes, d)} /><span className="ole-mark" aria-hidden="true">✓</span><span className={`min-w-0 ${clamp}`} title={d}>{d}</span></Item>} />
          : <None />}
      </Section>
      <Section id="questions" title="Open questions" fresh={fresh.questions.count(ids.questions)}>
        {questions.open.length ? <Capped id="questions" items={questions.open} newest="first" expanded={!!expanded.questions} onToggle={toggle('questions')} render={(q, _i, clamp) =>
          <Item key={textId(q)} id={textId(q)} items={fresh.questions} testId="ole-nutshell-question"><At at={timeOf(state.questionTimes, q)} /><span className="ole-mark" aria-hidden="true">?</span><span className={`min-w-0 ${clamp}`} title={q}>{q}</span></Item>} />
          : <None text={questions.answered.length ? 'None open' : 'None yet'} />}
        {questions.answered.length > 0 && <>
          <button data-testid="ole-nutshell-answered-toggle" className="text-action text-[12px]" aria-expanded={!!expanded.answered} aria-controls="ole-nutshell-answered-list" onClick={toggle('answered')}>
            <span aria-hidden="true">{expanded.answered ? '▾' : '▸'}</span>&nbsp;{questions.answered.length} answered</button>
          {expanded.answered && <ul id="ole-nutshell-answered-list" role="list" className="flex flex-col gap-1">
            {questions.answered.map((q, i) => <li key={i} data-testid="ole-nutshell-answered" className={item} style={{ color: 'var(--muted)' }} dir="auto">
              <At at={timeOf(state.questionTimes, q)} /><span className="ole-mark" aria-hidden="true">✓</span><span className="sr-only">Answered: </span><span className="min-w-0 line-through">{q}</span></li>)}
          </ul>}
        </>}
      </Section>
      <Section id="statements" title="Key statements" fresh={fresh.statements.count(ids.statements)}>
        {statements.length ? <Capped id="statements" items={statements} newest="last" expanded={!!expanded.statements} onToggle={toggle('statements')} render={(k, _i, clamp) =>
          <Item key={statementId(k)} id={statementId(k)} items={fresh.statements} testId="ole-nutshell-statement"><At at={k.at} /><span className={`min-w-0 ${clamp}`} title={k.what}><Who who={k.who} />{k.what}</span></Item>} />
          : <None />}
      </Section>
    </div>
  </div>
}
