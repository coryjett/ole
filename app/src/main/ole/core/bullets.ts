// Ole: live context bullets. Throttled model calls over the recent transcript and the prepared context.
import { directionsPart } from './steer'
import { correctBullet, correctionsPart } from './corrections'
import type { OleBullet, OleCardType, OleCorrection, OleTool, PreparedContext } from './types'
import { noteLine } from './meetingSource'
import { classifyFailure } from './replayFormat'
import { LIVE_TOOLS_MAX, pickLiveTools, toolChars, toOpenAiTools } from './tools'
import { createBulletStream } from './bulletStream'
import { linkAndLabel, receivedUrls } from './links'
import { anonymizeSourceLink, knownOrganisations, type AnonymityRules } from './anonymize'
import { LOCAL_HEADING, localRecordsText } from './prefetch'
import type { LookupKind } from './finder'

export type TranscriptLine = { speaker: string; text: string; startMs: number }
export type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } }
export type ChatMessage = { role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string }
/**
 * onDelta (#84): stream the answer, each content piece as it arrives. A ChatFn may ignore it and answer whole; the
 * reply it resolves with is the whole message either way. fast: a short live request that has to answer within
 * seconds (#198); the OpenAI chat sends reasoning_effort 'none' for it, tools or not. maxTokens (0.1.8): a cap on the
 * reply, for a request whose answer is one short line (Ask's follow-up rewrite); a ChatFn may ignore it.
 */
export type ChatFn = (req: { messages: ChatMessage[]; tools?: unknown[]; response_format?: unknown; onDelta?: (text: string) => void; signal?: AbortSignal; fast?: boolean; maxTokens?: number }) => Promise<{ content: string | null; tool_calls?: ToolCall[] }>
/**
 * opts.signal: the caller stopped waiting (#122, Ask's Stop). opts.quick (#198): a lookup a card is waiting on (a fast
 * turn's, a proactive one's): the live lookup gives a server the shorter budget (QUICK_TIMEOUT_MS) before the late path
 */
export type CallToolFn = (name: string, argsJson: string, opts?: { signal?: AbortSignal; quick?: boolean }) => Promise<string>
export type BulletsEngine = {
  /** early (#198): a line cut from live words before its final (earlyLines.ts); while they flow fast turns may come sooner */
  push(line: TranscriptLine, o?: { early?: boolean }): void; stop(): void; bullets(): OleBullet[]
  /**
   * a final line in place of the early lines cut from its live words (#198, earlyLines.ts): they leave the transcript the
   * turns read. When a turn already read them and they said most of the final, the final counts as read too; when one
   * of them brought a turn forward, the final does not do it again
   */
  replace(early: readonly TranscriptLine[], final: TranscriptLine): void
  /** pin (#54) or rate (#55) a bullet in place; null rating or false pin clears it. null: no such bullet */
  update(id: string, patch: { pinned?: boolean; rating?: 'up' | 'down' | null; note?: string }): OleBullet | null
  /** the last part of the call, for Ask (#53) */
  recent(): TranscriptLine[]
  /** every bullet through fn, in place (#185: a correction or its Undo); the list after it */
  edit(fn: (b: OleBullet) => OleBullet): OleBullet[]
  /** lines kept for the next turns that carry this speaker name take the corrected one (#185) */
  renameSpeaker(from: string, to: string): void
  /** a bullets turn is running now (#86: background lookups wait for it) */
  busy(): boolean
  /** what this call's lookups returned so far (#109: the enricher tells products from names with it) */
  lookedUp(): string
  /**
   * a card made outside a bullets turn (#198 part 4: a proactive lookup), on top of the list like a turn's own, so pin,
   * rate, notes, corrections, topics and saving treat it as any bullet; later turns see it and do not repeat it.
   * false when it was not added (stopped, or that id is there already)
   */
  add(b: OleBullet): boolean
}
/** what the person rated on earlier calls (#55) */
export type BulletFeedback = { useful: string[]; notUseful: string[] }

const WINDOW_MS = 180_000
/** lines already covered by an earlier turn that go with the new ones, for context (#198): at most this far back and this many */
export const CONTEXT_MS = 60_000
export const CONTEXT_LINES = 12
const TOOL_ROUNDS = 2
const PREVIOUS_IN_PROMPT = 30
const MAX_LINES = 2000
/** a final whose early lines a turn read counts as read when they said this share of its words (#198) */
export const EARLY_READ_SHARE = 0.8
const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length
/** lookup results kept per call (#74); each is already capped by the tool runner */
const MAX_KEPT_RESULTS = 60
export const EARLIER_LOOKUP = '(looked up earlier in this call)'

/** Lines from the last `windowMs` before the newest line. */
export function recentWindow(lines: TranscriptLine[], windowMs = WINDOW_MS): TranscriptLine[] {
  const last = lines.at(-1)
  return last ? lines.filter(l => l.startMs >= last.startMs - windowMs) : []
}

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** sources follow the bullet text's anonymity rule (#109); Ole also enforces it after the fact (anonymize.ts) */
export const SOURCE_ANONYMITY = 'Sources follow the same rule: a "source" names an organization only if it is part of this meeting; any other organization is described by kind and size there too, for example "call records: a large financial services company".'

export const BULLETS_SYSTEM = [
  'You help the user during a live call by surfacing short context bullets they can glance at.',
  'Reply with JSON only: {"bullets":[{"text":"...","source":"...","heard":"...","quote":"...","act":true,"type":"asked"}]}.',
  '"act": true only when the bullet is actionable for the user right now: it changes what they should say next because it answers a question just asked, flags a risk or blocker, contradicts something just said, or is an open issue on the topic being discussed. Leave it out for useful background.',
  '"type", with "act" only: "asked" only when the other side asked a question in the new part of this call\'s transcript and this is the answer or where to find it (a question from a past call is never "asked"); "say" for a fact, proof point or doc worth saying at this moment; "watch" for a competitor mention, an objection, a risk or a promise just made; "next" for a gap in what we know about them that the user should ask about next.',
  '"url": the source\'s web address exactly as it appears in the prepared context or a tool result (an issue, docs page, tracker or record); leave it out when there is none. Never make one up.',
  '"heard": the few words from the conversation this bullet answers, copied exactly (under 12 words). "quote": a short excerpt copied exactly from the prepared context or tool result the fact came from (under 25 words).',
  'Give 0 to 2 NEW bullets. Fewer is better: only what the people on the call do not already know.',
  'Each bullet is a headline the user can read mid-sentence: 10 words at most, the fact first, no advice verbs (assess, consider, relate, connect, note that). Good: "Same 429s at a fintech, fixed in 2.3". Bad: "Consider relating the rate limiting discussion to the earlier fintech case". Detail belongs in heard and quote.',
  'Never restate, summarise or comment on what is being said in the call; the user just heard it. "Transcript" is never a source.',
  'A bullet states a fact from a record: what was asked, decided or promised, a number, a date, a status. A record\'s title or name alone (a past call\'s title and date, a document\'s name) is never a bullet; when a past call or record matters, say what in it matters now.',
  'Scheduling and availability from other calls (a hard stop, someone being out, a reschedule, time zones, meeting times) are never bullets.',
  'An email\'s reply header ("On <date> <name> wrote:", "From: ... Sent: ..."), a quoted line ("> ...") and an email address are never a bullet or part of one; say what the message itself says.',
  'Write the fact as a whole short line; never copy an excerpt that a search cut mid-sentence, and never start or end a bullet with "...".',
  'Every bullet must cite the record its fact came from, the way the prepared context or the tool result names it, for example "ticket #4821", "call notes, 12 Nov", "issue #412" or "product docs". Copy the source the prepared context gives for that fact. A section heading of the prepared context (such as "Who" or "Open items"), "prepared context" and a bare tool name are never sources. With no real source, give no bullet. Never invent facts.',
  'Never repeat or rephrase an earlier bullet.',
  'Other organizations and people the tools mention stay anonymous unless they are part of this meeting: describe them by kind and size, for example "a large financial services company".',
  SOURCE_ANONYMITY,
  'Answer from the prepared context first. You may call the provided tools for facts the prepared context lacks, such as how a similar case went elsewhere, or a product or topic with no notes. Lookups are limited, so call a tool only for a real gap.',
  "Never put an organization's or person's name in a search of public documentation.",
  'When nothing useful applies, reply {"bullets":[]}.',
  // the moments the string rules missed (#198 part 4): Ole looks them up itself, so no extra model call per line
  'After "bullets" you may add "moments": at most 2 things said in the new part that Ole should look up for the user and that a plain keyword match would miss (a product or feature described in other words, a question asked without a question mark, a competitor named without "versus", a bug report): [{"kind":"product","subject":"...","heard":"..."}]. "kind" is one of product, competitor, question, ticket, person. "subject": 2 to 6 words naming what to look up, never an email or web address. "heard": the words said, copied exactly (under 12 words). Leave it out when there is nothing.',
].join('\n')

