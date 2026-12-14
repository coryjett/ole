// Ole: the main topics of a live call (#184): a short list, up to TOPICS_MAX lines, of the themes covered so far,
// newest last, each with the call time it first came up and the bullets that belong to it. Updated in place (#198):
// a refresh sends the topics so far, the lines since the last refresh and only the bullets new since then, never the
// whole call, and the reply's bullets join the ones each topic already had. At most every 30 s of call time and only
// when there are new bullets. A failed refresh keeps the list and never shows an error.
import type { ChatFn, TranscriptLine } from './bullets'
import type { OleBullet, OleTopic } from './types'

/** at most one refresh this often (call time): 30 s, #198's target, since a refresh only sends what is new */
export const TOPICS_EVERY_MS = 30_000
/**
 * topics kept. Was 6 with the oldest kept at the cap, so an hour-long call froze on its first six topics (#198): the
 * model kept the earlier titles as told and a seventh, newest last, was cut. Now room for a long call, and at the cap
 * the newest are kept (parseTopics)
 */
export const TOPICS_MAX = 12
/** a topic's title is cut to this */
export const TOPIC_TITLE_MAX = 60
/** bullets offered to the model, newest kept */
const BULLETS_IN_PROMPT = 150
/** transcript lines since the last refresh offered to the model, newest kept */
const LINES_IN_PROMPT = 160

export const TOPICS_SYSTEM = [
  'You keep the list of the main topics of a live call for the user, who is on it.',
  'Given the topics so far, the call summary, the newest part of the conversation and the context bullets shown since the last update (each with an id), reply with JSON only:',
  '{"topics":[{"title":"...","since":"m:ss","bullets":["b1","b4"]}]}',
  `"topics": up to ${TOPICS_MAX} themes the call has covered so far, oldest first and newest last. A title is a short phrase of at most 6 words, like "Registry before governance" or "NDA before pricing". Keep an earlier title in the same words while it still fits.`,
  `When the newest part of the call moves to a theme not in the list, add it at the end, however long the call has run. When the list already has ${TOPICS_MAX}, fold the oldest related topics into one (keeping the earlier time) to make room; never drop the newest theme.`,
  '"since": when the topic first came up, the time ([m:ss]) of the transcript line where it did. Keep the earlier time for a topic already listed. Never 0:00 for a topic that only the summary mentions; give the line in the newest part where it comes up.',
  '"bullets": the ids of the new bullets that belong to the topic; the bullets a topic already has stay with it. A bullet goes under one topic at most; leave out bullets that fit none.',
  'Never invent anything.',
].join('\n')

