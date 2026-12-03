// Ole's tabs on the note page (#108): which exist, which one shows, the Live badge and the quick note. Pure, so it is
// tested without a DOM.
import type { WidgetView } from '../../../shared/types'

/** live, briefing and commitments during a call; commitments on a saved meeting Ole was part of (#184) */
export type OleTab = 'live' | 'briefing' | 'context' | 'commitments'
export type NoteTab = 'transcript' | 'notes' | OleTab

export const OLE_TABS: readonly OleTab[] = ['live', 'briefing', 'context', 'commitments']
export const isOleTab = (tab: string): tab is OleTab => (OLE_TABS as readonly string[]).includes(tab)

export const OLE_TAB_LABEL: Record<OleTab, string> = { live: 'Live', briefing: 'Briefing', context: 'Context', commitments: 'Commitments' }

/** a tab's name as shown; Commitments carries the count of open ones (#184), none when there are none */
export function oleTabName(tab: OleTab, count?: number): string {
  return tab === 'commitments' && count && count > 0 ? `${OLE_TAB_LABEL[tab]} (${count})` : OLE_TAB_LABEL[tab]
}

/** what Ole kept for a saved meeting; call: Ole kept a record of the call (#82), even an empty-listed one */
export type OleSavedParts = { bullets: number; answers: number; lists: number; briefing: boolean; call?: boolean }

/**
 * recording: Live, Briefing and Commitments (#184). After the call only Commitments, and only when Ole was part of the
 * call (bullets, answers or a call record): the note is otherwise Transcript, Summary and My notes (#170); what Ole
 * kept feeds the summary (#168) and its sources sit under it (OleCallSources)
 */
export function oleTabs(recording: boolean, saved: OleSavedParts | null): OleTab[] {
  if (recording) return ['live', 'briefing', 'commitments']
  return saved && (saved.bullets > 0 || saved.answers > 0 || saved.lists > 0 || saved.call) ? ['commitments'] : []
}

/** the tab to show for the one chosen: an Ole tab that isn't there now becomes its counterpart (live and context), else My notes */
export function fitTab(chosen: NoteTab, tabs: readonly OleTab[]): NoteTab {
  if (!isOleTab(chosen) || tabs.includes(chosen)) return chosen
  const twin = chosen === 'live' ? 'context' : chosen === 'context' ? 'live' : null
  return twin && tabs.includes(twin) ? twin : 'notes'
}

/** bullets that arrived while Live wasn't shown */
export function unseenCount(ids: readonly string[], seen: ReadonlySet<string>): number {
  let n = 0
  for (const id of ids) if (!seen.has(id)) n++
  return n
}

/** the call time on the recorder's clock, counting on from its last snapshot while it runs */
export function callElapsedMs(view: Pick<WidgetView, 'kind' | 'paused' | 'elapsedMs' | 'at'> | null, now: number): number {
  if (!view) return 0
  return Math.max(0, view.elapsedMs + (view.kind === 'recording' && !view.paused ? Math.max(0, now - view.at) : 0))
}

/** mm:ss; minutes keep counting past an hour (75:03) */
export function callTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/** My notes with `- [mm:ss] text` added as its last line; null when the text is empty (nothing to add) */
export function appendQuickNote(mine: string, text: string, elapsedMs: number): string | null {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return null
  const line = `- [${callTime(elapsedMs)}] ${clean}`
  if (!mine.trim()) return line
  return `${mine.replace(/\n+$/, '')}\n${line}`
}

/** the quick-note bar's keys: Enter adds (never Shift+Enter or mid-composition), Esc leaves the field */
export function quickNoteKey(e: { key: string; shiftKey?: boolean; isComposing?: boolean }): 'add' | 'leave' | null {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) return 'add'
  if (e.key === 'Escape') return 'leave'
  return null
}

/** a quick-note line: one starting with ">" is a direction for Ole (#176), anything else goes to My notes; null when empty */
export function quickNoteTarget(text: string): { steer: string } | { note: string } | null {
  const t = text.trim()
  if (t.startsWith('>')) { const d = t.slice(1).trim(); return d ? { steer: d } : null }
  return t ? { note: t } : null
}

/** what Ask stays under: the session cuts a question at this many characters */
export const DEEPER_QUESTION_MAX = 500

/**
 * "Go deeper" on a bullet (#177): the question sent to Ask, asking for the detail behind the bullet. Its source, when
 * it has one, tells Ole where to look first.
 */
export function deeperQuestion(b: { text: string; source?: string | null }): string {
  const text = b.text.replace(/\s+/g, ' ').trim().slice(0, 300)
  const where = b.source?.trim() ? ` It came from ${b.source.trim().slice(0, 120)}.` : ''
  return `Go deeper on: ${text}.${where} What is the detail behind it: the ticket, the docs, and how it was resolved?`.slice(0, DEEPER_QUESTION_MAX)
}
