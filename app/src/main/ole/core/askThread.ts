// Ole: the call's chat as one conversation (0.1.8). Every question and answer of the call is a turn the next question
// reads as real chat history (user, then assistant), not as a block of text. The newest turns go whole within a
// character budget; older ones fold into a short digest of the conversation so nothing is dropped without a trace.
// A follow-up that leans on the conversation ("does it support that?", "what about Azure?") is rewritten into a
// question that stands alone before anything is looked up, so the lookups search for what it means; the answer is
// still to the question as asked. What earlier turns looked up is kept short and offered to the next turn. A request
// to rework the last answer ("shorten this", "talking points in order", "how should I say this") is answered from the
// conversation alone: no lookup, the last answer's sources kept.
// Pure apart from the one model call in resolveFollowUp; the session (session.ts) wires it.
import type { ChatFn, ChatMessage } from './bullets'
import type { OleAnswer, OleLooked } from './types'
import { usable } from './prefetch'
import { SLOW_RESULT } from './liveLookup'
import { withoutLinks } from './links'

/** characters of whole turns (questions and answers) sent with a new question, about 2k tokens */
export const THREAD_CHARS = 8_000
/** whole turns at most; older ones go into the digest */
export const THREAD_TURNS_MAX = 8
/** the newest turns always go whole, whatever their length */
export const THREAD_TURNS_MIN = 2
/** characters of the digest of older turns */
export const DIGEST_CHARS = 1_200
/** characters of earlier lookups offered to the next turn */
export const CARRIED_CHARS = 2_400
/** lookups kept per answer, and the characters of each one's excerpt */
export const LOOKED_PER_TURN = 3
export const LOOKED_EXCERPT = 300
/** a rewritten question is cut to this; the rewrite's reply is capped at this many tokens */
export const REWRITE_MAX = 300
export const REWRITE_TOKENS = 256
/** turns the rewrite reads (with the digest for anything older), and characters of each answer there */
const REWRITE_TURNS = 4
const REWRITE_ANSWER = 300
/** a question this short (in words) leans on the conversation */
const SHORT_WORDS = 3

/** one question and its answer, oldest first in a thread */
export type ThreadTurn = { question: string; answer: string; source?: string; url?: string; resolved?: string; looked?: OleLooked[] }

/** characters of a reworked answer (talking points need more room than an answer); its reply is capped at REWORK_TOKENS */
export const REWORK_MAX = 700
export const REWORK_TOKENS = 400

/** what a new question is sent with: whole turns (oldest first), the digest of older ones, earlier lookups */
export type AskThread = { turns: ThreadTurn[]; digest: string; carried: string; folded: number }

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
const cut = (s: string, n: number) => { const t = oneLine(s); return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t }
const firstSentence = (s: string, n: number) => { const t = oneLine(s); const m = t.match(/^.+?[.!?](?=\s|$)/); return cut(m ? m[0] : t, n) }

/**
 * The call's conversation before the answer `id` (answers come newest first): every settled question with an answer,
 * oldest first. Failed answers, answers still coming and a chat message that only took a note are not turns. With no
 * `id`, or one not in the list, every answer counts.
 */
export function threadOf(answers: readonly OleAnswer[], id?: string): ThreadTurn[] {
  const at = id === undefined ? -1 : answers.findIndex(a => a.id === id)
  return answers.slice(at + 1).filter(a => !a.pending && a.ok !== false && typeof a.text === 'string' && typeof a.question === 'string' && a.text.trim() && a.question.trim()).reverse().map(a => ({
    question: a.question, answer: a.text,
    ...(typeof a.source === 'string' && a.source ? { source: a.source } : {}), ...(typeof a.url === 'string' && a.url ? { url: a.url } : {}),
    ...(typeof a.resolved === 'string' && a.resolved.trim() ? { resolved: a.resolved } : {}),
    ...(lookedFrom(a.looked).length ? { looked: lookedFrom(a.looked) } : {}),
  }))
}

/** an answer's lookups as saved: well-formed entries only (a file from disk is read back as it is) */
function lookedFrom(v: unknown): OleLooked[] {
  if (!Array.isArray(v)) return []
  return v.filter((l): l is OleLooked => !!l && typeof l === 'object' && typeof l.source === 'string' && typeof l.excerpt === 'string'
    && (l.query === undefined || typeof l.query === 'string')).slice(0, LOOKED_PER_TURN)
}

const turnChars = (t: ThreadTurn) => t.question.length + t.answer.length + (t.source?.length ?? 0)

/**
 * The thread within its budget: the newest turns whole (always THREAD_TURNS_MIN of them, then more while they fit in
 * THREAD_CHARS, at most THREAD_TURNS_MAX), the older ones folded into the digest, one line each (the question and the
 * answer's first sentence), the newest of them kept when the digest runs over, with a count of the ones left out.
 * Earlier lookups: newest first, each source and query once, within CARRIED_CHARS.
 */
