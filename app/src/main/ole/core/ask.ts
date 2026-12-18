// Ole: a question typed during the call (#53), answered from the briefing, the last few minutes of the call and,
// when those lack it, one or two read-only lookups. The call's chat so far comes with it as conversation turns (0.1.8,
// askThread.ts), so a follow-up reads in the light of what was just asked and answered.
import { directionsPart } from './steer'
import { correctionsPart } from './corrections'
import type { OleCorrection, OleTool, PreparedContext } from './types'
import { toOpenAiTools } from './tools'
import type { CallToolFn, ChatFn, ChatMessage, TranscriptLine } from './bullets'
import { anonymityFor, callKey, contextMaterial, hasMatchedRecord, latestNotes, localPart, noRecordRule, readableSource, SOURCE_ANONYMITY } from './bullets'
import { anonymizeSourceLink } from './anonymize'
import { linkAndLabel, receivedUrls, withoutLinks } from './links'
import { threadMessages, type AskThread } from './askThread'

/** lookup rounds before the model must answer */
const TOOL_ROUNDS = 2
/** the last part of the call the model sees */
const RECENT_LINES = 40
export const ANSWER_MAX = 400
/** the "Don't promise:" line (0.1.8): what the question implied and the sources did not support, in a few words */
export const GAP_MAX = 160
export const GAP_LABEL = "Don't promise:"

/**
 * The model's `gap` as the answer's last line (0.1.8): one line, no web address, no label of its own, cut to GAP_MAX;
 * '' when the model marked none. Ole never writes one itself: it only shows what the model marked as unsupported.
 */
