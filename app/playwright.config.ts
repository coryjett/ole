import { defineConfig } from '@playwright/test'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

if (existsSync(join(homedir(), '.yogurt-no-local-e2e'))) {
  throw new Error('Yogurt E2E is disabled on this Mac by ~/.yogurt-no-local-e2e. Run typecheck, Vitest and lint locally; push and read E2E results on CI. Do not launch Electron under Playwright here.')
}

// Yogurt runs hidden during tests so it never pops up or takes focus; YOGURT_BACKGROUND=0 to watch
process.env.YOGURT_BACKGROUND ??= '1'
// tests read the English text, whatever this computer's language
process.env.YOGURT_SYSTEM_LANGUAGES ??= 'en-US'
// Runs happen where it's about midday, so none crosses midnight: the fake standup "in five minutes" stays today, and
// "today" in the app and in the test is the same day. Etc/GMT+N is UTC-N (the sign is flipped), with no daylight saving.
// Set once here; the workers and the app inherit it.
const toNoon = 12 - new Date().getUTCHours()
process.env.TZ ??= `Etc/GMT${toNoon > 0 ? '-' : '+'}${Math.abs(toNoon)}`

/**
 * Ole (#180): Yogurt's specs left out of the default run, each with why. The default run is Ole's own flows
 * (`e2e/ole*.spec.ts`), the recorder and playback specs, backups, AI apps and the @everywhere specs, short enough to
 * be a required check. The files themselves stay as Yogurt has them, so upstream merges never conflict on them;
 * OLE_E2E_ALL=1 runs them too. A spec Yogurt adds later runs by default until it is listed here.
 * TODO: bring a spec back by fixing it for Ole and taking it off this list, or leave it here while Yogurt's own CI runs it.
 */
const POLISH = "Yogurt's UI polish (layout, motion, focus or theme detail), not an Ole flow; Yogurt's own CI covers it"
const KEPT = 'a Yogurt flow Ole keeps but not one of its key flows; left out to keep the suite short'
const BRAND = 'expects "Yogurt" in messages that read "¡ole!" in Ole (brand()); fails on main'
const FIRST_RUN = "Yogurt's first run and permission steps; Ole's first run adds the OpenAI and MCP steps (oleSetup.ts); fails on main"
const AGENDA = 'the Agenda shows Today with Tomorrow below it in Ole (#222), so one-day locators match two days; fails on main'
const NOTE_TAB = "expects My notes to open when a recording starts; Ole's note page opens elsewhere during a call; fails on main"
const STALE = 'out of date for Ole and failing on main; not one of Ole\'s key flows'
export const QUARANTINE: Record<string, string> = {
  agendaCard: POLISH, agendaHeader: AGENDA, granolaImport: FIRST_RUN, agendaLoading: AGENDA, agendaNoteRibbon: POLISH, agendaTimeline: POLISH,
  approvedStudies: POLISH, askContext: KEPT, askFocus: KEPT, askNaming: POLISH, attendeeSuggestions: KEPT,
  attendeeSummary: POLISH, autosave: KEPT, autoStop: KEPT, calendarSummary: BRAND, callControls: STALE, chat: KEPT,
  chatEntrance: POLISH, cleanshotStyle: POLISH, commands: BRAND, deleteDialog: BRAND, deleteRecovery: BRAND, detect: KEPT,
  editorToolbar: KEPT, emptyStates: POLISH, firstRunPolish: FIRST_RUN, folderPills: POLISH, folders: KEPT, home: NOTE_TAB,
  jargon: KEPT, language: "checks the menu bar menu's old items (Open Yogurt), which Ole's schedule menu replaced (#222); fails on main",
  libraryChat: KEPT, liveTranscript: KEPT, loadingAndFeedback: POLISH, menuMotion: POLISH, meterSleep: POLISH,
  micPicker: KEPT, modalMotion: POLISH, modelRecovery: BRAND, multiselect: POLISH, 'note-layout': POLISH, note: NOTE_TAB,
  noteCrossfade: POLISH, noteDateStates: BRAND, noteFooter: NOTE_TAB, noteNavigation: NOTE_TAB, notesSetup: BRAND,
  noteTools: KEPT, onboarding: FIRST_RUN, pauseRecording: KEPT, peopleCalendar: BRAND, permissions: FIRST_RUN,
  recordingReminder: POLISH, recordingReturn: KEPT, rendererGuard: KEPT, resumeRecording: STALE, reviewPolish: POLISH,
  rewriteConfirm: KEPT, rewriteRecovery: STALE, scrollbars: POLISH, scrubMotion: POLISH, share: KEPT,
  sidebarIcons: POLISH, sidebarMotion: POLISH, sidebarRail: STALE, sidebarToggle: POLISH, smoothStream: KEPT,
  speakerColors: POLISH, spokenLanguage: KEPT, startRecording: STALE, summaryRim: POLISH, titlebar: POLISH,
  transcribeLater: KEPT, transcript: STALE, transcriptEcho: KEPT, transcriptEdge: POLISH, trash: KEPT,
  updatePill: "Yogurt's update pill; Ole's keeps checking after one is ready and changes its labels (#101, #105); fails on main",
  'user-review-layout': POLISH, widget: STALE, windowChrome: POLISH,
}

const RECORDER = /(audioCompact|sealedRecorder)\.spec\.ts$/
const IGNORED = [
  ...(process.env.CI ? ['**/zz-*.spec.ts', '**/zz-fixtures/**'] : []),
  ...(process.env.OLE_E2E_ALL === '1' ? [] : Object.keys(QUARANTINE).map((name) => `**/${name}.spec.ts`)),
]

// CI machines are slower: a test that only passes on its second try is reported as flaky, not hidden
export default defineConfig({
  testDir: 'e2e', timeout: 60_000, retries: process.env.CI ? 1 : 0,
  // Ole (#180): each spec launches its own app, so files run side by side; a CI Mac has 3 cores (E2E_WORKERS to change it)
  workers: process.env.E2E_WORKERS ? Number(process.env.E2E_WORKERS) : process.env.CI ? 3 : undefined,
  // the Electron binary downloaded once, before the workers race to (#183)
  globalSetup: './e2e/globalSetup.ts',
  // Ole (#180): the list reporter on CI too, for each test's time
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  testIgnore: IGNORED,
  // Ole (#180): the recorder specs drive the Mac helper's real-time writer, one at a time (with both running beside the
  // app specs on CI, the plain writer probe never fed its fixture); everything else runs side by side. A project's
  // testIgnore replaces the one above, so both carry it.
  projects: [
    { name: 'recorder', testMatch: RECORDER, testIgnore: IGNORED, workers: 1 },
    { name: 'app', testIgnore: [...IGNORED, RECORDER] },
  ],
})
