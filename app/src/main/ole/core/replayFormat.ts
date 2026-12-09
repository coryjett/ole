// Ole: the replay fixture format (#66) and how a failed turn is named. Shared by the dev-only harness (replay.ts) and
// the app's "Export for replay" (#70), which must not import the harness itself.
import type { TranscriptLine } from './bullets'

/**
 * one lookup the model asked for, and what the server answered when the call was recorded. Since #198 also its time:
 * ms until the turn had an answer, slow when the live timeout answered (result is then the slow text), lateMs when the
 * slow request's own answer came, chars the answer's length
 */
export type ReplayToolCall = { name: string; arguments?: Record<string, unknown>; result?: string; ms?: number; slow?: true; lateMs?: number; chars?: number }
/** one live lookup of the call (#198): when, which tool, how it was answered (liveLookup.ts), and a finished request's ms */
export type ReplayLookup = { atMs: number; name: string; event: 'ok' | 'error' | 'timeout' | 'cache' | 'store'; ms?: number }
/** one model reply: final bullets (as `bullets` or raw `content`), lookups, or a failure; latencyMs is how long it took */
export type ReplayReply = { content?: string | null; bullets?: unknown[]; toolCalls?: ReplayToolCall[]; error?: string; latencyMs?: number }
/** the model replies of one bullets turn, in order: lookups first (if any), then the answer */
export type ReplayTurn = { replies: ReplayReply[]; atMs?: number }
/**
 * a final line; arrivalMs: when it reached Ole, from the start of the call (#198), else it arrives at its startMs;
 * replaces: the `early` lines it stood in for, by index, as session.ts replaced them
 */
export type ReplayLine = TranscriptLine & { arrivalMs?: number; replaces?: number[] }
/** an early line (#198): cut from the other side's live words before its final, pushed at its arrivalMs */
export type ReplayEarlyLine = TranscriptLine & { arrivalMs: number }
/** engine settings a replay may set (clamped, replay.ts replaySettings); staleMs 0 turns the waiting trigger off (#241) */
export type ReplaySettings = { minIntervalMs?: number; fastMinMs?: number; fastEarlyMinMs?: number; staleMs?: number; windowMs?: number; maxLookupsPerMinute?: number
  /** fast turns a minute, and while early lines flow (bullets.ts FAST_PER_MINUTE, FAST_EARLY_PER_MINUTE) */
  fastPerMinute?: number; fastEarlyPerMinute?: number
  /** the most tools a turn offers (tools.ts LIVE_TOOLS_MAX) */
  toolsMax?: number
  /** the live lookup's timeout and a quick lookup's (liveLookup.ts: the setting, 2.5 s, and QUICK_TIMEOUT_MS) */
  liveTimeoutMs?: number; quickTimeoutMs?: number
  /** the tool bench (toolBench.ts): timeouts that bench a tool (0: never), how long, and whether a server's last record search stays (default, as the app; false benches it like any tool) */
  benchTimeouts?: number; benchMs?: number; benchKeepLastSearch?: boolean
  /** proactive lookups a minute (proactive.ts PROACTIVE_PER_MINUTE) and the finder's own cap (finder.ts LOOKUPS_PER_MINUTE) */
  proactivePerMinute?: number; finderPerMinute?: number }

export type ReplayFixture = {
  name: string
  /** the prepared briefing the call had */
  briefing: { meetingTitle?: string | null; focus?: string | null; text: string }
  /** tool names offered to the model, as `<server>__<tool>` */
  tools?: string[]
  /** startMs from the start of the call */
  transcript: ReplayLine[]
  /** early lines (#198), each pushed at its arrivalMs; absent on fixtures from before they were kept */
  early?: ReplayEarlyLine[]
  turns: ReplayTurn[]
  /** when the recording stopped; default 5 s after the last line starts */
  endMs?: number
  /** model latency for replies that do not give their own; default 0 */
  latencyMs?: number
  /** engine settings for this replay; defaults are the app's, except staleMs: off unless set (an export sets the app's) */
  settings?: ReplaySettings
  /** every live lookup's outcome and time (#198); absent on calls exported before */
  lookups?: ReplayLookup[]
  /** when the call stopped, epoch ms (#198) */
  endedAt?: number
  /** tools their server marked closed-world (#86); absent on calls exported before */
  closedWorld?: string[]
}

export type FailureKind = `http ${number}` | 'timeout' | 'network' | 'parse' | 'error'

/**
 * A failed turn as a coarse kind, never its text: the engine's error message can carry a server's words, a URL or
 * part of a key, so the report keeps only an HTTP status or one of timeout, network, parse, error.
 */
export function classifyFailure(reason: string): FailureKind {
  const status = reason.match(/\((\d{3})\)/)?.[1] ?? reason.match(/(?:^|\b(?:status|http|code)\s*:?\s*)([45]\d\d)\b/i)?.[1]
  if (status) return `http ${Number(status)}`
  if (/rejected the api key|unauthori[sz]ed/i.test(reason)) return 'http 401'
  if (/time[d ]?\s?out|abort/i.test(reason)) return 'timeout'
  if (/fetch failed|network|socket|ECONN\w*|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|getaddrinfo/i.test(reason)) return /ETIMEDOUT/.test(reason) ? 'timeout' : 'network'
  if (/json|parse|unexpected token/i.test(reason)) return 'parse'
  return 'error'
}
