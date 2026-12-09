// Ole: keeps each live bullets turn of a call (#70), so a saved meeting can be exported as a replay fixture (#66).
// Wraps the engine's chat and lookup functions; the engine itself is unchanged. Kept in memory during the call and
// saved with the meeting on this Mac (meetings/<id>/ole-turns.json). Never logged, never sent anywhere.
import { callKey, type CallToolFn, type ChatFn, type TranscriptLine } from './bullets'
import { classifyFailure, type FailureKind } from './replayFormat'
import { RESULT_CAP } from './tools'
import { SLOW_RESULT } from './liveLookup'
import type { McpEvent } from './latency'

/**
 * a lookup the model asked for and what the server answered (absent when Ole refused it: a repeat, the rate, unknown).
 * Numbers only besides (#198, for a replay of lookups with their time): ms until the turn had its answer, slow when
 * the live timeout answered instead (the result is then SLOW_RESULT), lateMs when the slow request's own answer came,
 * chars: the answer's length
 */
export type RecordedToolCall = { name: string; arguments?: Record<string, unknown>; result?: string; ms?: number; slow?: true; lateMs?: number; chars?: number }
/**
 * one live lookup of the call as liveLookup.ts measured it (#198): when, which tool, how it was answered and, for a
 * request that finished, how long it took. Every live lookup (bullets, proactive, Go deeper, the chat), numbers and
 * the tool's name only
 */
export type RecordedLookup = { atMs: number; name: string; event: McpEvent; ms?: number }
/** one model reply: its content, its lookups, or the kind of failure (never the error text); latencyMs: how long it took */
export type RecordedReply = { content?: string | null; toolCalls?: RecordedToolCall[]; error?: FailureKind; latencyMs: number }
/** one bullets turn: when it started (ms from the start of the call) and the model's replies in order */
export type RecordedTurn = { atMs: number; replies: RecordedReply[] }
/**
 * a line as it reached Ole (#198), so a replay takes it at the call's own pace: atMs from the call's start. An early
 * line keeps its speaker and words (cut from the live words, never saved otherwise); a final only its times, as the
 * saved transcript has its words; replaces: the early lines (their index in `lines`) the final stood in for
 */
export type RecordedLine = { atMs: number; track: 'me' | 'them'; startMs: number; endMs?: number; early?: true; speaker?: string; text?: string; replaces?: number[] }
/** what is saved as ole-turns.json */
export type RecordedCall = {
  version: 1
  /** the briefing's title and focus when the call ended (its text is saved as ole-briefing.md) */
  briefing?: { meetingTitle: string | null; focus: string | null }
  /** every tool name offered to the model during the call */
  tools: string[]
  turns: RecordedTurn[]
  /** every early and final line as it reached Ole (#198); absent on calls saved before, or with none */
  lines?: RecordedLine[]
  /** when the call stopped, ms from its start (#198) */
  endMs?: number
  /** every live lookup's outcome and time (#198); absent on calls saved before, or with none */
  lookups?: RecordedLookup[]
  /** when the call stopped, epoch ms (#198): a replay finds the call's own timing line in the log by it */
  endedAt?: number
  /** the offered tools their server marked closed-world (openWorldHint false), which may get names (#86): a replay offers them as the call did */
  closedWorld?: string[]
  /**
   * every live tool the call could offer (#198), names only: `tools` holds the ones its turns were offered, which since
   * the live pick (pickLiveTools) is a few of them, so a replay picks from these instead
   */
  allTools?: string[]
}

/** live lookups kept per call (#198) */
export const LOOKUPS_MAX = 3_000

