// Ole: shared types for the Ole additions to Yogurt.

import type { OleSections, SectionId } from './sections'

/** the keychain's names: the OpenAI and Custom server keys (Prepare's, and a section's own), and each MCP server's */
export type SecretName = 'openai' | 'custom' | `openai:${SectionId}` | `custom:${SectionId}` | `mcp:${string}`;

export type ProviderChoice = 'local' | 'openai';

/** who writes, as it was chosen before sections (0.1.5 and earlier): on the Mac, OpenAI, or a Custom server (#17) */
export type AssistantChoice = ProviderChoice | 'custom';

/** a retiring transcription model Ole replaced: what it was, what it is now, and the shutdown date (YYYY-MM-DD) */
export type TranscribeModelSwitch = { from: string; to: string; retires: string };

export type OleProviders = {
  /** where Prepare, Live, Notes and Transcription run, each with its connection and model (sections.ts) */
  sections: OleSections;
  /** the Custom server address saved before sections, which the key named `custom` belongs to (sections.secretCandidates) */
  legacyCustomUrl: string;
  /** the saved transcription model was a retiring one and Ole moved it to the successor (#89); null once dismissed */
  transcribeModelSwitched: TranscribeModelSwitch | null;
  /** transcription on OpenAI or a Custom server streams live calls over the Realtime API, falling back to chunks (#85); on unless turned off */
  openaiStreaming: boolean;
  /** the person's own instructions for the pre-call warm-up (which tools, what matters, the format); '' for none */
  warmupInstructions: string;
  /** keep Ole's windows out of screen sharing and screenshots while a call records (#51, #61); off unless turned on */
  hideWhileSharing: boolean;
  /** prepare by itself shortly before calendar meetings (#52) */
  autoPrepare: boolean;
  /** the meeting's name beside the menu bar icon ("Standup • 7m left"); off shows only the time, for screen sharing */
  trayMeetingName: boolean;
  /** how many minutes before a meeting auto-prepare runs: 5, 10 or 15 */
  autoPrepareLead: number;
  /** an account's prefetched records go after this many days unused (#198, `olePrefetchRetentionDays`) */
  prefetchRetentionDays: number;
  /** the person's own product names (`oleProductTerms`, terms.ts): one word each, kept in docs queries and the docs index */
  productTerms: string[];
  /** competitors' names (`oleCompetitorTerms`, terms.ts): a mention on a call becomes a Watch or Ask next card */
  competitorTerms: string[];
};

/** an MCP server the person added in Settings; its key is the secret `mcp:<id>` */
export type McpServerConfig = { id: string; name: string; url: string; enabled: boolean };

/** heard: the words from the call it answers; quote: a short excerpt of its source (#39). Both checked against what Ole has. */
/** act: the model marked it as changing what the user says next (#172); absent is background, as on bullets saved before */
export type OleBullet = { id: string; text: string; source: string; at: number; heard?: string; quote?: string; url?: string; pinned?: boolean; rating?: 'up' | 'down'; act?: true
  /** the person's note on it during the call (#174) */
  note?: string
  /** a lookup it waited on timed out (#198): shown with "source was slow" until the detail below arrives */
  slow?: true
  /** one line of detail from that slow lookup, filled in when it answered (#198) */
  detail?: string
  /**
   * what kind of Right now card it is (#198 parts 3 and 4): 'asked' They just asked, 'say' Worth saying, 'watch'
   * Watch, 'next' Ask next. Absent on bullets from before it, and on model bullets the panel shows as before
   */
  type?: OleCardType
  /** Ole looked this up by itself during the call (#198 part 4): a proactive lookup, not a bullets turn */
  proactive?: true };

/** a Right now card's kind (#198): They just asked, Worth saying, Watch, Ask next */
export type OleCardType = 'asked' | 'say' | 'watch' | 'next';

/** something said on the call worth keeping, and who said it as the call names them ('' when unclear) (#198) */
/** at: the call time (ms from its start) it first came up (#261); absent on records saved before it */
export type OleStatement = { who: string; what: string; at?: number };

/** when an open or answered question or a decision first came up (#261): its words and the call time (ms from its start) */
export type OleItemTime = { text: string; at: number };

/** a question asked during the call and Ole's answer (#53); pending while it is being answered */
/** ok: true only for a real answer, false for "couldn't find it" or a failure; absent on answers saved before it existed */
/** actions: what a chat message did besides answering (#185), each with Undo; absent on answers saved before it */
/** slow: a lookup it needed timed out (#198), so it was answered from local data; it is answered again once the lookup returns */
/**
 * An answer in the call's chat. resolved (0.1.8): the question as Ole read it from the conversation, when it leaned on
 * earlier turns ("does it support that?"); looked: what answering it looked up, kept short so a follow-up can use it
 * without searching again; reworked: the last answer reworded as asked ("shorten this"), from the chat alone, with that
 * answer's sources. All saved with the call's answers and absent on answers saved before 0.1.8.
 */
