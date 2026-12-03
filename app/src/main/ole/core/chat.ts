// One chat box during a call (#185): the person asks, takes notes, corrects Ole or steers it in one place. A single
// model turn decides what a message is, with four local tools offered through the same function-calling path Ask
// uses (toOpenAiTools): answer (today's Ask), add_note, correct and direct. A message may use more than one.
import { DIRECTION_MAX, directionsPart, NOTE_MAX, steerLine } from './steer'
import { cleanCorrection, correctionsPart } from './corrections'
import { toOpenAiTools } from './tools'
import type { ChatFn, ChatMessage } from './bullets'
import type { OleCorrection, OleTool } from './types'

/** a chat message is cut to this */
export const CHAT_MAX = 500
/** a note taken from the chat is cut to this (My notes takes a line) */
export const CHAT_NOTE_MAX = 500
/** bullets shown to the router, newest first */
const BULLETS_IN_PROMPT = 8

export const CHAT_SYSTEM = [
  'You read one message the user typed into the chat while on a live call, and decide what to do with it by calling tools. Call at least one.',
  '- answer: the message asks something about the call, the briefing or their records. Pass the question.',
  '- add_note: the user wants something in their notes ("note that", "remember", "action item", or a plain statement to keep). Pass the note as they would write it, without "note that".',
  "- correct: Ole's record of this call (the summary, commitments, open questions or bullets below) has something wrong, often a misheard name. Pass the wrong words exactly as they appear in the record and the right ones. scope only when the user limits it.",
  '- direct: the user tells Ole how to help for the rest of the call ("focus on pricing", "they are on AWS"). Pass the direction, and reply: a short first-person confirmation, for example "I\'ll focus on pricing".',
  'A message may need more than one: "note that Dana owns the auth follow-up" is a note, plus a correction when the record calls Dana something else.',
  'Never invent a correction: only fix words that appear in the record.',
].join('\n')

const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[]): OleTool => ({
  name, serverId: 'ole', serverName: 'Ole', tool: name, description, parameters: { type: 'object', properties, required },
})

/** the local tools, shaped like the servers' tools so they go through the same path (tools.ts) */
export const CHAT_TOOLS: OleTool[] = [
  tool('answer', 'Answer a question about the call, the briefing or the user\'s records.', { question: { type: 'string' } }, ['question']),
  tool('add_note', "Add a line to the user's notes for this call.", { text: { type: 'string' } }, ['text']),
  tool('correct', "Fix wrong words in Ole's record of this call.", {
    find: { type: 'string', description: 'the wrong words, as they appear in the record' },
    replace: { type: 'string', description: 'the right words' },
    scope: { type: 'string', enum: ['summary', 'commitments', 'questions', 'bullets'], description: 'only when the user limits where' },
  }, ['find', 'replace']),
  tool('direct', 'A direction for how Ole helps for the rest of the call.', { text: { type: 'string' }, reply: { type: 'string', description: 'a short first-person confirmation' } }, ['text']),
]

/** what one message asks for; answer: the question, when it asks one */
export type Routed = { answer?: string; notes: string[]; corrections: OleCorrection[]; directions: Array<{ text: string; reply?: string }> }

const args = (json: string | undefined): Record<string, unknown> => {
  try { const v: unknown = JSON.parse(json?.trim() || '{}'); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {} } catch { return {} }
}

/**
 * The message's actions from one model turn. A reply with no tool call is a question, as Ask was before (#53); so
 * is a turn that fails, so a message is never lost.
 */
export async function routeMessage(o: {
  chat: ChatFn; message: string
  /** Ole's record of the call as the prompts take it (callMemoryText) */
  record?: string
  /** the live bullets, newest first, and the speaker names heard */
  bullets?: Array<{ text: string; heard?: string }>; speakers?: string[]
  corrections?: readonly OleCorrection[]; directions?: string[]
  signal?: AbortSignal
}): Promise<Routed> {
  const message = steerLine(o.message, CHAT_MAX)
  const parts: string[] = []
  if (o.record?.trim()) parts.push(`Ole's record of the call:\n${o.record.trim()}`)
  const bullets = (o.bullets ?? []).slice(0, BULLETS_IN_PROMPT)
  if (bullets.length) parts.push(`Ole's bullets (newest first):\n${bullets.map(b => `- ${b.text}${b.heard ? ` (heard: ${b.heard})` : ''}`).join('\n')}`)
  if (o.speakers?.length) parts.push(`Speakers on the call: ${o.speakers.join(', ')}`)
  const fixed = correctionsPart(o.corrections)
  if (fixed) parts.push(fixed)
  const steer = directionsPart(o.directions)
  if (steer) parts.push(steer)
  parts.push(`Message: ${message}`)
  const messages: ChatMessage[] = [{ role: 'system', content: CHAT_SYSTEM }, { role: 'user', content: parts.join('\n\n') }]
  const out: Routed = { notes: [], corrections: [], directions: [] }
  let calls: NonNullable<Awaited<ReturnType<ChatFn>>['tool_calls']> = []
  try {
    calls = (await o.chat({ messages, tools: toOpenAiTools(CHAT_TOOLS), ...(o.signal ? { signal: o.signal } : {}) })).tool_calls ?? []
  } catch (e) {
    if (o.signal?.aborted) throw e
    calls = []
  }
  for (const c of calls) {
    const a = args(c.function.arguments)
    if (c.function.name === 'answer') out.answer = steerLine(a.question, CHAT_MAX) || message
    else if (c.function.name === 'add_note') { const t = steerLine(a.text, CHAT_NOTE_MAX); if (t) out.notes.push(t) }
    else if (c.function.name === 'correct') { const fix = cleanCorrection(a); if (fix) out.corrections.push(fix) }
    else if (c.function.name === 'direct') {
      const t = steerLine(a.text, DIRECTION_MAX)
      const reply = steerLine(a.reply, NOTE_MAX)
      if (t) out.directions.push(reply ? { text: t, reply } : { text: t })
    }
  }
  // nothing usable: a question, as before
  if (!out.answer && !out.notes.length && !out.corrections.length && !out.directions.length) out.answer = message
  return out
}
