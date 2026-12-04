// Ole: the call's main topics on the note page (#184), the Live tab's first section (#198). Pure, so it is tested without a DOM.
import type { OleTopic } from '../../../main/ole/core/types'

/** the topics to show: [] when there are none yet, or the assistant couldn't make them */
export const shownTopics = (topics: readonly OleTopic[] | undefined): OleTopic[] => (topics ?? []).filter(t => t.title.trim())