export function gapLine(gap: unknown): string {
  if (typeof gap !== 'string') return ''
  const g = gap.replace(/\s+/g, ' ').replace(/https?:\/\/\S+/gi, '').replace(/^\s*don['’]t promise\s*:?\s*/i, '').trim().replace(/^[-–•*]\s*/, '')
  if (!g || /^(?:none|n\/a|nothing|no gap)\.?$/i.test(g)) return ''
  return `${GAP_LABEL} ${g.length > GAP_MAX ? `${g.slice(0, GAP_MAX - 1).trimEnd()}…` : g}`
}
export const NO_ANSWER = "Couldn't find that in the briefing or your servers."

export const ASK_SYSTEM = [
  'You answer a question the user typed during a live call. They will read the answer mid-conversation.',
  'Reply with JSON only: {"answer":"...","gap":"...","source":"...","url":"..."}.',
  '"answer": the direct answer first, in one to three short lines the user can say on the call. No preamble, no advice unless asked, and never the source in it.',
  '"gap": only when the question implies something the briefing, the call and the lookups do not support (a capability the docs do not show, say): name that one thing in a few words, so the user does not promise it. Leave it out otherwise. It states no fact.',
  '"source": the record the answer came from, named the way the briefing or the tool result names it. "url": its web address exactly as given there; leave it out when there is none. Never make one up.',
  'Answer from the briefing and the call first; call a tool only when they lack the answer.',
  "Never put an organization's or person's name in a search of public documentation.",
  'Other organizations and people stay anonymous unless they are part of this meeting. Never invent facts: when you cannot find the answer, say so in the answer and leave source out.',
  SOURCE_ANONYMITY,
].join('\n')

/** with a conversation (0.1.8): how to read the turns before the last message */
export const ASK_THREAD_RULES = [
  'The messages before the last one are this call\'s chat so far: the questions the user asked and your answers. Read the new question as a follow-up to them: "it", "that" or "what about ..." refer to what was just discussed.',
  'An earlier answer is context, not a new source: a fact still has to come from the briefing, the call, a lookup or an earlier lookup listed below.',
].join('\n')

/**
 * What kind of failure an Ask was, for the log and the answer (#122): `timeout`, `network`, `http <status>` or
 * `error`. Never the message, which can carry a server's reply or the question.
 */
export function askErrorKind(e: unknown): string {
  // duck-typed, so a test that mocks the clients still gets a kind: OpenAIError carries `status`, McpError `kind`
  const f = (e ?? {}) as { name?: unknown; status?: unknown; kind?: unknown; message?: unknown }
  if (typeof f.status === 'number' && f.status > 0) return `http ${f.status}`
  if (f.name === 'McpError') return f.kind === 'timeout' ? 'timeout' : f.kind === 'unreachable' ? 'network' : f.kind === 'http' ? 'http' : 'error'
  if (f.name === 'TimeoutError') return 'timeout'
  // fetch rejects with a TypeError when the server can't be reached
  if (e instanceof TypeError && /fetch|network/i.test(String(f.message))) return 'network'
  return 'error'
}

const clock = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }

export async function answerQuestion(o: {
  chat: ChatFn; question: string; context: PreparedContext | null; lines: TranscriptLine[]; tools: OleTool[]; call: CallToolFn
  /** the running summary (#75) and the user's notes (#77) */
  summary?: string; notes?: string
  /**
   * the call's chat so far (0.1.8, askThread.ts): its newest turns go as chat history before the question, older ones
   * as a digest, and what they looked up is offered before any new lookup
   */
  thread?: AskThread
  /** the question rewritten from the conversation to stand alone (askThread.resolveFollowUp); the answer is to `question` */
  resolved?: string
  /** what the person told Ole this call (#176) */
  directions?: string[]
  /** the person's corrections to Ole's record this call (#185) */
  corrections?: readonly OleCorrection[]
  /** the enricher added sections to the briefing this call (#86), from the session's state */
  mentioned?: boolean
  /** the user pressed Stop (#122): every chat and lookup is cancelled, and answerQuestion rejects with the abort */
  signal?: AbortSignal
  /** what the lookup entry point found for this question (#198, finder.ts): local records, docs or servers, with where */
  found?: string
}): Promise<{ text: string; source?: string; url?: string; ok: boolean; looked?: Array<{ name: string; argsJson: string; result: string }> }> {
  // what doesn't change during the call first, so prompt caching covers it (#77)
  const stable = [o.context?.text ? `Briefing:\n${o.context.text}` : 'No briefing.']
  // the records fetched with the briefing (#198): read before any lookup
  const local = localPart(o.context)
  if (local) stable.push(local)
  if (!hasMatchedRecord(o.context)) stable.push(noRecordRule(o.mentioned))
  // a conversation (0.1.8): the parts above and the digest of older turns join the system message, the newest turns
  // follow as chat history, and the last message holds what changes with every question; roles alternate throughout
  const turns = threadMessages(o.thread)
  const digest = o.thread?.digest?.trim()
  const conversation = turns.length > 0 || !!digest
  if (digest) stable.push(`Earlier in this chat (older questions, in short):\n${digest}`)
  const parts = conversation ? [] : stable
  if (o.found?.trim()) parts.push(`Looked up for this question (cite the record or page each fact came from):\n${o.found.trim()}`)
  const carried = o.thread?.carried?.trim()
  if (carried) parts.push(`Looked up earlier in this chat (use these before looking up again; cite the record each fact came from):\n${carried}`)
  if (o.summary?.trim()) parts.push(`The call so far (summary):\n${o.summary.trim()}`)
  if (o.notes?.trim()) parts.push(`The user's notes so far:\n${latestNotes(o.notes)}`)
  const steer = directionsPart(o.directions)
  if (steer) parts.push(steer)
  const fixed = correctionsPart(o.corrections)
  if (fixed) parts.push(fixed)
  parts.push(o.lines.length ? `Recent lines (latest):\n${o.lines.slice(-RECENT_LINES).map(l => `[${clock(l.startMs)}] ${l.speaker}: ${l.text}`).join('\n')}` : 'Nothing said yet.')
  parts.push(`Question: ${o.question}`)
  if (o.resolved?.trim()) parts.push(`Read with the chat so far, it asks: ${o.resolved.trim()}`)
  const messages: ChatMessage[] = conversation
    ? [{ role: 'system', content: [ASK_SYSTEM, ASK_THREAD_RULES, ...stable].join('\n\n') }, ...turns, { role: 'user', content: parts.join('\n\n') }]
    : [{ role: 'system', content: ASK_SYSTEM }, { role: 'user', content: parts.join('\n\n') }]
  const looked: Array<{ name: string; argsJson: string; result: string }> = []
  const allowed = new Set(o.tools.map(t => t.name))
  const tools = o.tools.length ? { tools: toOpenAiTools(o.tools) } : {}
  const signal = o.signal ? { signal: o.signal } : {}
  o.signal?.throwIfAborted()
  let reply = await o.chat({ messages, ...tools, response_format: { type: 'json_object' }, ...signal })
  for (let round = 1; reply.tool_calls?.length; round++) {
    messages.push({ role: 'assistant', content: reply.content, tool_calls: reply.tool_calls })
    // a round's lookups run together (#80); the same call twice in one round reaches the server once
    const same = new Map<string, Promise<string>>()
    const results = await Promise.all(reply.tool_calls.map(c => {
      if (!allowed.has(c.function.name)) return 'not allowed: unknown tool'
      const args = c.function.arguments?.trim() || '{}'
      let key: string
      try { key = callKey(c.function.name, JSON.parse(args)) } catch { key = `${c.function.name} ${args}` }
      const running = same.get(key)
      if (running) return running
      let p: Promise<string>
      try { p = Promise.resolve(o.signal ? o.call(c.function.name, args, signal) : o.call(c.function.name, args)) } catch (e) { p = Promise.reject(e) }
      const result = p.catch(() => 'lookup failed')
      same.set(key, result)
      return result
    }))
    // a stopped question never turns failed lookups into an answer
    o.signal?.throwIfAborted()
    reply.tool_calls.forEach((c, i) => {
      messages.push({ role: 'tool', tool_call_id: c.id, content: results[i] })
      if (allowed.has(c.function.name)) looked.push({ name: c.function.name, argsJson: c.function.arguments?.trim() || '{}', result: results[i] })
    })
    // the last round offers no tools, so the model has to answer
    reply = await o.chat({ messages, ...(round < TOOL_ROUNDS ? tools : {}), response_format: { type: 'json_object' }, ...signal })
    if (round >= TOOL_ROUNDS) break
  }
  o.signal?.throwIfAborted()
  let parsed: { answer?: unknown; gap?: unknown; source?: unknown; url?: unknown } = {}
  try { parsed = JSON.parse((reply.content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) } catch { /* plain text or nothing: no answer */ }
  // structured links only (0.1.9): the answer's text carries no address; the link is the checked `url` field below
  const answered = typeof parsed.answer === 'string' ? withoutLinks(parsed.answer) : ''
  const said = answered ? answered.split('\n').map(l => l.trim()).filter(Boolean).join('\n').slice(0, ANSWER_MAX) : ''
  // the call-ready shape (0.1.8): the direct answer, then a "Don't promise:" line only when the model marked a gap
  const gap = said ? gapLine(parsed.gap) : ''
  const text = gap && !said.toLowerCase().includes(GAP_LABEL.toLowerCase()) ? `${said}\n${gap}` : said
  if (!text) return { text: NO_ANSWER, ok: false, ...(looked.length ? { looked } : {}) }
  const source = typeof parsed.source === 'string' && parsed.source.trim() ? readableSource(parsed.source.trim()).slice(0, 120) : undefined
  // a link is kept only if Ole received that exact address: models invent plausible URLs (#42, #107); a source that is
  // a bare web address becomes a short label taken from the link actually used (#102, #107)
  // an earlier turn's lookups and links count as received too (0.1.8): they came from a source during this call
  const earlierLinks = (o.thread?.turns ?? []).map(t => t.url ?? '').join('\n')
  const material = `${contextMaterial(o.context)}\n${o.found ?? ''}\n${carried ?? ''}\n${earlierLinks}\n${messages.filter(m => m.role === 'tool').map(m => m.content ?? '').join('\n')}`
  const linked = linkAndLabel(typeof parsed.url === 'string' ? parsed.url : undefined, source, receivedUrls(material))
  // the source names no organization but the meeting's own (#109)
  const lookedText = messages.filter(m => m.role === 'tool').map(m => m.content ?? '')
  const anon = linked.source ? anonymizeSourceLink(linked.source, linked.url, anonymityFor(o.context, [contextMaterial(o.context), o.found ?? '', carried ?? '', ...lookedText])) : { source: undefined, url: linked.url }
  const url = anon.url
  const shown = anon.source
  return { text, ...(shown ? { source: shown } : {}), ...(url ? { url } : {}), ok: true, ...(looked.length ? { looked } : {}) }
}