/** turns kept per call: about 3.75 hours at one turn every 45 s */
export const TURNS_MAX = 300
/** lines kept per call (#198): about 2 hours of early lines and finals; past it no more are kept */
export const LINES_MAX = 6_000
/** an early line's words are cut to this */
export const EARLY_TEXT_MAX = 500
/** cut to max at a word boundary: a word cut in half could be part of a name the export's anonymizer, which matches whole words, then misses */
const cutWords = (s: string, max: number) => s.length <= max ? s : s.slice(0, max + 1).replace(/\s*\S*$/, '')
/** a reply's content is cut to this */
export const CONTENT_CAP = 20_000
/** a lookup result is cut to the runner's own cap plus its "[truncated]" marker, so what the engine saw is kept whole */
const RESULT_KEEP = RESULT_CAP + 20

const toolNames = (tools: unknown): string[] => Array.isArray(tools)
  ? tools.map(t => (t as { function?: { name?: unknown } })?.function?.name).filter((n): n is string => typeof n === 'string')
  : []

const parseArgs = (json: string): Record<string, unknown> | undefined => {
  try { const v: unknown = json?.trim() ? JSON.parse(json) : {}; return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined } catch { return undefined }
}

export function createTurnRecorder(o: { chat: ChatFn; callTool: CallToolFn; now?: () => number; startedAt?: number; max?: number
  /** a slow lookup's late answer (liveLookup.ts), to time it; none: lateMs is not kept */
  late?: (name: string, argsJson: string) => Promise<string> | undefined }): {
  chat: ChatFn
  callTool: CallToolFn
  /** a line reached Ole (#198): atMs from the call's start; replaces: the early lines a final stood in for */
  line(l: { line: TranscriptLine; track: 'me' | 'them'; endMs?: number; atMs: number; early?: boolean; replaces?: readonly TranscriptLine[] }): void
  /** one live lookup's outcome (liveLookup.ts onEvent): numbers and the tool's name only */
  lookup(name: string, event: McpEvent, ms?: number): void
  /** a copy of what was recorded so far */
  recorded(): Omit<RecordedCall, 'version' | 'briefing'>
} {
  const now = o.now ?? Date.now
  const startedAt = o.startedAt ?? now()
  const max = o.max ?? TURNS_MAX
  const turns: RecordedTurn[] = []
  const tools = new Set<string>()
  /** the turn the engine is on; null once the cap is reached, so nothing more is kept */
  let current: RecordedTurn | null = null

  const chat: ChatFn = async (req) => {
    // a request ending in the user's message starts a turn; later ones (after lookups) continue it
    if (req.messages.at(-1)?.role === 'user') {
      current = turns.length < max ? { atMs: Math.max(0, now() - startedAt), replies: [] } : null
      if (current) turns.push(current)
    }
    for (const n of toolNames(req.tools)) tools.add(n)
    const turn = current
    const t0 = now()
    try {
      const reply = await o.chat(req)
      const toolCalls = reply.tool_calls?.map(c => {
        const args = parseArgs(c.function.arguments)
        return { name: c.function.name, ...(args ? { arguments: args } : {}) }
      })
      turn?.replies.push({
        ...(typeof reply.content === 'string' ? { content: reply.content.slice(0, CONTENT_CAP) } : toolCalls?.length ? {} : { content: null }),
        ...(toolCalls?.length ? { toolCalls } : {}),
        latencyMs: Math.max(0, now() - t0),
      })
      return reply
    } catch (e) {
      turn?.replies.push({ error: classifyFailure(e instanceof Error ? e.message : String(e)), latencyMs: Math.max(0, now() - t0) })
      throw e
    }
  }

  const callTool: CallToolFn = async (name, argsJson, opts) => {
    const turn = current
    const key = callKey(name, parseArgs(argsJson) ?? {})
    // the lookup belongs to the latest reply that asked for it and has no result yet
    const t0 = now()
    const keep = (result: string) => {
      const c = turn?.replies.at(-1)?.toolCalls?.find(c => c.result === undefined && callKey(c.name, c.arguments ?? {}) === key)
      if (!c) return
      c.result = result.slice(0, RESULT_KEEP)
      c.ms = Math.max(0, now() - t0)
      c.chars = result.length
      if (result !== SLOW_RESULT) return
      c.slow = true
      // the slow request's own answer, timed from the same start: what the server really took
      const late = o.late?.(name, argsJson)
      if (late) late.then(r => { c.lateMs = Math.max(0, now() - t0); c.chars = r.length }, () => { c.lateMs = Math.max(0, now() - t0) })
    }
    try { const result = await (opts ? o.callTool(name, argsJson, opts) : o.callTool(name, argsJson)); keep(result); return result } catch (e) { keep('lookup failed'); throw e }
  }

  const lookups: RecordedLookup[] = []
  const lookup = (name: string, event: McpEvent, ms?: number) => {
    if (lookups.length >= LOOKUPS_MAX) return
    const m = typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : undefined
    lookups.push({ atMs: Math.max(0, now() - startedAt), name: name.slice(0, 200), event, ...(m !== undefined ? { ms: m } : {}) })
  }

  const lines: RecordedLine[] = []
  /** each early line's index in `lines`, for the final that replaces it */
  const earlyAt = new WeakMap<TranscriptLine, number>()
  const ms = (n: number | undefined) => typeof n === 'number' && Number.isFinite(n) ? Math.max(0, Math.round(n)) : undefined
  const line = (l: Parameters<ReturnType<typeof createTurnRecorder>['line']>[0]) => {
    if (lines.length >= LINES_MAX) return
    const replaces = (l.replaces ?? []).map(e => earlyAt.get(e)).filter((i): i is number => i !== undefined)
    const endMs = ms(l.endMs)
    if (l.early) earlyAt.set(l.line, lines.length)
    lines.push({ atMs: ms(l.atMs) ?? 0, track: l.track, startMs: ms(l.line.startMs) ?? 0, ...(endMs !== undefined ? { endMs } : {}),
      ...(l.early ? { early: true as const, speaker: l.line.speaker.slice(0, 200), text: cutWords(l.line.text, EARLY_TEXT_MAX) } : {}), ...(replaces.length ? { replaces } : {}) })
  }

  return { chat, callTool, line, lookup, recorded: () => ({ tools: [...tools], turns: structuredClone(turns), ...(lines.length ? { lines: structuredClone(lines) } : {}),
    ...(lookups.length ? { lookups: structuredClone(lookups) } : {}) }) }
}