/** what a briefing says when nothing in the tools matches the call (#57, #71); prepare.ts writes these lines (older wording kept) */
const NO_RECORD_LINES = [/^no (?:matching record|customer account) for this call\b/i, /^couldn['’]t match this call to a meeting or (?:record|account)\b/i]

/** the heading of a section added to the briefing during the call (#86) */
export const MENTIONED_HEADING = '## Mentioned during the call:'

/** the briefing as Prepare wrote it, without the sections added during the call (#86) */
export function preparedPart(text: string): string {
  const at = text.indexOf(MENTIONED_HEADING)
  return at === -1 ? text : text.slice(0, at)
}

/** the call matched a record: a briefing exists and did not say it found none (#57); sections added mid-call don't count (#86) */
export function hasMatchedRecord(context: PreparedContext | null): boolean {
  const first = preparedPart(context?.text ?? '').trim().split('\n')[0]?.trim() ?? ''
  return !!first && !NO_RECORD_LINES.some(r => r.test(first))
}

/**
 * What Ole has for a call (#198): the briefing and the local records fetched with it. Quotes, links and the
 * organizations a source may not name are checked against this.
 */
export function contextMaterial(context: PreparedContext | null): string {
  return [context?.text ?? '', localRecordsText(context?.local)].filter(Boolean).join('\n')
}

/** the local records as a prompt section (#198), only on a call that matched a record; '' when there are none */
export function localPart(context: PreparedContext | null): string {
  if (!hasMatchedRecord(context)) return ''
  const text = localRecordsText(context?.local)
  return text ? `${LOCAL_HEADING}:\n${text}` : ''
}

export const NO_RECORD_RULE = 'Nothing in the tools matches this call. Give general facts only: documentation, known issues, how something works, and patterns seen across many records, generalized and anonymized (for example "a common pattern among fintech startups"). Never details from one organization\'s or person\'s records.'
/** on such a call, the sections looked up for names the other side said (#86) may still be used */
export const MENTIONED_RULE = 'Exception: a briefing section headed "Mentioned during the call" was looked up for a name said on this call; its facts may be used, with their sources.'
/**
 * The rule for a call with no matching record. The exception comes only from trusted state: the session says the
 * enricher added sections (#86), never because the briefing's text happens to contain the heading.
 */
export function noRecordRule(mentioned = false): string {
  return mentioned ? `${NO_RECORD_RULE}\n${MENTIONED_RULE}` : NO_RECORD_RULE
}
/** Prepare's output with any text posing as a mid-call section taken out of heading form, before it is stored (#86) */
export function stripMentioned(text: string): string {
  return text.replace(/#+[ \t]*Mentioned during the call:/gi, 'Mentioned during the call:')
}

/**
 * What a source may name during this call (#109, #116): allowed are only the matched record's name(s), and only when
 * the call matched a record (plus `extra`, such as the name a mid-call section was looked up for); the meeting title
 * and focus never allow a name themselves, they only helped Prepare pick the record. known are the organizations
 * Prepare's results named and those in `material` (this turn's results); truncated when Prepare found more than it
 * kept, so sources fail closed.
 */
export function anonymityFor(context: PreparedContext | null, material: string | string[], extra: string[] = []): AnonymityRules {
  const matched = hasMatchedRecord(context)
  const allowed = [...(matched ? context?.records ?? [] : []), ...extra].filter(s => s.trim())
  return { allowed, known: [...(context?.orgs ?? []), ...knownOrganisations(material)], ...(context?.orgsTruncated ? { truncated: true } : {}) }
}

/** tools that fetch one organization's or person's records (CRM-style names): left out of a call with no matching record (#57) */
const SINGLE_RECORD = /account|opportunit|deal|contact|action_item|interaction|customer|pipeline|poc|tracker|call_brief|transcript|note/i
/** a tool named like a lookup of one organization's or person's records (#57, #86) */
export const isRecordTool = (t: Pick<OleTool, 'tool'>) => SINGLE_RECORD.test(t.tool)
export function generalTools(tools: OleTool[]): OleTool[] {
  return tools.filter(t => !SINGLE_RECORD.test(t.tool))
}

/** The system and user messages for one bullets turn. */
/** the latest part of the user's notes that goes into a prompt (#77) */
export const NOTES_IN_PROMPT = 1500
/** the latest `max` characters, cut at a line where possible */
export function latestNotes(notes: string, max = NOTES_IN_PROMPT): string {
  const t = notes.trim()
  if (t.length <= max) return t
  const tail = t.slice(-max)
  const nl = tail.indexOf('\n')
  return `…${nl > -1 && nl < max / 3 ? tail.slice(nl + 1) : tail}`
}

/**
 * The system and user messages for one bullets turn. What doesn't change during a call comes first (rules, briefing,
 * past-call feedback) so prompt caching covers it; then what changes: the running summary (#75), the user's notes
 * (#77), earlier bullets and the recent transcript.
 */
export function buildBulletsPrompt(args: { context: PreparedContext | null; lines: TranscriptLine[]; previous: OleBullet[]; feedback?: BulletFeedback; summary?: string; notes?: string
  /** what the person told Ole this call (#176) */
  directions?: string[]
  /** the person's corrections to Ole's record this call (#185) */
  corrections?: readonly OleCorrection[]
  /** the enricher added sections to the briefing this call (#86); from the session, never from the text */
  mentioned?: boolean
  /**
   * lines an earlier turn already covered, just before `lines` (#198). Given (even empty): `lines` are only the new
   * ones since the last turn, and the transcript is sent as those two parts. Absent: `lines` is the last few minutes.
   */
  earlier?: TranscriptLine[] }): ChatMessage[] {
  const { context, lines, previous, feedback, summary, notes } = args
  const parts: string[] = []
  if (context?.text) {
    const about = [context.meetingTitle ? `meeting: ${context.meetingTitle}` : null, context.focus ? `focus: ${context.focus}` : null].filter(Boolean).join(', ')
    parts.push(`Prepared context${about ? ` (${about})` : ''}:\n${context.text}`)
  } else parts.push(`No context prepared.${context?.meetingTitle ? ` Meeting: ${context.meetingTitle}` : ''}${context?.focus ? ` Focus: ${context.focus}` : ''}`)
  // the records fetched with the briefing (#198): they change only when the briefing does, so caching covers them
  const local = localPart(context)
  if (local) parts.push(local)
  // a server's one-line note on the meeting (#98): short extra context, capped where it was read
  if (context?.note?.text) parts.push(noteLine(context.note))
  if (!hasMatchedRecord(context)) parts.push(noRecordRule(args.mentioned))
  // the person's thumbs from earlier calls tune what is worth surfacing (#55)
  if (feedback?.useful.length) parts.push(`Bullets the user found useful on earlier calls:\n${feedback.useful.map(t => `- ${t}`).join('\n')}`)
  if (feedback?.notUseful.length) parts.push(`Bullets the user found not useful on earlier calls (give none like these):\n${feedback.notUseful.map(t => `- ${t}`).join('\n')}`)
  if (summary?.trim()) parts.push(`The call so far (summary):\n${summary.trim()}`)
  if (notes?.trim()) parts.push(`The user's notes so far:\n${latestNotes(notes)}`)
  const steer = directionsPart(args.directions)
  if (steer) parts.push(steer)
  const fixed = correctionsPart(args.corrections)
  if (fixed) parts.push(fixed)
  const earlier = previous.slice(0, PREVIOUS_IN_PROMPT)
  // ratings (#55; thumbs down also mutes the topic for this call, #175) and the person's note on a bullet (#174)
  const mark = (b: OleBullet) => (b.rating === 'down' ? ' (the user marked this not useful: give nothing more on its topic this call)' : b.rating === 'up' ? ' (the user marked this useful)' : '')
    + (b.note ? ` (the user noted: "${b.note}")` : '')
  parts.push(earlier.length ? `Earlier bullets (do not repeat):\n${earlier.map(b => `- ${b.text}${mark(b)}`).join('\n')}` : 'Earlier bullets: none')
  const said = (ls: TranscriptLine[]) => ls.map(l => `[${clock(l.startMs)}] ${l.speaker}: ${l.text}`).join('\n')
  if (!args.earlier) parts.push(`Transcript (last few minutes):\n${said(lines)}`)
  else {
    // only what is new since the last turn is to be answered; a little of what came before is there to read it by (#198)
    if (args.earlier.length) parts.push(`Transcript just before (already covered, for context only):\n${said(args.earlier)}`)
    parts.push(`Transcript, new since the last update (give bullets for this part):\n${said(lines)}`)
  }
  return [{ role: 'system', content: BULLETS_SYSTEM }, { role: 'user', content: parts.join('\n\n') }]
}

/** Bullets with both text and source from a model reply; anything malformed is dropped, never thrown. */
/** the section headings of a briefing (markdown headings, and short lines ending in a colon), lower-cased */
export function briefingHeadings(text: string): Set<string> {
  const out = new Set<string>()
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    const h = line.match(/^#{1,6}\s+(.+?)\s*:?$/) ?? line.match(/^\*\*(.+?)\*\*:?$/) ?? (line.length <= 40 && /:$/.test(line) ? [line, line.slice(0, -1)] : null)
    if (h) out.add(h[1].replace(/[*_`]/g, '').trim().toLowerCase())
  }
  return out
}

/**
 * A source a person couldn't look up (#37): empty, or made only of briefing headings, "transcript", "prepared context"
 * (with or without a heading after it) or bare tool names like "[get_account_health: X]".
 */
export function onlyHeadings(source: string, headings: Set<string>): boolean {
  const parts = source.split(/[;,·]/).map(p => p.replace(/[[\]()]/g, '').trim().toLowerCase()).filter(Boolean)
  const vague = (p: string) => {
    const rest = p.replace(/^prepared context\s*(?:[-—:–]\s*)?/, '').trim()
    // a bare tool name says nothing; "get_account_details: Acme" names a record, so it's a real source (#48)
    // "About extProc", "Re: SSO", "Topic: pricing" name a subject, not a record anyone can look up (#119)
    return !rest || headings.has(rest) || /^transcript\b/.test(rest) || /^(get|list|search|find|lookup|read|query|fetch|describe)_[a-z0-9_]+\s*:?\s*$/.test(rest)
      || /^(?:about|re|regarding|topic|subject)\b\s*:?\s*\S/.test(rest)
  }
  return !parts.length || parts.every(vague)
}

/** words of a span that also appear in the material; 0..1, so a quote can be checked loosely against what Ole has (#39) */
export function overlap(span: string, material: string): number {
  const words = span.toLowerCase().match(/[a-z0-9#$%.]{3,}/g) ?? []
  if (!words.length) return 0
  const have = material.toLowerCase()
  return words.filter(w => have.includes(w)).length / words.length
}

/** a slow card's detail (#198): one short line from the late lookup result */
export const DETAIL_MAX = 160
/** share of the detail's words that must appear in the late result */
export const DETAIL_MATCH = 0.5
export const DETAIL_SYSTEM = [
  'A card was shown to the user during a live call before a slow lookup answered. Given the card and the lookup result, reply with JSON only: {"detail":"..."}.',
  '"detail": one short line (under 20 words) taken from the result that adds to the card, the fact first; "" when the result adds nothing to it.',
  'Never invent facts. Other organizations and people the result mentions stay anonymous unless the card names them.',
].join('\n')

/** share of an excerpt's words that must appear in what Ole has for it to be shown */
export const EXCERPT_MATCH = 0.7
/** a bullet longer than this is cut at a word, with an ellipsis */
export const BULLET_MAX = 90

/** whole words within n characters and an ellipsis, never a dangling word last (rc.4) */
const clip = (s: string, n: number) => {
  if (s.length <= n) return s
  const cut = s.slice(0, n - 1)
  const space = cut.lastIndexOf(' ')
  const words = (space > n * 0.6 ? cut.slice(0, space) : cut).replace(/[;,:\s]+$/, '')
  return `${trimDangling(words) || words}…`
}

// moved to ./links (#107); re-exported for existing callers
export { sourceLabel, urlSource } from './links'

/** "[get_account_details: Acme]" reads as "account details: Acme" (#48) */
export function readableSource(source: string): string {
  return source.split(/\s*;\s*/).map(p => p.replace(/^\[|\]$/g, '').replace(/^(?:get|list|search|find|lookup|read|query|fetch|describe)_([a-z0-9_]+)\s*:/i, (_m, rest: string) => `${rest.replace(/_/g, ' ')}:`).trim()).filter(Boolean).join('; ')
}

export type ParsedBullet = { text: string; source: string; heard?: string; quote?: string; url?: string; act?: true; type?: OleCardType }
/** the Right now card types the bullets prompt asks for (#198) */
export const CARD_KINDS: readonly OleCardType[] = ['asked', 'say', 'watch', 'next']
/** bullets read from one reply at most (whole or streamed) */
const BULLETS_PER_REPLY = 3

/** one element of a reply's "bullets", or null when it lacks text or a source; never throws */
export function parseBulletItem(item: unknown): ParsedBullet | null {
  const o = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
  const text = typeof o.text === 'string' ? o.text.trim() : ''
  const source = typeof o.source === 'string' ? o.source.trim() : ''
  if (!text || !source) return null
  // backstop for a wordy model: a bullet is a headline (#40)
  // a search's cut excerpt copied as it was ("...named (e.g., Acme...") reads whole (0.1.6)
  // HTML entities a tool result held ("&lt;", "&#39;") read as their characters (rc.8)
  const short = clip(wholeLine(decodeEntities(text)), BULLET_MAX)
  const heard = typeof o.heard === 'string' ? clip(o.heard.trim().replace(/^["“]|["”]$/g, ''), 100) : ''
  const quote = typeof o.quote === 'string' ? clip(wholeLine(decodeEntities(o.quote.trim()).replace(/^["“]|["”]$/g, '')), 160) : ''
  const url = typeof o.url === 'string' && /^https:\/\/[^\s"<>]{3,500}$/.test(o.url.trim()) ? o.url.trim() : ''
  // a card's type only on an actionable bullet, and only one Ole knows (#198)
  const rawType = typeof o.type === 'string' ? o.type.trim().toLowerCase() : ''
  const type = o.act === true ? CARD_KINDS.find(k => k === rawType) : undefined
  return { text: short, source: readableSource(source), ...(heard ? { heard } : {}), ...(quote ? { quote } : {}), ...(url ? { url } : {}), ...(o.act === true ? { act: true as const } : {}), ...(type ? { type } : {}) }
}

/** a lookup moment the bullets reply named (#198 part 4): kind, the words to look up, and the words said */
export type ParsedMoment = { kind: LookupKind; subject: string; heard?: string }
const MOMENT_KINDS: readonly LookupKind[] = ['product', 'competitor', 'ticket', 'person', 'question']
/** moments read from one reply at most */
export const MOMENTS_PER_REPLY = 2

/** the reply's "moments", at most MOMENTS_PER_REPLY; anything malformed is dropped, never thrown */
export function parseMoments(content: string | null): ParsedMoment[] {
  if (!content) return []
  let parsed: unknown
  try { parsed = JSON.parse(content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) } catch { return [] }
  const list = (parsed as { moments?: unknown })?.moments
  if (!Array.isArray(list)) return []
  const out: ParsedMoment[] = []
  for (const item of list) {
    const o = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    const kind = MOMENT_KINDS.find(k => k === (typeof o.kind === 'string' ? o.kind.trim().toLowerCase() : ''))
    const subject = typeof o.subject === 'string' ? o.subject.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
    if (!kind || !subject) continue
    const heard = typeof o.heard === 'string' ? clip(o.heard.trim().replace(/^["“]|["”]$/g, ''), 100) : ''
    out.push({ kind, subject, ...(heard ? { heard } : {}) })
    if (out.length === MOMENTS_PER_REPLY) break
  }
  return out
}

export function parseBullets(content: string | null): ParsedBullet[] {
  if (!content) return []
  const body = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  let parsed: unknown
  try { parsed = JSON.parse(body) } catch { return [] }
  const list = (parsed as { bullets?: unknown })?.bullets
  if (!Array.isArray(list)) return []
  const out: ParsedBullet[] = []
  for (const item of list) {
    const b = parseBulletItem(item)
    if (b) out.push(b)
    if (out.length === BULLETS_PER_REPLY) break
  }
  return out
}

const normalise = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ')

/** words that carry no fact of their own, left out when comparing two bullets (#81) */
const STOP_WORDS = new Set(('a an the and or but nor so of to in on at by for with from into onto over under about as than then '
  + 'is are was were be been being am do does did done has have had having will would can could should may might must shall '
  + 'it its it\'s this that these those there here their they them he she his her we our you your i me my us '
  + 'not no yes also too very just only still already again now same more most less some any all each per via '
  + 'what which who whom whose when where why how if while after before since until up down out off new').split(' '))

/** a word cut to a rough stem, so "fixes", "fixed" and "fixing" compare equal; "429s" becomes "429" */
const stem = (w: string) => {
  if (/^\d[\d.]*s$/.test(w)) return w.slice(0, -1)
  if (/\d/.test(w) || w.length <= 3) return w
  const y = w.replace(/(?:ies|ied)$/, 'y')
  if (y !== w) return y
  const cut = w.replace(/(?:ing|ed|es|s)$/, '')
  const base = cut.length >= 3 ? cut : w
  return base.length > 3 ? base.replace(/e$/, '') : base
}

/** the content words of a bullet (#81): lower case, stop words out, numbers and versions (2.3, 429s) kept */
export function contentWords(text: string): Set<string> {
  const words = text.toLowerCase().match(/[a-z0-9]+(?:[.'’][a-z0-9]+)*/g) ?? []
  return new Set(words.map(w => w.replace(/[’']s$/, '')).filter(w => !STOP_WORDS.has(w)).map(stem).filter(w => w.length > 1 || /\d/.test(w)))
}

/** numbers, versions and dates: two bullets that differ in one of these state different facts */
const SPECIFIC = /\d|^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/

/** share of the smaller bullet's content words that two bullets must share to count as the same fact (#81) */
export const NEAR_DUPLICATE = 0.6
/** and at least this many shared words, so one shared product name never makes two bullets the same */
const NEAR_DUPLICATE_MIN_SHARED = 2

/**
 * A new bullet that restates an earlier one in other words (#81): most of the smaller one's content words appear in
 * the other. "Fixed in 2.3" and "2.3 fixes the 429s" match; "Fixed in 2.3" and "Fixed in 2.4" do not.
 */
export function nearDuplicate(text: string, earlier: string[], threshold = NEAR_DUPLICATE): boolean {
  const a = contentWords(text)
  if (!a.size) return false
  return earlier.some(e => {
    const b = contentWords(e)
    if (!b.size) return false
    let shared = 0
    for (const w of a) if (b.has(w)) shared++
    if (shared < NEAR_DUPLICATE_MIN_SHARED || shared / Math.min(a.size, b.size) < threshold) return false
    // a number or date each side has and the other lacks is a different fact ("renews 30 June", "renews 30 July")
    const own = (x: Set<string>, y: Set<string>) => [...x].some(w => SPECIFIC.test(w) && !y.has(w))
    return !(own(a, b) && own(b, a))
  })
}

/**
 * A card that only restates the call (#198): every content word of it was just said, so it tells the user nothing
 * they did not hear. Such a bullet is kept, but never as a Right now card. A number, name or fact the call did not
 * say makes it new.
 */
export function restatesCall(text: string, spoken: string): boolean {
  const words = contentWords(text)
  if (words.size < 2) return false
  const said = contentWords(spoken)
  for (const w of words) if (!said.has(w)) return false
  return true
}

// moved to ./callKey (#198) so the local store can use it without importing the engine
import { callKey } from './callKey'
import { trimDangling, wholeLine } from './wholeText'
import { isLogistics, titleOnly, titlesIn } from './cardFilter'
import { decodeEntities, isMailNoise, withoutEmails } from './emailText'
export { callKey }

/**
 * the shortest gap between turns when the other side asks something or names something new (#79): 3 s since #198, so
 * the card about it is one reply away, not up to 10 s more (the reply itself takes seconds, and a turn never starts
 * while one runs)
 */
export const FAST_MIN_MS = 3_000
/**
 * fast turns in any minute of the call (#198): with the 3 s floor this keeps the most turns a minute where the 10 s
 * floor had it (6); past it a trigger waits until the oldest of them is a minute old, never longer than the usual rhythm
 */
export const FAST_PER_MINUTE = 6
/**
 * while early lines flow (#198, alpha.54 call: fast cards p50 11.2 s): the floor between fast turns drops to 1.5 s and
 * the cap rises to 12 a minute. A fast turn still takes every line since the last turn, so a burst of early lines is one
 * turn, not one per line, and a turn never starts while one runs
 */
export const FAST_EARLY_MIN_MS = 1_500
/** 12 since the card tail replays (#198, was 10): a final no longer waits staleMs again, so its turn comes sooner and counts too */
export const FAST_EARLY_PER_MINUTE = 12
/**
 * the higher cap holds this long after the last early line (#198 card tail): the minute's turns came while early lines
 * flowed, and the lower cap counting them left the next trigger, and the user's own lines (they have no early lines),
 * waiting up to 30 s. The shorter floor still ends with the flow (EARLY_FLOW_MS)
 */
export const EARLY_CAP_HOLD_MS = 60_000
/**
 * a line from the other side that has waited this long brings a turn forward like a question does (#198, alpha.55
 * call: statements waited 10 to 30 s for a later trigger or the 45 s rhythm, so cards p50 14 s); same floor and cap
 */
export const STALE_LINE_MS = 4_000
/** early lines flow when one reached the engine this recently */
export const EARLY_FLOW_MS = 15_000

/** one bullets turn's timing (#198), numbers only: never a line, a bullet or a prompt's text */
export type TurnTiming = {
  /** from the turn's start to its end (the reply and any lookups) */
  ms: number
  /** from the turn's start to its first bullet on screen; null when it showed none */
  firstMs: number | null
  /** how long the turn waited on lookups */
  lookupMs: number
  /** characters in the turn's first request (system and user messages) */
  promptChars: number
  /** the tools the turn offered, and the characters their schemas add to each request */
  tools?: number
  toolChars?: number
  /** how long the oldest new line waited for the turn to start, from reaching Ole; null for a turn re-reading a slow lookup's lines */
  waitedMs: number | null
  fast: boolean
  ok: boolean
}

/** one log line for a turn's timing (#198): numbers only */
export function turnLine(t: TurnTiming): string {
  const s = (ms: number) => `${(ms / 1000).toFixed(1)}s`
  return `ole turn: ${t.ok ? '' : 'failed, '}took ${s(t.ms)}, first bullet ${t.firstMs === null ? 'none' : s(t.firstMs)}, lookups ${s(t.lookupMs)}, `
    + `prompt ${(t.promptChars / 1000).toFixed(1)}k chars${t.tools === undefined ? '' : `, tools ${t.tools} (${((t.toolChars ?? 0) / 1000).toFixed(1)}k chars)`}${t.waitedMs === null ? '' : `, oldest line waited ${s(t.waitedMs)}`}${t.fast ? ', fast' : ''}`
}

/** a line that opens like a question: an interrogative first word, after an optional filler ("so", "and", "okay") */
const INTERROGATIVE = /^(?:(?:so|and|but|ok|okay|um|uh|well|right|also)[,\s]+)?(?:what|how|why|when|where|who|which|can|could|does|do|is|are|will|would|should)\b/i
/** a capitalized word that names nothing: pronoun contractions, greetings, fillers, days and months */
const PLAIN_CAPITALISED = new Set(('i i\'m i\'ll i\'ve i\'d ok okay yeah yes no hello hi hey thanks thank sorry please sure right well so '
  + 'monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december '
  + 'english mr mrs ms dr god').split(' '))
/** a number that is not a term: 3rd, 10am, 30s, 5k, 20% */
const PLAIN_NUMBER = /^\d+(?:st|nd|rd|th|s|am|pm|k|m|x|%)?$/i

/** the words of a text as the trigger compares them: lower case, punctuation at the ends dropped */
export function knownWords(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9][a-z0-9.+#_/-]*[a-z0-9+#]|[a-z0-9]/g) ?? [])
}

/** a line that asks something: ends with a question mark or opens with an interrogative (#79) */
export function isQuestion(text: string): boolean {
  const t = text.trim()
  return t.endsWith('?') || INTERROGATIVE.test(t)
}

/**
 * Terms in a line that look like a product, feature, version, person or organization (#79): CamelCase (OpenShift,
 * eBPF), letters with digits or a version (S3, K8s, 2.3), ALLCAPS of 2+ letters (SSO, APIs), or a capitalized word
 * that doesn't start a sentence. In the order they appear.
 */
export function candidateTerms(text: string): string[] {
  const out: string[] = []
  const tokens = text.split(/\s+/)
  tokens.forEach((raw, i) => {
    const tok = raw.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9+#]+$/g, '').replace(/[’']s$/, '')
    if (!tok) return
    const startsSentence = i === 0 || /[.!?:]["')\]]*$/.test(tokens[i - 1])
    const code = /\d/.test(tok) && !PLAIN_NUMBER.test(tok) && (/\d\.\d/.test(tok) || /[a-z]/i.test(tok))
    const caps = /^[A-Z]{2,}\d*s?$/.test(tok) && !PLAIN_CAPITALISED.has(tok.toLowerCase())
    const camel = /^[A-Za-z]*[a-z][A-Z][A-Za-z0-9]*$/.test(tok)
    const capitalized = !startsSentence && /^[A-Z][a-z]{2,}$/.test(tok) && !PLAIN_CAPITALISED.has(tok.toLowerCase())
    if (code || caps || camel || capitalized) out.push(tok)
  })
  return out
}

/** a capitalized word that can be part of a name: Acme, O'Neil, Smith-Jones; not CamelCase, ALLCAPS or digits */
const NAME_WORD = /^[A-Z][a-z]+(?:['’-][A-Z]?[a-z]+)*$/
/** words in a name looked up during the call (#86) */
const NAME_WORDS_MAX = 4

/**
 * Names in a line (#86): a capitalized word that doesn't start a sentence, with the capitalized words straight after
 * it ("Northwind Traders", "Dana Whitfield"), as #79's trigger finds them. Product and version tokens (CamelCase,
 * ALLCAPS, anything with a digit) are never names. Punctuation after a word ends the name. In the order they appear.
 */
export function nameTerms(text: string): string[] {
  const out: string[] = []
  let run: string[] = []
  const flush = () => { if (run.length) out.push(run.join(' ')); run = [] }
  const tokens = text.split(/\s+/)
  tokens.forEach((raw, i) => {
    const tok = raw.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9+#]+$/g, '').replace(/[’']s$/, '')
    const startsSentence = i === 0 || /[.!?:]["')\]]*$/.test(tokens[i - 1])
    const name = tok.length >= 3 && NAME_WORD.test(tok) && !PLAIN_CAPITALISED.has(tok.toLowerCase())
    if (name && (run.length || !startsSentence) && run.length < NAME_WORDS_MAX) run.push(tok)
    else { flush(); if (name && !startsSentence) run.push(tok) }
    if (/[^A-Za-z0-9'’]$/.test(raw)) flush()
  })
  flush()
  return out
}

/**
 * Whether a line from the other side should bring the next bullets turn forward (#79): a question, or a term the
 * briefing and the bullets so far never mention and that hasn't already done so. Pure string work, no model call.
 */
export function fastTrigger(text: string, known: Set<string>, already: Set<string> = new Set()): { kind: 'question' } | { kind: 'term'; term: string } | null {
  if (isQuestion(text)) return { kind: 'question' }
  for (const term of candidateTerms(text)) {
    const key = term.toLowerCase()
    if (!known.has(key) && !already.has(key)) return { kind: 'term', term: key }
  }
  return null
}

/** the user's own track: only the other side's lines bring a turn forward (#79) */
const isOwnLine = (speaker: string) => speaker.trim().toLowerCase() === 'me'

/**
 * Whether a They just asked card answers a question heard now (0.1.6): the other side asked one in this turn's new
 * lines, and the card's verified "heard", when it has one, is from such a question. A card from a past call's lookup
 * that answers nothing asked now is not They just asked
 */
export function askedNow(heard: string | undefined, lines: readonly TranscriptLine[]): boolean {
  const asked = lines.filter(l => !isOwnLine(l.speaker) && isQuestion(l.text))
  if (!asked.length) return false
  return !heard || asked.some(l => overlap(heard, l.text) >= EXCERPT_MATCH)
}

/**
 * why a card was dropped before it showed (0.1.6): only a record's title, or only scheduling from another call; email
 * (rc.8), only an email's reply header, a quoted line or an address
 */
export type CardDrop = 'title' | 'logistics' | 'email'

/**
 * A card that states no fact (0.1.6, cardFilter.ts), or null to keep it: its text is only a record's title or name from
 * the lookups' results (or a bare "Title (date)" while one listed records), or only scheduling and availability, or
 * (rc.8, emailText.ts) only an email's reply header, a quoted line, header fields or an address
 */
export function cardDrop(text: string, results: readonly string[]): CardDrop | null {
  if (isMailNoise(text)) return 'email'
  if (isLogistics(text)) return 'logistics'
  return titleOnly(text, titlesIn(results)) ? 'title' : null
}

/** the pinned bullets as a notes section, so the summary and the notes keep them (#54); '' when none */
export function pinnedNotes(bullets: OleBullet[]): string {
  const pinned = bullets.filter(b => b.pinned).sort((a, b) => a.at - b.at)
  if (!pinned.length) return ''
  const src = (b: OleBullet) => b.url ? `[${b.source}](${b.url})` : b.source
  return `## Pinned from the call\n${pinned.map(b => `- ${b.text} (${src(b)})`).join('\n')}`
}

export function createBulletsEngine(opts: {
  chat: ChatFn
  tools: () => OleTool[]
  callTool: CallToolFn
  context: () => PreparedContext | null
  onBullets: (all: OleBullet[]) => void
  feedback?: () => BulletFeedback
  /** the running summary of the call (#75) and the user's notes (#77), read at each turn */
  summary?: () => string
  notes?: () => string
  /** the directions the person gave this call (#176) */
  directions?: () => string[]
  /** the person's corrections this call (#185): in the prompt, and applied to every new bullet */
  corrections?: () => readonly OleCorrection[]
  /** the enricher added sections to the briefing (#86), from the session's own state */
  mentioned?: () => boolean
  /** one line per turn, counts only, never transcript or bullet text (#59) */
  log?: (line: string) => void
  now?: () => number
  /** the timer the throttle waits on; the replay harness (#66) passes a virtual one so a call replays at its own pace */
  timers?: { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void }
  minIntervalMs?: number
  /** the shorter gap after a question or a new term from the other side (#79); 0 turns fast turns off */
  fastMinMs?: number
  /** that gap while early lines flow (#198), never longer than fastMinMs */
  fastEarlyMinMs?: number
  /** how long a line from the other side waits before it brings a turn forward on its own (#198); 0 (the default) never */
  staleMs?: number
  maxLookupsPerMinute?: number
  windowMs?: number
  /**
   * the lookup that timed out and still runs (#198, liveLookup.ts), undefined when there is none: the turn's cards are
   * marked slow, and its result fills them in (or brings a turn forward when the turn showed nothing)
   */
  late?: (name: string, argsJson: string) => Promise<string> | undefined
  /** the chat that fills in a slow card's detail (#198); not the turn recorder's, so a replay keeps bullets turns only */
  detailChat?: ChatFn
  /**
   * a bullet on screen (#198), once, with the line it is about: the one its "heard" matches, else the line that
   * brought the turn forward, else the newest line the turn took; fast: the turn was brought forward by a trigger
   */
  onCard?: (b: OleBullet, about: TranscriptLine | null, turn: { fast: boolean }) => void
  /** each turn's timing when it ends (#198), numbers only */
  onTurn?: (t: TurnTiming) => void
  /** the most tools a turn offers (pickLiveTools); LIVE_TOOLS_MAX unless set */
  toolsMax?: number
  /** fast turns a minute, and while early lines flow (#198); FAST_PER_MINUTE and FAST_EARLY_PER_MINUTE unless set (the replay's grid varies them) */
  fastPerMinute?: number
  fastEarlyPerMinute?: number
  /**
   * a moment in a line of the other side that the question and new-term rules miss (#198: a ticket or bug, a
   * competitor, a number with its unit), as a key: a key not seen before this call brings the next turn forward like a
   * question does. null when the line has none
   */
  urgentKey?: (line: TranscriptLine) => string | null
  /** each new part of the transcript, once, as a turn takes it (#198): other modules follow the call in increments */
  onIncrement?: (lines: TranscriptLine[]) => void
  /**
   * the lookup moments a turn's reply named (#198 part 4), each with the line it is about: the one its "heard" matches,
   * else the line that brought the turn forward, else the newest line the turn took. Never one about the user's own line
   */
  onMoments?: (moments: Array<{ kind: LookupKind; subject: string; line: TranscriptLine }>) => void
  /**
   * a card dropped before it showed (0.1.6): only a record's title, or only scheduling from another call. The text is
   * for the replay's own report; the app counts the kind only and never logs the text
   */
  onDrop?: (kind: CardDrop, text: string) => void
}): BulletsEngine {
  const now = opts.now ?? Date.now
  const timers = opts.timers ?? { set: (fn: () => void, ms: number): unknown => setTimeout(fn, ms), clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) }
  const log = opts.log ?? ((line: string) => console.info(line))
  // about every 45 s of new conversation: enough to keep up, few enough to read (#38)
  const minIntervalMs = opts.minIntervalMs ?? 45_000
  const maxLookups = opts.maxLookupsPerMinute ?? 3
  const windowMs = opts.windowMs ?? WINDOW_MS
  const lines: TranscriptLine[] = []
  let list: OleBullet[] = []
  // Live for the whole call: the same lookup never reaches the server twice; a repeat gets the kept result (#74).
  const results = new Map<string, string>()
  let lookups: number[] = []
  let stopped = false, running = false, dirty = false, lastRun = -Infinity, seq = 0
  /** lines a turn has taken (#198): each turn sends only the lines since, plus a little context before them */
  const covered = new WeakSet<TranscriptLine>()
  /** lines handed to onIncrement already: a failed turn takes its lines again but never hands them out twice */
  const published = new WeakSet<TranscriptLine>()
  /** the line that brought the next turn forward (#79), for time-to-card (#198) */
  let triggerLine: TranscriptLine | null = null
  /** a slow lookup answered after its turn showed nothing (#198): the next turn reads that turn's lines again */
  let lateRetry: TranscriptLine[] | null = null
  let timer: unknown = null
  // a question or a new term from the other side brings the next turn forward to fastMinMs (#79), never slower
  const fastMinMs = Math.min(Math.max(0, opts.fastMinMs ?? FAST_MIN_MS), minIntervalMs)
  let urgent = false
  const fastEarlyMinMs = Math.min(Math.max(0, opts.fastEarlyMinMs ?? FAST_EARLY_MIN_MS), fastMinMs)
  /** when this call's fast turns started, the last minute's: at most FAST_PER_MINUTE of them (#198) */
  let fastStarts: number[] = []
  /** when the last early line reached the engine (#198); whether early lines flowed when the waiting trigger came */
  let lastEarly = -Infinity
  let urgentFlowing = false
  /** when each line reached the engine, for how long it waited for its turn (#198) */
  const reached = new WeakMap<TranscriptLine, number>()
  /** terms that already brought a turn forward: each does so once per call */
  const triggered = new Set<string>()
  /** lines that brought a turn forward (#198: an early line's final does not do it again) */
  const broughtForward = new WeakSet<TranscriptLine>()
  let knownFor: { text: string; list: OleBullet[]; words: Set<string> } | null = null
  /** the briefing's and the bullets' words, worked out again only when either changes */
  const known = () => {
    const text = opts.context()?.text ?? ''
    if (!knownFor || knownFor.text !== text || knownFor.list !== list) knownFor = { text, list, words: knownWords(`${text}\n${list.map(b => b.text).join('\n')}`) }
    return knownFor.words
  }

  const staleMs = Math.max(0, opts.staleMs ?? 0)
  /** when the oldest line from the other side no turn has taken yet reached the engine; null when there is none */
  const oldestWaiting = (): number | null => {
    let min: number | null = null
    for (const l of lines) {
      if (covered.has(l) || isOwnLine(l.speaker)) continue
      const at = reached.get(l)
      if (at !== undefined && (min === null || at < min)) min = at
    }
    return min
  }

  const schedule = () => {
    if (stopped || running || !dirty || timer !== null) return
    let at = lastRun + minIntervalMs
    // a statement no question or new term brought forward (#198): once it has waited staleMs it counts as a trigger
    if (!urgent && staleMs > 0 && fastMinMs > 0) {
      const oldest = oldestWaiting()
      if (oldest !== null) {
        if (now() - oldest >= staleMs) { urgent = true; urgentFlowing = now() - lastEarly <= EARLY_FLOW_MS }
        else at = Math.min(at, oldest + staleMs)
      }
    }
    if (urgent && fastMinMs > 0) {
      const t = now()
      fastStarts = fastStarts.filter(x => t - x < 60_000)
      // early lines flowing (#198): a shorter floor and a higher cap
      const flowing = urgentFlowing || t - lastEarly <= EARLY_FLOW_MS
      const floor = flowing ? fastEarlyMinMs : fastMinMs
      // the higher cap holds for a while after the flow (EARLY_CAP_HOLD_MS)
      const held = flowing || t - lastEarly <= EARLY_CAP_HOLD_MS
      const cap = Math.max(1, held ? opts.fastEarlyPerMinute ?? FAST_EARLY_PER_MINUTE : opts.fastPerMinute ?? FAST_PER_MINUTE)
      // past the per-minute cap the trigger waits for the oldest fast turn to be a minute old (#198)
      const free = fastStarts.length >= cap ? fastStarts[fastStarts.length - cap] + 60_000 : -Infinity
      at = Math.min(at, Math.max(lastRun + floor, free))
    }
    const wait = at - now()
    if (wait <= 0) { void run(); return }
    timer = timers.set(() => { timer = null; schedule() }, wait)
  }

  // Lookups asked in the same round, still waiting for the server: an identical one shares the request (#80).
  const inflight = new Map<string, Promise<string>>()
  /**
   * Everything up to the server request runs synchronously, so a round's lookups started together (#80) still take
   * the per-minute slots in order and an identical call in the same round never reaches the server twice.
   */
  const lookup = (call: ToolCall, allowed: Set<string>, lates: Array<Promise<string>> = [], quick = false): Promise<string> => {
    const name = call.function.name
    if (!allowed.has(name)) return Promise.resolve('not allowed: unknown tool')
    let args: unknown
    try { args = call.function.arguments?.trim() ? JSON.parse(call.function.arguments) : {} } catch { return Promise.resolve('not allowed: invalid arguments') }
    if (!args || typeof args !== 'object' || Array.isArray(args)) return Promise.resolve('not allowed: invalid arguments')
    const key = callKey(name, args)
    const kept = results.get(key)
    if (kept !== undefined) return Promise.resolve(`${EARLIER_LOOKUP}\n${kept}`)
    const pending = inflight.get(key)
    if (pending) return pending.then(r => `${EARLIER_LOOKUP}\n${r}`)
    const at = now()
    lookups = lookups.filter(t => at - t < 60_000)
    if (lookups.length >= maxLookups) return Promise.resolve('not allowed: lookup limit reached, answer from what you have')
    lookups.push(at)
    let request: Promise<string>
    // a fast turn's lookup gets the shorter budget (#198): a slow server fills the card in later instead of holding it
    try { request = Promise.resolve(quick ? opts.callTool(name, JSON.stringify(args), { quick: true }) : opts.callTool(name, JSON.stringify(args))) } catch (e) { request = Promise.reject(e) }
    const done = request.catch(() => 'lookup failed').then(result => {
      inflight.delete(key)
      // the server was slow (#198): not kept, so a later turn gets the real result from the live lookup's cache
      const late = opts.late?.(name, JSON.stringify(args))
      if (late) { lates.push(late); return result }
      if (results.size >= MAX_KEPT_RESULTS) results.delete(results.keys().next().value!)
      results.set(key, result)
      return result
    })
    inflight.set(key, done)
    return done
  }

  /** one line of detail from a slow lookup's late result for a card already shown (#198); null when it adds nothing */
  const detailFor = async (b: OleBullet, late: string): Promise<string | null> => {
    try {
      const reply = await (opts.detailChat ?? opts.chat)({ fast: true, messages: [
        { role: 'system', content: DETAIL_SYSTEM },
        { role: 'user', content: `Card: ${b.text}\nIts source: ${b.source}\n\nThe lookup's result:\n${late.slice(0, 8000)}` },
      ], response_format: { type: 'json_object' } })
      const parsed = JSON.parse((reply.content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) as { detail?: unknown }
      const detail = typeof parsed?.detail === 'string' ? clip(wholeLine(withoutEmails(decodeEntities(parsed.detail))), DETAIL_MAX) : ''
      // a detail is only kept when its words come from the result, never the model's own (#39)
      return detail && overlap(detail, late) >= DETAIL_MATCH ? detail : null
    } catch { return null }
  }

  /** a turn's slow lookups answered (#198): its cards get their detail, or, when it showed none, a turn reads them now */
  const fillLate = async (ids: string[], part: TranscriptLine[], results: string[]) => {
    const got = results.filter(r => r.trim() && !/^(?:error:|lookup failed)/i.test(r.trim()))
    if (stopped || !got.length) return
    const shown = ids.filter(id => list.some(b => b.id === id))
    if (!shown.length) { lateRetry = part; dirty = true; urgent = true; if (timer !== null) { timers.clear(timer); timer = null } schedule(); return }
    const late = got.join('\n\n')
    for (const id of shown) {
      const b = list.find(x => x.id === id)
      if (!b) continue
      const detail = await detailFor(b, late)
      if (stopped || !detail) continue
      list = list.map(x => { if (x.id !== id) return x; const n: OleBullet = { ...x, detail }; delete n.slow; return n })
      opts.onBullets([...list])
    }
  }

  const run = async () => {
    // fast: brought forward by a trigger, earlier than the usual rhythm would have run it (#79)
    const fast = urgent && now() - lastRun < minIntervalMs
    // only the lines no turn has taken yet (#198); a late result re-reads the turn that waited on it
    const retry = lateRetry
    lateRetry = null
    const incoming = lines.filter(l => !covered.has(l))
    const part = incoming.length ? incoming : retry ?? []
    if (!part.length) { dirty = false; urgent = false; urgentFlowing = false; return }
    running = true; dirty = false; urgent = false; urgentFlowing = false; lastRun = now()
    const startedAt = lastRun
    if (fast) fastStarts.push(startedAt)
    const oldest = incoming.reduce<number | null>((min, l) => { const at = reached.get(l); return at === undefined ? min : min === null ? at : Math.min(min, at) }, null)
    let firstAt: number | null = null, lookupMs = 0, promptChars = 0, offeredCount = 0, offeredChars = 0
    const trigger = triggerLine && part.includes(triggerLine) ? triggerLine : null
    triggerLine = null
    for (const l of incoming) covered.add(l)
    const increment = incoming.filter(l => !published.has(l))
    for (const l of increment) published.add(l)
    if (increment.length) try { opts.onIncrement?.(increment) } catch { /* a listener never breaks a turn */ }
    const first = part[0]
    const earlier = lines.filter(l => covered.has(l) && !part.includes(l) && l.startMs <= first.startMs && l.startMs >= first.startMs - CONTEXT_MS).slice(-CONTEXT_LINES)
    /** slow lookups of this turn (#198) */
    const lates: Array<Promise<string>> = []
    let ok = false
    try {
      const messages = buildBulletsPrompt({ context: opts.context(), lines: part, earlier, previous: list, feedback: opts.feedback?.(), summary: opts.summary?.(), notes: opts.notes?.(), directions: opts.directions?.(), corrections: opts.corrections?.(), mentioned: opts.mentioned?.() })
      promptChars = messages.reduce((n, m) => n + (m.content?.length ?? 0), 0)
      // the tools that fit what was just said, not every server's (pickLiveTools): their schemas ride on every request
      const offered = pickLiveTools(opts.tools(), { lines: [...earlier, ...part].map(l => l.text).join('\n'), briefing: opts.context()?.text, max: opts.toolsMax ?? LIVE_TOOLS_MAX })
      offeredCount = offered.length; offeredChars = toolChars(offered)
      const allowed = new Set(offered.map(t => t.name))
      const tools = offered.length ? { tools: toOpenAiTools(offered) } : {}
      const seen = new Set(list.map(b => normalise(b.text)))
      const shownTexts = list.map(b => b.text)
      const fresh: OleBullet[] = []
      let dropped = 0, repeated = 0, shownCount = 0
      /** bullets already handed to onCard (#198) */
      const reported = new Set<string>()
      /** the line a bullet is about (#198): what its "heard" matches, else the trigger, else the newest line taken */
      const aboutOf = (b: OleBullet): TranscriptLine | null => {
        if (b.heard) {
          const said = [...earlier, ...part].reverse().find(l => overlap(b.heard!, l.text) >= EXCERPT_MATCH)
          if (said) return said
        }
        return trigger ?? part.at(-1) ?? null
      }
      /** the bullets taken from the stream this turn, as parsed (#84) */
      const streamed: string[] = []
      /** each bullet gets exactly the same checks, streamed or not */
      const consider = (b: ParsedBullet) => {
        // a briefing heading isn't a source you can check (#37)
        if (onlyHeadings(b.source, briefingHeadings(opts.context()?.text ?? ''))) { dropped++; return }
        const key = normalise(b.text)
        // the same words, or the same fact in other words, as a bullet already shown or earlier in this turn (#81)
        if (seen.has(key) || nearDuplicate(b.text, shownTexts)) { repeated++; return }
        seen.add(key)
        shownTexts.push(b.text)
        // a record's title alone, or scheduling from another call, is no card (0.1.6): this turn's lookups, the call's
        // kept ones and the records fetched with the briefing say what the titles are
        const looked = messages.filter(m => m.role === 'tool').map(m => m.content ?? '')
        const drop = cardDrop(b.text, [...looked, ...results.values(), localRecordsText(opts.context()?.local)])
        if (drop) { try { opts.onDrop?.(drop, b.text) } catch { /* counting never breaks a turn */ } return }
        // an email address in what is left is noise (rc.8): taken out of the card's text
        const text = withoutEmails(b.text)
        // the excerpts are checked against what Ole actually has; one that doesn't match is left out, never shown (#39)
        const sources = `${contextMaterial(opts.context())}\n${looked.join('\n')}`
        const spoken = recentWindow(lines, windowMs).map(l => l.text).join(' ')
        const heard = b.heard && overlap(b.heard, spoken) >= EXCERPT_MATCH ? b.heard : undefined
        const quote = b.quote && overlap(b.quote, sources) >= EXCERPT_MATCH ? b.quote : undefined
        // a link is kept only if Ole received that exact address: models invent plausible URLs (#42, #107); a source
        // that is a bare web address becomes a short label taken from the link actually used (#102, #107)
        const linked = linkAndLabel(b.url, b.source, receivedUrls(sources))
        // the source names no organization but the meeting's own (#109)
        const shown = anonymizeSourceLink(linked.source ?? b.source, linked.url, anonymityFor(opts.context(), [contextMaterial(opts.context()), ...looked]))
        const url = shown.url
        const source = shown.source
        // the person's corrections (#185) apply to new bullets too, after the checks against what was actually said
        // a lookup this turn waited on timed out (#198): the card says so until its detail arrives
        // a Right now card only when it adds to what was just said (#198): one that restates the call stays background
        const card = !!b.act && !restatesCall(b.text, spoken)
        // They just asked only for a question heard in this turn's lines (0.1.6); else the card is worth saying
        const type = b.type === 'asked' && !askedNow(heard, part) ? 'say' : b.type
        fresh.push(correctBullet({ id: `b${++seq}`, text, source, at: now(), ...(heard ? { heard } : {}), ...(quote ? { quote } : {}), ...(url ? { url } : {}), ...(card ? { act: true as const } : {}), ...(card && type ? { type } : {}), ...(lates.length ? { slow: true as const } : {}) }, opts.corrections?.() ?? []))
      }
      /** this turn's bullets on top, in the model's order; a pin or rating made meanwhile is kept */
      const show = () => {
        const ids = new Set(fresh.map(b => b.id))
        list = [...fresh, ...list.filter(b => !ids.has(b.id))]
        shownCount = fresh.length
        if (firstAt === null && fresh.length) firstAt = now()
        opts.onBullets([...list])
        for (const b of fresh) if (!reported.has(b.id)) { reported.add(b.id); try { opts.onCard?.(b, aboutOf(b), { fast }) } catch { /* measuring never breaks a turn */ } }
      }
      /** a model request whose answer streams (#84): each complete bullet is checked and shown as it arrives */
      const ask = (req: Parameters<ChatFn>[0]) => {
        let taken = 0
        const reader = createBulletStream(item => {
          if (stopped || taken >= BULLETS_PER_REPLY) return
          const b = parseBulletItem(item)
          if (!b) return
          taken++
          streamed.push(JSON.stringify(b))
          consider(b)
          if (fresh.length > shownCount) show()
        })
        return opts.chat({ ...req, fast: true, onDelta: text => reader.push(text) })
      }
      let reply = await ask({ messages, ...tools, response_format: { type: 'json_object' } })
      for (let round = 1; reply.tool_calls?.length; round++) {
        if (stopped) return
        messages.push({ role: 'assistant', content: reply.content, tool_calls: reply.tool_calls })
        // a round's lookups are independent: they run together, answered in the order they were asked (#80)
        const calls = reply.tool_calls
        const asked = now()
        const answered = await Promise.all(calls.map(call => lookup(call, allowed, lates, fast)))
        lookupMs += now() - asked
        calls.forEach((call, i) => messages.push({ role: 'tool', tool_call_id: call.id, content: answered[i] }))
        // The last round offers no tools, so the model has to answer.
        reply = await ask({ messages, ...(round < TOOL_ROUNDS ? tools : {}), response_format: { type: 'json_object' } })
        if (round >= TOOL_ROUNDS) break
      }
      if (stopped) return
      // what is left of the reply: the whole-reply parse is the authority (#84); a bullet already taken from the
      // stream is not taken again, and one the stream gave that the whole reply lacks still counts as back
      const back = parseBullets(reply.content)
      const left = [...streamed]
      for (const b of back) {
        const i = left.indexOf(JSON.stringify(b))
        if (i > -1) left.splice(i, 1)
        else consider(b)
      }
      // never silent (#48, #59): every turn says what happened to its bullets
      const lookupsMade = messages.filter(m => m.role === 'tool').length
      log(`ole bullets: ${back.length + left.length} back, ${fresh.length} shown, ${dropped} without a source, ${repeated} repeated, ${lookupsMade} lookups${fast ? ', fast' : ''}`)
      if (fresh.length > shownCount) show()
      ok = true
      // the moments the reply named that the string rules may have missed (#198 part 4): looked up by proactive.ts
      if (opts.onMoments) {
        const named = parseMoments(reply.content).flatMap(mo => {
          const said = mo.heard ? [...earlier, ...part].reverse().find(l => overlap(mo.heard!, l.text) >= EXCERPT_MATCH) : undefined
          const about = said ?? trigger ?? part.at(-1)
          return about && !isOwnLine(about.speaker) ? [{ kind: mo.kind, subject: mo.subject, line: about }] : []
        })
        if (named.length) try { opts.onMoments(named) } catch { /* a listener never breaks a turn */ }
      }
      if (lates.length) {
        const ids = fresh.map(b => b.id)
        void Promise.allSettled(lates).then(rs => fillLate(ids, part, rs.flatMap(r => r.status === 'fulfilled' ? [r.value] : [])))
      }
    } catch (e) {
      // the panel stays quiet and the next interval tries again; the log says why (#59)
      // the kind only (#201): an error's message can quote the transcript or a tool's answer
      log(`ole bullets: turn failed: ${classifyFailure(e instanceof Error ? e.message : String(e))}`)
      dirty = true
    } finally {
      // a failed turn leaves its lines for the next one
      if (!ok) { for (const l of incoming) covered.delete(l); if (!incoming.length && retry) lateRetry = retry }
      if (!stopped) try {
        opts.onTurn?.({ ms: now() - startedAt, firstMs: firstAt === null ? null : firstAt - startedAt, lookupMs, promptChars, tools: offeredCount, toolChars: offeredChars, waitedMs: oldest === null ? null : Math.max(0, startedAt - oldest), fast, ok })
      } catch { /* measuring never breaks a turn */ }
      running = false
      schedule()
    }
  }

  /** a line in: kept for the next turns; trigger: whether it may bring the next turn forward (#79) */
  const take = (line: TranscriptLine, trigger: boolean, early = false, reachedAt?: number) => {
    if (stopped || !line.text.trim()) return
    lines.push(line)
    reached.set(line, reachedAt ?? now())
    if (early) lastEarly = now()
    if (lines.length > 1 && lines[lines.length - 2].startMs > line.startMs) lines.sort((a, b) => a.startMs - b.startMs)
    if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES)
    if (covered.has(line)) { schedule(); return }
    dirty = true
    if (trigger && fastMinMs > 0 && !urgent && !isOwnLine(line.speaker)) {
      let hit: { kind: string; term?: string } | null = fastTrigger(line.text, known(), triggered)
      if (!hit && opts.urgentKey) {
        // a ticket, a competitor or a number the string rules above miss (#198), once a call each
        let key: string | null = null
        try { key = opts.urgentKey(line) } catch { key = null }
        if (key && !triggered.has(key)) hit = { kind: 'term', term: key }
      }
      if (hit) {
        urgent = true
        // a trigger while early lines flow keeps their floor and cap until its turn runs, however long it waits
        urgentFlowing = now() - lastEarly <= EARLY_FLOW_MS
        triggerLine = line
        broughtForward.add(line)
        if (hit.kind === 'term' && hit.term) triggered.add(hit.term)
        // a turn already waiting for the usual rhythm is brought forward
        if (timer !== null) { timers.clear(timer); timer = null }
      }
    }
    // a statement that may go stale (#198): a timer already set for the usual rhythm would hide it, so schedule() looks again
    if (!urgent && staleMs > 0 && fastMinMs > 0 && !isOwnLine(line.speaker) && timer !== null) { timers.clear(timer); timer = null }
    schedule()
  }

  return {
    push(line, o) { take(line, true, !!o?.early) },
    replace(early, final) {
      if (stopped || !final.text.trim()) return
      const gone = new Set(early)
      const read = early.some(l => covered.has(l))
      const fired = early.some(l => broughtForward.has(l))
      for (let i = lines.length - 1; i >= 0; i--) if (gone.has(lines[i])) lines.splice(i, 1)
      if (triggerLine && gone.has(triggerLine)) triggerLine = final
      const said = early.reduce((n, l) => n + wordCount(l.text), 0)
      // a turn read them, and they said most of it: the next turn need not read it again
      if (read && said >= wordCount(final.text) * EARLY_READ_SHARE) { covered.add(final); published.add(final) }
      // its words began reaching Ole with its first early line, so its wait for a trigger (staleMs) counts from then: a
      // final comes some 16 s after a long line started, and waiting staleMs more put its card in the tail (#198)
      const first = early.reduce<number | null>((min, l) => { const at = reached.get(l); return at === undefined ? min : min === null ? at : Math.min(min, at) }, null)
      take(final, !fired, false, first ?? undefined)
    },
    stop() {
      stopped = true
      if (timer !== null) timers.clear(timer)
      timer = null
    },
    bullets: () => [...list],
    update(id, patch) {
      const at = list.findIndex(b => b.id === id)
      if (at === -1) return null
      const next: OleBullet = { ...list[at] }
      if ('pinned' in patch) { if (patch.pinned) next.pinned = true; else delete next.pinned }
      if ('rating' in patch) { if (patch.rating === 'up' || patch.rating === 'down') next.rating = patch.rating; else delete next.rating }
      if ('note' in patch) { if (patch.note) next.note = patch.note; else delete next.note }
      list = list.map((b, i) => i === at ? next : b)
      opts.onBullets([...list])
      return next
    },
    recent: () => recentWindow(lines, windowMs),
    edit(fn) {
      const next = list.map(fn)
      if (next.some((b, i) => b !== list[i])) { list = next; opts.onBullets([...list]) }
      return [...list]
    },
    renameSpeaker(from, to) {
      for (let i = 0; i < lines.length; i++) if (lines[i].speaker === from) lines[i] = { ...lines[i], speaker: to }
    },
    busy: () => running,
    lookedUp: () => [...results.values()].join('\n'),
    add(b) {
      if (stopped || list.some(x => x.id === b.id)) return false
      list = [correctBullet(b, opts.corrections?.() ?? []), ...list]
      opts.onBullets([...list])
      return true
    },
  }
}
