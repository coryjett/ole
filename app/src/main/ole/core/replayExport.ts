// Ole: a saved meeting as a replay fixture (#70), in the format of the dev replay harness (#66, replayFormat.ts).
// Pure: the session reads the meeting, the briefing and the recorded turns, this builds the file's content.
import type { ReplayEarlyLine, ReplayFixture, ReplayLine, ReplayReply, ReplayToolCall } from './replayFormat'
import type { RecordedLine, RecordedLookup, RecordedTurn } from './turnRecorder'
import { STALE_LINE_MS } from './bullets'
import { englishGenericTitle, type GenericTitle } from './titles'

/** a transcript line as Yogurt's store keeps it */
export type ExportSegment = { track: 'me' | 'them'; speaker?: string | null; text: string; startMs: number; endMs?: number }

export type ExportInput = {
  /** the fixture's name */
  name: string
  meetingTitle: string
  /** the calendar attendees' names (and addresses), for anonymizing */
  attendees?: Array<{ name: string; email?: string | null }>
  segments: ExportSegment[]
  briefing: { text: string; meetingTitle?: string | null; focus?: string | null }
  /** tool names offered to the model, `<server>__<tool>` */
  tools: string[]
  /** the recorded bullets turns; none for a call recorded before they were kept (the fixture is then for --live) */
  turns?: RecordedTurn[]
  /** the early and final lines as they reached Ole (#198); none for a call recorded before they were kept */
  lines?: RecordedLine[]
  /** when the call stopped, ms from its start (#198) */
  endMs?: number
  /** every live lookup's outcome and time, numbers and tool names only (#198) */
  lookups?: RecordedLookup[]
  /** when the call stopped, epoch ms (#198) */
  endedAt?: number
  /** tools their server marked closed-world (#86) */
  closedWorld?: string[]
  anonymize?: boolean
  /** the host's default-title check (OleHost.genericTitle); English by default */
  genericTitle?: GenericTitle
}