/** a saved ole-turns.json read back, keeping only well-formed parts; null for anything that is not one */
export function parseRecordedCall(v: unknown): RecordedCall | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  if (o.version !== 1 || !Array.isArray(o.turns)) return null
  const str = (x: unknown, cap: number) => typeof x === 'string' ? x.slice(0, cap) : undefined
  const turns: RecordedTurn[] = o.turns.slice(0, TURNS_MAX).filter(t => t && typeof t === 'object' && Array.isArray((t as RecordedTurn).replies)).map(t => {
    const turn = t as RecordedTurn
    return {
      atMs: typeof turn.atMs === 'number' && Number.isFinite(turn.atMs) ? turn.atMs : 0,
      replies: turn.replies.slice(0, 10).filter(r => r && typeof r === 'object').map(r => {
        const content = r.content === null ? null : str(r.content, CONTENT_CAP)
        const toolCalls = Array.isArray(r.toolCalls) ? r.toolCalls.slice(0, 20).filter(c => c && typeof c.name === 'string').map(c => ({
          name: c.name.slice(0, 200),
          ...(c.arguments && typeof c.arguments === 'object' && !Array.isArray(c.arguments) ? { arguments: c.arguments } : {}),
          ...(typeof c.result === 'string' ? { result: c.result.slice(0, RESULT_KEEP) } : {}),
          ...(msOf(c.ms) !== undefined ? { ms: msOf(c.ms) } : {}), ...(c.slow === true ? { slow: true as const } : {}),
          ...(msOf(c.lateMs) !== undefined ? { lateMs: msOf(c.lateMs) } : {}), ...(msOf(c.chars) !== undefined ? { chars: msOf(c.chars) } : {}),
        })) : undefined
        return {
          ...(content !== undefined ? { content } : {}),
          ...(toolCalls?.length ? { toolCalls } : {}),
          ...(typeof r.error === 'string' ? { error: classifyFailure(r.error) } : {}),
          latencyMs: typeof r.latencyMs === 'number' && Number.isFinite(r.latencyMs) && r.latencyMs >= 0 ? r.latencyMs : 0,
        }
      }),
    }
  })
  const b = o.briefing && typeof o.briefing === 'object' ? o.briefing as Record<string, unknown> : null
  const lines = parseRecordedLines(o.lines)
  const lookups = parseRecordedLookups(o.lookups)
  const endedAt = msOf(o.endedAt)
  const names = (v: unknown) => Array.isArray(v) ? v.filter((n): n is string => typeof n === 'string').slice(0, 200).map(n => n.slice(0, 200)) : []
  const closedWorld = names(o.closedWorld), allTools = names(o.allTools)
  const endMs = typeof o.endMs === 'number' && Number.isFinite(o.endMs) && o.endMs >= 0 ? o.endMs : undefined
  return {
    version: 1,
    ...(b ? { briefing: { meetingTitle: str(b.meetingTitle, 300) ?? null, focus: str(b.focus, 200) ?? null } } : {}),
    tools: Array.isArray(o.tools) ? o.tools.filter((n): n is string => typeof n === 'string').slice(0, 200).map(n => n.slice(0, 200)) : [],
    turns,
    ...(lines.length ? { lines } : {}),
    ...(endMs !== undefined ? { endMs } : {}),
    ...(lookups.length ? { lookups } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(closedWorld.length ? { closedWorld } : {}),
    ...(allTools.length ? { allTools } : {}),
  }
}

