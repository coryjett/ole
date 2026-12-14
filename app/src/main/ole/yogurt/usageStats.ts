// Ole on Yogurt: anonymous usage stats (core/usage.ts) wired to Electron. The PostHog key and host are baked in at build
// time (electron.vite.config.ts, from OLE_POSTHOG_KEY and OLE_POSTHOG_HOST); a build without a key has no stats at all and
// never offers them. Main process only: no renderer SDK, no autocapture, no session replay.
import { app, ipcMain } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { appStarted, createUsageClient, errorEvent, onboardingStep, type SentEvent, type UsageClient, type UsageEvent } from '../core/usage'
import { fileSettings } from './settingsFile'
import { loadSettings } from '../../settings'

declare const __OLE_POSTHOG_KEY__: string | undefined
declare const __OLE_POSTHOG_HOST__: string | undefined

/** the build's key and host; empty in tests, dev and source builds unless OLE_POSTHOG_KEY was set for the build */
export const builtInUsage = () => ({
  key: typeof __OLE_POSTHOG_KEY__ === 'string' ? __OLE_POSTHOG_KEY__ : '',
  host: typeof __OLE_POSTHOG_HOST__ === 'string' ? __OLE_POSTHOG_HOST__ : '',
})

/** the last payloads PostHog accepted, in a file of their own beside the settings (owner-only) */
export function recentFile(file: string): { read(): SentEvent[]; write(list: SentEvent[]): void; clear(): void } {
  return {
    read: () => {
      if (!existsSync(file)) return []
      const list: unknown = JSON.parse(readFileSync(file, 'utf8'))
      return Array.isArray(list) ? list.filter((e): e is SentEvent => !!e && typeof e === 'object' && typeof (e as SentEvent).event === 'string') : []
    },
    write: (list) => writeFileSync(file, JSON.stringify(list, null, 2), { mode: 0o600 }),
    clear: () => rmSync(file, { force: true }),
  }
}

let client: UsageClient | null = null

/** an event when the person opted in; nothing otherwise, and nothing before hookUsageStats ran */
export const captureUsage = (e: UsageEvent) => client?.capture(e)

/** one of Ole's warnings as an error event: Ole's own words and the error's class, never the error's message */
export const usageWarn = (message: string, error?: unknown) => { if (client?.on()) client.capture(errorEvent('warn', error, message)) }

/** sends what is queued, within the time given; for the quit's graceful shutdown */
export const flushUsage = (timeoutMs = 1_000): Promise<void> => client?.flush(timeoutMs) ?? Promise.resolve()

export function hookUsageStats(d: { settingsFile: string; dataDir: string; built?: { key: string; host: string } }): UsageClient {
  const built = d.built ?? builtInUsage()
  const c = createUsageClient({
    key: built.key, host: built.host, appVersion: app.getVersion(), settings: fileSettings(d.settingsFile), fetch: (...a) => globalThis.fetch(...a), now: () => Date.now(), uuid: randomUUID,
    after: (ms, fn) => { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t) },
    recent: recentFile(join(d.dataDir, 'ole-usage-sent.json')),
  })
  client = c
  const started = () => c.capture(appStarted({ osVersion: process.getSystemVersion?.() ?? '', arch: process.arch, previewBuilds: loadSettings(d.settingsFile).previewBuilds === true }))
  ipcMain.handle('ole:usage:status', () => c.status())
  ipcMain.handle('ole:usage:set', (_e, on: unknown) => {
    const was = c.on()
    const s = c.set(on === true)
    // the run that turned them on counts as a start, sent at once so the install shows up within seconds
    if (!was && s.on) { started(); void c.flush() }
    return c.status()
  })
  ipcMain.handle('ole:usage:asked', () => c.markAsked())
  ipcMain.handle('ole:usage:step', (_e, step: unknown, outcome: unknown) => { const e = onboardingStep(step, outcome); if (e) c.capture(e) })
  if (!c.available) return c
  // a monitor only: Yogurt's own handlers decide what an uncaught error does
  process.on('uncaughtExceptionMonitor', (err, origin) => c.capture(errorEvent(origin === 'unhandledRejection' ? 'rejection' : 'uncaught', err)))
  process.on('unhandledRejection', (err) => c.capture(errorEvent('rejection', err)))
  started()
  return c
}