export type OleAnswer = { id: string; question: string; text: string; source?: string; url?: string; at: number; pending?: boolean; ok?: boolean; actions?: OleChatAction[]; slow?: true; resolved?: string; looked?: OleLooked[]; reworked?: true };

/** one lookup an answer made (0.1.8): where (tool and server, readable), what it asked for, and the start of its result */
export type OleLooked = { source: string; query?: string; excerpt: string };

/**
 * One thing a chat message did (#185): a note for My notes, a fix to Ole's record of the call, or a direction.
 * text: the reply line ("Added to your notes"); note: the note's text, which the window showing the chat adds to My
 * notes at callMs (the call time when it was sent); undone: Undo was used on it.
 */
export type OleChatAction = { id: string; kind: 'note' | 'correct' | 'direct'; text: string; note?: string; callMs?: number; undone?: true };

/** where a correction applies (#185); absent: everywhere */
export type OleCorrectionScope = 'summary' | 'commitments' | 'questions' | 'bullets';

/** the person fixed something Ole got wrong (#185): every whole-word `find` reads `replace` from now on */
export type OleCorrection = { find: string; replace: string; scope?: OleCorrectionScope };

/** someone on the call said they will do something (#82); who: as the call names them, '' when unclear */
/** done: the call later showed it carried out (#158); present only when true, absent (open) on records saved before it */
export type OleCommitment = { who: string; what: string; done?: boolean };

/**
 * a main topic of the call (#184): id (from the title, stable while the title is), the title, the call time it first
 * came up (ms from the start of the call) and the ids of the call's bullets that belong to it
 */
export type OleTopic = { id: string; title: string; at: number; bulletIds: string[] };

/** the call's running record (#75, #82): summary text, questions still open, commitments */
/** directions: what the person told Ole during the call (#176), added when the call ends */
/** corrections: the person's fixes to Ole's record (#185), added when the call ends */
/** topics: the call's main topics as they stood when it ended (#184); absent when there were none */
/** timing: how fast Ole was on this call (#198), saved when it ends; absent on calls from before it, or with nothing measured */
/** decisions, answeredQuestions, keyStatements: the Live tab's call in a nutshell (#198), from the same running summary; absent on records saved before it */
/** questionTimes, decisionTimes: when each question (open or answered) and decision first came up (#261); absent on records saved before it */
export type OleCallMemory = { summary: string; openQuestions: string[]; commitments: OleCommitment[]; decisions?: string[]; answeredQuestions?: string[]; keyStatements?: OleStatement[]; questionTimes?: OleItemTime[]; decisionTimes?: OleItemTime[]; directions?: string[]; corrections?: OleCorrection[]; topics?: OleTopic[]; timing?: OleCallTiming };

/** a latency distribution (#198): how many samples, the median, the 95th percentile and the slowest, in ms */
export type OleLatencyStat = { count: number; p50Ms: number; p95Ms: number; maxMs: number };

/**
 * one MCP tool's lookups during a call (#198). calls: requests that reached the server and finished (their latency is
 * p50/p95); timeouts: requests still running when the live timeout fired (the card went on without them); errors:
 * failed requests; cacheHits: answered from the call's or the account's cache; storeHits: answered from the records
 * prefetched with the briefing, with no request at all
 */
export type OleMcpTiming = { server: string; tool: string; calls: number; p50Ms: number; p95Ms: number; timeouts: number; errors: number; cacheHits: number; storeHits: number };

/**
 * How fast Ole was on a call (#198). cards: from the moment a Right now card is about (the transcript line's time)
 * to the card on screen; bullets: the same for every bullet; fromArrival: from the line reaching Ole instead, so the
 * transcription's own delay can be told apart; summary and topics: from the oldest line an update covered to the
 * update; mcp: per server and tool; prefetch: the records fetched with the briefing (requests, records kept, ms).
 */
