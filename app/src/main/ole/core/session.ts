// Ole: the live call companion. Before the call, the model gathers a briefing from the MCP servers' read-only tools
// (prepare.ts); during it, context bullets from the transcript, the briefing and throttled tool lookups (bullets.ts).
import { DIRECTIONS_MAX, NOTE_MAX, steerLine } from './steer'
import type { McpServerConfig, OleAnswer, OleBullet, OleCallMemory, OleChatAction, OleChatResult, OleCorrection, OleExportResult, OleLiveState, OleTool, PreparedContext, SecretName } from './types'
import { correctBullet, correctionLine, correctMemory, withCorrection } from './corrections'
import { CHAT_MAX, routeMessage, type Routed } from './chat'
import type { OleHost } from './host'
import { providersOf } from './providers'
import { isRemote, modelFor, resolveSection, secretCandidates, type SectionId } from './sections'
import { retireSharedKnowledge, serversOf } from './servers'
import { openaiChat } from './openai'
import { createMcpClient } from './mcp'
import { collectTools, collectWarmupPrompts, createToolRunner, isLiveTool, pickLiveTools, type Unavailable } from './tools'
import { prepareContext } from './prepare'
import { createLocalChat, type LocalRun } from './localChat'
import { createBulletsEngine, generalTools, hasMatchedRecord, pinnedNotes, stripMentioned, turnLine, type BulletsEngine, type ChatFn, STALE_LINE_MS } from './bullets'
import { answerQuestion, askErrorKind, NO_ANSWER } from './ask'
import { buildThread, isRework, lookedOf, needsFollowUp, resolveFollowUp, reworkAnswer, threadOf, type AskThread, type LookupMade } from './askThread'
import { createEnricher, mayGetNames, type Enricher } from './enrich'
import { nextMeeting as pickNextMeeting, NOW_WINDOW_MS, pickAutoPrepare, sameEvent } from './calendarMatch'
import { nextStatus } from './nextStatus'
import { createMeetingSource, failureKind, ownDomainOnly, type Meeting, type SourceCall } from './meetingSource'
import { accountSearchTools, autoPickDue, createSubjectResolver, resultNames, searchArgs, SUBJECT_AUTO_PICK_MS, SUBJECT_NAME_MAX, SUBJECT_RETRY_MS, type SubjectResolution, type SubjectResolver } from './subject'
import { matchedRecordName, mentions } from './anonymize'
import { MEETING_CONTEXT_TOOL } from './tools'
import { feedbackOf, recordRating } from './feedback'
import { createTurnRecorder, type RecordedCall } from './turnRecorder'
import { callMemoryText, createCallSummarizer, EMPTY_MEMORY, fromOleNotes, isEmptyMemory } from './callSummary'
import { createTopicTracker, type TopicTracker } from './topics'
import { buildReplayFixture, exportFileName } from './replayExport'
import { cleanOrg, matchedOrg, titleWithOrg } from './orgTitle'
import { createLiveLookup, LIBRARY_LOOKUP_MS, liveTimeoutOf } from './liveLookup'
import { createToolBench, searchGroup } from './toolBench'
import { createSpeedTally, saveCallSpeed, type SpeedTally } from './serverSpeed'
import { createEarlyLines, type LiveReading } from './earlyLines'
import { buildLocalStore, capturing, usable } from './prefetch'
import { createLatencyRecorder, timingLine, type LatencyRecorder } from './latency'
import { callEnded, type BriefingStatus, type UsageEvent } from './usage'
import { createAccountStore, freshMsOf, retentionDaysOf, type StoredEntry } from './accountStore'
import { inviteHints, type InviteHints } from './inviteHints'
import { createDocsIndex, indexRequests, INDEX_DOCS_MAX, type IndexDoc } from './docsIndex'
import { createFinder, deeperSubject, docsQuery, foundText, lookupKindOf, productTermsOf } from './finder'
import { createIncrementFeed, type IncrementListener } from './increments'
import { competitorTermsOf, createProactive, urgentKey, type Proactive } from './proactive'
import { narrowForPrepare, type WarmupPrompt } from './tools'
import type { CallToolFn, TranscriptLine } from './bullets'
import type { LocalEntry } from './types'
import { createProviderKeys } from './providerKeys'

/** tools older than this are gathered again before the meeting source uses them (#98) */
const TOOLS_FRESH_MS = 10 * 60_000
/** a briefing prepared by hand is this call's only when it is at most this old when the call starts (#128) */
export const MANUAL_REUSE_MS = 15 * 60_000
/** how far ahead Home looks for the next meeting (#126) */
const NEXT_AHEAD_MS = 12 * 60 * 60_000
/** one account search for a heard name may take this long (#126) */
const SUBJECT_SEARCH_TIMEOUT_MS = 8_000

export type OleSessionOptions = {
  /** how often the servers are checked in the background; 0 turns the background check off (tests) */
  checkEveryMs?: number
  /** how much new conversation updates the running summary; default 3 minutes, 0 updates on every line (tests) */
  summaryEveryMs?: number
  /** how often, at most, the call's main topics are refreshed (#184); default 3 minutes of call time */
  topicsEveryMs?: number
  /** how often auto-prepare looks at the calendar; 0 turns the timer off (tests) */
  autoEveryMs?: number
  /**
   * how often the context database is tidied (#198): accounts unused past the retention window lose their prefetched
   * records and the docs index is rebuilt from the docs sources; default daily (and once at start), 0 off
   */
  housekeepingEveryMs?: number
}

/** how long after the last change to the product terms the docs index is rebuilt for them */
export const TERMS_REBUILD_DELAY_MS = 10_000

/** a question is cut to this */
const QUESTION_MAX = 500
/** an early line (#198) a final stands in for may start this much before the final does (its times are a reading's guess) */
const EARLY_SLACK_MS = 1_000
/** early lines whose final never came (a failed or dropped chunk) are let go this long after they end, or past this many */
const EARLY_KEEP_MS = 60_000
const EARLY_WAITING_MAX = 50
const ID = /^[0-9a-f-]{36}$/i

/**
 * The live call companion, host-agnostic: the host tells it about meetings and transcript lines and maps its own
 * requests (IPC in Yogurt) to `handlers`; everything else it needs comes through OleHost.
 */
/** what Ask outside calls on a remote model uses (0.1.8): the yogurt layer runs it (yogurt/libraryAsk.ts) */
export type LibrarySources = {
  /** Live runs on OpenAI or a Custom server and can run: the only time library Ask looks anything up on a server */
  enabled(): boolean
  /** Live's chat: the follow-up rewrite and the rework */
  chat: ChatFn
  /** the enabled servers' lookup tools now (loaded again when stale) and the servers that could not be listed */
  sources(): Promise<{ tools: readonly OleTool[]; unavailable: readonly Unavailable[] }>
  /** one lookup through its own live lookup layer: SLOW_RESULT when the server is slow, `error: ...` text when it failed */
  call: CallToolFn
  /** the curated product vocabulary: the only capitalized words a docs search may keep */
  productTerms?: () => ReadonlySet<string>
  /** anonymous usage stats, when the person opted in: counts only */
  usage?: (e: UsageEvent) => void
  log?: (line: string) => void
}

export type OleSession = {
  meetingStarted(m: { id: string; title: string }): void
  /** the recording was renamed (calendar match or the person): a briefing from a default title is prepared again once (#44) */
  meetingRenamed(m: { id: string; title: string }): void
  meetingStopped(id: string): void
  /**
   * A title the host generated for a finished meeting, as it should be saved (#154): with the organization the call
   * matched in front, unless it already names it. The host calls this only for titles it writes itself, never for one
   * the person set. Unchanged for an unmatched call, the live one, or a meeting Ole kept no organization for.
   */
  generatedTitle(meetingId: string, title: string): string
  /**
   * what Ole kept of a finished call, as markdown for the summary writer: pinned bullets, then the call's summary, open
   * questions, commitments and the questions asked. Given to the writer directly, never saved into the person's own
   * notes (#168). '' for the live call, an unknown id or a call where Ole kept nothing
   */
  notesInput(meetingId: string): string
  /** a final transcript line; endMs: where it ends, so it stands in for the early lines of its stretch (#198) */
  segment(seg: { meetingId: string; track: 'me' | 'them'; speaker?: string | null; text: string; startMs: number; endMs?: number }): void
  /**
   * the other side's live words of the chunk being spoken (#198): short early lines are cut from them (earlyLines.ts)
   * and reach the bullets' fast triggers and the proactive moments seconds before the final line does
   */
  reading(r: LiveReading): void
  bulletsOf(id: string): OleBullet[]
  /**
   * what Ask outside calls (library chat) on OpenAI or a Custom server uses (0.1.8, yogurt/libraryAsk.ts): Live's chat
   * for the follow-up rewrite and the rework, and the servers' read-only tools with their own live lookup
   */
  library: LibrarySources
  /** hands over the host's own model for Prepare once it exists (#5; Yogurt: its notes queue) */
  setLocal(run: LocalRun): void
  /** check the MCP servers now (at startup, on a timer, on wake), so a broken one is found before the call (#33) */
  checkServers(): Promise<void>
  /** prepare for a calendar meeting about to start, once per event (#52) */
  autoPrepare(): Promise<void>
  /** read the next meeting for Home (#126); the session's own timer does this, a host may also call it */
  refreshNext(): Promise<void>
  /**
   * applies the account data retention now (#198), after Settings saved it: accounts unused past the window lose their
   * prefetched records. It runs anyway at start and once a day; nothing without a context database
   */
  applyRetention(): void
  /**
   * the person's product terms changed in Settings: the docs index is rebuilt for them shortly after, never during a
   * call (a change made during one waits for the call to end). Nothing without a context database
   */
  productTermsChanged(): void
  /** the UI's requests, one per IPC channel in Yogurt; each takes the UI's input unchecked and validates it */
  handlers: OleHandlers
  /**
   * follows the live call's transcript in increments (#198): each part of it once, as the bullets engine takes it.
   * The function it returns stops following. Proactive lookups (part 4 of #198) will subscribe here.
   */
  onIncrement(fn: IncrementListener): () => void
}

export type OleHandlers = {
  /** ole:state */
  state(): OleLiveState
  /** ole:briefing: a meeting's briefing as it stood when the call ended (#35); '' when none */
  briefing(id: unknown): string
  /** ole:retry-servers (#33) */
  retryServers(): Promise<OleLiveState>
  /** ole:bullets: a saved meeting's context bullets, newest first */
  bullets(id: unknown): OleBullet[]
  /** ole:bullet:pin (#54) */
  pin(id: unknown, on: unknown): OleLiveState
  /** ole:bullet:rate (#55) */
  rate(id: unknown, rating: unknown): OleLiveState
  /**
   * ole:bullet:note (#174): the person's note on a live bullet; '' removes it. forMeeting, when given, must be the
   * live meeting (#182): bullet ids restart each call, so a note from an earlier call's view would hit this call's bullet
   */
  noteBullet(id: unknown, text: unknown, forMeeting?: unknown): OleLiveState
  /** ole:steer (#176): a direction for the rest of the call */
  steer(text: unknown): OleLiveState
  /**
   * ole:ask: a question during the call (#53). requestId (optional, from the UI): the handle ole:ask:cancel stops it
   * by (#122)
   */
  /** a question for the live call; forMeeting, when given, must be the live meeting (#125) */
  ask(question: unknown, requestId?: unknown, forMeeting?: unknown): Promise<OleLiveState>
  /**
   * ole:chat (#185): a message in the call's one chat box. One model turn decides what it is: a question (answered
   * as ole:ask does), a note for My notes, a correction to Ole's record, a direction, or several of them. requestId
   * and forMeeting as for ask; about: the id of the bullet whose 📝 opened the message, which takes the note
   */
  chat(text: unknown, requestId?: unknown, forMeeting?: unknown, about?: unknown): Promise<OleChatResult>
  /** ole:chat:undo (#185): takes back one action of a chat message of the live call */
  undo(entryId: unknown, actionId: unknown, forMeeting?: unknown): OleLiveState
  /** ole:ask:cancel: Stop on the Ask panel (#122); the pending answer is dropped, never saved */
  cancelAsk(requestId: unknown): OleLiveState
  /** ole:call: a saved meeting's summary, open questions and commitments (#82); null when Ole kept none */
  call(id: unknown): OleCallMemory | null
  /** ole:answers */
  answers(id: unknown): OleAnswer[]
  /** ole:export-replay: a saved call as a replay fixture (#70) */
  exportReplay(id: unknown, o: unknown): Promise<OleExportResult>
  /** ole:prepare */
  prepare(o: unknown): Promise<OleLiveState>
  /**
   * ole:subject:choose (#126): during a call, prepare for this name (a chip the conversation offered, or one the user
   * typed) and replace the call's briefing; the chosen record becomes the call's own record for anonymized sources
   */
  chooseSubject(name: unknown): Promise<OleLiveState>
  /** ole:prepared:clear (#128): before a call, discard the prepared briefing so no call picks it up */
  clearPrepared(): OleLiveState
  /**
   * ole:prepare:next (#142): Prepare now on Home's next meeting, exactly as auto-prepare would (its title, start and
   * note, prepared for that calendar event so the call reuses it); auto-prepare won't repeat it. Refused during a call
   * or while a Prepare runs.
   */
  prepareNext(): Promise<OleLiveState>
}

