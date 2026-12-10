import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isLocale } from '../shared/i18n'
import { spokenOf, type Spoken } from '../shared/spoken'

/** theme: light or dark regardless of the system; follows the system when left out. language: the interface's, the computer's when left out */
export type Settings = { theme?: 'light' | 'dark'; language?: string; /** what the person is called in their meetings; their Mac's full name when left out */ myName?: string
  /** the first-run questions were shown (answered or put off): never asked again */
  welcomed?: boolean
  /** Windows and Linux: private calendar addresses (iCal), sealed with the system's keychain where it has one (calendarLink) */
  calendarLinks?: Array<{ id: string; name: string; host: string; url: string }>
  /** the intro screens were read or skipped (kept apart, so a restart halfway through goes on with the permissions) */
  introSeen?: boolean
  /** The optional bigger notes model stays off until explicitly downloaded again. */
  notesUpgradeSkipped?: boolean
  /** home's Finish setup was put away while these were missing; it comes back only when something else is */
  setupDismissed?: import('./permissions').PermissionKind[]
  /** opens when the Mac starts; off unless the person said yes */
  openAtLogin?: boolean
  /** the native menu bar icon; on unless turned off */
  showInMenuBar?: boolean
  /** the Dock icon; on unless turned off */
  showInDock?: boolean
  /** Legacy flag, ignored: it may have come from a different app bundle. Removed after a confirmed post. */
  notificationsAsked?: boolean
  /** Designated requirements of app identities that successfully posted the registering notification. Not authorization. */
  notificationsAskedFor?: string[]
  /** Accessibility was asked for once (the Mac's prompt shows only the first time; after it, only System Settings) */
  axAsked?: boolean
  /** AI apps on this Mac (Claude, Cursor, …) may read meetings through MCP; off unless the person turned it on */
  aiApps?: boolean
  /** a recording stops by itself when its call ends; on unless turned off (false: ask first) */
  stopWhenCallEnds?: boolean
  /** a quiet reminder to ask everyone before recording; on unless turned off */
  recordingReminder?: boolean
  /** keep audio after its transcript and summary are saved; on unless turned off */
  keepRecordings?: boolean
  /** Only meetings ending after this opt-out may lose their audio automatically. */
  recordingsOffAt?: number
  /** the mic to record with (its Core Audio UID); Auto, the Mac's own input, when left out or not plugged in */
  mic?: string
  /** Calendars excluded from Yogurt's agenda and meeting detection. Others stay visible. */
  hiddenCalendarIds?: string[]
  /** Hide events without a call link; off unless enabled. */
  hideEventsWithoutCallLink?: boolean
  /** names, products and acronyms to spell right in transcripts and notes (shared/jargon.ts) */
  jargon?: string[]
  /** the language people speak in meetings: English only unless 'multi' (shared/spoken.ts) */
  spoken?: Spoken
  /** the default for newly written summaries; the meeting's language when left out */
  summaryLanguage?: string
  /** new versions download by themselves; on unless turned off */
  autoUpdate?: boolean
  /** Ole: pre-releases (versions like 0.1.3-rc.1) are offered as updates too; off unless turned on */
  previewBuilds?: boolean
  /** Ole: keys sealed with safeStorage (ole/yogurt/secrets.ts); never plain */
  oleSecrets?: Partial<Record<import('./ole/core/types').SecretName, string>>
  /** Ole: providers for transcription and the notes model (ole/core/providers.ts) */
  oleTranscription?: 'local' | 'openai'
  oleAssistant?: 'local' | 'openai' | 'custom'
  oleTranscribeModel?: string
  /** Ole: the retiring transcription model the saved one was moved off (#89), until the notice is dismissed */
  oleTranscribeModelSwitched?: import('./ole/core/types').TranscribeModelSwitch
  /** Ole: stream live calls to OpenAI (#85); unset means on */
  oleTranscribeStreaming?: boolean
  oleChatModel?: string
  olePrepareModel?: string
  oleCustomBaseUrl?: string
  oleCustomModel?: string
  olePrepareOn?: 'assistant' | 'local'
  /** Ole: the person picked these providers themselves; the OpenAI key never changes them (#10) */
  oleTranscriptionChosen?: boolean
  oleAssistantChosen?: boolean
  /** Ole: providers the OpenAI key switched to OpenAI, so Undo and removing the key put back only those */
  oleAutoSwitched?: Array<'transcription' | 'assistant'>
  /** Ole: the person's own instructions for the pre-call warm-up (ole/core/providers.ts); at most 8000 characters */
  oleWarmupInstructions?: string
  /** Ole: the MCP servers the person added (ole/core/servers.ts); each key is the secret `mcp:<id>` */
  oleMcpServers?: import('./ole/core/types').McpServerConfig[]
  /** Ole: each MCP server's live lookup times on its last calls (ole/core/serverSpeed.ts); numbers only */
  oleMcpSpeed?: Record<string, import('./ole/core/serverSpeed').SpeedCall[]>
  /** Ole: windows hidden from capture during calls (#51, #61); unset is off */
  oleHideWhileSharing?: boolean
  /** Ole: prepare before calendar meetings (#52); unset is on, and the lead time in minutes */
  oleAutoPrepare?: boolean
  /** Ole: the meeting's name beside the menu bar icon (ole/yogurt/traySchedule.ts); unset is on */
  oleTrayMeetingName?: boolean
  oleAutoPrepareLead?: number
  /** Ole: bullets the person rated, newest first, kept to tune later calls (#55) */
  oleFeedback?: { useful: string[]; notUseful: string[] }
  /** Ole (#200): the Google Cloud Desktop OAuth client for Google Calendar; its secret is not confidential for installed apps */
  oleGoogleClientId?: string
  oleGoogleClientSecret?: string
  /** Ole (#200): Google calendars read besides the primary one (calendar ids) */
  oleGoogleCalendarIds?: string[]
  /** Ole (#200): the Google refresh token, sealed with safeStorage (ole/yogurt/googleCalendarIpc.ts); never plain */
  oleGoogleToken?: string
  /** Ole (#200): the OAuth client id the sealed token was issued to, so a different client asks to reconnect */
  oleGoogleTokenClient?: string
  /** Ole (#200): Google stopped accepting the token; Settings shows Reconnect until the person connects or disconnects */
  oleGoogleReconnect?: boolean
  /** Ole (#200): the account the calendar was connected with, as Google names the primary calendar */
  oleGoogleAccount?: string }

