// Ole: the call's main topics on the note page (#184), the Live tab's first section (#198). Pure, so it is tested without a DOM.
import type { OleTopic } from '../../../main/ole/core/types'

/**
 * the topics to show, in call-time order: [] when there are none yet, or the assistant couldn't make them. The model
 * lists them oldest first, but a folded or re-added topic keeps its earlier time, so its order and its times can
 * disagree (a list read 00:04, 00:17, 00:04, 00:17); sorted by time, equal times keep the model's order
 */
export const shownTopics = (topics: readonly OleTopic[] | undefined): OleTopic[] =>
  (topics ?? []).filter(t => t.title.trim()).map((t, i) => ({ t, i })).sort((a, b) => a.t.at - b.t.at || a.i - b.i).map(x => x.t)
