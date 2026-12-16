// Ole: what the core needs from the app it runs in. A host (Yogurt today: ../yogurt/) implements OleHost and maps the
// session's handlers (session.ts) and the settings handlers (settingsHandlers.ts) to its own IPC. Nothing in core/
// imports the host; everything it needs comes through here. See OLE.md "Layout and porting".
import type { OleAnswer, OleBullet, OleCallMemory, OleLiveState, SecretName, McpServerConfig, TranscribeModelSwitch } from './types'
import type { LocalRun } from './localChat'
import type { Meeting } from './meetingSource'
import type { RecordedCall } from './turnRecorder'
import type { ExportSegment } from './replayExport'
import type { GenericTitle } from './titles'
import type { ContextDb } from './contextDb'
import type { UsageEvent } from './usage'

/** Ole's fields in the host's settings. The host stores them as it likes (Yogurt: settings.json) */
export type OleSettings = {
  oleTranscription?: 'local' | 'openai'
  oleAssistant?: 'local' | 'openai' | 'custom'
  oleTranscribeModel?: string
  /** a retiring model the saved one was moved off (#89), kept until the person dismisses the notice */
  oleTranscribeModelSwitched?: TranscribeModelSwitch
  oleTranscribeStreaming?: boolean
  oleChatModel?: string
  olePrepareModel?: string
  oleCustomBaseUrl?: string
  oleCustomModel?: string
  /** the Custom server's key from a command (keyCommand.ts); unset is the saved key */
  oleCustomKeySource?: 'key' | 'command'
  /** the command: a program path and arguments, never a key; unset until set */
  oleCustomKeyCommand?: string
  /** seconds between runs for a key that is not a JWT; 60 unless set */
  oleCustomKeyRefreshSec?: number
  olePrepareOn?: 'assistant' | 'local'
  oleTranscriptionChosen?: boolean
  oleAssistantChosen?: boolean
  /** what the OpenAI key moved to OpenAI: 'notes' and 'transcription' (sections), or 'assistant' as saved before them */
  oleAutoSwitched?: Array<'transcription' | 'assistant' | 'notes'>
  /** where each section runs, its connection and model (sections.ts); absent until the first save after 0.1.6, read from the fields above until then */
  oleSections?: Partial<Record<import('./sections').SectionId, Partial<import('./sections').SectionConfig>>>
  oleWarmupInstructions?: string
  oleMcpServers?: McpServerConfig[]
  oleHideWhileSharing?: boolean
  oleAutoPrepare?: boolean
  /** the meeting's name in the menu bar; unset is on */
  oleTrayMeetingName?: boolean
  oleAutoPrepareLead?: number
  oleFeedback?: { useful: string[]; notUseful: string[] }
  /** a live lookup's timeout in ms during a call (#198); 2500 unless set, clamped to 500..10000 (liveLookup.ts) */
  oleLiveLookupTimeoutMs?: number
  /** prefetched records are reused this many hours (#198); 4 unless set (accountStore.ts) */
  olePrefetchFreshHours?: number
  /** an account's prefetched records go after this many days unused (#198); 90 unless set (accountStore.ts) */
  olePrefetchRetentionDays?: number
  /** product and feature names a docs search may carry (#198, finder.ts); the person's own list, never server content */
  oleProductTerms?: string[]
  /** competitors' names, so a mention becomes a Watch card (#198 part 4, proactive.ts); the person's own list */
  oleCompetitorTerms?: string[]
  /** each MCP server's live lookup times and timeouts on its last calls (serverSpeed.ts), by server id; numbers only */
  oleMcpSpeed?: Record<string, import('./serverSpeed').SpeedCall[]>
  /** anonymous usage stats (usage.ts): on only when the person ticked it; unset is off */
  oleUsageStats?: boolean
  /** the random install id the stats go under; made when they are turned on, deleted when turned off */
  oleUsageId?: string
  /** the person answered the stats opt-in once (welcome box, the prompt on Home, or Settings): it is never offered again */
  oleUsageAsked?: boolean
}

/** the host's settings, read fresh on each call so a change applies at once */
export type SettingsStore = {
  get(): OleSettings
  /** merges the patch (undefined removes a field) and returns the settings after it */
  patch(patch: Partial<OleSettings>): OleSettings
}