export function createOleSession(host: OleHost, o: OleSessionOptions = {}): OleSession {
  // the shared knowledge cache is gone (#198): its settings go too
  try { retireSharedKnowledge(host.settings) } catch (e) { host.log.warn('removing the old shared knowledge settings failed', e) }
  let prepared: PreparedContext | null = null
  let preparing = false
  let error: string | null = null
  let meetingId: string | null = null
  let engine: BulletsEngine | null = null
  let summarizer: ReturnType<typeof createCallSummarizer> | null = null
  /** the call's main topics (#184); null when live context can't run (then there are none, and never an error) */
  let topics: TopicTracker | null = null
  /** names said during the call, looked up in the background (#86), and the sections they added to the briefing */
  let enricher: Enricher | null = null
  /** proactive lookups during the call (#198 part 4, proactive.ts) */
  let proactive: Proactive | null = null
  let sections: string[] = []
  /** a briefing with this call's sections after it: a briefing prepared again mid-call keeps them (#86) */
  const withSections = (text: string) => sections.length ? [text.trim(), ...sections].filter(Boolean).join('\n\n') : text
  /** the user's notes, empty on any failure: a notes read never breaks a turn (#77) */
  const notesNow = (id: string) => { try { return host.notes?.read?.(id) ?? '' } catch { return '' } }
  let bullets: OleBullet[] = []
  let tools: OleTool[] = []
  /** enabled servers that failed the last time tools were loaded (#33) */
  let unavailable: Unavailable[] = []
  let call: SourceCall = async () => 'No MCP tools are available'
  /** when the tools were last gathered (0: never) */
  let toolsLoadedAt = 0
  let prepareSeq = 0
  /** the call's briefing came from a default title, so a real title prepares it once more (#44) */
  let preparedFromDefault = false
  /** how the briefing before a call came about: auto-prepare for a calendar event (#52), or by hand; decides whether a call reuses it (#128) */
  let preparedBy: { kind: 'auto'; event: Meeting } | { kind: 'manual'; at: number } | null = null
  /** the next meeting, for Home (#126) */
  let next: Meeting | null = null
  /** the subject picked up from the conversation (#126): the resolver, the call's named title and start, the choice */
  let resolver: SubjectResolver | null = null
  let callTitle: string | null = null
  let callStartsAt: number | null = null
  /** when the live call started (#137) */
  let callStartedAt: number | null = null
  let subject: { name: string; auto: boolean } | null = null
  let chosen = false, autoPicked = false
  /**
   * for the call's usage stats (usage.ts): when its first Right now card showed, its Go deeper and chat questions, and
   * the follow-ups rewritten from the chat before their lookups and the answers reworked from it (0.1.8)
   */
  let firstCardAt: number | null = null, goDeeperCount = 0, askCount = 0, rewriteCount = 0, reworkCount = 0
  const countQuestion = (question: string, forMeeting: string) => {
    if (forMeeting !== meetingId) return
    if (deeperSubject(question)) goDeeperCount++
    else askCount++
  }
  const firstCard = () => { if (firstCardAt === null) firstCardAt = host.clock.now() }
  /** how the briefing stands now: the person's pick, Ole's pick from a heard name, an internal match held back, a match, or none */
  const briefingStatus = (): BriefingStatus => chosen ? 'chosen' : autoPicked ? 'auto_picked' : offered ? 'held_internal' : hasMatchedRecord(prepared) ? 'ready' : 'none'
  /**
   * on an internal meeting, the record the title or the meeting's context matched, held back: offered as a choice, never
   * the call's subject or briefing until the person picks it. userBriefing: the person prepared this call's briefing
   */
  let offered: string | null = null
  let userBriefing = false
  /** bumped on every call start, stop and clear: a pending auto-pick from before never runs */
  let pickToken = 0
  /** live bullets and Ask get the lookup-style tools only (#15), and no single-record lookups on a call with no matching record (#57) */
  const liveTools = () => { const live = tools.filter(isLiveTool); return hasMatchedRecord(prepared) ? live : generalTools(live) }
  /** the tool names their server marked closed-world (#86), kept with the call for a replay (#198) */
  const closedWorldOf = (list: OleTool[]) => list.filter(t => t.openWorld === false).map(t => t.name)
  /**
   * a lookup tool that keeps timing out sits out the call's live turns for a while (toolBench.ts); Prepare never asks.
   * Never a server's last record search (searchGroup, #198: replays of alpha.60 calls kept more cards from a lookup
   * this way than with every slow search benched)
   */
  const bench = createToolBench({ now: () => host.clock.now(), group: searchGroup })
  /** what a live turn, Ask and the finder may use: the live tools but the benched ones */
  const callTools = () => bench.usable(liveTools())
  /** the call's live lookups by server, kept for Settings when it ends (serverSpeed.ts); null between calls */
  let speed: SpeedTally | null = null
  /** calendar events already auto-prepared */
  const autoDone = new Set<string>()
  let answers: OleAnswer[] = []
  /** what the person told Ole this call, oldest first (#176) */
  let directions: string[] = []
  /** the person's corrections to Ole's record this call, oldest first (#185) */
  let corrections: OleCorrection[] = []
  /** speaker names heard this call, and the ones a correction renamed (#185): old name to new */
  let speakers = new Set<string>()
  let renamed = new Map<string, string>()
  /** Undo for each chat action of this call, by `${entryId}/${actionId}` (#185) */
  let undos = new Map<string, () => void>()
  let answerSeq = 0
  const finishedAnswers = new Map<string, OleAnswer[]>()
  const finished = new Map<string, OleBullet[]>()
  const finishedBriefings = new Map<string, string>()
  const finishedCalls = new Map<string, OleCallMemory>()
  /** the organization each finished call matched (#154), for the title the host writes after the call */
  const finishedOrgs = new Map<string, string>()
  /** the call's bullets turns as they happen (#70); kept in memory, saved with the meeting when it stops */
  let recorder: ReturnType<typeof createTurnRecorder> | null = null
  const finishedTurns = new Map<string, RecordedCall>()

  /** how fast this call is (#198): time to card, summary and topics lag, MCP latency; null outside a call */
  let latency: LatencyRecorder | null = null
  /** when each transcript line reached Ole, for time to card (#198) */
  const arrivals = new WeakMap<TranscriptLine, number>()
  /** early lines (#198): cut from live words, waiting for the final line that stands in for them */
  const early = createEarlyLines({ now: () => host.clock.now() })
  let earlyWaiting: Array<{ line: TranscriptLine; track: 'me' | 'them'; startMs: number; endMs: number }> = []
  /** Prepare's own lookups while it runs, the seed of the call's local store (#198) */
  let capture: LocalEntry[] | null = null
  /** the call's transcript in increments, for other modules to follow (#198) */
  const increments = createIncrementFeed()
  /** prefetched records per account and the docs index (#198), when the host keeps a database */
  const accounts = host.contextDb ? createAccountStore({ db: host.contextDb, now: () => host.clock.now(), freshMs: () => freshMsOf(host.settings.get()) }) : null
  const docsIndex = host.contextDb ? createDocsIndex({ db: host.contextDb }) : null
  /**
   * the call's account: strictly the record Prepare matched (#109's allowlist), never a title or focus that only looks
   * alike. null without one: then nothing is kept per account and the call's data stays in memory
   */
  const accountOf = (): string | null => hasMatchedRecord(prepared) ? (prepared?.records?.[0]?.trim() || null) : null

  /** each section's key, saved or from a command: read per request through this one getter (providerKeys.ts) */
  const keys = host.keys ?? createProviderKeys({ settings: host.settings, secrets: host.secrets })
  keys.onChange(() => send())
  /** the Mac's own model for Prepare (#5), handed over once Yogurt's notes queue exists */
  let local: LocalRun | null = null
  /** a section's connection as it applies now (sections.ts): read per request so Settings apply at once */
  const section = (id: SectionId) => { const p = providersOf(host.settings.get()); return { r: resolveSection(p.sections, id), p } }
  /** why a section on OpenAI or a Custom server can't run (off, or no address, key or command), or null when it can (#11, #17) */
  const remoteBlocked = (id: 'prepare' | 'live'): string | null => {
    const { r, p } = section(id)
    const what = id === 'prepare' ? 'prepare for calls' : 'show live context'
    if (r.runsOn === 'off') return id === 'prepare'
      ? 'Prepare is off. Choose where it runs in Settings > Ole > Prepare.'
      : 'Live context is off: Right now cards and chat during calls need OpenAI or your own server. Choose where it runs in Settings > Ole > Live.'
    if (r.runsOn === 'local') return null
    if (r.runsOn === 'custom' && !r.baseUrl) return `Add the Custom server address in Settings > Ole to ${what}.`
    if (r.keySource === 'command' && !r.keyCommand) return `Add the key command for ${r.runsOn === 'custom' ? 'the Custom server' : 'OpenAI'} in Settings > Ole to ${what}.`
    if (r.runsOn === 'openai' && r.keySource === 'key' && !secretCandidates(p.sections, r, p.legacyCustomUrl).some(n => host.secrets.read(n as SecretName))) return `Add an OpenAI key in Settings > Ole to ${what}.`
    return null
  }
  /** why live context (cards, chat and Ask during a call) is off, or null when it can run */
  const liveBlocked = (): string | null => remoteBlocked('live')
  /** why Prepare can't run: on this computer only before a call and once the model is ready (#5), else its connection */
  const prepareBlocked = (): string | null => {
    if (section('prepare').r.runsOn !== 'local') return remoteBlocked('prepare')
    if (!local) return 'The local model is still starting.'
    if (meetingId) return 'Prepare on this Mac runs before a call, not during one.'
    return null
  }
  /** what the panel says: Prepare's state before a call; during one, a local Prepare's, else live context's */
  const blocked = (): string | null => {
    if (!meetingId) return prepareBlocked()
    if (section('prepare').r.runsOn === 'local') return prepareBlocked()
    return liveBlocked()
  }
  const state = (): OleLiveState => {
    // open questions and commitments of the call on now (#82)
    const memory = summarizer?.memory() ?? EMPTY_MEMORY
    return {
    meetingId, preparing, error, bullets, answers, blocked: blocked(), unavailable, keyProblem: keys.problem(),
    openQuestions: memory.openQuestions, commitments: memory.commitments, directions, corrections,
    // the Live tab's call in a nutshell (#198), from the same running summary
    decisions: memory.decisions ?? [], answeredQuestions: memory.answeredQuestions ?? [], keyStatements: memory.keyStatements ?? [],
    questionTimes: memory.questionTimes ?? [], decisionTimes: memory.decisionTimes ?? [],
    topics: topics?.topics() ?? [],
    prepared: prepared ? { meetingTitle: prepared.meetingTitle, focus: prepared.focus, preparedAt: prepared.preparedAt, text: prepared.text } : null,
    matched: hasMatchedRecord(prepared),
    matchedName: hasMatchedRecord(prepared) ? (prepared?.records?.[0] || prepared?.focus || prepared?.meetingTitle || null) : null,
    // chips while the call is unmatched, and after a subject was picked, so a click still switches among them (#126)
    // a match held back on an internal meeting comes first, as a choice from the title
    subjectCandidates: meetingId && (!hasMatchedRecord(prepared) || subject) ? candidatesNow() : [],
    subject: meetingId ? subject : null,
    nextMeeting: nextState(),
    callStartedAt: meetingId ? callStartedAt : null,
    }
  }
  /** the names offered as choices: a title match held back on an internal meeting, then the names heard that resolved */
  function candidatesNow(): NonNullable<OleLiveState['subjectCandidates']> {
    const heard = resolver?.candidates() ?? []
    if (!offered) return heard
    const key = offered.toLowerCase()
    return [{ name: offered, resolved: true, from: 'title' }, ...heard.filter(c => c.name.toLowerCase() !== key)]
  }
  /**
   * the next meeting's briefing for Home (#126, #142), from Ole's own Prepare only: when auto-prepare will run, preparing,
   * or prepared for it with or without a matched record (nextStatus.ts)
   */
  function nextState(): OleLiveState['nextMeeting'] {
    if (meetingId || !next) return null
    const forIt = preparedBy?.kind === 'auto' ? sameEvent(preparedBy.event, next) : prepared?.meetingTitle === next.title
    const p = providersOf(host.settings.get())
    // auto-prepare picks it: on, Ole can prepare, a real title, not prepared automatically yet
    const willAuto = p.autoPrepare && !blocked() && serversOf(host.settings.get()).some(s => s.enabled) && !host.genericTitle(next.title) && !autoDone.has(next.id)
    const s = nextStatus({ autoPrepare: willAuto, leadMs: p.autoPrepareLead * 60_000, now: host.clock.now(), start: next.start,
      prepared: prepared && forIt ? { matched: hasMatchedRecord(prepared) } : null, preparing })
    return { title: next.title, start: next.start, ...s }
  }
  const send = () => host.send(state())

  /**
   * where a section's requests go (sections.ts): OpenAI or the person's OpenAI-compatible server (#17), with the
   * section's own model and its key through the one getter (providerKeys.ts). Read per request so Settings apply at once
   */
  const endpointFor = (id: SectionId) => {
    const { r } = section(id)
    return { key: '', auth: keys.auth(id), ...(r.runsOn === 'custom' ? { baseUrl: r.baseUrl } : {}), model: modelFor(r) }
  }
  /** Live: Right now cards, proactive cards, the enricher, Ask and the chat during a call */
  const chat: ChatFn = (req) => openaiChat({ ...endpointFor('live'), ...req })
  // the briefing picks tools and writes, so it has its own section and model
  const prepareChat: ChatFn = (req) => openaiChat({ ...endpointFor('prepare'), ...req })
  /**
   * Notes: the running summary and the topics during a call. They run while the call records, when this computer's
   * model is busy with it, so with Notes on this computer they use Live's connection as they always did
   */
  const notesChat: ChatFn = (req) => openaiChat({ ...endpointFor(isRemote(section('notes').r.runsOn) ? 'notes' : 'live'), ...req })
  const clientOf = (s: McpServerConfig) => createMcpClient({ key: host.secrets.read(`mcp:${s.id}`) ?? undefined, url: s.url, ...(host.fetch ? { fetch: host.fetch } : {}) })

  /** the enabled servers' read-only tools, gathered again on each prepare and meeting start */
  const enabledServers = () => serversOf(host.settings.get()).filter(s => s.enabled).map(config => ({ config, client: clientOf(config) }))
  async function loadTools(): Promise<void> {
    const servers = enabledServers()
    const failed: Unavailable[] = []
    tools = servers.length ? await collectTools(servers, u => failed.push(u)) : []
    unavailable = failed
    const runner = createToolRunner(servers, tools)
    // while Prepare runs, what its lookups return seeds the call's local store (#198); the run is fixed when a call starts
    call = capturing((name, argsJson, opts) => runner.call(name, argsJson, opts), () => capture, name => tools.find(x => x.name === name), () => host.clock.now())
    toolsLoadedAt = host.clock.now()
  }

  /** with Prepare and Live both off (or unable to run), Ole never contacts the servers (#11) */
  const serversAllowed = () => !(liveBlocked() && section('prepare').r.runsOn !== 'local' && remoteBlocked('prepare')) && serversOf(host.settings.get()).some(s => s.enabled)
  /**
   * Where meetings come from (#98): the meetings list (the host calendar only) and "what is this meeting" (the servers,
   * for context). Every choice is made in meetingSource.ts; the session only hands it the host calendar and the tools
   * (gathered again when older than the background check).
   */
  const meetings = createMeetingSource({
    tools: async () => {
      if (!serversAllowed()) return []
      if (!toolsLoadedAt || host.clock.now() - toolsLoadedAt > TOOLS_FRESH_MS) {
        try { await loadTools() } catch (e) { host.log.warn('loading the MCP tools failed', e); return [] }
      }
      return tools
    },
    call: (name, argsJson, opts) => call(name, argsJson, opts),
    calendar: host.calendar,
    mayGetDomains: mayGetNames,
  })

  /**
   * MCP during a call, only on a miss and fast (#198): the local store, the call's and the account's caches first, then
   * the server with the live timeout. Bullets, Ask, Go deeper and the chat use it.
   */
  const live = createLiveLookup({
    call: (name, argsJson, opts) => call(name, argsJson, opts),
    tools: () => tools,
    store: () => hasMatchedRecord(prepared) ? prepared?.local : null,
    account: accountOf,
    now: () => host.clock.now(),
    after: (ms, fn) => host.clock.after(ms, fn),
    timeoutMs: () => liveTimeoutOf(host.settings.get()),
    recorder: () => latency,
    onEvent: (name, event, ms) => { bench.outcome(name, event); speed?.event(tools.find(t => t.name === name)?.serverId ?? '', event, ms); recorder?.lookup(name, event, ms) },
  })
  /**
   * Ask outside calls (0.1.8, libraryAsk.ts): its own live lookup, so the call's caches, record and per-minute count are
   * never touched. No local store and no account cache (the question names whom it is about), a longer timeout (no
   * call waits on it). Only while Live runs on OpenAI or a Custom server; every lookup's tools are read-only
   */
  const libraryLive = createLiveLookup({
    call: (name, argsJson, opts) => call(name, argsJson, opts),
    tools: () => tools,
    store: () => null,
    account: () => null,
    now: () => host.clock.now(),
    after: (ms, fn) => host.clock.after(ms, fn),
    timeoutMs: () => LIBRARY_LOOKUP_MS,
  })
  const library: LibrarySources = {
    enabled: () => !liveBlocked() && isRemote(section('live').r.runsOn),
    chat,
    sources: async () => {
      if (!serversOf(host.settings.get()).some(s => s.enabled)) return { tools: [], unavailable: [] }
      if (!toolsLoadedAt || host.clock.now() - toolsLoadedAt > TOOLS_FRESH_MS) {
        try { await loadTools() } catch (e) { host.log.warn('loading the MCP tools failed', e) }
      }
      return { tools: tools.filter(isLiveTool), unavailable }
    },
    call: libraryLive.call,
    productTerms: () => productTermsOf(host.settings.get()),
    ...(host.usage ? { usage: (e: UsageEvent) => { try { host.usage?.(e) } catch { /* stats never get in the way */ } } } : {}),
  }
  /** the one lookup entry point by kind (#198, finder.ts): Go deeper today, proactive lookups later */
  /** names Ole knows for this call: never in a docs search, never looked up as someone new */
  const callNames = () => [...(prepared?.records ?? []), ...speakers, ...(prepared?.focus ? [prepared.focus] : []), ...(prepared?.meetingTitle ? [prepared.meetingTitle] : [])]
  const finder = createFinder({
    live, tools: () => callTools(), store: () => hasMatchedRecord(prepared) ? prepared?.local : null,
    names: callNames,
    productTerms: () => productTermsOf(host.settings.get()),
    now: () => host.clock.now(), recorder: () => latency, index: () => docsIndex,
    after: (ms, fn) => host.clock.after(ms, fn),
  })

  /**
   * The call's local store (#198), after a briefing with a matched record: Prepare's own lookups, what an earlier call
   * kept for this account while still fresh, and narrow reads of the rest. In the background: the briefing shows at
   * once. Kept for the account afterwards (when the host may write), so the next call reuses it.
   */
  async function prefetchFor(seq: number, seed: LocalEntry[], serverPrompts: WarmupPrompt[]): Promise<void> {
    // no matched record id: the store is built for this call, in memory only, and never kept per account
    const account = accountOf()
    let kept: StoredEntry[] = []
    if (account) try { kept = accounts?.load(account) ?? [] } catch (e) { host.log.warn('reading the kept records failed', e) }
    const offered = liveTools()
    const narrowed = narrowForPrepare(offered, serverPrompts)
    const preferred = new Set(narrowed.rest.length ? narrowed.first.map(t => t.name) : [])
    const store = await buildLocalStore({ tools: offered, call: (n, a, opts) => call(n, a, opts), seed, now: () => host.clock.now(), records: prepared?.records ?? [], kept, preferred })
    // kept for the account even when a newer briefing replaced this one meanwhile: the records are still its own
    if (account) try { accounts?.save(account, store.entries, meetingId) } catch (e) { host.log.warn('keeping the prefetched records failed', e) }
    console.info(`ole prefetch: ${store.entries.length} records, ${store.prefetch.kept} of ${store.prefetch.calls} requests in ${(store.prefetch.ms / 1000).toFixed(1)}s, ${kept.filter(k => k.fresh).length} reused`)
    if (seq !== prepareSeq || !prepared || !hasMatchedRecord(prepared) || accountOf() !== account) return
    prepared = { ...prepared, local: store }
    latency?.prefetch(store.prefetch)
    send()
  }

  /** the hints a calendar invite gives Prepare: the accounts Ole keeps records for are the names it can match (#198) */
  const hintsOf = (invite: Meeting['invite'], domains: string[] | undefined): InviteHints | null => {
    if (!invite) return null
    let known: string[] = []
    try { known = accounts?.names() ?? [] } catch (e) { host.log.warn('reading the kept accounts failed', e) }
    const hints = inviteHints(invite, known, domains ?? [])
    return hints.text || hints.account ? hints : null
  }

  async function prepare(o: { focus?: string | null; meetingTitle?: string | null; forMeeting?: string; startsAt?: number | null; domains?: string[]; invite?: Meeting['invite']; auto?: Meeting; byUser?: boolean }): Promise<OleLiveState> {
    // enforced here, not only in the panel: Prepare off never reaches a model or an MCP server
    if (prepareBlocked()) { error = null; send(); return state() }
    if (!serversOf(host.settings.get()).some(s => s.enabled)) { error = 'Add an MCP server in Settings'; send(); return state() }
    const seq = ++prepareSeq
    preparing = true; error = null; send()
    const captured: LocalEntry[] = []
    let prompts: WarmupPrompt[] = []
    try {
      await loadTools()
      capture = captured
      const instructions = providersOf(host.settings.get()).warmupInstructions
      // every enabled server failed: say so rather than write a briefing from nothing (#33)
      if (!tools.length && unavailable.length) throw new Error(`Couldn't use any MCP server: ${unavailable.map(u => `${u.name} (${u.reason})`).join(', ')}.`)
      const meetingTitle = o.meetingTitle ?? null, focus = o.focus ?? null
      // each server's own warm-up prompt (MCP prompts, prepare_for_meeting) comes first; the person's instructions refine it
      const serverPrompts = await collectWarmupPrompts(enabledServers(), { meetingTitle, focus })
      prompts = serverPrompts
      // on this Mac (#5) the notes queue runs it, so it never overlaps a summary
      const onMac = section('prepare').r.runsOn === 'local' && local
      const raw = await prepareContext({ chat: onMac ? createLocalChat(onMac) : prepareChat, tools, call, meetingTitle, focus, startsAt: o.startsAt ?? null, instructions, serverPrompts,
        source: meetings, domains: o.domains ?? null, invite: hintsOf(o.invite, o.domains) })
      // text posing as a mid-call section never reaches the briefing as one (#86): only the enricher adds those
      const result = { ...raw, text: stripMentioned(raw.text) }
      if (seq !== prepareSeq) return state()
      // the meeting ended while this was loading: the next call prepares fresh
      if (o.forMeeting !== undefined && o.forMeeting !== meetingId) { preparing = false; send(); return state() }
      // the saved briefing records which servers it lacks
      prepared = unavailable.length ? { ...result, text: `${result.text}\n\n_Not included: ${unavailable.map(u => `${u.name} (${u.reason})`).join(', ')}._` } : result
      if (meetingId) {
        prepared = { ...prepared, text: withSections(prepared.text) }
        // the person's own Prepare during the call is theirs; one Ole ran from the title is held back on an internal meeting
        if (o.byUser) { userBriefing = true; offered = null } else holdBack()
      }
      // before a call: how it came about decides whether the call reuses it (#128)
      else preparedBy = o.auto ? { kind: 'auto', event: o.auto } : { kind: 'manual', at: host.clock.now() }
      // what the call is likely to need, fetched now into the call's local store (#198)
      if (hasMatchedRecord(prepared)) void prefetchFor(seq, captured, prompts).catch(e => host.log.warn('prefetching for the call failed', e))
    } catch (e) {
      if (seq !== prepareSeq) return state()
      error = e instanceof Error ? e.message : String(e)
    } finally {
      if (capture === captured) capture = null
    }
    preparing = false
    send()
    return state()
  }

  const text = (v: unknown, max: number) => typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null
  /** servers already reported as failing: one notification when one stops working, none again until it recovers (#33) */
  const reported = new Set<string>()
  async function checkServers(): Promise<void> {
    // with Prepare and Live off, Ole never contacts the servers (#11)
    if (!serversAllowed() || preparing) return
    try { await loadTools() } catch (e) { host.log.warn('checking the MCP servers failed', e); return }
    const failing = new Set(unavailable.map(u => u.name))
    for (const u of unavailable) if (!reported.has(u.name)) host.notify?.(`Ole can't use ${u.name}`, `The MCP server ${u.reason === "couldn't be reached" ? "couldn't be reached" : `failed: ${u.reason}`}. Fix it in Settings › Ole before your next call.`)
    reported.clear(); for (const n of failing) reported.add(n)
    send()
  }
  const every = o.checkEveryMs ?? 10 * 60_000
  if (every > 0) { host.clock.after(5_000, () => void checkServers()); host.clock.every(every, () => void checkServers()) }

  /** the meeting on now, for a call with a default title (#56); its start goes to a meeting-context tool (#93) */
  async function calendarEvent(): Promise<Meeting | null> {
    try { return await meetings.meetingNow(host.clock.now()) }
    catch (e) { host.log.warn('reading the calendar failed', e); return null }
  }

  async function autoPrepare(): Promise<void> {
    const p = providersOf(host.settings.get())
    if (!p.autoPrepare || meetingId || preparing || blocked()) return
    if (!serversOf(host.settings.get()).some(s => s.enabled)) return
    const now = host.clock.now(), lead = p.autoPrepareLead * 60_000
    let next: Meeting | null
    try { next = pickAutoPrepare(await meetings.upcomingMeetings(now, now + lead), now, lead, autoDone, host.genericTitle) } catch (e) { host.log.warn('reading the calendar failed', e); return }
    if (!next) return
    autoDone.add(next.id)
    await prepare({ meetingTitle: next.title, startsAt: next.start, domains: next.domains, invite: next.invite, auto: next })
    if (prepared?.meetingTitle === next.title && !error) host.notify?.('Your briefing is ready', next.title)
  }

  /** Prepare now on Home's next meeting (#142): as auto-prepare does it, marked done so auto-prepare doesn't repeat it */
  async function prepareNext(): Promise<OleLiveState> {
    const it = next
    if (meetingId || preparing || !it) return state()
    const result = await prepare({ meetingTitle: it.title, startsAt: it.start, domains: it.domains, invite: it.invite, auto: it })
    // only a Prepare that worked takes the meeting from auto-prepare; a failed or blocked one leaves it to retry (#144)
    if (!result.error && result.prepared?.meetingTitle === it.title) autoDone.add(it.id)
    return state()
  }

  /** the next meeting for Home (#126), from the meeting source's list (cached there for a few minutes) */
  async function refreshNext(): Promise<void> {
    const now = host.clock.now()
    try { next = pickNextMeeting(await meetings.upcomingMeetings(now, now + NEXT_AHEAD_MS), now) } catch (e) { host.log.warn('reading the calendar failed', e); return }
    if (!meetingId) send()
  }
  const autoEvery = o.autoEveryMs ?? 2 * 60_000
  if (autoEvery > 0) {
    host.clock.after(5_000, () => void refreshNext())
    host.clock.every(autoEvery, () => void refreshNext().then(() => autoPrepare()).catch(e => host.log.warn('auto-prepare failed', e)))
  }

  /**
   * The context database's upkeep (#198), at start and once a day: accounts unused past the retention window lose their
   * prefetched records (one transaction), and the docs index is rebuilt from the docs and release-notes tools asked
   * only requests that carry no customer data (docsIndex.ts indexRequests: reads with no arguments, and searches for
   * the person's product terms as the docs query rules keep them). Never from a call's lookups or an account's
   * records; not during a call. The index stays as it was when no source answered.
   */
  async function housekeeping(): Promise<void> {
    if (!host.contextDb) return
    applyRetention()
    await rebuildDocsIndex()
  }
  /** the docs index rebuilt from its sources now (see housekeeping); not during a call */
  async function rebuildDocsIndex(): Promise<void> {
    if (!serversAllowed() || meetingId || !docsIndex) return
    try {
      if (!toolsLoadedAt) await loadTools()
      const terms = productTermsOf(host.settings.get())
      const queries = [...new Set([...terms].map(term => docsQuery(term, [], terms)).filter(Boolean))]
      const requests = indexRequests(tools, queries)
      const docs: IndexDoc[] = []
      // a few at a time: the servers are not hammered at start
      for (let i = 0; i < requests.length; i += 4) {
        await Promise.all(requests.slice(i, i + 4).map(async ({ tool: t, args }) => {
          const result = await call(t.name, JSON.stringify(args), { timeoutMs: 15_000 })
          if (usable(result)) docs.push({ name: t.name, server: t.serverName, tool: t.tool, args, result })
        }))
        if (meetingId) return
      }
      // no source left at all: the index empties rather than keep what no tool offers any more
      if (docs.length || !requests.length) docsIndex.rebuild(docs.slice(0, INDEX_DOCS_MAX))
    } catch (e) { host.log.warn('building the docs index failed', e) }
  }
  function applyRetention(): void {
    try {
      const gone = accounts?.purge(retentionDaysOf(host.settings.get())) ?? 0
      if (gone) console.info(`ole context: ${gone} accounts unused past the retention window lost their prefetched records`)
    } catch (e) { host.log.warn('purging prefetched records failed', e) }
  }
  /**
   * Settings saved new product terms: the index is rebuilt for them once, a short while after the last change (so a
   * few edits in a row make one rebuild), and never during a call: a change made during one waits for it to end.
   */
  let termsDirty = false
  let termsToken = 0
  function productTermsChanged(): void {
    if (!docsIndex) return
    termsDirty = true
    if (meetingId) return
    const mine = ++termsToken
    host.clock.after(TERMS_REBUILD_DELAY_MS, () => {
      if (mine !== termsToken || meetingId || !termsDirty) return
      termsDirty = false
      // a call that started while it ran cut it short: it runs again when the call ends
      void rebuildDocsIndex().then(() => { if (meetingId) termsDirty = true })
    })
  }
  const tidyEvery = o.housekeepingEveryMs ?? 24 * 60 * 60_000
  if (tidyEvery > 0 && host.contextDb) {
    host.clock.after(30_000, () => void housekeeping())
    host.clock.every(tidyEvery, () => void housekeeping())
  }

  /**
   * Whether a heard name is one of the user's records (#126): the meeting-context tool with the name as focus, then
   * one account-style search; only tools allowed to receive names (#91). A match counts only when the result names
   * the heard name, and a meeting-context match naming another record (a server matching on the time) does not.
   */
  async function resolveSubject(name: string): Promise<SubjectResolution> {
    let lookups = 0
    try {
      lookups += tools.filter(t => t.tool === MEETING_CONTEXT_TOOL && mayGetNames(t)).length
      const ctx = await meetings.meetingContext({ title: null, focus: name, startsAt: callStartsAt }, { allow: t => mayGetNames(t) })
      if (ctx && resultNames(ctx.result, name)) {
        const record = matchedRecordName(ctx.result)
        if (!record || mentions(record, name) > 0 || mentions(name, record) > 0) {
          return { resolved: true, via: 'context', lookups }
        }
      }
      const search = serversAllowed() ? accountSearchTools(tools)[0] : undefined
      // a search whose schema declares no query argument is never called: an argument-less search proves nothing
      const args = search ? searchArgs(search, name) : null
      if (search && args) {
        lookups++
        const result = await call(search.name, JSON.stringify(args), { timeoutMs: SUBJECT_SEARCH_TIMEOUT_MS })
        if (resultNames(result, name)) return { resolved: true, via: 'search', lookups }
      }
      return { resolved: false, via: null, lookups }
    } catch (e) {
      return { resolved: false, via: null, lookups, failed: failureKind(e) }
    }
  }

  /**
   * Prepare for a subject during the call (#126): the name as focus, for the live meeting, replacing its briefing. The
   * call's record comes from that Prepare's own match, as for any briefing.
   */
  async function chooseSubject(name: string, auto: boolean): Promise<OleLiveState> {
    if (!meetingId || blocked()) return state()
    const callId = meetingId
    if (auto) autoPicked = true
    else { chosen = true; pickToken++ }
    await prepare({ focus: name, meetingTitle: callTitle, forMeeting: callId, startsAt: callStartsAt, byUser: !auto })
    if (meetingId !== callId || prepared?.focus !== name || error) return state()
    // the call's record (the anonymity allowlist, #109, #116) is only ever what Prepare itself matched (recordNames over
    // the server's meeting-context match): never a heard or typed name, so a wrong pick names no one it shouldn't
    subject = { name, auto }
    console.info(`ole subject: prepared for a name of ${name.length} chars (${auto ? 'picked by Ole' : 'chosen'}), ${hasMatchedRecord(prepared) ? 'matched' : 'no match'}`)
    send()
    return state()
  }

  /**
   * An internal meeting's briefing never comes from its title or the meeting's context: a word in the title can be an
   * account's name, and a call among colleagues is not with that account. When the briefing Ole prepared by itself
   * matched a record on such a call, the record is offered as a choice and the briefing is dropped (the sections the
   * call added stay). Returns whether it held one back. Any outside attendee, or a briefing the person asked for: kept.
   */
  function holdBack(): boolean {
    if (!meetingId || !prepared || userBriefing || subject || !hasMatchedRecord(prepared) || !internalMeeting(meetingId)) return false
    const name = prepared.records?.[0]?.trim() || prepared.focus?.trim() || prepared.meetingTitle?.trim() || ''
    if (!name) return false
    offered = name.slice(0, SUBJECT_NAME_MAX)
    prepared = sections.length ? { meetingTitle: prepared.meetingTitle, focus: null, text: sections.join('\n\n'), preparedAt: prepared.preparedAt } : null
    console.info(`ole subject: internal meeting, the title's match (${offered.length} chars) is offered, not used`)
    send()
    return true
  }

  /** every attendee with an email is on the person's own domain: no subject is picked for them, only offered */
  function internalMeeting(id: string): boolean {
    try {
      const people = host.meetingPeople?.(id)
      return !!people && ownDomainOnly(people.attendees, people.ownEmails)
    } catch (e) { host.log.warn('reading the meeting attendees failed', e); return false }
  }

  /** a minute after the first resolved name, Ole prepares for it once, unless the user chose or the meeting is internal (#126) */
  function scheduleAutoPick(token: number): void {
    host.clock.after(SUBJECT_AUTO_PICK_MS, function tryPick() {
      if (token !== pickToken || !meetingId || !resolver) return
      const matched = hasMatchedRecord(prepared)
      const decide = { firstResolvedAt: resolver.firstResolvedAt(), now: host.clock.now(), chosen, autoPicked, matched, preparing, internal: internalMeeting(meetingId) }
      if (autoPickDue(decide)) { const first = resolver.candidates()[0]; if (first) void chooseSubject(first.name, true); return }
      // a Prepare is running: try again shortly; anything else (chosen, matched, done) ends it
      if (preparing && !chosen && !autoPicked && !matched) host.clock.after(SUBJECT_RETRY_MS, tryPick)
    })
  }

  /** questions being answered, by the UI's request id, so Stop can cancel one (#122) */
  const asking = new Map<string, AbortController>()
  const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/

  /** resolves with p, or rejects at once when the signal stops it (#122), even when a request ignores the signal */
  function untilStopped<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
    p.catch(() => {})
    if (!signal) return p
    const stopped = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(signal.reason)
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    stopped.catch(() => {})
    return Promise.race([p, stopped])
  }

  /**
   * The call Ask for one question (#53): null when stopped. A failure is an answer saying so, logged by its kind only,
   * never its message (#122).
   */
  type Answered = Omit<OleAnswer, 'id' | 'question' | 'at'> & {
    /** a lookup it needed timed out (#198): settles when every such lookup has answered, so it can be answered again */
    late?: Promise<unknown>
  }
  async function answerFor(question: string, id: string, forMeeting: string, signal?: AbortSignal, again = false): Promise<Answered | null> {
    try {
      // the call's memory: running summary (#75), the user's notes (#77), and the call's chat so far as conversation
      // turns (0.1.8, askThread.ts): every question before this one with its answer, older ones folded into a digest
      const list = forMeeting === meetingId ? answers : finishedAnswers.get(forMeeting) ?? []
      const thread = buildThread(threadOf(list, id))
      // lookups through the live layer (#198): local first, a slow server answers "source was slow" and is waited for after
      const lates: Array<Promise<string>> = []
      const lookup: CallToolFn = async (n, a, opts) => { const r = await live.call(n, a, opts); const l = live.late(n, a); if (l) lates.push(l); return r }
      // a follow-up that leans on the chat ("does it support that?") is rewritten to stand alone before any lookup, so
      // the tools picked and every search look for what it means (0.1.8); answered again (#198), the same rewrite is
      // reused. Go deeper names its subject, and a question that stands alone is never rewritten. A request to rework
      // the last answer ("shorten this", "talking points") is answered from the chat alone, with nothing looked up
      const about = deeperSubject(question)
      let resolved: string | undefined = again ? list.find(a => a.id === id)?.resolved : undefined
      let rework = !about && !again && isRework(question, thread.turns)
      if (!about && !again && !rework && needsFollowUp(question, thread.turns)) {
        const t0 = Date.now()
        const r = await untilStopped(resolveFollowUp({ chat, question, thread, ...(signal ? { signal } : {}) }), signal)
        // lengths and time only, never the words
        const what = !r ? 'kept as asked' : 'rework' in r ? 'is a rework' : `rewritten, ${question.length} to ${r.question.length} chars`
        console.info(`ole ask: follow-up ${what} in ${Date.now() - t0} ms, ${thread.turns.length} turns${thread.folded ? ` and ${thread.folded} in the digest` : ''}`)
        if (r && 'rework' in r) rework = true
        else if (r) { resolved = r.question; if (forMeeting === meetingId) rewriteCount++ }
      }
      if (rework) return await reworkLast(question, thread, forMeeting, signal)
      const lookFor = resolved ?? question
      // Go deeper (#177) asks the lookup entry point first: local records, the docs index and docs, then the servers.
      // So does a rewritten follow-up (0.1.8), with the rewritten question: what it means is searched for at once
      let found = ''
      const made: LookupMade[] = []
      const subjectOf = about ?? resolved ?? null
      if (subjectOf) {
        try {
          const f = await untilStopped(finder.find({ kind: lookupKindOf(subjectOf), query: subjectOf, ...(signal ? { signal } : {}) }), signal)
          found = foundText(f)
          for (const h of f.hits) {
            if (h.slow) { const l = live.late(h.name, h.argsJson); if (l) lates.push(l) }
            else made.push({ tool: h.tool, server: h.server, argsJson: h.argsJson, result: h.result })
          }
        } catch (e) { if (signal?.aborted) throw e }
      }
      // the tools that fit the question and the talk, as a bullets turn picks them (pickLiveTools)
      const recent = engine?.recent() ?? []
      const offered = pickLiveTools(callTools(), { lines: [lookFor, ...recent.map(l => l.text)].join('\n'), briefing: prepared?.text })
      const got = await untilStopped(answerQuestion({ chat, question, context: prepared, lines: recent, tools: offered,
        call: lookup, summary: summarizer?.summary(), notes: notesNow(forMeeting), thread, directions, corrections, mentioned: sections.length > 0,
        ...(resolved ? { resolved } : {}), ...(found ? { found } : {}), ...(signal ? { signal } : {}) }), signal)
      // what this answer looked up, kept short with it so the next question can use it (0.1.8)
      const byName = new Map(offered.map(t => [t.name, t]))
      for (const l of got.looked ?? []) { const t = byName.get(l.name); if (t) made.push({ tool: t.tool, server: t.serverName, argsJson: l.argsJson, result: l.result }) }
      const looked = lookedOf(made)
      const { looked: _made, ...answer } = got
      const kept: Answered = { ...answer, ...(resolved ? { resolved } : {}), ...(looked.length ? { looked } : {}) }
      return !again && lates.length ? { ...kept, slow: true, late: Promise.allSettled(lates) } : kept
    } catch (e) {
      if (signal?.aborted) return null
      const kind = askErrorKind(e)
      host.log.warn(`the call Ask failed (${kind})`)
      return { text: `Couldn't answer (${kind}). Try again.`, ok: false }
    }
  }

  /**
   * The last answer reworked as asked (0.1.8): from the chat alone, so no tools are picked and nothing is looked up.
   * It keeps the sources and lookups of the answer it reworks.
   */
  async function reworkLast(instruction: string, thread: AskThread, forMeeting: string, signal?: AbortSignal): Promise<Answered> {
    const last = thread.turns[thread.turns.length - 1]
    const t0 = Date.now()
    const text = await untilStopped(reworkAnswer({ chat, instruction, thread, ...(signal ? { signal } : {}) }), signal)
    console.info(`ole ask: reworked the last answer, ${last?.answer.length ?? 0} to ${text.length} chars in ${Date.now() - t0} ms, nothing looked up`)
    if (forMeeting === meetingId) reworkCount++
    if (!text || !last) return { text: NO_ANSWER, ok: false }
    return { text, ok: true, reworked: true, ...(last.source ? { source: last.source } : {}), ...(last.url ? { url: last.url } : {}), ...(last.looked?.length ? { looked: last.looked } : {}) }
  }

  /**
   * An answer given while a lookup was slow (#198), answered again once that lookup returned: the same entry gets the
   * new answer and loses its "source was slow" mark. Only on the live call, once; a failed second answer keeps the mark.
   */
  async function answerAgain(id: string, question: string, forMeeting: string): Promise<void> {
    const was = answers.find(a => a.id === id)
    if (forMeeting !== meetingId || !was?.slow || was.pending) return
    const got = await answerFor(question, id, forMeeting, undefined, true)
    if (!got?.ok || forMeeting !== meetingId) return
    answers = answers.map(a => {
      if (a.id !== id) return a
      const n: OleAnswer = { ...a, text: got.text, ok: true }
      delete n.slow; delete n.source; delete n.url
      if (got.source) n.source = got.source
      if (got.url) n.url = got.url
      if (got.looked?.length) n.looked = got.looked
      return n
    })
    send()
  }

  /** an entry of the chat settled: the live call's list, or the finished call's saved one when the call ended meanwhile */
  function settleEntry(id: string, forMeeting: string, answer: OleAnswer | null): void {
    const settle = (list: OleAnswer[]) => answer ? list.map(a => a.id === id ? answer : a) : list.filter(a => a.id !== id)
    if (forMeeting === meetingId) answers = settle(answers)
    else { const kept = settle(finishedAnswers.get(forMeeting) ?? []); finishedAnswers.set(forMeeting, kept); try { host.files.saveAnswers?.(forMeeting, kept) } catch { /* kept in memory */ } }
    send()
  }
  /** a meeting's saved chat, settled answers only; the answer ids of this run go on after them */
  function savedAnswers(id: string): OleAnswer[] {
    let kept = finishedAnswers.get(id)
    if (!kept) try { kept = host.files.loadAnswers?.(id) ?? [] } catch { kept = [] }
    const settled = (Array.isArray(kept) ? kept : []).filter(a => a && typeof a.id === 'string' && !a.pending)
    for (const a of settled) { const n = Number(/^a(\d+)$/.exec(a.id)?.[1] ?? 0); if (n > answerSeq) answerSeq = n }
    return settled
  }
  const entryAt = (id: string, forMeeting: string) => (forMeeting === meetingId ? answers : finishedAnswers.get(forMeeting) ?? []).find(a => a.id === id)?.at ?? host.clock.now()

  /**
   * A question about the call on now (#53): a pending answer at once, then the call Ask. Stopped (signal aborted): the
   * pending answer is taken out again and nothing is saved. The call ended while answering: the answer belongs to it,
   * not to the next call.
   */
  async function askCall(question: string, forMeeting: string, signal?: AbortSignal): Promise<void> {
    const id = `a${++answerSeq}`
    countQuestion(question, forMeeting)
    answers = [{ id, question, text: '', at: host.clock.now(), pending: true }, ...answers]
    send()
    const r = await answerFor(question, id, forMeeting, signal)
    const { late, ...got } = r ?? {}
    settleEntry(id, forMeeting, r && { id, question, at: entryAt(id, forMeeting), ...(got as Omit<Answered, 'late'>) })
    if (late) void late.then(() => answerAgain(id, question, forMeeting))
  }

  /**
   * A correction (#185) applied to the call memory, the live bullets and, when it names a speaker heard on the call,
   * that speaker: the chat's line for it and its Undo. Undo puts back exactly what the correction changed while
   * nothing else changed it since; a part changed since (a summary pass, say) gets the words swapped back instead.
   */
  function applyCorrection(c: OleCorrection): { line: string; undo: () => void } {
    const listBefore = corrections
    corrections = withCorrection(corrections, c)
    const listAfter = corrections
    const memoryBefore = summarizer?.memory() ?? EMPTY_MEMORY
    const { memory: memoryAfter, counts } = correctMemory(memoryBefore, [c])
    if (memoryAfter !== memoryBefore) summarizer?.set(memoryAfter)
    const before = new Map<string, OleBullet>(), after = new Map<string, OleBullet>()
    engine?.edit(b => { const n = correctBullet(b, [c]); if (n !== b) { before.set(b.id, b); after.set(b.id, n) } return n })
    // a name the call's name attribution gave a speaker: that speaker takes the corrected name from now on
    const speaker = c.scope ? undefined : [...speakers].find(n => n.toLowerCase() === c.find.toLowerCase())
    if (speaker) {
      renamed.set(speaker, c.replace); speakers.add(c.replace)
      engine?.renameSpeaker(speaker, c.replace); summarizer?.renameSpeaker(speaker, c.replace)
    }
    send()
    const undo = () => {
      corrections = corrections === listAfter ? listBefore : corrections.filter(x => x !== c)
      const now = summarizer?.memory()
      if (summarizer && now && memoryAfter !== memoryBefore) {
        summarizer.set(now === memoryAfter ? memoryBefore : correctMemory(now, [{ find: c.replace, replace: c.find, ...(c.scope ? { scope: c.scope } : {}) }]).memory)
      }
      engine?.edit(b => {
        const was = before.get(b.id), fixed = after.get(b.id)
        if (!was || !fixed) return b
        if (b === fixed) return was
        // pinned or rated since: only the words go back
        if (b.text !== fixed.text || b.heard !== fixed.heard) return b
        const back: OleBullet = { ...b, text: was.text }
        if (was.heard === undefined) delete back.heard; else back.heard = was.heard
        return back
      })
      if (speaker && renamed.get(speaker) === c.replace) {
        renamed.delete(speaker)
        engine?.renameSpeaker(c.replace, speaker); summarizer?.renameSpeaker(c.replace, speaker)
      }
    }
    return { line: correctionLine(c, { ...counts, bullets: after.size }, !!speaker), undo }
  }

  /**
   * A chat message (#185): the routing turn, then each action at once (the chat shows them with Undo while the answer,
   * if any, is still coming), then the answer. Actions apply to the live call only: a call that ended meanwhile keeps
   * its record as it was saved. Stopped: an entry with actions stays (they happened); one without is taken out.
   */
  async function chatCall(message: string, forMeeting: string, signal?: AbortSignal, about?: string): Promise<OleAnswer | null> {
    const id = `a${++answerSeq}`
    const at = host.clock.now()
    answers = [{ id, question: message, text: '', at, pending: true }, ...answers]
    send()
    let routed: Routed
    try {
      const memory = summarizer?.memory() ?? EMPTY_MEMORY
      routed = await untilStopped(routeMessage({ chat, message, record: callMemoryText(memory), bullets: engine?.bullets() ?? [], speakers: [...speakers],
        corrections, directions, ...(signal ? { signal } : {}) }), signal)
    } catch (e) {
      if (!signal?.aborted) host.log.warn(`the chat turn failed (${askErrorKind(e)})`)
      if (signal?.aborted) { settleEntry(id, forMeeting, null); return null }
      routed = { answer: message, notes: [], corrections: [], directions: [] }
    }
    const actions: OleChatAction[] = []
    if (forMeeting === meetingId) {
      let n = 0
      const add = (a: Omit<OleChatAction, 'id'>, undo: () => void) => { const action = { id: `x${++n}`, ...a }; actions.push(action); undos.set(`${id}/${action.id}`, undo) }
      // the bullet whose 📝 opened the message takes the note or direction (#174), as its own note did before
      let noted = false
      const noteBullet = (text: string): (() => void) => {
        if (noted || typeof about !== 'string' || !engine) return () => {}
        const b = engine.bullets().find(x => x.id === about)
        if (!b) return () => {}
        noted = true
        const was = b.note ?? ''
        const note = steerLine(text, NOTE_MAX)
        engine.update(about, { note })
        return () => { if ((engine?.bullets().find(x => x.id === about)?.note ?? '') === note) engine?.update(about, { note: was }) }
      }
      const callMs = Math.max(0, host.clock.now() - (callStartedAt ?? host.clock.now()))
      for (const note of routed.notes) {
        const back = noteBullet(note)
        // the window showing the chat adds it to My notes, through the quick-note path (`- [mm:ss] text`)
        add({ kind: 'note', text: 'Added to your notes', note, callMs }, back)
      }
      for (const c of routed.corrections) { const done = applyCorrection(c); add({ kind: 'correct', text: done.line }, done.undo) }
      for (const d of routed.directions) {
        directions = [...directions, d.text].slice(-DIRECTIONS_MAX)
        const back = noteBullet(d.text)
        add({ kind: 'direct', text: d.reply ? `Got it, ${d.reply}` : `Got it: ${d.text}` }, () => {
          const i = directions.lastIndexOf(d.text)
          if (i >= 0) directions = [...directions.slice(0, i), ...directions.slice(i + 1)]
          back()
        })
      }
    }
    const withActions = actions.length ? { actions } : {}
    if (!routed.answer) {
      const entry: OleAnswer = { id, question: message, text: '', at, ok: true, ...withActions }
      settleEntry(id, forMeeting, entry)
      return entry
    }
    countQuestion(routed.answer, forMeeting)
    // the actions show while the answer comes
    if (actions.length && forMeeting === meetingId) { answers = answers.map(a => a.id === id ? { ...a, ...withActions } : a); send() }
    const r = await answerFor(routed.answer, id, forMeeting, signal)
    const { late, ...got } = r ?? {}
    const entry: OleAnswer | null = r ? { id, question: message, at: entryAt(id, forMeeting), ...(got as Omit<Answered, 'late'>), ...withActions }
      : actions.length ? { id, question: message, text: '', at, ok: true, ...withActions } : null
    settleEntry(id, forMeeting, entry)
    if (late && entry) { const q = routed.answer; void late.then(() => answerAgain(id, q, forMeeting)) }
    return entry
  }

  const handlers: OleHandlers = {
    state: () => state(),
    briefing: (id: unknown) => {
      if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return ''
      if (id === meetingId) return prepared?.text ?? ''
      const found = finishedBriefings.get(id)
      if (found !== undefined) return found
      try { return host.files.loadBriefing?.(id) ?? '' } catch { return '' }
    },
    retryServers: async () => { try { await loadTools() } catch (e) { host.log.warn('loading the MCP tools failed', e) } send(); return state() },
    // a saved meeting's context bullets, newest first; ids are the host's meeting UUIDs
    bullets: (id: unknown) => {
      if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return []
      const found = finished.get(id) ?? (id === meetingId ? bullets : null)
      if (found) return found
      try { return host.files.loadBullets?.(id) ?? [] } catch { return [] }
    },
    // pin (#54) and rate (#55) a bullet of the call on now
    pin: (id: unknown, on: unknown) => {
      if (typeof id === 'string' && typeof on === 'boolean') engine?.update(id, { pinned: on })
      return state()
    },
    // a note on a live bullet (#174) steers the rest of the call's bullets
    noteBullet: (id: unknown, text: unknown, forMeeting?: unknown) => {
      // a note from another call's view goes nowhere (#182), as a question does (#125)
      if (forMeeting !== undefined && forMeeting !== meetingId) return state()
      if (typeof id === 'string' && typeof text === 'string') engine?.update(id, { note: steerLine(text, NOTE_MAX) })
      return state()
    },
    // a direction for the rest of the call (#176): the newest DIRECTIONS_MAX are kept
    steer: (text: unknown) => {
      const d = steerLine(text)
      if (d && meetingId) { directions = [...directions, d].slice(-DIRECTIONS_MAX); send() }
      return state()
    },
    rate: (id: unknown, rating: unknown) => {
      if (typeof id !== 'string' || !(rating === 'up' || rating === 'down' || rating === null) || !engine) return state()
      const b = engine.update(id, { rating })
      if (b) try { recordRating(host.settings, b.text, rating) } catch (e) { host.log.warn('saving the rating failed', e) }
      return state()
    },
    // a question during the call (#53)
    ask: async (q: unknown, requestId?: unknown, forMeeting?: unknown) => {
      const question = typeof q === 'string' ? q.trim().slice(0, QUESTION_MAX) : ''
      if (!question || !meetingId || liveBlocked()) return state()
      // a question from another meeting's note never reaches this call (#125)
      if (forMeeting !== undefined && forMeeting !== meetingId) return state()
      const rid = typeof requestId === 'string' && REQUEST_ID.test(requestId) && !asking.has(requestId) ? requestId : null
      const ac = rid ? new AbortController() : null
      if (rid && ac) asking.set(rid, ac)
      try { await askCall(question, meetingId, ac?.signal) } finally { if (rid) asking.delete(rid) }
      return state()
    },
    chat: async (t: unknown, requestId?: unknown, forMeeting?: unknown, about?: unknown): Promise<OleChatResult> => {
      // the message goes into prompts: through the line cleaner (#182)
      const message = steerLine(t, CHAT_MAX)
      if (!message || !meetingId || liveBlocked()) return { state: state(), entry: null }
      // a message from another meeting's note never reaches this call (#125)
      if (forMeeting !== undefined && forMeeting !== meetingId) return { state: state(), entry: null }
      const rid = typeof requestId === 'string' && REQUEST_ID.test(requestId) && !asking.has(requestId) ? requestId : null
      const ac = rid ? new AbortController() : null
      if (rid && ac) asking.set(rid, ac)
      let entry: OleAnswer | null
      try { entry = await chatCall(message, meetingId, ac?.signal, typeof about === 'string' ? about : undefined) } finally { if (rid) asking.delete(rid) }
      return { state: state(), entry }
    },
    undo: (entryId: unknown, actionId: unknown, forMeeting?: unknown) => {
      if (typeof entryId !== 'string' || typeof actionId !== 'string' || !meetingId) return state()
      if (forMeeting !== undefined && forMeeting !== meetingId) return state()
      const key = `${entryId}/${actionId}`
      const undo = undos.get(key)
      if (!undo) return state()
      undos.delete(key)
      undo()
      answers = answers.map(a => a.id === entryId && a.actions ? { ...a, actions: a.actions.map(x => x.id === actionId ? { ...x, undone: true as const } : x) } : a)
      send()
      return state()
    },
    cancelAsk: (requestId: unknown) => {
      if (typeof requestId === 'string') asking.get(requestId)?.abort()
      return state()
    },
    // a saved meeting's summary, open questions and commitments (#82); null when Ole kept none
    call: (id: unknown) => {
      if (typeof id !== 'string' || !ID.test(id)) return null
      if (id === meetingId) {
        const m = summarizer?.memory(); const t = topics?.topics() ?? []
        return m ? { ...m, ...(corrections.length ? { corrections } : {}), ...(t.length ? { topics: t } : {}) } : null
      }
      const found = finishedCalls.get(id)
      if (found) return found
      try { return host.files.loadCall?.(id) ?? null } catch { return null }
    },
    answers: (id: unknown) => {
      if (typeof id !== 'string' || !ID.test(id)) return []
      if (id === meetingId) return answers
      const found = finishedAnswers.get(id)
      if (found) return found
      try { return host.files.loadAnswers?.(id) ?? [] } catch { return [] }
    },
    // a saved call as a replay fixture (#70), written where the person picks; anonymized unless asked otherwise
    exportReplay: async (id: unknown, opts: unknown): Promise<OleExportResult> => {
      const failed = (error: string): OleExportResult => ({ status: 'failed', error })
      if (typeof id !== 'string' || !ID.test(id) || !host.meetingForExport || !host.saveExport) return failed("Couldn't export this meeting.")
      if (id === meetingId) return failed('The call is still recording. Export it once it ends.')
      const anonymize = !(opts && typeof opts === 'object' && (opts as Record<string, unknown>).anonymize === false)
      let m: ReturnType<NonNullable<OleHost['meetingForExport']>> = null
      try { m = host.meetingForExport(id) } catch (e) { host.log.warn('reading the meeting for export failed', e) }
      if (!m) return failed("Couldn't find this meeting.")
      if (!m.segments.some(s => s.text.trim())) return failed('This meeting has no transcript to export.')
      let kept = finishedTurns.get(id) ?? null
      if (!kept) try { kept = host.files.loadTurns?.(id) ?? null } catch { kept = null }
      let briefing = finishedBriefings.get(id)
      if (briefing === undefined) try { briefing = host.files.loadBriefing?.(id) ?? '' } catch { briefing = '' }
      const name = exportFileName(m.startedAt)
      const fixture = buildReplayFixture({
        name: name.replace(/\.json$/, ''), meetingTitle: m.title, attendees: m.attendees, segments: m.segments, anonymize, genericTitle: host.genericTitle,
        briefing: { text: briefing, meetingTitle: kept?.briefing ? kept.briefing.meetingTitle : m.title, focus: kept?.briefing?.focus ?? null },
        // a call from before turns were kept: the tools the servers offer now, as the app would offer them live
        // every live tool the call could offer when it kept them (#198), so a replay picks as the call did
        tools: kept ? (kept.allTools?.length ? kept.allTools : kept.tools) : tools.filter(isLiveTool).map(t => t.name),
        turns: kept?.turns, lines: kept?.lines, endMs: kept?.endMs, lookups: kept?.lookups, endedAt: kept?.endedAt, closedWorld: kept?.closedWorld,
      })
      let status: OleExportResult['status']
      try { status = await host.saveExport(name, `${JSON.stringify(fixture, null, 2)}\n`) } catch (e) { host.log.warn('writing the replay file failed', e); status = 'failed' }
      return status === 'failed' ? failed("Couldn't write the file.") : { status, turns: fixture.turns.length }
    },
    prepare: (opts: unknown) => {
      const input = (opts && typeof opts === 'object' ? opts : {}) as Record<string, unknown>
      // Refresh briefing during a call stays on that call: its id and start time (#137)
      return prepare({ focus: text(input.focus, 200), meetingTitle: text(input.meetingTitle, 300), ...(meetingId ? { forMeeting: meetingId, startsAt: callStartsAt, byUser: true } : {}) })
    },
    chooseSubject: (name: unknown) => {
      const chosenName = text(name, SUBJECT_NAME_MAX)
      if (!chosenName) return Promise.resolve(state())
      return chooseSubject(chosenName, false)
    },
    clearPrepared: () => {
      // during a call the briefing is the call's; Clear is for the one waiting for the next call (#128)
      if (meetingId) return state()
      prepareSeq++
      preparing = false
      prepared = null
      preparedBy = null
      preparedFromDefault = false
      error = null
      pickToken++
      send()
      return state()
    },
    prepareNext,
  }

  return {
    applyRetention,
    productTermsChanged,
    meetingStarted(m) {
      meetingId = m.id
      bullets = []
      // a resumed call (the same meeting recording again) picks its chat up where it stopped (0.1.8), so the
      // conversation goes on; a new call starts with none
      answers = savedAnswers(m.id)
      directions = []
      corrections = []
      speakers = new Set()
      renamed = new Map()
      undos = new Map()
      const local = section('prepare').r.runsOn === 'local'
      const named = host.genericTitle(m.title) ? null : m.title
      // the subject picked up from the conversation starts over with each call (#126)
      pickToken++
      callTitle = named
      // the call's own start: a live call only ever matches a meeting near when it started, never the next one (#137)
      callStartedAt = host.clock.now()
      callStartsAt = callStartedAt
      subject = null
      chosen = false
      autoPicked = false
      offered = null
      userBriefing = false
      firstCardAt = null; goDeeperCount = 0; askCount = 0; rewriteCount = 0; reworkCount = 0
      // a briefing from before the call is this call's only when it belongs to it (#128): auto-prepared for this same
      // calendar event with a call title that agrees, or prepared by hand in the last 15 minutes unless the calendar event
      // on now doesn't name its focus (then the event is prepared instead). Anything else is dropped, so the call starts
      // unmatched (or prepares from its title) and the subject is picked up from the conversation (#126)
      const before = prepared, by = preparedBy
      preparedBy = null
      const manualFresh = !!before && by?.kind === 'manual' && host.clock.now() - by.at <= MANUAL_REUSE_MS
      const autoEvent = before && by?.kind === 'auto' ? by.event : null
      if (before && !manualFresh && !autoEvent) prepared = null
      const startedAt = host.clock.now()
      void (async () => {
        let event: Meeting | null = null, looked = false, fromEvent = false
        let reuse = manualFresh
        if (autoEvent) {
          event = await calendarEvent(); looked = true
          if (meetingId !== m.id) return
          // the same event, and a call title that agrees with it; with no event on now, a call titled like it before it ends
          reuse = (sameEvent(event, autoEvent) && (!named || named === autoEvent.title)) || (!event && !!named && named === autoEvent.title && Math.abs(startedAt - autoEvent.start) <= NOW_WINDOW_MS)
          if (reuse) callStartsAt = autoEvent.start
          else if (prepared === before) { prepared = null; send() }
        } else if (manualFresh && (before?.focus || before?.meetingTitle)) {
          // prepared by hand just before: the call's, unless a calendar event on now is clearly about someone else
          event = await calendarEvent(); looked = true
          if (meetingId !== m.id) return
          // the briefing's subject: its focus, else the title it was prepared for (#135)
          if (event && mentions(event.title, (before.focus || before.meetingTitle)!) === 0) {
            reuse = false
            fromEvent = true
            if (prepared === before) { prepared = null; send() }
          }
        }
        // a local Prepare never runs during a call (#5): the bullets just get the tools
        if (reuse || local) {
          preparedFromDefault = false
          // a briefing from before the call, matched from the title, is held back on an internal meeting too
          holdBack()
          try { await loadTools() } catch (e) { host.log.warn('loading the MCP tools failed', e) }
          send()
          return
        }
        // "Meeting", "Zoom call", "Untitled": a default title says nothing, so the calendar event on now names it (#44, #56)
        if (!named && !looked) event = await calendarEvent()
        if (meetingId !== m.id) return
        // a call with its own title never takes another event's start or attendees (#135)
        const useEvent = named ? null : event
        const title = named ?? useEvent?.title ?? null
        callStartsAt = useEvent?.start ?? callStartedAt
        preparedFromDefault = !title
        await prepare({ meetingTitle: title, forMeeting: m.id, startsAt: callStartsAt, domains: useEvent?.domains, invite: useEvent?.invite })
      })()
      // each bullets turn is kept with the call, on this Mac, for Export for replay (#70); lookups go through the live
      // layer (#198): local first, short timeouts, measured
      live.newCall(); finder.newCall(); bench.newCall()
      early.reset(); earlyWaiting = []
      recorder = !liveBlocked() ? createTurnRecorder({ chat, callTool: (name, argsJson, opts) => live.call(name, argsJson, opts), late: (name, argsJson) => live.late(name, argsJson) }) : null
      latency = recorder ? createLatencyRecorder() : null
      speed = recorder ? createSpeedTally() : null
      if (prepared?.local) latency?.prefetch(prepared.local.prefetch)
      /** when a line was said, on the host's clock: the call's start plus its time in the call, never after it reached Ole */
      const saidAt = (l: TranscriptLine) => { const said = (callStartedAt ?? host.clock.now()) + l.startMs; const came = arrivals.get(l); return came === undefined ? said : Math.min(said, came) }
      // bullets need the OpenAI key; without it the meeting records as Yogurt does
      engine = recorder ? createBulletsEngine({
        chat: recorder.chat,
        // a statement from the other side brings a turn forward once it has waited a few seconds (#198)
        staleMs: STALE_LINE_MS,
        // live bullets get the lookup-style tools only (#15)
        // a call with no matching record never looks up single records (#57)
        tools: () => callTools(),
        callTool: recorder.callTool,
        context: () => prepared,
        onBullets: all => { bullets = all; send(); topics?.bulletsChanged() },
        feedback: () => { try { return feedbackOf(host.settings.get()) } catch { return { useful: [], notUseful: [] } } },
        summary: () => summarizer?.summary() ?? '',
        notes: () => notesNow(m.id),
        directions: () => directions,
        corrections: () => corrections,
        mentioned: () => sections.length > 0,
        // a lookup that timed out fills in its card when it answers (#198)
        late: (name, argsJson) => live.late(name, argsJson),
        detailChat: chat,
        // time to card (#198): from when the line it is about was said, and from when it reached Ole
        onCard: (b, about, turn) => {
          if (meetingId !== m.id) return
          if (b.act) firstCard()
          if (!about) return
          const shown = host.clock.now(), came = arrivals.get(about)
          latency?.card(shown - saidAt(about), came === undefined ? null : shown - came, !!b.act, turn.fast ? 'fast' : 'turn')
        },
        // each turn's timing (#198): one log line of numbers, and the call's totals
        onTurn: t => { if (meetingId !== m.id) return; latency?.turn(t); console.info(turnLine(t)) },
        // a ticket, a competitor or a number said brings the next turn forward like a question (#198)
        urgentKey: line => urgentKey(line, { productTerms: productTermsOf(host.settings.get()), competitorTerms: competitorTermsOf(host.settings.get()), names: callNames() }),
        onIncrement: lines => increments.publish(lines),
        // the moments the bullets reply named that the string rules missed (#198 part 4): same queue, caps and staleness
        onMoments: moments => { if (meetingId === m.id) proactive?.hint(moments) },
        // a card that stated no fact (0.1.6): counted by kind, its text never logged
        onDrop: kind => { if (meetingId === m.id) latency?.dropped(kind) },
      }) : null
      // the running summary updates in the background from the live model (#75)
      // open questions and commitments show in the panel as they change (#82)
      summarizer = engine ? createCallSummarizer({ chat: notesChat, everyMs: o.summaryEveryMs, onChange: () => { if (meetingId === m.id) send() }, corrections: () => corrections,
        // how long the summary took to catch up (#198): from the oldest line it covered
        onUpdated: covered => { if (covered[0] && meetingId === m.id) latency?.summary(host.clock.now() - saidAt(covered[0])) } }) : null
      // the call's main topics (#184): the same assistant as the bullets, at most every few minutes of call time and only
      // with new bullets; a failure keeps the list as it was and is never shown as an error
      topics = engine ? createTopicTracker({ chat: notesChat, bullets: () => bullets, summary: () => summarizer?.summary() ?? '', now: () => host.clock.now(),
        everyMs: o.topicsEveryMs, onChange: () => { if (meetingId === m.id) send() },
        onRefreshed: covered => { if (covered[0] && meetingId === m.id) latency?.topics(host.clock.now() - saidAt(covered[0])) } }) : null
      // a name the other side says that the briefing doesn't cover is looked up in the background (#86); its section
      // joins the briefing, so the bullets, Ask, the panel and the saved briefing all have it. Not through the turn
      // recorder: these are not bullets turns. All lookup-style tools, even on a call with no matching record (#57),
      // since finding who they are is the point; never a docs search (enrich.ts leaves those out)
      sections = []
      enricher = engine ? createEnricher({
        chat,
        tools: () => tools.filter(isLiveTool),
        callTool: (name, argsJson) => call(name, argsJson),
        context: () => prepared,
        busy: () => preparing || !!engine?.busy(),
        material: () => engine?.lookedUp() ?? '',
        onSection: md => {
          if (meetingId !== m.id) return
          sections.push(md)
          prepared = prepared ? { ...prepared, text: `${prepared.text.trimEnd()}\n\n${md}` } : { meetingTitle: host.genericTitle(m.title) ? null : m.title, focus: null, text: md, preparedAt: host.clock.now() }
          send()
        },
      }) : null
      // Ole looks up what the SE is about to need (#198 part 4): moments in each line, the finder in the background,
      // a Right now card only when the result is useful now. Cards join the engine's list, so pin, rate, notes,
      // corrections, topics and saving treat them as any bullet, and the next bullets turn does not repeat them
      proactive?.stop()
      proactive = engine ? createProactive({
        find: q => finder.find(q),
        late: (name, argsJson) => live.late(name, argsJson),
        context: () => prepared,
        shown: () => engine?.bullets() ?? [],
        onCard: (card, about) => {
          if (meetingId !== m.id || !engine?.add(card)) return false
          firstCard()
          const shown = host.clock.now(), came = arrivals.get(about)
          latency?.card(shown - saidAt(about), came === undefined ? null : shown - came, true, 'proactive')
          return true
        },
        productTerms: () => productTermsOf(host.settings.get()),
        competitorTerms: () => competitorTermsOf(host.settings.get()),
        names: callNames,
        material: () => engine?.lookedUp() ?? '',
        saidAt,
        // a card's short rewrite (#198 part 4): the bullets' own provider, not the turn recorder's, so a replay keeps
        // bullets turns only; 2 s at most, else the line from the result as it is
        chat,
        recorder: () => latency,
        now: () => host.clock.now(),
        onDrop: kind => { if (meetingId === m.id) latency?.dropped(kind) },
      }) : null
      // while the briefing has no matched record, names the other side says are checked against the user's records
      // and offered as choices; a minute after the first one resolves, Ole prepares for it itself (#126)
      const token = pickToken
      let scheduled = false
      resolver = engine ? createSubjectResolver({
        resolve: name => resolveSubject(name),
        // once matched, no new names are looked up; switching stays possible among the ones already resolved
        matched: () => hasMatchedRecord(prepared),
        busy: () => preparing,
        material: () => prepared?.text ?? '',
        onResolved: () => {
          if (meetingId !== m.id) return
          if (!scheduled) { scheduled = true; scheduleAutoPick(token) }
          send()
        },
        now: () => host.clock.now(),
      }) : null
      send()
    },
    meetingRenamed(m) {
      // the attendees can fill in after the call started (a calendar event linked later): an internal meeting then
      // holds back a title match it had adopted
      if (m.id === meetingId) holdBack()
      if (m.id !== meetingId || !preparedFromDefault || host.genericTitle(m.title)) return
      preparedFromDefault = false
      if (section('prepare').r.runsOn !== 'local') void prepare({ meetingTitle: m.title, forMeeting: m.id, startsAt: callStartsAt })
    },
    segment(seg) {
      if (seg.meetingId !== meetingId || !engine || !seg.text.trim()) return
      const heard = seg.speaker || (seg.track === 'me' ? 'Me' : 'Them')
      if (seg.speaker) speakers.add(seg.speaker)
      // a speaker a correction renamed keeps the corrected name (#185)
      const line = { speaker: renamed.get(heard) ?? heard, text: seg.text, startMs: seg.startMs }
      const came = host.clock.now()
      arrivals.set(line, came)
      // how long after it was said the line reached Ole (#198): its length, the pause that ends it, the transcription
      if (callStartedAt !== null) latency?.heard(came - (callStartedAt + seg.startMs), 'final')
      // the early lines of this stretch (#198): the final stands in for them
      const endMs = seg.endMs ?? Number.POSITIVE_INFINITY
      const covers = (e: { track: string; startMs: number }) => e.track === seg.track && e.startMs >= seg.startMs - EARLY_SLACK_MS && e.startMs < endMs
      const replaced = earlyWaiting.filter(covers).map(e => e.line)
      earlyWaiting = earlyWaiting.filter(e => !covers(e) && e.endMs >= seg.startMs - EARLY_KEEP_MS)
      early.final(seg.track, seg.startMs, Number.isFinite(endMs) ? endMs : seg.startMs)
      if (replaced.length) engine.replace(replaced, line)
      else engine.push(line)
      // when it came and what it stood in for, kept with the turns for a replay at the call's pace (#198)
      if (callStartedAt !== null) recorder?.line({ line, track: seg.track, endMs: seg.endMs, atMs: came - callStartedAt, replaces: replaced })
      summarizer?.push(line)
      topics?.push(line)
      enricher?.push(line, seg.track === 'me')
      proactive?.push(line, seg.track === 'me', replaced.length ? { replaces: replaced } : {})
      resolver?.push(line, seg.track === 'me')
    },
    reading(r) {
      if (!r || r.meetingId !== meetingId || !engine || r.track !== 'them' || !Array.isArray(r.words)) return
      let lines: ReturnType<typeof early.reading> = []
      try { lines = early.reading(r) } catch (e) { host.log.warn('cutting an early line failed', e); return }
      for (const e of lines) {
        const heard = e.speaker || 'Them'
        const line = { speaker: renamed.get(heard) ?? heard, text: e.text, startMs: e.startMs }
        const came = host.clock.now()
        arrivals.set(line, came)
        if (callStartedAt !== null) latency?.heard(came - (callStartedAt + e.startMs), 'partial')
        earlyWaiting.push({ line, track: e.track, startMs: e.startMs, endMs: e.endMs })
        if (earlyWaiting.length > EARLY_WAITING_MAX) earlyWaiting.shift()
        // the bullets' fast triggers and the proactive moments, now; the summary, topics, names and the enricher wait for the final
        engine.push(line, { early: true })
        if (callStartedAt !== null) recorder?.line({ line, track: e.track, endMs: e.endMs, atMs: came - callStartedAt, early: true })
        proactive?.push(line, false, { early: true })
      }
    },
    meetingStopped(id) {
      if (id !== meetingId) return
      // the briefing as it stood when the call ended, before the subject and the held-back match are cleared
      const briefingAtEnd = briefingStatus()
      engine?.stop()
      summarizer?.stop()
      topics?.stop()
      enricher?.stop()
      proactive?.stop()
      proactive = null
      enricher = null
      resolver?.stop()
      resolver = null
      pickToken++
      subject = null
      offered = null
      userBriefing = false
      // the directions given this call go with its record, so the summary sees them (#176)
      // the corrections, so the after-call summary and a later ole:call keep them (#185),
      // and its main topics as they stood at the end, so the finished note has the final list (#184)
      const finalTopics = topics?.topics() ?? []
      // how fast Ole was on this call (#198): saved with its record, and one log line of numbers
      const timing = latency?.timing()
      if (latency) console.info(timingLine(timing))
      // the same numbers, and counts only, as anonymous usage stats when the person opted in (usage.ts)
      if (host.usage && callStartedAt !== null) {
        try { host.usage(callEnded({ durationMs: host.clock.now() - callStartedAt, bullets, timing, servers: serversOf(host.settings.get()).filter(s => s.enabled).length, tools: tools.length, providers: providersOf(host.settings.get()),
          firstCardMs: firstCardAt === null ? null : firstCardAt - callStartedAt, goDeeper: goDeeperCount, asks: askCount, briefing: briefingAtEnd,
          followupsRewritten: rewriteCount, threadTurns: threadOf(answers).length, reworks: reworkCount })) } catch { /* stats never get in a call's way */ }
      }
      latency = null
      // each server's speed on this call, for its row in Settings (serverSpeed.ts)
      if (speed) try { saveCallSpeed(host.settings, speed, host.clock.now()) } catch (e) { host.log.warn('keeping the servers\' speed failed', e) }
      speed = null
      live.newCall(); finder.newCall(); bench.newCall()
      early.reset(); earlyWaiting = []
      const memory = { ...(summarizer?.memory() ?? EMPTY_MEMORY), ...(directions.length ? { directions } : {}),
        ...(corrections.length ? { corrections } : {}), ...(finalTopics.length ? { topics: finalTopics } : {}), ...(timing ? { timing } : {}) }
      directions = []
      corrections = []
      undos = new Map()
      summarizer = null
      topics = null
      // the call's open questions and commitments stay with the meeting (#82)
      if (!isEmptyMemory(memory) || memory.timing) { finishedCalls.set(id, memory); try { host.files.saveCall?.(id, memory) } catch (e) { host.log.warn('saving the call summary failed', e) } }
      finished.set(id, bullets)
      try { host.files.saveBullets?.(id, bullets) } catch (e) { host.log.warn('saving the context bullets failed', e) }
      // pinned bullets (#54) and what Ole kept of the call (#83) reach the summary through notesInput, not the person's
      // own notes (#168)
      if (answers.length) { finishedAnswers.set(id, answers); try { host.files.saveAnswers?.(id, answers) } catch (e) { host.log.warn('saving the answers failed', e) } }
      answers = []
      if (recorder) {
        const turns: RecordedCall = { version: 1, ...(prepared ? { briefing: { meetingTitle: prepared.meetingTitle, focus: prepared.focus } } : {}), ...recorder.recorded(),
          ...(callStartedAt !== null ? { endMs: Math.max(0, host.clock.now() - callStartedAt) } : {}), endedAt: host.clock.now(),
          ...(closedWorldOf(liveTools()).length ? { closedWorld: closedWorldOf(liveTools()) } : {}), allTools: liveTools().map(t => t.name) }
        finishedTurns.set(id, turns)
        try { host.files.saveTurns?.(id, turns) } catch (e) { host.log.warn('saving the bullets turns failed', e) }
        recorder = null
      }
      // the organization the call matched goes with the meeting, for the title written after it (#154)
      const org = matchedOrg(prepared, hasMatchedRecord(prepared))
      if (org) { finishedOrgs.set(id, org); try { host.files.saveOrg?.(id, org) } catch (e) { host.log.warn('saving the call\'s organization failed', e) } }
      if (prepared?.text) { finishedBriefings.set(id, prepared.text); try { host.files.saveBriefing?.(id, prepared.text) } catch (e) { host.log.warn('saving the briefing failed', e) } }
      engine = null
      meetingId = null
      prepared = null
      preparedBy = null
      sections = []
      // the call's bullets now live with the meeting (its note page); Home starts clean for the next call
      bullets = []
      send()
      // Home shows the next meeting again (#126); with the background timers off (tests) only on request
      if (autoEvery > 0) void refreshNext()
      // product terms changed during the call: the docs index is rebuilt for them now that it is over
      if (termsDirty) productTermsChanged()
    },
    notesInput(id) {
      if (typeof id !== 'string' || !ID.test(id) || id === meetingId) return ''
      const read = <T>(load: (() => T) | undefined, none: T): T => { try { return load?.() ?? none } catch { return none } }
      const kept = finished.get(id) ?? read(host.files.loadBullets ? () => host.files.loadBullets!(id) : undefined, [] as OleBullet[])
      const memory = finishedCalls.get(id) ?? read(host.files.loadCall ? () => host.files.loadCall!(id) : undefined, null) ?? EMPTY_MEMORY
      const asked = finishedAnswers.get(id) ?? read(host.files.loadAnswers ? () => host.files.loadAnswers!(id) : undefined, [] as OleAnswer[])
      return [pinnedNotes(kept), fromOleNotes(memory, asked)].filter(Boolean).join('\n\n')
    },
    generatedTitle(id, title) {
      if (typeof id !== 'string' || !ID.test(id) || id === meetingId) return title
      let org = finishedOrgs.get(id)
      if (org === undefined) {
        try { org = cleanOrg(host.files.loadOrg?.(id)) } catch (e) { host.log.warn('reading the call\'s organization failed', e); org = '' }
        // remembered either way, so a meeting without one doesn't read the disk on every title
        finishedOrgs.set(id, org)
      }
      return titleWithOrg(title, org)
    },
    setLocal(run) { local = run; send() },
    library,
    checkServers,
    autoPrepare,
    refreshNext,
    bulletsOf: (id) => finished.get(id) ?? (id === meetingId ? bullets : []),
    handlers,
    onIncrement: fn => increments.subscribe(fn),
  }
}