/** labels the live engine itself gives a line with no name; they name nobody, so anonymizing keeps them */
const GENERIC_SPEAKERS = new Set(['me', 'them', 'you'])
/** what separates the account from the topic in a meeting title: "Acme: security review", "Acme <> Us", "Acme - sync" */
const TITLE_SEPARATOR = /\s*(?::|\||<>|\s[-–—x]\s|\/\/)\s*/i
const LINK = /\bhttps?:\/\/[^\s"'<>()[\]{}\\]+/gi
const EMAIL = /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const lineSpeaker = (s: ExportSegment) => s.speaker?.trim() || (s.track === 'me' ? 'Me' : 'Them')

/** the account a meeting title names, when it has one before a separator; null when that can't be told */
export function accountFromTitle(title: string): string | null {
  const parts = title.split(TITLE_SEPARATOR).map(p => p.trim()).filter(Boolean)
  if (parts.length < 2) return null
  const first = parts[0]
  return first.length >= 2 && first.length <= 60 && !GENERIC_SPEAKERS.has(first.toLowerCase()) ? first : null
}

/**
 * The replacements anonymizing makes, longest first. Speakers and attendees become "Speaker 1", "Speaker 2"… in order
 * of first appearance (full name, and each part of it of 3+ letters, matched as whole words with their capital letter);
 * every link becomes https://example.com/link-N (the same link, the same N) and every email address "[email]";
 * the meeting title (unless it is a default one like "Meeting") and the account before its separator become "Account".
 */
export function anonymizer(o: { meetingTitle: string; briefingTitle?: string | null; speakers: string[]; attendees: string[]; genericTitle?: GenericTitle }): {
  speaker(name: string): string
  text(s: string): string
} {
  const labels = new Map<string, string>()
  const label = (name: string) => {
    const k = name.trim().toLowerCase()
    if (!k || GENERIC_SPEAKERS.has(k)) return null
    if (!labels.has(k)) labels.set(k, `Speaker ${labels.size + 1}`)
    return labels.get(k)!
  }
  const rules: Array<{ re: RegExp; to: string; len: number }> = []
  const add = (from: string, to: string, flags: string) => {
    const f = from.trim()
    if (f.length >= 2) rules.push({ re: new RegExp(`(?<![\\w])${escape(f)}(?![\\w])`, flags), to, len: f.length })
  }
  for (const name of [...o.speakers, ...o.attendees]) {
    const to = label(name)
    if (!to) continue
    add(name, to, 'gi')
    const parts = name.trim().split(/\s+/)
    if (parts.length > 1) for (const p of parts) if (/^\p{L}{3,}$/u.test(p)) add(p, to, 'g')
  }
  for (const t of [o.meetingTitle, o.briefingTitle ?? '']) {
    // "Meeting", "Zoom call": a default title names nothing, and replacing it would rewrite ordinary words
    if (!t.trim() || (o.genericTitle ?? englishGenericTitle)(t)) continue
    add(t, 'Account', 'gi')
    const account = accountFromTitle(t)
    if (account) add(account, 'Account', 'gi')
  }
  rules.sort((a, b) => b.len - a.len)
  // each distinct link becomes its own example.com placeholder, so a bullet's link still matches the result it came from
  const links = new Map<string, string>()
  const link = (match: string) => {
    const url = match.replace(/[.,;:!?]+$/, ''), rest = match.slice(url.length)
    if (!links.has(url)) links.set(url, `https://example.com/link-${links.size + 1}`)
    return links.get(url)! + rest
  }
  return {
    speaker: (name) => label(name) ?? name,
    text: (s) => rules.reduce((t, r) => t.replace(r.re, r.to), s.replace(EMAIL, '[email]').replace(LINK, link)),
  }
}

/**
 * Anonymized, a tool's server prefix (`<server>__<tool>`) becomes server1, server2… in order of first appearance, the
 * same everywhere in the fixture (tools, lookups asked, the call's lookups, closed-world marks), so a replay still
 * matches them; the tool's own name is kept. Not anonymized, names stay as they are.
 */
export function serverLabels(): (name: string) => string {
  const labels = new Map<string, string>()
  return name => {
    const at = name.indexOf('__')
    if (at < 1) return name
    const server = name.slice(0, at)
    if (!labels.has(server)) labels.set(server, `server${labels.size + 1}`)
    return `${labels.get(server)}${name.slice(at)}`
  }
}

/** a recorded turn as the harness reads it: the replies in order, each with its own latency */
const toReply = (r: RecordedTurn['replies'][number], text: (s: string) => string, tool: (name: string) => string = n => n): ReplayReply => ({
  ...(r.content !== undefined ? { content: r.content === null ? null : text(r.content) } : {}),
  ...(r.toolCalls?.length ? { toolCalls: r.toolCalls.map((c): ReplayToolCall => ({
    name: tool(c.name),
    ...(c.arguments ? { arguments: mapStrings(c.arguments, text) as Record<string, unknown> } : {}),
    ...(c.result !== undefined ? { result: text(c.result) } : {}),
    // its time (#198): numbers only
    ...(c.ms !== undefined ? { ms: c.ms } : {}), ...(c.slow ? { slow: true as const } : {}), ...(c.lateMs !== undefined ? { lateMs: c.lateMs } : {}), ...(c.chars !== undefined ? { chars: c.chars } : {}),
  })) } : {}),
  ...(r.error !== undefined ? { error: r.error } : {}),
  latencyMs: r.latencyMs,
})

const mapStrings = (v: unknown, f: (s: string) => string): unknown =>
  typeof v === 'string' ? f(v) : Array.isArray(v) ? v.map(x => mapStrings(x, f))
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapStrings(x, f)])) : v

/**
 * The replay fixture for a saved call. Anonymized, the same replacements run over every text in it (transcript,
 * briefing, replies, lookup arguments and results), so what the engine checks against still matches.
 */
