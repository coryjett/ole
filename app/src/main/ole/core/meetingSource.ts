// Ole: where meetings come from (#98). The ONE place that answers "what meetings are coming up" and "what is this
// meeting". Prepare, auto-prepare and the session call the MeetingSource interface and never pick a source
// themselves, so another design replaces only this module. See OLE.md "Meetings come from your calendars".
//
// Today's design: Ole is source-neutral, so meetings come only from the person's own calendars (the host calendar:
// Google Calendar, the Mac calendar and calendar links, merged by the host). No MCP server is ever asked for meetings.
// - upcomingMeetings and meetingNow: the host calendar only; [] or null without one.
// - meetingContext: MCP servers stay for context. get_meeting_context on each enabled server offering it, in order;
//   the first result with `matchedBy` set wins. An error, a timeout (8 s each) or a result without a match moves on.
import type { OleTool } from './types'
import { eventNow, type Upcoming } from './calendarMatch'
import { MEETING_CONTEXT_TOOL } from './tools'
import type { MeetingInvite } from './inviteHints'

/** a meeting in the list, as the host calendar gives it */
export type Meeting = Upcoming & {
  /** the other attendees' email domains (attendeeDomains), for matching the meeting to a record */
  domains?: string[]
  /**
   * the invite's description and location, cleaned (inviteHints.ts readInvite): for matching only. Main process only:
   * never sent to the renderer, never logged
   */
  invite?: MeetingInvite
}

/** a server's answer to "what is this meeting": the call as the model would have made it, and the server's result */
export type MeetingContext = { tool: OleTool; serverName: string; argsJson: string; result: string }

export type MeetingQuery = {
  title: string | null; focus: string | null; startsAt: number | null; domains?: string[] | null
  /** the calendar invite's hints (inviteHints): to a tool that declares a hints argument, under mayGetNames only */
  hints?: string | null
  /** the one known account the invite names (inviteHints): the match to try first, under mayGetNames only */
  account?: string | null
}

/** the interface the rest of Ole uses */
export type MeetingSource = {
  /** meetings overlapping [fromMs, toMs] from the host calendar; [] when there are none or nothing can be read */
  upcomingMeetings(fromMs: number, toMs: number): Promise<Meeting[]>
  /** the meeting on now (started or starting within the window, or in progress), from the host calendar */
  meetingNow(atMs: number): Promise<Meeting | null>
  /**
   * the first server's matched context for this meeting, or null when none matched; allow, when given, leaves out the
   * tools it refuses (the #126 subject lookups send a heard name, so only tools allowed to receive names, #91)
   */
  meetingContext(q: MeetingQuery, o?: { allow?: (tool: OleTool) => boolean }): Promise<MeetingContext | null>
}

/** one server's meeting-context call may take this long before the next server is tried */
export const MEETING_CONTEXT_TIMEOUT_MS = 8_000
export const NOTE_MAX = 200
export const NOTE_PREFIX = 'Note about this meeting from'
/** the one line a meeting's note becomes in Prepare's request and the bullets prompt */
export const noteLine = (n: { text: string; source?: string }) => `${NOTE_PREFIX} ${n.source || 'the calendar'}: ${cleanNote(n.text)}`

/**
 * A note made safe to put in a prompt: one line, markdown links and images reduced to their text, bare URLs
 * dropped, no leading markdown control (#, >, -, *) on any line, no "**", at most NOTE_MAX chars
 */
export function cleanNote(raw: string): string {
  const text = raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '')
    .split(/\r?\n/)
    .map(l => l.replace(/^\s*(?:[#>*+-]+\s*)+/, ''))
    .join(' ')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > NOTE_MAX ? `${text.slice(0, NOTE_MAX - 1)}…` : text
}

/** at most this many attendee domains go with a meeting */
export const DOMAINS_MAX = 5
/** personal mail domains say nothing about which organization a meeting is with */
const PERSONAL_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'fastmail.com'])
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)+$/
const domainOf = (email: string | null | undefined): string | null => {
  const at = email?.trim().toLowerCase().lastIndexOf('@') ?? -1
  if (!email || at < 1) return null
  const d = email.trim().toLowerCase().slice(at + 1)
  return DOMAIN.test(d) && d.length <= 253 ? d : null
}

/**
 * The other attendees' email domains, for matching a calendar meeting to a record: the person's own domains, personal
 * mail and calendar resource addresses left out, most attendees first, at most DOMAINS_MAX
 */
export function attendeeDomains(attendees: { email: string | null }[], ownEmails: (string | null | undefined)[] = []): string[] {
  const own = new Set(ownEmails.map(domainOf).filter(Boolean))
  const counts = new Map<string, number>()
  for (const a of attendees) {
    const d = domainOf(a.email)
    if (!d || own.has(d) || PERSONAL_MAIL.has(d) || d.endsWith('calendar.google.com')) continue
    counts.set(d, (counts.get(d) ?? 0) + 1)
  }
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, DOMAINS_MAX).map(([d]) => d)
}

/**
 * Whether a meeting is internal: at least one attendee has an email, and every attendee email is on one of the
 * person's own domains (calendar resource addresses, such as rooms, left out). Unknown own emails: never internal.
 * A personal mail address, or any other domain, is an external attendee.
 */
export function ownDomainOnly(attendees: { email?: string | null }[], ownEmails: (string | null | undefined)[] = []): boolean {
  const own = new Set(ownEmails.map(domainOf).filter(Boolean))
  if (!own.size) return false
  let seen = 0
  for (const a of attendees) {
    const d = domainOf(a.email)
    if (!d || d.endsWith('calendar.google.com')) continue
    if (!own.has(d)) return false
    seen++
  }
  return seen > 0
}