export type OleCallTiming = {
  /** byPath (#198): the same, by what made the card: a bullets turn on the usual rhythm, a turn a trigger brought forward, a proactive lookup */
  cards?: OleLatencyStat & { within: number; fromArrival?: OleLatencyStat; byPath?: { turn?: OleLatencyStat; fast?: OleLatencyStat; proactive?: OleLatencyStat } }
  /**
   * heard (#198): from when a line was said (its start on the call) to when it reached Ole: the line's own length, the
   * pause that ends it and the transcription. Final lines, as before early lines
   */
  heard?: OleLatencyStat
  /**
   * heard by path (#198, early lines): partial, the early lines cut from live words before their final (earlyLines.ts);
   * final, the final lines (the same as heard). Absent on calls with no early line, and on calls saved before
   */
  heardBy?: { partial?: OleLatencyStat; final?: OleLatencyStat }
  /**
   * the bullets turns (#198): how many, how many a trigger brought forward, how many failed; how long each took, to its
   * first bullet, on lookups (turns that made any), how long the oldest new line waited for the turn, and the size of
   * the first request in characters (p50/p95 in the ms fields)
   */
  turns?: { count: number; fast: number; failed: number; ms: OleLatencyStat; first?: OleLatencyStat; lookups?: OleLatencyStat
    /** a turn's time less its lookups: the model's share (usage stats); absent on calls saved before it */
    model?: OleLatencyStat; waited?: OleLatencyStat; promptChars?: OleLatencyStat; tools?: OleLatencyStat; toolChars?: OleLatencyStat }
  bullets?: OleLatencyStat
  summary?: OleLatencyStat
  topics?: OleLatencyStat
  mcp?: OleMcpTiming[]
  prefetch?: { calls: number; kept: number; ms: number }
  /**
   * lookups by kind through the one lookup entry point (finder.ts; Go deeper today, proactive lookups later): made
   * (it went to the store, docs or a server), cacheHits (the call had already looked it up), empty (nothing useful
   * found), dropped (refused by the per-minute cap)
   */
  lookups?: { made: number; cacheHits: number; empty: number; dropped: number
    /** where the lookups that found something were answered (#198): the local store, the docs index, a docs search, a server's search; slow: the server timed out */
    tiers?: { local: number; index: number; docs: number; server: number; slow: number } }
  /**
   * proactive lookups (#198 part 4): moments detected in the transcript, lookups started, answers reused from earlier
   * in the call (no lookup), cards shown, lookups that found nothing useful now (quiet, no card), moments dropped by
   * the per-minute cap, lookups made ahead for a trending topic, and the time from the moment (the line it is about)
   * to its card. hinted: moments the bullets reply named that the string rules missed (also counted in moments).
   * rewritten / verbatim: cards the model rewrote, and cards whose rewrite was tried and the line from the result was
   * shown as it is (no answer, a failure, the 2 s timeout, or a rewrite not grounded in the result); rewrite: how long
   * those rewrites took. Absent on calls saved before these were counted
   */
  proactive?: { moments: number; lookups: number; cacheHits: number; shown: number; quiet: number; capped: number; prefetched: number; toCard?: OleLatencyStat
    hinted?: number; rewritten?: number; verbatim?: number; rewrite?: OleLatencyStat
    /**
     * why moments were capped (#198, part of capped): too old when their turn came, the waiting queue full, the finder's
     * per-minute cap, the proactive per-minute rate, the same kind and term as one in flight or looked up in the last
     * minute. rate and duplicate are absent on calls saved before alpha.55
     */
    stale?: number; full?: number; dropped?: number; rate?: number; duplicate?: number }
  /**
   * cards dropped before they showed (0.1.6): titles, only a record's title or name; logistics, only scheduling and
   * availability from another call; emails (rc.8), only an email's reply header, a quoted line or an address, left
   * out when none was. Absent when no card was dropped, and on calls saved before
   */
  dropped?: { titles: number; logistics: number; emails?: number }
};

/** a tool offered to the model: name is the OpenAI function name (`<serverId>__<tool>`, [A-Za-z0-9_-], max 64) */
/** openWorld: the server's openWorldHint, when it gave one (#86: names only go to tools marked closed-world, or record lookups) */
export type OleTool = { name: string; serverId: string; serverName: string; tool: string; description: string; parameters: Record<string, unknown>; openWorld?: boolean };

export type PreparedContext = {
  meetingTitle: string | null;
  /** what the person asked to prepare for (a company, person or topic); null: the meeting alone */
  focus: string | null;
  text: string;
  preparedAt: number;
  /** a server's one-line note on the meeting this was prepared for (#98), with the server's name */
  note?: { text: string; source?: string };
  /** the organizations Prepare's tool results named, described when they gave an industry or size (#109) */
  orgs?: Array<{ name: string; description?: string }>;
  /** Prepare found more organizations than it kept (#116): sources replace every "Kind: Name" but the record's */
  orgsTruncated?: boolean;
  /** which of them is the meeting's own matched record (#109): the only organization a source may name */
  records?: string[];
  /** the matched record's data fetched with the briefing (#198), read before any MCP server during the call */
  local?: LocalStore;
};