export function buildThread(turns: readonly ThreadTurn[], o: { chars?: number; max?: number; min?: number; digestChars?: number; carriedChars?: number } = {}): AskThread {
  const chars = o.chars ?? THREAD_CHARS, max = o.max ?? THREAD_TURNS_MAX, min = o.min ?? THREAD_TURNS_MIN
  let used = 0, whole = 0
  for (let i = turns.length - 1; i >= 0; i--) {
    const size = turnChars(turns[i])
    if (whole >= min && (whole >= max || used + size > chars)) break
    used += size; whole++
  }
  const older = turns.slice(0, turns.length - whole)
  return { turns: turns.slice(turns.length - whole), digest: digestOf(older, o.digestChars ?? DIGEST_CHARS), carried: carriedOf(turns, o.carriedChars ?? CARRIED_CHARS), folded: older.length }
}

/** the older turns as short lines, oldest first; the newest that fit, and how many were left out */
export function digestOf(older: readonly ThreadTurn[], max = DIGEST_CHARS): string {
  if (!older.length) return ''
  const lines = older.map(t => `- Asked: ${cut(t.question, 140)} Answered: ${firstSentence(t.answer, 160)}`)
  const kept: string[] = []
  let used = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    if (used + lines[i].length + 1 > max && kept.length) break
    kept.unshift(lines[i]); used += lines[i].length + 1
  }
  const left = lines.length - kept.length
  return [...(left ? [`- (${left} earlier ${left === 1 ? 'exchange' : 'exchanges'} not shown)`] : []), ...kept].join('\n')
}

/** what earlier turns looked up, newest first, each source and query once, within `max` characters */
export function carriedOf(turns: readonly ThreadTurn[], max = CARRIED_CHARS): string {
  const seen = new Set<string>()
  const lines: string[] = []
  let used = 0
  for (let i = turns.length - 1; i >= 0; i--) {
    for (const l of turns[i].looked ?? []) {
      const key = `${l.source}\0${l.query ?? ''}`.toLowerCase()
      if (seen.has(key) || !l.excerpt.trim()) continue
      seen.add(key)
      const line = `- ${l.source}${l.query ? ` (asked for: ${l.query})` : ''}: ${l.excerpt}`
      if (used + line.length + 1 > max) return lines.join('\n')
      lines.push(line); used += line.length + 1
    }
  }
  return lines.join('\n')
}

/** the whole turns as chat history: the question as asked, then the answer as the Ask model gives it (JSON) */
export function threadMessages(thread: AskThread | undefined): ChatMessage[] {
  return (thread?.turns ?? []).flatMap((t): ChatMessage[] => [
    { role: 'user', content: t.question },
    { role: 'assistant', content: JSON.stringify({ answer: t.answer, ...(t.source ? { source: t.source } : {}), ...(t.url ? { url: t.url } : {}) }) },
  ])
}

