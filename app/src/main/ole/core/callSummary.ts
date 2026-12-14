// Ole: a running summary of the call (#75), so live bullets and Ask keep what was discussed beyond the last few
// minutes. Updated in the background from the previous state and only the lines since, never blocking a turn.
// Structured (#82): the summary text, the questions raised and still open, and the commitments (who will do what),
// each marked done once the call shows it carried out (#158).
import { DIRECTIONS_MAX, steerLine } from './steer'
import { cleanCorrections, correctionsPart, correctMemory } from './corrections'
import type { ChatFn, TranscriptLine } from './bullets'
import type { OleAnswer, OleCallMemory, OleCommitment, OleCorrection, OleItemTime, OleStatement, OleTopic } from './types'
import { sameWords } from './itemTimes'
import { parseSince, TOPIC_TITLE_MAX, TOPICS_MAX, topicId } from './topics'
import { savedTiming } from './latency'

/**
 * how much new conversation triggers an update: 30 s toward #198's Live summary target. Each update sends only the
 * record so far and the lines since (never the whole call), so the shorter rhythm costs small requests
 */
export const SUMMARY_EVERY_MS = 30_000
/** the summary is kept to about this many characters */
export const SUMMARY_MAX = 1200
/** open questions and commitments kept, each (#82) */
export const LIST_MAX = 8
/** done commitments one update may push out to make room (#160) */
const EVICT_MAX = 3
/** an open question or a commitment is cut to this */
export const ITEM_MAX = 140
/** key statements kept (#198): the Live tab shows them all on one screen */
export const STATEMENTS_MAX = 6

export const SUMMARY_SYSTEM = [
  'You keep a running record of a live call for the user, who is on it.',
  'Given the record so far and the newest part of the conversation, reply with the updated record as JSON only:',
  '{"summary":"...","openQuestions":[{"text":"...","at":"m:ss"}],"answeredQuestions":[{"text":"...","at":"m:ss"}],"decisions":[{"text":"...","at":"m:ss"}],"commitments":[{"who":"...","what":"...","done":false}],"keyStatements":[{"who":"...","what":"...","at":"m:ss"}]}',
  '"at": for an item new in this update, the transcript time ([m:ss]) of the line where it was said. Leave it out for an item from the record so far, and never guess one.',
  '"summary": plain short lines, about 150 words at most. Keep topics discussed, decisions and names of things (products, features, numbers, dates). Drop small talk.',
  '"openQuestions": questions raised on the call that are still unanswered, each a short question of at most 10 words. Drop a question once it has been answered.',
  '"answeredQuestions": questions raised on the call that have since been answered, each one short line in the words it had as an open question. Return every earlier one.',
  '"decisions": what the people on the call agreed or decided (a choice made, a plan settled, a date fixed), each a short note of at most 10 words. Return every earlier decision, in the same words. Never a proposal or a wish that nobody agreed to.',
  '"commitments": what someone on the call said they will do. "who" is the person or side as the call names them ("Me" for the user), "what" one short line. Return every earlier commitment, in the same words. If the call clearly takes one back, return it with "withdrawn": true.',
  '"done": true only when the newest part of the call shows the commitment was actually carried out on the call (it was shown, sent, answered or done while everyone was there), otherwise false. Never guess and never mark one done because it was only discussed or promised again. A commitment already marked done stays done unless the conversation clearly reopens it. Return every earlier commitment with its done flag.',
  `"keyStatements": at most ${STATEMENTS_MAX} things said on the call that matter most for what happens next (a requirement, a constraint, a goal, a concern, a number or date they gave), each with "who" said it as the call names them ("Me" for the user) and "what", a terse note of at most 8 words in their sense, not a quote and not a sentence: no leading "They" or "The customer", since "who" already says it (for example "Quota limits block new model launches", "Built own gateway in Scala"). Keep earlier ones unless newer ones matter more. Never small talk, introductions, or who someone is or what their role is.`,
  `At most ${LIST_MAX} of each. Never invent anything; when the new part adds nothing, return the record unchanged.`,
].join('\n')

export const EMPTY_MEMORY: OleCallMemory = { summary: '', openQuestions: [], commitments: [] }