/** one record fetched with the briefing (#198): the tool (OpenAI name, server, MCP name), its arguments and result */
/** serverId: the configured server's unique id, which ids learned from its results are only sent back to */
export type LocalEntry = { name: string; server: string; serverId?: string; tool: string; args: Record<string, unknown>; result: string; at: number };

/** the call's local store (#198): what Prepare's own lookups and the prefetch after it returned, and how the prefetch went */
export type LocalStore = { builtAt: number; entries: LocalEntry[]; prefetch: { calls: number; kept: number; ms: number } };

/** what the host's UI sees of the live call companion (never a key) */
export type OleLiveState = {
  meetingId: string | null
  preparing: boolean
  /** the briefing, text included so it can be read from the start of the call (#35) */
  prepared: { meetingTitle: string | null; focus: string | null; preparedAt: number; text: string } | null
  error: string | null
  bullets: OleBullet[]
  /** questions asked during this call, newest first (#53) */
  answers: OleAnswer[]
  /** questions raised on the call and still open, and who said they will do what (#82); [] until the summary has them */
  openQuestions: string[]
  commitments: OleCommitment[]
  /** what the call decided, questions raised and since answered, and key statements by who said them (#198); absent from a state sent before it */
  decisions?: string[]
  answeredQuestions?: string[]
  keyStatements?: OleStatement[]
  /** when each question (open or answered) and decision first came up (#261), matched by its words (itemTimes.timeOf) */
  questionTimes?: OleItemTime[]
  decisionTimes?: OleItemTime[]
  /** directions the person gave Ole this call, oldest first (#176) */
  directions?: string[]
  /** the person's corrections to Ole's record this call, oldest first (#185) */
  corrections?: OleCorrection[]
  /** the call's main topics, newest last (#184); [] (or absent) until the first refresh, and when the assistant can't make them */
  topics?: OleTopic[]
  /** why Prepare (before a call) or live context (during one) can't run: off in Settings, or no key or address; null when they can */
  blocked: string | null
  /** enabled MCP servers Ole couldn't use for this briefing or call, and why (#33) */
  unavailable: Array<{ name: string; reason: string }>
  /** a section's key isn't working: its command failed, or the server refused the key or the audio (providerKeys.ts); absent on older states */
  keyProblem?: string | null
  /** the briefing has a matched record (#126); absent from a state sent before it existed */
  matched?: boolean
  /** who the matched briefing is for: the matched record, else the focus or meeting title it was prepared for (#138) */
  matchedName?: string | null
  /**
   * names the other side said that resolved to a record, in the order heard, while the call is unmatched (#126); on an
   * internal meeting, the record its title matched comes first (from: 'title'), offered rather than used
   */
  subjectCandidates?: Array<{ name: string; resolved: true; from?: 'title' }>
  /** who Ole prepared this call for from the conversation: a name the user chose, or one Ole picked itself (auto) (#126) */
  subject?: { name: string; auto: boolean } | null
  /**
   * before a call: the next calendar meeting and the state of its briefing, for Home (#126, #142): status from Ole's own
   * Prepare only (nextStatus.ts); preparesAt: when auto-prepare will prepare it (status scheduled), else null
   */
  nextMeeting?: { title: string; start: number; status: import('./nextStatus').NextStatus; preparesAt: number | null } | null
  /** when the call on now started (epoch ms), so a card can say how far into the call it came up; null between calls */
  callStartedAt?: number | null
}

/** how an Export for replay went; turns: the recorded bullets turns in the file (0 for a call from before they were kept) */
export type OleExportResult = { status: 'saved' | 'cancelled'; turns: number } | { status: 'failed'; error: string }

/** what a chat message gives back (#185): the live state and the message's entry in the chat; null when it was refused */
export type OleChatResult = { state: OleLiveState; entry: OleAnswer | null }

/**
 * Google Calendar as Settings sees it (#200), never the token. no-client: no OAuth client, neither built in nor saved;
 * reconnect: Google stopped accepting the token (revoked or expired), or (reason client-changed) the token came from a
 * different client than the one now in use, so the person has to connect again.
 */
export type GoogleCalendarStatus = {
  state: 'no-client' | 'disconnected' | 'connecting' | 'connected' | 'reconnect'
  reason?: 'client-changed'
  /** this release has an OAuth client built in, so Connect needs nothing pasted */
  builtIn: boolean
  /** the client Connect uses: the person's own (it wins) or the built-in one */
  source?: 'own' | 'built-in'
  /** the person's own client id, '' when none is saved */
  clientId: string
  clientSecretSet: boolean
  calendarIds: string[]
  account?: string
  /** the last connect attempt's failure, in plain words */
  error?: string
}
