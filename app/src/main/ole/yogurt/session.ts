// Ole on Yogurt: the live call companion (core/session.ts) wired to Yogurt. Builds the OleHost from Yogurt's settings
// file, keychain, notifications and meeting store (passed in by index.ts), and maps the session's handlers to IPC.
import { ipcMain } from 'electron'
import type { OleAnswer, OleBullet, OleCallMemory, OleLiveState } from '../core/types'
import type { OleHost } from '../core/host'
import type { Meeting } from '../core/meetingSource'
import type { RecordedCall } from '../core/turnRecorder'
import type { ExportSegment } from '../core/replayExport'
import { providerKeysFor } from './providerKeys'
import { createOleSession, type OleSession } from '../core/session'
import { errorForLog } from '../core/logSafe'
import { dirname, join } from 'node:path'
import { genericTitle } from '../../titles'
import { fileSecrets, fileSettings } from './settingsFile'
import { onOleProductTermsChanged, onOleRetentionChanged } from './providers'
import { providersOf } from '../core/providers'
import { createContextDb } from '../core/contextDb'
import { openSiblingDatabase } from './dataProtection'
import { openDb } from '../../sqlite'

import { testServer as testOver } from '../core/serverTest'
import { mcpFetch } from './mcpFetch'
import { isFake } from '../../paths'
import { captureUsage, usageWarn } from './usageStats'

/** MCP requests over Chromium (mcpFetch.ts); in test mode Node's fetch, which the end-to-end specs' fake server stands in for */
const mcpTransport = (): typeof globalThis.fetch | undefined => (isFake() ? undefined : mcpFetch)

export { TEST_TIMEOUT_MS } from '../core/serverTest'

/** Settings' Test button, over the same connection path as the call's lookups */
export const testServer: typeof testOver = (server, key, o = {}) => { const fetch = mcpTransport(); return testOver(server, key, { ...(fetch ? { fetch } : {}), ...o }) }

type Deps = {
  file: string; send: (s: OleLiveState) => void; save?: (meetingId: string, bullets: OleBullet[]) => void
  /** a finished meeting's bullets from disk (Ole was restarted since) */
  load?: (meetingId: string) => OleBullet[]
  /** the briefing a meeting had when it ended, saved with it and read back (#35) */
  saveBriefing?: (meetingId: string, text: string) => void
  loadBriefing?: (meetingId: string) => string
  /** the call's summary, open questions and commitments (#82), saved with the meeting and read back */
  saveCall?: (meetingId: string, memory: OleCallMemory) => void
  loadCall?: (meetingId: string) => OleCallMemory | null
  /** a macOS notification, for a server that just stopped working (#33) */
  notify?: (title: string, body: string) => void
  /** how often the servers are checked in the background; 0 turns the background check off (tests) */
  checkEveryMs?: number
  /** adds markdown to the end of a meeting's own notes, so pinned bullets (#54) and Ole's record of the call (#83) reach the summary */
  appendNotes?: (meetingId: string, md: string) => void
  /** a meeting's questions and answers (#53), saved with it and read back */
  saveAnswers?: (meetingId: string, answers: OleAnswer[]) => void
  loadAnswers?: (meetingId: string) => OleAnswer[]
  /** calendar events between two times (#52, #56); without it Ole never reads the calendar */
  upcoming?: (fromMs: number, toMs: number) => Promise<Meeting[]>
  /** the user's own notes for a meeting, read at each bullets turn and Ask (#77) */
  notes?: (meetingId: string) => string
  /** how much new conversation updates the running summary; default 3 minutes, 0 updates on every line (tests) */
  summaryEveryMs?: number
  /** how often auto-prepare looks at the calendar; 0 turns the timer off (tests) */
  autoEveryMs?: number
  /** the call's bullets turns (#70), saved with it on this Mac and read back for Export for replay */
  saveTurns?: (meetingId: string, call: RecordedCall) => void
  loadTurns?: (meetingId: string) => RecordedCall | null
  /** the organization the call matched (#154), saved with it so the title written after the call (or a restart) has it */
  saveOrg?: (meetingId: string, org: string) => void
  loadOrg?: (meetingId: string) => string | null
  /** a saved meeting's title, start, attendees and transcript, for Export for replay (#70); null when it is gone */
  meetingForExport?: (meetingId: string) => { title: string; startedAt: number; attendees: Array<{ name: string; email?: string | null }>; segments: ExportSegment[] } | null
  /** the meeting's attendees and the person's own email addresses (an internal meeting gets no subject picked for it); null when gone */
  meetingPeople?: (meetingId: string) => { attendees: Array<{ email?: string | null }>; ownEmails: Array<string | null | undefined> } | null
  /** shows the save panel with this file name and writes the content where the person picks */
  saveExport?: (defaultName: string, content: string) => Promise<'saved' | 'cancelled' | 'failed'>
  /** Ole's context database (#198); default ole-context.db beside the settings file (the data folder), null for none */
  contextFile?: string | null
}

