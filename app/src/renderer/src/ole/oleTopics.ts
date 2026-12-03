// Ole: the call's main topics on the note page (#184). Pure, so the grouping is tested without a DOM.
import type { OleBullet, OleTopic } from '../../../main/ole/core/types'

export type TopicGroup = { topic: OleTopic; bullets: OleBullet[] }

/**
 * The Live tab's earlier bullets under the call's topics (#184), in the topics' order (newest last): each topic with
 * the earlier bullets the last refresh put under it, newest first; the rest, newer bullets included, under Other.
 */
export function groupByTopic(earlier: readonly OleBullet[], topics: readonly OleTopic[]): { groups: TopicGroup[]; other: OleBullet[] } {
  const owner = new Map<string, string>()
  for (const t of topics) for (const id of t.bulletIds) if (!owner.has(id)) owner.set(id, t.id)
  const sorted = [...earlier].sort((a, b) => b.at - a.at)
  const groups = topics.map(topic => ({ topic, bullets: sorted.filter(b => owner.get(b.id) === topic.id) }))
  return { groups, other: sorted.filter(b => !owner.has(b.id) || !topics.some(t => t.id === owner.get(b.id))) }
}

/** the topics to show: [] when there are none yet, or the assistant couldn't make them (the section is left out) */
export const shownTopics = (topics: readonly OleTopic[] | undefined): OleTopic[] => (topics ?? []).filter(t => t.title.trim())