export type SourceCall = (name: string, argsJson: string, opts?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<string>

export function createMeetingSource(o: {
  /** the enabled servers' read-only tools, in Settings order; [] when the servers may not be used. Context only */
  tools: () => OleTool[] | Promise<OleTool[]>
  call: SourceCall
  /** the host calendar: the only source of meetings */
  calendar?: { upcoming(fromMs: number, toMs: number): Promise<Meeting[]> }
  /** the #93 failure line, one per server that failed */
  log?: (line: string) => void
  contextTimeoutMs?: number
  /** the tools the attendees' domains and the invite's hints and account may go to (enrich's mayGetNames, #91); without it, none */
  mayGetDomains?: (tool: OleTool) => boolean
}): MeetingSource {
  const log = o.log ?? ((line: string) => console.info(line))

  const timed = async (p: Promise<string>, ms: number): Promise<string> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms) })])
    } finally { clearTimeout(timer) }
  }

  return {
    async upcomingMeetings(fromMs, toMs) {
      return o.calendar ? o.calendar.upcoming(fromMs, toMs) : []
    },

    async meetingNow(atMs) {
      if (!o.calendar) return null
      return eventNow(await o.calendar.upcoming(atMs - 12 * 60 * 60_000, atMs + 60 * 60_000), atMs)
    },

    async meetingContext(q, opts) {
      const offering = (await o.tools()).filter(t => t.tool === MEETING_CONTEXT_TOOL && (!opts?.allow || opts.allow(t)))
      const ms = o.contextTimeoutMs ?? MEETING_CONTEXT_TIMEOUT_MS
      for (const tool of offering) {
        const argsJson = JSON.stringify(meetingContextArgs(tool, o.mayGetDomains?.(tool) ? q : { ...q, domains: null, hints: null, account: null }))
        try {
          const result = await timed(o.call(tool.name, argsJson, { timeoutMs: ms }), ms)
          if (/^error:/.test(result)) throw new Error(result.slice(6).trim().slice(0, 120))
          if (serverMatched(result)) return { tool, serverName: tool.serverName, argsJson, result }
        } catch (e) {
          // a failure costs nothing: the next server, then the model's own loop
          log(`ole prepare: ${MEETING_CONTEXT_TOOL} on ${tool.serverName} failed (${failureKind(e)}), using the tool loop`)
        }
      }
      return null
    },
  }
}

/** the kind of a fast-path failure for the log (#95): never the server's own message, which may carry URLs or ids */
export function failureKind(e: unknown): 'timeout' | 'transport' | 'server error' {
  const m = e instanceof Error ? e.message : String(e)
  if (/timed? ?out|timeout|abort/i.test(m)) return 'timeout'
  if (/fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|network|socket|unreachable/i.test(m)) return 'transport'
  return 'server error'
}

/** a result that is a non-empty JSON object whose `matchedBy` is set: the server found the meeting's record (#93) */
export function serverMatched(result: string): boolean {
  let v: unknown
  try { v = JSON.parse(result) } catch { return false }
  if (!v || typeof v !== 'object' || Array.isArray(v) || !Object.keys(v).length) return false
  const by = (v as Record<string, unknown>).matchedBy
  return by !== null && by !== undefined && by !== false && by !== ''
}

const declaredOf = (tool: OleTool): Set<string> | null => {
  const props = tool.parameters?.properties
  return props && typeof props === 'object' && Object.keys(props).length ? new Set(Object.keys(props)) : null
}
const propType = (tool: OleTool, key: string): unknown => {
  const p = (tool.parameters?.properties as Record<string, unknown> | undefined)?.[key]
  return p && typeof p === 'object' ? (p as { type?: unknown }).type : undefined
}

/** the argument names a meeting-context tool may declare for the attendees' domains */
const DOMAIN_ARGS = ['attendee_domains', 'domains', 'email_domains']

/** the argument names a meeting-context tool may declare for the calendar invite's hints */
const HINT_ARGS = ['invite_hints', 'calendar_hints', 'hints']
/** the argument names a meeting-context tool may declare for the account the invite names */
const ACCOUNT_ARGS = ['account', 'account_name', 'organization', 'company']

/**
 * the arguments a meeting-context tool gets: only known values, and only those its schema declares when it declares
 * any. The attendees' domains go only to a tool that declares one of DOMAIN_ARGS (an array or a comma-separated string),
 * the invite's hints only to one that declares one of HINT_ARGS, and the account the invite names to one that declares
 * one of ACCOUNT_ARGS, else as the focus when none was given (the match to try first, as a domain is). The meeting source
 * leaves all three out for a tool not allowed to receive names (#91)
 */
export function meetingContextArgs(tool: OleTool, o: MeetingQuery): Record<string, string | string[]> {
  const declared = declaredOf(tool)
  const account = o.account?.trim() || null
  const accountKey = declared && account ? ACCOUNT_ARGS.find(k => declared.has(k)) : undefined
  const known: Record<string, string | null> = {
    meeting_title: o.title,
    focus: o.focus || (accountKey ? null : account),
    starts_at: o.startsAt !== null && Number.isFinite(o.startsAt) ? new Date(o.startsAt).toISOString() : null,
  }
  const args: Record<string, string | string[]> = {}
  for (const [k, v] of Object.entries(known)) if (v && (!declared || declared.has(k))) args[k] = v
  const domains = (o.domains ?? []).filter(Boolean)
  const key = declared && domains.length ? DOMAIN_ARGS.find(k => declared.has(k)) : undefined
  if (key) args[key] = propType(tool, key) === 'array' ? domains : domains.join(', ')
  const hints = o.hints?.trim()
  const hintKey = declared && hints ? HINT_ARGS.find(k => declared.has(k)) : undefined
  if (hintKey) args[hintKey] = hints!
  if (accountKey) args[accountKey] = account!
  return args
}
