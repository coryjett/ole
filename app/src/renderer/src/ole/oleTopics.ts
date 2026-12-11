// Ole: the call's main topics on the note page (#184), the Live tab's first section (#198). Pure, so it is tested without a DOM.
import type { OleStatement, OleTopic } from '../../../main/ole/core/types'

/**
 * the topics to show, in call-time order: [] when there are none yet, or the assistant couldn't make them. The model
 * lists them oldest first, but a folded or re-added topic keeps its earlier time, so its order and its times can
 * disagree (a list read 00:04, 00:17, 00:04, 00:17); sorted by time, equal times keep the model's order
 */
export const shownTopics = (topics: readonly OleTopic[] | undefined): OleTopic[] =>
  (topics ?? []).filter(t => t.title.trim()).map((t, i) => ({ t, i })).sort((a, b) => a.t.at - b.t.at || a.i - b.i).map(x => x.t)

/**
 * the key statements to show, in call-time order like the topics: the record can list a statement late (one it folded
 * or caught on a later pass keeps the time it was said), so a list read 01:51, 00:42, 00:00, 06:28. Sorted by time,
 * equal times keep the record's order; a statement without a time (a record from before times were kept) stays ahead
 * of the timed ones, in its order; blank ones are dropped
 */
export const shownStatements = (statements: readonly OleStatement[] | undefined): OleStatement[] =>
  (statements ?? []).filter(k => k.what.trim()).map((k, i) => ({ k, i }))
    .sort((a, b) => (a.k.at ?? -Infinity) - (b.k.at ?? -Infinity) || a.i - b.i).map(x => x.k)