/** a question that starts by continuing the last one */
const LEADS = /^(?:and|but|or|so|also|plus|then|what about|how about|what of|same (?:for|with|on|in)|what if|why not|how so|really|ok(?:ay)?,)(?:\s|$|[?,])/i
/** an "it" or "there" that refers to nothing: "is it possible", "is there a way" */
const EMPTY_IT = /\b(?:is|was|isn['’]t|wasn['’]t|would|will|does|did) it (?:possible|true|accurate|correct|right|fair|ok|okay|worth|necessary|likely|safe|hard|easy|common|normal|known|documented)\b|\bit(?:['’]s| is) (?:possible|true|accurate|correct|known|documented|likely)\b|\b(?:is|are|was|were) there\b|\bthere (?:is|are|was|were)\b/gi
/** words that point back at the conversation */
const POINTERS = /\b(?:it|its|this|these|those|they|them|their|theirs|he|him|his|she|her|hers|former|latter)\b/i
/** "that" as a pointer: after a verb or a preposition, or ending the question ("does it support that?") */
const THAT = /\b(?:about|for|with|on|of|like|in|to|from|does|do|did|is|was|can|could|will|would|support|supports|use|uses|need|needs|cover|covers|handle|handles|mean|means|include|includes|cost|costs|fix|fixes|change|changes) that\b|\bthat\s*[?.!]*\s*$|^that\b/i

/**
 * Whether a question leans on the conversation and is rewritten before any lookup: there is a conversation, it is not
 * Go deeper (which names its subject), and it continues the last question ("and the cost?", "what about Azure?"),
 * points back at it ("does it support that?") or is too short to stand alone. A question that stands alone is never
 * rewritten, so it costs nothing extra.
 */
export function needsFollowUp(question: string, turns: readonly ThreadTurn[]): boolean {
  if (!turns.length) return false
  const q = oneLine(question)
  if (!q) return false
  if (LEADS.test(q)) return true
  if ((q.match(/[\p{L}\p{N}]+/gu) ?? []).length <= SHORT_WORDS) return true
  const rest = q.replace(EMPTY_IT, ' ')
  return POINTERS.test(rest) || THAT.test(rest)
}

/** the last answer, reworded or reformatted: only the form changes, so it needs nothing looked up */
const REWORK_SHORT = /^(?:(?:now |ok(?:ay)?,? |and )?(?:shorter|simpler|briefer|plainer|clearer|tl;?dr|one line|one sentence|in one line|in one sentence|as bullets|bullets|bullet points|as bullet points|talking points|as talking points|in order|step by step|in plain (?:english|words|language))[\s,.!?]*(?:please)?[\s.!?]*)$/i
const REWORK_VERB = /^(?:(?:can|could|would) you\s+|please\s+|now\s+)?(?:shorten|condense|rewrite|reword|rephrase|simplify|tighten|paraphrase|restate|trim)\b/i
const REWORK_INTO = /^(?:(?:can|could|would) you\s+|please\s+|now\s+)?(?:make|turn|put|format|give me|summari[sz]e|say|write)\s+(?:it|this|that|the (?:last )?answer|your (?:last )?answer|the above|that answer)\b/i
const REWORK_FORM = /\b(?:shorter|simpler|briefer|plainer|clearer|friendlier|more formal|less technical|bullets?|bullet points|talking points?|a list|in order|step by step|one line|one sentence|two lines|plain (?:english|words|language)|for (?:the |a )?(?:customer|client|buyer|exec(?:utive)?s?|them|slack|email))\b/i
const REWORK_SAY = /\bhow (?:should|would|do|can|could) i (?:say|put|phrase|word|explain|pitch|position) (?:this|that|it)\b|\b(?:say|put|explain|phrase) (?:it|this|that) (?:for|to) (?:the |a )?(?:customer|client|buyer|them|exec(?:utive)?s?)\b/i
/** asks for more than the last answer said: never a rework */
const REWORK_NOT = /\b(?:more|detail|details|deeper|why|source|sources|link|links|docs|example|examples|also|else|other|compare|versus|vs)\b/i

/**
 * Whether a question asks to rework the last answer (shorter, as talking points, for the customer) rather than ask
 * something new: a pattern list, so it costs nothing. Only with a conversation, and never when it asks for more
 * (detail, sources, an example): that needs a lookup. The follow-up rewrite can say so too (resolveFollowUp).
 */
export function isRework(question: string, turns: readonly ThreadTurn[]): boolean {
  if (!turns.length) return false
  const q = oneLine(question)
  if (!q || REWORK_NOT.test(q)) return false
  if (REWORK_SHORT.test(q) || REWORK_SAY.test(q)) return true
  if (REWORK_VERB.test(q)) return true
  return REWORK_INTO.test(q) && REWORK_FORM.test(q)
}

export const REWRITE_SYSTEM = [
  'You rewrite the latest question of a conversation so it can be understood on its own, for a search.',
  'Use the conversation to replace words like it, that, they or this with what they refer to, and to fill in what a short follow-up leaves out.',
  "Keep the question's meaning, and its own words where they already stand alone. Add nothing the conversation does not say. Do not answer it.",
  'If the latest question only asks to reword, shorten, reformat or restate the last answer, and needs no new fact, reply with the single word REWORK instead.',
  'Reply with the rewritten question only, on one line.',
].join('\n')

/** what the rewrite made of a follow-up: a question that stands alone, or a request to rework the last answer */
export type Resolved = { question: string } | { rework: true }

/**
 * The question rewritten to stand alone from the conversation, with one short model request (fast, its reply capped
 * at REWRITE_TOKENS), or `{ rework: true }` when the model says it only asks to rework the last answer. null when the
 * reply is empty or the same question, so the caller goes on with the question as asked. Stop rejects with the abort;
 * any other failure is null.
 */
export async function resolveFollowUp(o: { chat: ChatFn; question: string; thread: AskThread; signal?: AbortSignal }): Promise<Resolved | null> {
  const recent = o.thread.turns.slice(-REWRITE_TURNS)
  const parts: string[] = []
  if (o.thread.digest) parts.push(`Earlier in the conversation:\n${o.thread.digest}`)
  if (recent.length) parts.push(`The conversation so far:\n${recent.map(t => `Q: ${cut(t.resolved ?? t.question, REWRITE_MAX)}\nA: ${cut(t.answer, REWRITE_ANSWER)}`).join('\n')}`)
  parts.push(`Latest question: ${oneLine(o.question)}`)
  const messages: ChatMessage[] = [{ role: 'system', content: REWRITE_SYSTEM }, { role: 'user', content: parts.join('\n\n') }]
  let content: string | null
  try {
    content = (await o.chat({ messages, fast: true, maxTokens: REWRITE_TOKENS, ...(o.signal ? { signal: o.signal } : {}) })).content
  } catch (e) {
    if (o.signal?.aborted) throw e
    return null
  }
  o.signal?.throwIfAborted()
  const line = (content ?? '').split('\n').map(l => l.trim()).find(Boolean) ?? ''
  const clean = line.replace(/^(?:rewritten(?: question)?|question)\s*:\s*/i, '').replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '').trim()
  if (/^rework[.!]?$/i.test(clean)) return o.thread.turns.length ? { rework: true } : null
  const out = cut(clean, REWRITE_MAX)
  if (!out || out.toLowerCase() === oneLine(o.question).toLowerCase()) return null
  return { question: out }
}

export const REWORK_SYSTEM = [
  'You rework your last answer in this chat the way the user asks: shorter, as talking points, in order, in words for the customer, on one line.',
  'Use only what your answers in this chat already say. Add no fact, number, name or promise they do not contain, and drop nothing that changes the meaning; keep a "Don\'t promise:" line if there is one.',
  'Talking points or steps: one per line, each starting with "- ", in the order asked. Otherwise one to three short lines.',
  'Reply with JSON only: {"answer":"..."}. Never put a source or a web address in the answer.',
].join('\n')

/**
 * The last answer reworked as asked (0.1.8), from the conversation alone: one request with the thread as chat turns
 * and the instruction, its reply capped at REWORK_TOKENS; no tools, so nothing is looked up. The answer it reworks
 * keeps its sources (the caller copies them). An empty reply is no answer; Stop rejects with the abort.
 */
export async function reworkAnswer(o: { chat: ChatFn; instruction: string; thread: AskThread; signal?: AbortSignal }): Promise<string> {
  const messages: ChatMessage[] = [
    { role: 'system', content: o.thread.digest ? `${REWORK_SYSTEM}\n\nEarlier in this chat (older questions, in short):\n${o.thread.digest}` : REWORK_SYSTEM },
    ...threadMessages(o.thread),
    { role: 'user', content: `Rework your last answer: ${oneLine(o.instruction)}` },
  ]
  o.signal?.throwIfAborted()
  const reply = await o.chat({ messages, response_format: { type: 'json_object' }, maxTokens: REWORK_TOKENS, ...(o.signal ? { signal: o.signal } : {}) })
  o.signal?.throwIfAborted()
  let parsed: { answer?: unknown } = {}
  try { parsed = JSON.parse((reply.content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) } catch { /* plain text: taken as it is below */ }
  const text = typeof parsed.answer === 'string' ? parsed.answer : (reply.content ?? '').trim().startsWith('{') ? '' : reply.content ?? ''
  // structured links only (0.1.9): a rework's text carries no address; the answer it reworks keeps its checked link
  return withoutLinks(text).split('\n').map(l => l.trim()).filter(Boolean).join('\n').slice(0, REWORK_MAX)
}

/** a lookup as the session saw it: the tool, its server, the arguments it was asked with and what it answered */
export type LookupMade = { tool: string; server: string; argsJson: string; result: string }

/** what a query argument asked for: the first string value, short */
function queryOf(argsJson: string): string | undefined {
  try {
    const v: unknown = JSON.parse(argsJson)
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const s = Object.values(v as Record<string, unknown>).find((x): x is string => typeof x === 'string' && !!x.trim())
      return s ? cut(s, 120) : undefined
    }
  } catch { /* not JSON: nothing to show */ }
  return undefined
}

/**
 * An answer's lookups as kept with it (OleLooked): the ones that answered (never a failure, an empty result or a
 * source that was slow), each source and query once, at most LOOKED_PER_TURN, each excerpt LOOKED_EXCERPT characters
 */
export function lookedOf(made: readonly LookupMade[]): OleLooked[] {
  const out: OleLooked[] = []
  const seen = new Set<string>()
  for (const m of made) {
    const r = m.result.trim()
    if (!usable(r) || r === SLOW_RESULT || /^(?:lookup failed|not allowed:)/i.test(r)) continue
    const source = `${m.tool.replace(/_/g, ' ')} from ${m.server}`
    const query = queryOf(m.argsJson)
    const key = `${source}\0${query ?? ''}`.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ source, ...(query ? { query } : {}), excerpt: cut(r, LOOKED_EXCERPT) })
    if (out.length >= LOOKED_PER_TURN) break
  }
  return out
}