const clock = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }
const line = (v: unknown): string => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''
const clip = (s: string, n: number) => s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`
/** a stable id from the title, so the UI keeps a topic open across refreshes that keep its words */
export const topicId = (title: string) => `t-${title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'topic'}`

/** "m:ss" (or "h:mm:ss") as call ms; null when it is not a time */
export function parseSince(v: unknown): number | null {
  const m = typeof v === 'string' ? /^\s*(?:(\d{1,2}):)?(\d{1,3}):(\d{2})\s*$/.exec(v) : null
  if (!m) return null
  const sec = Number(m[3])
  if (sec >= 60) return null
  return ((Number(m[1] ?? 0) * 60 + Number(m[2])) * 60 + sec) * 1000
}

/**
 * The model's reply as the topic list, defensively: unknown bullet ids are dropped, a bullet goes under its first
 * topic only, titles are cleaned and capped, at most TOPICS_MAX (the newest when the reply has more). A topic already
 * listed (same title) keeps its time. A new one takes its "since" only when that is believable: inside `lines`, the
 * call times of the first and the last transcript line this refresh offered, or the time of a topic already listed
 * (the model folding topics keeps the earlier time). A "since" the model took from the summary or the briefing comes
 * back as 0:00 however late the topic came up, so outside those it falls to the earliest of the topic's bullets, then
 * the last line's time, then `fallbackAt`. `lines` null: the refresh offered no lines, so no "since" is believed but
 * an earlier topic's; left out, every "since" is (a caller without lines). null: not a usable reply (not JSON, no
 * topics array, or no topic at all), so the previous list stays.
 */
export function parseTopics(content: string | null, o: { bullets: readonly OleBullet[]; previous: readonly OleTopic[]; startedAt: number; fallbackAt: number; lines?: { from: number; to: number } | null }): OleTopic[] | null {
  const body = (content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  let parsed: unknown
  try { parsed = JSON.parse(body) } catch { return null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const list = (parsed as Record<string, unknown>).topics
  if (!Array.isArray(list)) return null
  const known = new Map(o.bullets.map(b => [b.id, b]))
  // usable topics first, one per title; at the cap the newest (last) are kept, never the oldest only (#198)
  const ids = new Set<string>()
  const found: Array<{ id: string; title: string; t: Record<string, unknown> | null }> = []
  for (const item of list) {
    const t = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : null
    const title = clip(line(t ? t.title : item), TOPIC_TITLE_MAX)
    if (!title) continue
    const id = topicId(title)
    if (ids.has(id)) continue
    ids.add(id); found.push({ id, title, t })
  }
  const used = new Set<string>()
  const out: OleTopic[] = []
  for (const { id, title, t } of found.slice(-TOPICS_MAX)) {
    const bulletIds: string[] = []
    for (const b of Array.isArray(t?.bullets) ? t!.bullets as unknown[] : []) {
      if (typeof b !== 'string' || !known.has(b) || used.has(b)) continue
      used.add(b); bulletIds.push(b)
    }
    const earlier = o.previous.find(p => p.id === id)
    const firstBullet = bulletIds.map(b => known.get(b)!.at - o.startedAt).filter(ms => ms >= 0).sort((a, b) => a - b)[0]
    const at = earlier?.at ?? believable(parseSince(t?.since), o) ?? firstBullet ?? (o.lines ? o.lines.to : undefined) ?? o.fallbackAt
    out.push({ id, title, at, bulletIds })
  }
  return out.length ? out : null
}

/** whole seconds, as the prompt shows a time */
const second = (ms: number) => Math.floor(ms / 1000) * 1000

/** a topic's "since" when it is believable (parseTopics), as call ms; else null */
function believable(since: number | null, o: { previous: readonly OleTopic[]; lines?: { from: number; to: number } | null }): number | null {
  if (since === null) return null
  // a time the list already shows (the prompt prints whole seconds): that topic's own time
  const listed = o.previous.find(p => second(p.at) === since)
  if (listed) return listed.at
  if (o.lines === undefined) return since
  return o.lines && since >= second(o.lines.from) && since <= o.lines.to ? since : null
}

export type TopicTracker = {
  /** a transcript line of the call; may start a refresh */
  push(line: TranscriptLine): void
  /** the call's bullets changed; may start a refresh */
  bulletsChanged(): void
  topics(): OleTopic[]
  stop(): void
}

/**
 * The call's topics (#184). now: the clock the bullets are stamped with; startedAt: when the call started on it, so
 * the first refresh comes no sooner than everyMs into the call. bullets: the call's bullets as they are now;
 * summary: the running summary text, '' when none.
 */
/**
 * The reply's topics joined to the ones before (#198): a topic the reply keeps (same title) keeps its bullets, with the
 * new ones after them; a bullet stays under the first topic that has it.
 */
export function mergeTopics(next: readonly OleTopic[], previous: readonly OleTopic[]): OleTopic[] {
  const seen = new Set<string>()
  return next.map(t => {
    const before = previous.find(p => p.id === t.id)
    const ids = [...(before?.bulletIds ?? []), ...t.bulletIds].filter(id => !seen.has(id) && (seen.add(id), true))
    return { ...t, bulletIds: ids }
  })
}

export function createTopicTracker(o: { chat: ChatFn; bullets: () => readonly OleBullet[]; summary?: () => string; now?: () => number; startedAt?: number; everyMs?: number; onChange?: (topics: OleTopic[]) => void
  /** a refresh landed (#198): the lines it covered, oldest first */
  onRefreshed?: (covered: readonly TranscriptLine[]) => void }): TopicTracker {
  const now = o.now ?? Date.now
  const every = o.everyMs ?? TOPICS_EVERY_MS
  const startedAt = o.startedAt ?? now()
  let lastAt = startedAt
  let current: OleTopic[] = []
  /** bullets the last refresh saw */
  let seen = new Set<string>()
  let lines: TranscriptLine[] = []
  let running = false, stopped = false

  const due = () => {
    if (stopped || running || now() - lastAt < every) return false
    return o.bullets().some(b => !seen.has(b.id))
  }

  const refresh = async () => {
    running = true
    lastAt = now()
    const bullets = [...o.bullets()]
    const taken = lines, before = seen
    lines = []
    seen = new Set(bullets.map(b => b.id))
    try {
      // only the bullets new since the last refresh (#198): the earlier ones already sit under their topics
      const offered = [...bullets].filter(b => !before.has(b.id)).sort((a, b) => a.at - b.at).slice(-BULLETS_IN_PROMPT)
      const summary = (() => { try { return o.summary?.() ?? '' } catch { return '' } })()
      const reply = await o.chat({ messages: [
        { role: 'system', content: TOPICS_SYSTEM },
        { role: 'user', content: [
          `Topics so far:\n${current.length ? current.map(t => `- ${t.title} (since ${clock(t.at)})`).join('\n') : '(none yet)'}`,
          summary.trim() ? `The call so far (summary):\n${summary.trim()}` : '',
          `Newest part of the call:\n${taken.length ? taken.slice(-LINES_IN_PROMPT).map(l => `[${clock(l.startMs)}] ${l.speaker}: ${l.text}`).join('\n') : '(nothing new)'}`,
          `Bullets new since the last update:\n${offered.length ? offered.map(b => `- ${b.id}: ${clip(line(b.text), 200)}`).join('\n') : '(none)'}`,
        ].filter(Boolean).join('\n\n') },
      ], response_format: { type: 'json_object' } })
      // the lines this refresh offered bound a believable "since": one from the summary or the briefing reads 0:00
      const shown = taken.slice(-LINES_IN_PROMPT)
      const span = shown.length ? { from: shown[0].startMs, to: Math.max(...shown.map(l => l.startMs)) } : null
      const next = parseTopics(reply.content, { bullets, previous: current, startedAt, fallbackAt: Math.max(0, now() - startedAt), lines: span })
      if (!next) throw new Error('unreadable topics')
      if (!stopped) { current = mergeTopics(next, current); o.onChange?.(current); try { o.onRefreshed?.(taken) } catch { /* measuring never breaks a refresh */ } }
    } catch {
      // the list stays as it was, never an error card; these lines and bullets count again for the next refresh
      if (!stopped) { lines = [...taken, ...lines].slice(-400); seen = before }
    } finally {
      running = false
    }
  }

  return {
    push(l) {
      if (stopped || !l.text.trim()) return
      lines.push(l)
      if (lines.length > 400) lines.splice(0, lines.length - 400)
      if (due()) void refresh()
    },
    bulletsChanged() { if (due()) void refresh() },
    topics: () => current,
    stop() { stopped = true },
  }
}