export function hookOle(d: Deps): Omit<OleSession, 'handlers'> {
  const host: OleHost = {
    settings: fileSettings(d.file),
    secrets: fileSecrets(d.file),
    // the Custom server's key, saved or from a command, shared with Settings and the notes model
    keys: providerKeysFor(d.file),
    send: d.send,
    notify: d.notify,
    notes: { read: d.notes, append: d.appendNotes },
    calendar: d.upcoming ? { upcoming: d.upcoming } : undefined,
    files: {
      saveBullets: d.save, loadBullets: d.load, saveBriefing: d.saveBriefing, loadBriefing: d.loadBriefing,
      saveAnswers: d.saveAnswers, loadAnswers: d.loadAnswers, saveCall: d.saveCall, loadCall: d.loadCall,
      saveTurns: d.saveTurns, loadTurns: d.loadTurns, saveOrg: d.saveOrg, loadOrg: d.loadOrg,
    },
    meetingForExport: d.meetingForExport,
    meetingPeople: d.meetingPeople,
    saveExport: d.saveExport,
    // the interface language's default titles (titles.ts, set by index.ts once the language is known)
    genericTitle,
    // background timers never keep the app running
    clock: {
      now: () => Date.now(),
      after: (ms, fn) => { setTimeout(fn, ms).unref?.() },
      every: (ms, fn) => { setInterval(fn, ms).unref?.() },
    },
    // an error's kind, never its message (#201): messages can carry what was said or a server's values
    log: { warn: (message, error) => { if (error === undefined) console.warn(message); else console.warn(message, errorForLog(error)); usageWarn(message, error) } },
    // MCP requests keep their connection between lookups (mcpFetch.ts)
    fetch: mcpTransport(),
    // prefetched records and the docs index (#198): Ole's own file beside yogurt.db, encrypted with its key (#201);
    // openSiblingDatabase is null when this run isn't encrypted, and then nothing is written
    // anonymous usage stats, only when the person opted in (usageStats.ts)
    usage: captureUsage,
    contextDb: d.contextFile === null ? undefined : createContextDb({ file: d.contextFile ?? join(dirname(d.file), 'ole-context.db'), open: (file) => openSiblingDatabase(file, { cache: true }), memory: () => openDb(':memory:') }),
  }
  // test mode only (0.1.6): the fake call is 15 s, under the 30 s the record and the topics wait, so a spec can shorten both
  const fakeEvery = process.env.YOGURT_FAKE === '1' && Number(process.env.OLE_FAKE_RECORD_EVERY_MS) > 0 ? Number(process.env.OLE_FAKE_RECORD_EVERY_MS) : undefined
  const { handlers: h, ...session } = createOleSession(host, { checkEveryMs: d.checkEveryMs, summaryEveryMs: d.summaryEveryMs ?? fakeEvery, autoEveryMs: d.autoEveryMs, topicsEveryMs: fakeEvery })
  // a shorter "Keep account data for" in Settings applies on save, not at the next daily tidy
  onOleRetentionChanged(() => session.applyRetention(), providersOf(host.settings.get()))
  // new product terms in Settings rebuild the docs index for them shortly after, not at the next daily tidy
  onOleProductTermsChanged(() => session.productTermsChanged(), providersOf(host.settings.get()))

  ipcMain.handle('ole:state', () => h.state())
  ipcMain.handle('ole:briefing', (_e, id: unknown) => h.briefing(id))
  ipcMain.handle('ole:retry-servers', () => h.retryServers())
  ipcMain.handle('ole:bullets', (_e, id: unknown) => h.bullets(id))
  ipcMain.handle('ole:bullet:pin', (_e, id: unknown, on: unknown) => h.pin(id, on))
  ipcMain.handle('ole:bullet:rate', (_e, id: unknown, rating: unknown) => h.rate(id, rating))
  ipcMain.handle('ole:bullet:note', (_e, id: unknown, text: unknown, meetingId: unknown) => h.noteBullet(id, text, meetingId))
  ipcMain.handle('ole:steer', (_e, text: unknown) => h.steer(text))
  ipcMain.handle('ole:ask', (_e, q: unknown, requestId: unknown, meetingId: unknown) => h.ask(q, requestId, meetingId))
  ipcMain.handle('ole:chat', (_e, text: unknown, requestId: unknown, meetingId: unknown, about: unknown) => h.chat(text, requestId, meetingId, about))
  ipcMain.handle('ole:chat:undo', (_e, entryId: unknown, actionId: unknown, meetingId: unknown) => h.undo(entryId, actionId, meetingId))
  ipcMain.handle('ole:ask:cancel', (_e, requestId: unknown) => h.cancelAsk(requestId))
  ipcMain.handle('ole:call', (_e, id: unknown) => h.call(id))
  ipcMain.handle('ole:answers', (_e, id: unknown) => h.answers(id))
  ipcMain.handle('ole:export-replay', (_e, id: unknown, o: unknown) => h.exportReplay(id, o))
  ipcMain.handle('ole:prepare', (_e, o: unknown) => h.prepare(o))
  ipcMain.handle('ole:subject:choose', (_e, name: unknown) => h.chooseSubject(name))
  ipcMain.handle('ole:prepared:clear', () => h.clearPrepared())
  ipcMain.handle('ole:prepare:next', () => h.prepareNext())
  return session
}