/** API keys, sealed at rest by the host (Yogurt: the system keychain via safeStorage); the core only sees plain text */
export type SecretStore = {
  /** the key, or null when unset or it can't be unsealed */
  read(name: SecretName): string | null
  /** seals and saves; '' removes. Throws when the host can't seal (nothing is written then) */
  write(name: SecretName, value: string): void
  /** drops a key; works even where sealing is refused */
  remove(name: SecretName): void
}

/** a saved meeting, for Export for replay (#70) */
export type ExportMeeting = { title: string; startedAt: number; attendees: Array<{ name: string; email?: string | null }>; segments: ExportSegment[] }

/** per-meeting files Ole keeps with a meeting, on this computer only. Each load is null/empty when there is none */
export type MeetingFiles = {
  saveBullets?(meetingId: string, bullets: OleBullet[]): void
  loadBullets?(meetingId: string): OleBullet[]
  saveBriefing?(meetingId: string, text: string): void
  loadBriefing?(meetingId: string): string
  saveAnswers?(meetingId: string, answers: OleAnswer[]): void
  loadAnswers?(meetingId: string): OleAnswer[]
  saveCall?(meetingId: string, memory: OleCallMemory): void
  loadCall?(meetingId: string): OleCallMemory | null
  saveTurns?(meetingId: string, call: RecordedCall): void
  loadTurns?(meetingId: string): RecordedCall | null
  /** the organization the call's briefing matched (#154), saved when the call ends; null when none was saved */
  saveOrg?(meetingId: string, org: string): void
  loadOrg?(meetingId: string): string | null
}

export type OleHost = {
  settings: SettingsStore
  secrets: SecretStore
  /** the Custom server's key, saved or from a command (providerKeys.ts); made from settings and secrets when left out */
  keys?: import('./providerKeys').ProviderKeys
  /** live state out to the host's UI, on every change */
  send(state: OleLiveState): void
  /** a system notification (a server stopped working, a briefing is ready) */
  notify?(title: string, body: string): void
  /** the meeting's own notes: read at each bullets turn and Ask (#77); appended to when the call ends (#54, #83) */
  notes?: { read?(meetingId: string): string; append?(meetingId: string, md: string): void }
  /**
   * the person's calendar events between two times (#52, #56): the only source of meetings (Ole never asks an MCP
   * server for them); domains are the other attendees' email domains (meetingSource attendeeDomains). Without it Ole
   * never reads the calendar
   */
  calendar?: { upcoming(fromMs: number, toMs: number): Promise<Meeting[]> }
  files: MeetingFiles
  /**
   * the meeting's attendees and the person's own email addresses, read when it is needed during the call (attendees
   * fill in as the call runs); null when the meeting is gone. Without it every meeting counts as having outside attendees
   */
  meetingPeople?(meetingId: string): { attendees: Array<{ email?: string | null }>; ownEmails: Array<string | null | undefined> } | null
  /** a saved meeting's title, start, attendees and transcript; null when it is gone (#70) */
  meetingForExport?(meetingId: string): ExportMeeting | null
  /** shows a save panel with this file name and writes the content where the person picks */
  saveExport?(defaultName: string, content: string): Promise<'saved' | 'cancelled' | 'failed'>
  /** a title that says nothing ("Zoom call", "Meeting"), in the host's interface language */
  genericTitle: GenericTitle
  /** the clock and the session's background timers (server checks, auto-prepare); timers must not keep the process alive */
  clock: { now(): number; after(ms: number, fn: () => void): void; every(ms: number, fn: () => void): void }
  log: { warn(message: string, error?: unknown): void }
  /**
   * the fetch MCP requests go through (Yogurt: Chromium's network stack, which keeps connections open between a
   * call's lookups and speaks HTTP/2); absent: the runtime's own fetch
   */
  fetch?: typeof globalThis.fetch
  /**
   * Ole's own database for prefetched records and the docs index (#198, contextDb.ts); absent: nothing is kept
   * beyond the call. The host's opener decides whether it may write to disk (only while the run is encrypted, #201).
   */
  contextDb?: ContextDb
  /** anonymous usage stats (usage.ts): an allowlisted event, sent only if the person opted in; absent: none */
  usage?(event: UsageEvent): void
}

/** the host's own model, handed over once it exists (Prepare on this computer, #5) */
export type { LocalRun }