export function buildReplayFixture(i: ExportInput): ReplayFixture {
  const lines = i.segments.filter(s => s.text.trim()).sort((a, b) => a.startMs - b.startMs)
  const recorded = i.lines ?? []
  const earlyRecorded = recorded.filter(l => l.early && l.text?.trim())
  const speakers = [...new Set([...lines.map(lineSpeaker), ...earlyRecorded.map(l => l.speaker?.trim() || 'Them')])]
  const anon = i.anonymize ? anonymizer({ meetingTitle: i.meetingTitle, briefingTitle: i.briefing.meetingTitle, speakers, attendees: (i.attendees ?? []).map(a => a.name), genericTitle: i.genericTitle }) : null
  const text = anon ? anon.text : (s: string) => s
  // a tool's server, anonymized as server1, server2… (the tools first, so they number the same in every export of a call)
  const tool = anon ? serverLabels() : (n: string) => n
  const tools = i.tools.map(tool)
  // arrival times (#198): each saved line gets its final's, matched by track and start; the early lines in arrival order
  const early: ReplayEarlyLine[] = []
  const earlyIndex = new Map<number, number>()
  recorded.forEach((l, n) => {
    if (!l.early || !l.text?.trim()) return
    earlyIndex.set(n, early.length)
    const speaker = l.speaker?.trim() || 'Them'
    early.push({ speaker: anon ? anon.speaker(speaker) : speaker, text: text(l.text), startMs: l.startMs, arrivalMs: l.atMs })
  })
  const finals = new Map<string, RecordedLine[]>()
  for (const l of recorded) if (!l.early) { const k = `${l.track}\0${l.startMs}`; finals.set(k, [...(finals.get(k) ?? []), l]) }
  const arrivalOf = (s: ExportSegment): Pick<ReplayLine, 'arrivalMs' | 'replaces'> => {
    const f = finals.get(`${s.track}\0${s.startMs}`)?.shift()
    if (!f) return {}
    const replaces = (f.replaces ?? []).flatMap(n => earlyIndex.has(n) ? [earlyIndex.get(n)!] : [])
    return { arrivalMs: f.atMs, ...(replaces.length ? { replaces } : {}) }
  }
  const timed = recorded.length > 0
  const ends = [...lines.map(s => s.endMs ?? s.startMs), ...recorded.map(l => l.atMs), ...(timed && i.endMs !== undefined ? [i.endMs] : [])]
  const endMs = ends.length ? Math.max(...ends) : undefined
  const briefingTitle = i.briefing.meetingTitle ?? null
  return {
    name: i.name,
    briefing: {
      meetingTitle: briefingTitle === null ? null : text(briefingTitle),
      focus: i.briefing.focus == null ? null : text(i.briefing.focus),
      text: text(i.briefing.text),
    },
    tools,
    transcript: lines.map(s => ({ speaker: anon ? anon.speaker(lineSpeaker(s)) : lineSpeaker(s), text: text(s.text), startMs: s.startMs, ...(timed ? arrivalOf(s) : {}) })),
    ...(early.length ? { early } : {}),
    turns: (i.turns ?? []).map(t => ({ replies: t.replies.map(r => toReply(r, text, tool)), ...(timed ? { atMs: t.atMs } : {}) })),
    ...(endMs !== undefined && endMs > 0 ? { endMs } : {}),
    // a call with its lines kept ran with the waiting trigger (#241): the replay runs with it too
    ...(timed ? { settings: { staleMs: STALE_LINE_MS } } : {}),
    // the call's lookups with their time and the tools' closed-world marks (#198): numbers and tool names only
    ...(i.lookups?.length ? { lookups: i.lookups.map(l => ({ ...l, name: tool(l.name) })) } : {}),
    // when the call ended is an absolute time: an anonymized export leaves it out (a replay then finds the call's
    // timing line by its line counts)
    ...(i.endedAt !== undefined && !anon ? { endedAt: i.endedAt } : {}),
    ...(i.closedWorld?.length ? { closedWorld: i.closedWorld.map(tool) } : {}),
  }
}

/** the file name the save panel suggests: ole-replay-2026-11-20.json */
export function exportFileName(at: number): string {
  const d = new Date(at)
  return `ole-replay-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`
}