/** "English only" unless Multi-language was picked */
export const spokenSetting = (s: Settings): Spoken => spokenOf(s.spoken)

export const summaryLanguageSetting = (s: Settings): string => isLocale(s.summaryLanguage) ? s.summaryLanguage : ''

/** "Finish recording when the call ends": on by default */
export const stopsWhenCallEnds = (s: Settings): boolean => s.stopWhenCallEnds !== false
export const recordingReminderOn = (s: Settings): boolean => s.recordingReminder !== false
/** Old recordings stay, even if their summaries are saved or rewritten after opting out. */
export const keepsRecording = (s: Settings, endedAt: number | null): boolean =>
  s.keepRecordings !== false || typeof s.recordingsOffAt !== 'number' || !Number.isFinite(s.recordingsOffAt) || endedAt == null || endedAt <= s.recordingsOffAt

export const autoUpdateOn = (s: Settings): boolean => s.autoUpdate !== false
/** Ole: Settings > Updates > Get preview builds; off by default */
export const previewBuildsOn = (s: Settings): boolean => s.previewBuilds === true

/** The Dock icon and the menu bar icon, as the person sees them: at least one stays visible, so the app always has an entry point. */
export type Visibility = { showInMenuBar: boolean; showInDock: boolean }
/** A hand-edited file with both icons off restores the Dock. */
export function visibilityOf(s: Settings): Visibility {
  const showInMenuBar = s.showInMenuBar !== false
  return { showInMenuBar, showInDock: !showInMenuBar || s.showInDock !== false }
}

export function loadSettings(path: string): Settings {
  try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {} } catch { return {} }
}
export function saveSettings(path: string, s: Settings) {
  // write-then-rename so a crash mid-save never leaves a half-written file
  writeFileSync(path + '.tmp', JSON.stringify(s, null, 2))
  renameSync(path + '.tmp', path)
}

/** Merge a patch into the saved settings; undefined values remove a key. */
export function updateSettings(path: string, patch: Partial<Settings>): Settings {
  const next = { ...loadSettings(path), ...patch }
  saveSettings(path, next)
  return next
}

/** The language picked in Settings; the computer's when none (or one Yogurt no longer has) */
export const localeOf = (s: Settings, system: string): string => (isLocale(s.language) ? s.language : system)