const clock = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }
const clip = (s: string, n: number) => s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`
const line = (v: unknown): string => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : ''
/** a list item's words: a plain string, or an object's "text" (a reply that gives each item its time) */
const itemText = (v: unknown): string => {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
  return clip(line(o ? o.text : v), ITEM_MAX)
}

function questions(v: unknown): string[] {
  const out: string[] = [], seen = new Set<string>()
  for (const item of v as unknown[]) {
    const q = itemText(item)
    if (!q || seen.has(q.toLowerCase())) continue
    seen.add(q.toLowerCase()); out.push(q)
    if (out.length === LIST_MAX) break
  }
  return out
}

function commitments(v: unknown): OleCommitment[] {
  const out: OleCommitment[] = [], seen = new Set<string>()
  for (const item of v as unknown[]) {
    const o = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : null
    const what = clip(line(o ? o.what : item), ITEM_MAX)
    if (!what) continue
    const who = clip(line(o?.who), 60)
    const key = `${who.toLowerCase()}|${what.toLowerCase()}`
    if (seen.has(key)) continue
    // only a real true is done (#158): a missing, string or other flag reads as open
    seen.add(key); out.push(o?.done === true ? { who, what, done: true } : { who, what })
    // the reply may run past the cap (old ones plus new); mergeCommitments applies the cap (#160)
    if (out.length === LIST_MAX * 2) break
  }
  return out
}

const callMs = (v: unknown): number | undefined => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined

/** decisions, answered questions or key statements from a reply, cleaned like the open questions (#198); a saved one keeps its time (#261) */
function statements(v: unknown[]): OleStatement[] {
  const out: OleStatement[] = [], seen = new Set<string>()
  for (const item of v) {
    const o = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : null
    const what = clip(line(o ? o.what : item), ITEM_MAX)
    if (!what || seen.has(what.toLowerCase())) continue
    const at = callMs(o?.at)
    seen.add(what.toLowerCase()); out.push({ who: clip(line(o?.who), 60), what, ...(at !== undefined ? { at } : {}) })
    if (out.length === STATEMENTS_MAX) break
  }
  return out
}

/**
 * The call's decisions across updates (#198), the way commitments are kept: an earlier decision the reply leaves out
 * is kept, never silently dropped; new ones follow in the reply's order; at the cap the newest additions give way.
 */
function mergeDecisions(reply: string[], previous: readonly string[]): string[] {
  const out = [...previous]
  const have = new Set(previous.map(sameWords))
  for (const d of reply) {
    if (out.length >= LIST_MAX) break
    if (have.has(sameWords(d))) continue
    have.add(sameWords(d)); out.push(d)
  }
  return out
}

/**
 * Questions answered so far (#198): the earlier ones and the reply's, never one that is still open; at the cap the
 * newest are kept. The reply says which were answered; a question merely missing from the open list is not assumed
 * answered (the model may have reworded it).
 */
function mergeAnswered(reply: string[] | null, previous: readonly string[], open: readonly string[]): string[] {
  const stillOpen = new Set(open.map(sameWords))
  const out: string[] = [], seen = new Set<string>()
  for (const q of [...previous, ...(reply ?? [])]) {
    const k = sameWords(q)
    if (!k || stillOpen.has(k) || seen.has(k)) continue
    seen.add(k); out.push(q)
  }
  return out.slice(-LIST_MAX)
}

/** the Live tab's lists on a record (#198), each only when it has something, so records without them read as before */
export function withNutshell(m: OleCallMemory, lists: { decisions?: string[]; answeredQuestions?: string[]; keyStatements?: OleStatement[] }): OleCallMemory {
  const { decisions: _d, answeredQuestions: _a, keyStatements: _k, ...rest } = m
  return {
    ...rest,
    ...(lists.decisions?.length ? { decisions: lists.decisions } : {}),
    ...(lists.answeredQuestions?.length ? { answeredQuestions: lists.answeredQuestions } : {}),
    ...(lists.keyStatements?.length ? { keyStatements: lists.keyStatements } : {}),
  }
}

/** the call times the update's transcript covers: its first and its last line's start, ms */
export type ItemWindow = { from: number; to: number }

/**
 * The times a reply gave its items ("at": "m:ss"), by their words: questions, decisions and key statements. A time
 * that is not m:ss is left out; whether it is believable is withItemTimes' call.
 */
export function replyTimes(content: string | null): Map<string, number> {
  const out = new Map<string, number>()
  let parsed: unknown
  try { parsed = JSON.parse((content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) } catch { return out }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out
  const o = parsed as Record<string, unknown>
  for (const [field, words] of [['openQuestions', 'text'], ['answeredQuestions', 'text'], ['decisions', 'text'], ['keyStatements', 'what']] as const) {
    for (const item of Array.isArray(o[field]) ? o[field] as unknown[] : []) {
      const t = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : null
      const at = parseSince(t?.at), k = t ? sameWords(clip(line(t[words]), ITEM_MAX)) : ''
      if (k && at !== null && !out.has(k)) out.set(k, at)
    }
  }
  return out
}

/**
 * When each item on the record first came up (#261): an item the previous record had keeps its time (an answered
 * question the one it was raised at, as an open question). One new in this update takes the time the reply gave it
 * (`said`) when that falls inside the transcript the update read, else the time of that transcript's last line: it
 * came up by then. Never the transcript's start, which on the first update is 0:00 however late it ran. A bare number
 * is a window of one time. An item the previous record had without a time (saved before #261) stays without one.
 * Matched by words, like mergeDecisions; the times kept are only those of items on the record.
 */
export function withItemTimes(m: OleCallMemory, previous: OleCallMemory, window: ItemWindow | number | undefined, said?: ReadonlyMap<string, number>): OleCallMemory {
  const win = typeof window === 'number' ? { from: window, to: window } : window
  // the prompt shows whole seconds, so a line at 2:10.6 reads "2:10": the window starts at its second
  const fresh = (k: string): number | undefined => {
    if (!win) return undefined
    const t = said?.get(k)
    return t !== undefined && t >= Math.floor(win.from / 1000) * 1000 && t <= win.to ? t : win.to
  }
  const times = (items: readonly string[], had: readonly string[], kept: readonly OleItemTime[] | undefined): OleItemTime[] => {
    const before = new Map<string, number>(), old = new Set(had.map(sameWords))
    for (const t of kept ?? []) if (!before.has(sameWords(t.text))) before.set(sameWords(t.text), t.at)
    const out: OleItemTime[] = [], seen = new Set<string>()
    for (const text of items) {
      const k = sameWords(text)
      if (!k || seen.has(k)) continue
      seen.add(k)
      const t = before.get(k) ?? (old.has(k) ? undefined : fresh(k))
      if (t !== undefined) out.push({ text, at: t })
    }
    return out
  }
  const { questionTimes: _q, decisionTimes: _d, ...rest } = m
  const questionTimes = times([...m.openQuestions, ...(m.answeredQuestions ?? [])], [...previous.openQuestions, ...(previous.answeredQuestions ?? [])], previous.questionTimes)
  const decisionTimes = times(m.decisions ?? [], previous.decisions ?? [], previous.decisionTimes)
  const keyStatements = m.keyStatements?.map(({ at: _a, ...k }) => {
    const p = previous.keyStatements?.find(x => sameWords(x.what) === sameWords(k.what))
    const t = p ? p.at : fresh(sameWords(k.what))
    return t === undefined ? k : { ...k, at: t }
  })
  return {
    ...rest,
    ...(keyStatements ? { keyStatements } : {}),
    ...(questionTimes.length ? { questionTimes } : {}),
    ...(decisionTimes.length ? { decisionTimes } : {}),
  }
}

/** the same commitment across updates: its words, case, spacing and punctuation aside (the model may name who differently) */
const sameWhat = (c: OleCommitment) => c.what.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/**
 * The reply's commitments against the previous ones (#158): a previous commitment the reply left out is kept as it
 * was, never silently dropped; one the reply carries without a done flag keeps its done (only an explicit false
 * reopens it). Under the cap, new commitments give way to kept ones.
 */
function mergeCommitments(reply: OleCommitment[], previous: OleCommitment[], raw: unknown[]): OleCommitment[] {
  const whoOf = (c: { who: string }) => c.who.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  // what the raw reply said about each item: an explicit done flag, and whether it was taken back (#160)
  const rawInfo = raw.map(item => {
    const o = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : null
    return o ? { who: whoOf({ who: line(o.who) }), what: sameWhat({ who: '', what: clip(line(o.what), ITEM_MAX) }), flagged: typeof o.done === 'boolean', withdrawn: o.withdrawn === true } : null
  }).filter((x): x is NonNullable<typeof x> => !!x)
  const infoFor = (c: OleCommitment) => rawInfo.find(r => r.what === sameWhat(c) && r.who === whoOf(c)) ?? rawInfo.find(r => r.what === sameWhat(c))
  // match by who and what; by what alone only when exactly one earlier commitment has those words (#160)
  const used = new Set<number>()
  const find = (c: OleCommitment): number => {
    const w = sameWhat(c), who = whoOf(c)
    if (who) { const i = previous.findIndex((p, j) => !used.has(j) && sameWhat(p) === w && whoOf(p) === who); if (i >= 0) return i }
    const same = previous.map((_, j) => j).filter(j => !used.has(j) && sameWhat(previous[j]) === w)
    return same.length === 1 ? same[0] : -1
  }
  // the reply's order, then what it left out
  const out: Array<{ c: OleCommitment; fresh: boolean }> = []
  for (const c of reply) {
    const info = infoFor(c)
    const i = find(c)
    if (i < 0) { if (!info?.withdrawn) out.push({ c, fresh: true }); continue }
    used.add(i)
    const prev = previous[i]
    // taking one back needs the same who and the same words: a near match never deletes a record (#160)
    if (info?.withdrawn) {
      if (whoOf(prev) === whoOf(c) && rawInfo.some(r => r.withdrawn && r.who === whoOf(prev) && r.what === sameWhat(prev))) continue
      out.push({ c: prev, fresh: false }); continue
    }
    // one the reply carries without a done flag keeps its done; only an explicit false reopens it (#158)
    out.push({ c: !info?.flagged && prev.done && !c.done ? { ...c, done: true } : c, fresh: false })
  }
  // a previous commitment the reply left out is kept as it was, never silently dropped (#158)
  for (let j = 0; j < previous.length; j++) if (!used.has(j)) out.push({ c: previous[j], fresh: false })
  // at the cap, done commitments (oldest first) make room for new ones before any open one is dropped (#160)
  // and only a few per update, so one reply can't sweep the record clean
  const freshCount = () => out.filter(o => o.fresh).length
  let evictions = EVICT_MAX
  while (out.length > LIST_MAX && freshCount() > 0 && evictions-- > 0) {
    const d = out.findIndex(o => !o.fresh && o.c.done)
    if (d < 0) break
    out.splice(d, 1)
  }
  // still over: the newest additions give way
  let room = LIST_MAX - out.filter(o => !o.fresh).length
  return out.filter(o => !o.fresh || room-- > 0).map(o => o.c)
}

/**
 * The model's reply as the call's record (#82), defensively: a field that is missing or the wrong shape keeps its
 * previous value, an empty list is a real answer (every question answered). null: not a JSON object at all.
 */
export function parseCallMemory(content: string | null, previous: OleCallMemory): OleCallMemory | null {
  const body = (content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  let parsed: unknown
  try { parsed = JSON.parse(body) } catch { return null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const o = parsed as Record<string, unknown>
  const summary = typeof o.summary === 'string' && o.summary.trim() ? o.summary.trim().slice(0, SUMMARY_MAX) : previous.summary
  const openQuestions = Array.isArray(o.openQuestions) ? questions(o.openQuestions) : previous.openQuestions
  // the Live tab's lists (#198), from the same reply: decisions kept like commitments, answered questions gathered,
  // key statements as the reply curates them (the earlier ones when it leaves the field out)
  return withNutshell({
    summary,
    openQuestions,
    commitments: Array.isArray(o.commitments) ? mergeCommitments(commitments(o.commitments), previous.commitments, o.commitments) : previous.commitments,
  }, {
    decisions: Array.isArray(o.decisions) ? mergeDecisions(questions(o.decisions), previous.decisions ?? []) : previous.decisions,
    answeredQuestions: mergeAnswered(Array.isArray(o.answeredQuestions) ? questions(o.answeredQuestions) : null, previous.answeredQuestions ?? [], openQuestions),
    keyStatements: Array.isArray(o.keyStatements) ? statements(o.keyStatements) : previous.keyStatements,
  })
}

/** a saved record read back from disk, or null when it is not one */
export function savedCallMemory(v: unknown): OleCallMemory | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  return {
    summary: typeof o.summary === 'string' ? o.summary.slice(0, SUMMARY_MAX) : '',
    openQuestions: Array.isArray(o.openQuestions) ? questions(o.openQuestions) : [],
    commitments: Array.isArray(o.commitments) ? commitments(o.commitments) : [],
    // the Live tab's lists (#198)
    ...(Array.isArray(o.decisions) && questions(o.decisions).length ? { decisions: questions(o.decisions) } : {}),
    ...(Array.isArray(o.answeredQuestions) && questions(o.answeredQuestions).length ? { answeredQuestions: questions(o.answeredQuestions) } : {}),
    ...(Array.isArray(o.keyStatements) && statements(o.keyStatements).length ? { keyStatements: statements(o.keyStatements) } : {}),
    // when each first came up (#261)
    ...(Array.isArray(o.questionTimes) && savedTimes(o.questionTimes, LIST_MAX * 2).length ? { questionTimes: savedTimes(o.questionTimes, LIST_MAX * 2) } : {}),
    ...(Array.isArray(o.decisionTimes) && savedTimes(o.decisionTimes, LIST_MAX).length ? { decisionTimes: savedTimes(o.decisionTimes, LIST_MAX) } : {}),
    ...(Array.isArray(o.directions) ? { directions: o.directions.map(d => steerLine(d)).filter(Boolean).slice(-DIRECTIONS_MAX) } : {}),
    // the person's fixes to the record (#185), so a later read and the after-call summary keep them
    ...(Array.isArray(o.corrections) ? { corrections: cleanCorrections(o.corrections) } : {}),
    ...(Array.isArray(o.topics) && savedTopics(o.topics).length ? { topics: savedTopics(o.topics) } : {}),
    // how fast Ole was on the call (#198)
    ...(savedTiming(o.timing) ? { timing: savedTiming(o.timing)! } : {}),
  }
}

/** saved item times (#261) read back: each with its words and a call time, at most `max` */
function savedTimes(v: unknown[], max: number): OleItemTime[] {
  const out: OleItemTime[] = []
  for (const item of v) {
    const t = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : null
    const text = t ? clip(line(t.text), ITEM_MAX) : '', at = callMs(t?.at)
    if (text && at !== undefined) out.push({ text, at })
    if (out.length === max) break
  }
  return out
}

/** a call's saved topics (#184) read back: each with a title, a time and its bullet ids, at most TOPICS_MAX (the newest) */
function savedTopics(v: unknown[]): OleTopic[] {
  const out: OleTopic[] = []
  for (const item of v) {
    const t = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : null
    const title = t ? clip(line(t.title), TOPIC_TITLE_MAX) : ''
    if (!title) continue
    const at = typeof t!.at === 'number' && Number.isFinite(t!.at) && t!.at >= 0 ? t!.at : 0
    const bulletIds = Array.isArray(t!.bulletIds) ? t!.bulletIds.filter((b): b is string => typeof b === 'string') : []
    out.push({ id: topicId(title), title, at, bulletIds })
  }
  return out.slice(-TOPICS_MAX)
}

export const isEmptyMemory = (m: OleCallMemory) => !m.summary.trim() && !m.openQuestions.length && !m.commitments.length && !m.decisions?.length && !m.keyStatements?.length && !m.directions?.length && !m.corrections?.length && !m.topics?.length

const commitmentLine = (c: OleCommitment) => c.who ? `${c.who}: ${c.what}` : c.what
const open = (m: OleCallMemory) => m.commitments.filter(c => !c.done)
const done = (m: OleCallMemory) => m.commitments.filter(c => c.done)

/** the record as the bullets and Ask prompts take it (#82): the summary text, then the short lists (done apart, #158) */
export function callMemoryText(m: OleCallMemory): string {
  const parts: string[] = []
  if (m.summary.trim()) parts.push(m.summary.trim())
  if (m.decisions?.length) parts.push(`Decisions:\n${m.decisions.map(d => `- ${d}`).join('\n')}`)
  if (m.openQuestions.length) parts.push(`Open questions:\n${m.openQuestions.map(q => `- ${q}`).join('\n')}`)
  if (open(m).length) parts.push(`Commitments:\n${open(m).map(c => `- ${commitmentLine(c)}`).join('\n')}`)
  if (done(m).length) parts.push(`Done during the call:\n${done(m).map(c => `- ${commitmentLine(c)}`).join('\n')}`)
  return parts.join('\n\n')
}

/** an answer worth keeping in the notes: answered, not the "couldn't find it" or a failure. The ok flag decides; an
 * answer saved before it existed is judged by its text, as it was then */
const answered = (a: OleAnswer) => !a.pending && !!a.text.trim() && (a.ok ?? !/^Couldn['’]t (?:find that|answer)\b/.test(a.text))

/** a question and an answer in the notes are cut to these */
export const NOTE_QUESTION_MAX = 200
export const NOTE_ANSWER_MAX = 300

/**
 * Call content as one line of the notes: line breaks flattened, markdown control at its start taken off (headings,
 * quotes, list markers, code fences) and no bold of its own, so what was said on the call can't forge the section's
 * own headings, lists or labels.
 */
export function noteItem(v: string, max?: number): string {
  let s = v.replace(/\s+/g, ' ').replace(/\*\*/g, '').replace(/`{3,}/g, '').trim()
  for (;;) {
    const next = s.replace(/^(?:#+(?=\s|$)|>+|[-*+](?=\s|$)|\d+[.)](?=\s|$)|`+)\s*/, '').trim()
    if (next === s) break
    s = next
  }
  return max ? clip(s, max) : s
}

/**
 * The "From Ole" notes section a finished call adds to the meeting's notes (#83): the running summary, open
 * questions, the commitments still open, those done during the call (#158, so next steps don't repeat them) and the
 * questions asked with their answers, oldest first. '' when there is nothing; an empty part is left out.
 */
export function fromOleNotes(m: OleCallMemory, answers: OleAnswer[] = []): string {
  const parts: string[] = []
  // every item from the call is one flat line (noteItem): only Ole writes this section's structure
  const summary = m.summary.split('\n').map(l => noteItem(l)).filter(Boolean)
  if (summary.length) parts.push(summary.join('\n'))
  const decided = (m.decisions ?? []).map(d => noteItem(d)).filter(Boolean)
  if (decided.length) parts.push(`**Decisions**\n${decided.map(d => `- ${d}`).join('\n')}`)
  const questions = m.openQuestions.map(q => noteItem(q)).filter(Boolean)
  if (questions.length) parts.push(`**Open questions**\n${questions.map(q => `- ${q}`).join('\n')}`)
  const flat = (cs: OleCommitment[]) => cs.map(c => ({ who: noteItem(c.who), what: noteItem(c.what) })).filter(c => c.what)
  const promised = flat(open(m)), kept = flat(done(m))
  if (promised.length) parts.push(`**Commitments**\n${promised.map(c => `- ${commitmentLine(c)}`).join('\n')}`)
  if (kept.length) parts.push(`**Done during the call**\n${kept.map(c => `- ${commitmentLine(c)}`).join('\n')}`)
  const asked = answers.filter(answered).sort((a, b) => a.at - b.at).map(a => ({ q: noteItem(a.question, NOTE_QUESTION_MAX), text: noteItem(a.text, NOTE_ANSWER_MAX), source: a.source ? noteItem(a.source) : '' })).filter(a => a.q && a.text)
  if (asked.length) parts.push(`**Asked during the call**\n${asked.map(a => `- ${a.q}: ${a.text}${a.source ? ` (${a.source})` : ''}`).join('\n')}`)
  // what the person told Ole during the call (#176)
  const told = (m.directions ?? []).map(d => noteItem(d)).filter(Boolean)
  if (told.length) parts.push(`**Direction given during the call**\n${told.map(d => `- ${d}`).join('\n')}`)
  // the person's fixes to Ole's record (#185): the transcript may still carry the wrong words, so the writer is told
  const fixed = (m.corrections ?? []).map(c => ({ find: noteItem(c.find), replace: noteItem(c.replace) })).filter(c => c.find && c.replace)
  if (fixed.length) parts.push(`**Corrections from the user (always apply)**\n${fixed.map(c => `- ${c.replace}, not ${c.find}`).join('\n')}`)
  return parts.length ? `## From Ole\n${parts.join('\n\n')}` : ''
}

export function createCallSummarizer(o: { chat: ChatFn; now?: () => number; everyMs?: number; onChange?: (m: OleCallMemory) => void
  /** the person's corrections this call (#185): in the prompt, and applied to every reply so a wrong name never comes back */
  corrections?: () => readonly OleCorrection[]
  /** an update landed (#198): the lines it covered, oldest first, for how long the summary took to catch up */
  onUpdated?: (covered: readonly TranscriptLine[]) => void }): {
  push(line: TranscriptLine): void
  /** the summary text with the open questions and commitments, for the prompts (#82) */
  summary(): string
  memory(): OleCallMemory
  /** replaces the record: a correction or its Undo (#185) */
  set(m: OleCallMemory): void
  /** lines not summarized yet that carry this speaker name take the corrected one (#185) */
  renameSpeaker(from: string, to: string): void
  stop(): void
} {
  const now = o.now ?? Date.now
  const every = o.everyMs ?? SUMMARY_EVERY_MS
  let pending: TranscriptLine[] = []
  let current: OleCallMemory = EMPTY_MEMORY
  let lastAt = now()
  let running = false, stopped = false

  const update = async () => {
    running = true
    const lines = pending
    pending = []
    lastAt = now()
    try {
      const before = current
      const reply = await o.chat({ messages: [
        { role: 'system', content: SUMMARY_SYSTEM },
        { role: 'user', content: [
          `Summary so far:\n${before.summary || '(none yet)'}`,
          `Open questions so far:\n${before.openQuestions.length ? before.openQuestions.map(q => `- ${q}`).join('\n') : '(none)'}`,
          // as JSON with the flag (#158), so the reply can carry each one back in the same words and shape
          `Commitments so far:\n${before.commitments.length ? JSON.stringify(before.commitments.map(c => ({ who: c.who, what: c.what, done: !!c.done }))) : '(none)'}`,
          // the Live tab's lists so far (#198), so the reply carries them forward instead of starting over
          `Answered questions so far:\n${before.answeredQuestions?.length ? before.answeredQuestions.map(q => `- ${q}`).join('\n') : '(none)'}`,
          `Decisions so far:\n${before.decisions?.length ? before.decisions.map(d => `- ${d}`).join('\n') : '(none)'}`,
          `Key statements so far:\n${before.keyStatements?.length ? JSON.stringify(before.keyStatements.map(k => ({ who: k.who, what: k.what }))) : '(none)'}`,
          `Newest part of the call:\n${lines.map(l => `[${clock(l.startMs)}] ${l.speaker}: ${l.text}`).join('\n')}`,
          correctionsPart(o.corrections?.()),
        ].filter(Boolean).join('\n\n') },
      ], response_format: { type: 'json_object' } })
      const parsed = parseCallMemory(reply.content, before)
      // not a record: keep the last one, and these lines go into the next update
      if (!parsed) throw new Error('unreadable summary')
      // the person's corrections win over the model, which may keep the old words from the transcript (#185)
      // each new item takes the call time the reply says it was said, inside this update's transcript, else that
      // transcript's last line (#261): near when it was said, never its start, which is 0:00 on the first update
      const window = lines.length ? { from: Math.min(...lines.map(l => l.startMs)), to: Math.max(...lines.map(l => l.startMs)) } : undefined
      const next = withItemTimes(correctMemory(parsed, o.corrections?.() ?? []).memory, before, window, replyTimes(reply.content))
      if (!stopped) { current = next; o.onChange?.(current); try { o.onUpdated?.(lines) } catch { /* measuring never breaks an update */ } }
    } catch {
      // a failed update keeps the last record; these lines are folded into the next one
      if (!stopped) pending = [...lines, ...pending].slice(-400)
    } finally {
      running = false
    }
  }

  return {
    push(line) {
      if (stopped || !line.text.trim()) return
      pending.push(line)
      if (pending.length > 400) pending.splice(0, pending.length - 400)
      if (!running && now() - lastAt >= every) void update()
    },
    summary: () => callMemoryText(current),
    memory: () => current,
    set(m) { if (stopped) return; current = m; o.onChange?.(current) },
    renameSpeaker(from, to) { pending = pending.map(l => l.speaker === from ? { ...l, speaker: to } : l) },
    stop() { stopped = true },
  }
}