const msOf = (x: unknown): number | undefined => typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.round(x) : undefined
const EVENTS: readonly McpEvent[] = ['ok', 'error', 'timeout', 'cache', 'store']

/** saved live lookups (#198) read back: well-formed ones only */
function parseRecordedLookups(v: unknown): RecordedLookup[] {
  if (!Array.isArray(v)) return []
  return v.slice(0, LOOKUPS_MAX).flatMap((x): RecordedLookup[] => {
    const o = x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : null
    const atMs = msOf(o?.atMs), ms = msOf(o?.ms)
    if (!o || atMs === undefined || typeof o.name !== 'string' || !EVENTS.includes(o.event as McpEvent)) return []
    return [{ atMs, name: o.name.slice(0, 200), event: o.event as McpEvent, ...(ms !== undefined ? { ms } : {}) }]
  })
}

/** saved lines (#198) read back: well-formed ones only, an early line with its words, a replaced index only of an earlier early line */
function parseRecordedLines(v: unknown): RecordedLine[] {
  if (!Array.isArray(v)) return []
  const ms = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : undefined
  const out: RecordedLine[] = []
  /** what each kept line's saved index became, for replaces */
  const at = new Map<number, number>()
  v.slice(0, LINES_MAX).forEach((x, i) => {
    const o = x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : null
    const atMs = ms(o?.atMs), startMs = ms(o?.startMs), endMs = ms(o?.endMs)
    if (!o || atMs === undefined || startMs === undefined || (o.track !== 'me' && o.track !== 'them')) return
    const early = o.early === true
    if (early && (typeof o.text !== 'string' || !o.text.trim() || typeof o.speaker !== 'string')) return
    const replaces = !early && Array.isArray(o.replaces)
      ? o.replaces.flatMap(r => typeof r === 'number' && at.has(r) && out[at.get(r)!].early ? [at.get(r)!] : []) : []
    at.set(i, out.length)
    out.push({ atMs, track: o.track, startMs, ...(endMs !== undefined ? { endMs } : {}),
      ...(early ? { early: true as const, speaker: (o.speaker as string).slice(0, 200), text: cutWords(o.text as string, EARLY_TEXT_MAX) } : {}), ...(replaces.length ? { replaces } : {}) })
  })
  return out
}
