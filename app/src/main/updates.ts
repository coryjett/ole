import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, ipcMain, net, Notification, powerMonitor, type IpcMainInvokeEvent } from 'electron'
import type { AppUpdater } from 'electron-updater'
import { t } from '../shared/i18n'
import type { UpdateStatus } from '../shared/types'
import { autoUpdateOn, loadSettings, previewBuildsOn, updateSettings } from './settings'

/**
 * Checking again while the app stays open for days. Ole: a pre-release build (a version like 0.1.0-alpha.27) or any
 * 0.x release (0.1.1) checks every 15 minutes while it is under heavy development; a 1.0 or later release every 4 hours
 * (#101)
 */
export const checkEveryMs = (version: string): number => (/-/.test(version) || /^0\./.test(version) ? 15 * 60_000 : 4 * 60 * 60 * 1000)
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/**
 * Each copy fetches latest*.yml about once per UTC day, so the release feed's daily downloads roughly count the copies
 * in use (no telemetry). Due when it never checked, on a later UTC day (once this copy's jitter, under an hour, has
 * passed, so copies don't all ask GitHub at midnight), after more than 24 h, or when the saved time is in the future
 * (the clock went back: that time can't be trusted, and waiting for it could mean weeks without updates).
 */
export function updateCheckDue(o: { now: number; last: number | undefined; jitterMs: number; on: boolean }): boolean {
  if (!o.on) return false
  const last = o.last
  if (typeof last !== 'number' || !Number.isFinite(last) || last > o.now || o.now - last >= DAY_MS) return true
  const today = Math.floor(o.now / DAY_MS) * DAY_MS
  return last < today && o.now >= today + Math.min(Math.max(o.jitterMs, 0), HOUR_MS - 1)
}

/** The feed file electron-updater reads on each platform: latest-mac.yml, latest.yml (Windows) or latest-linux.yml. */
export function feedFile(platform: string): string {
  return platform === 'darwin' ? 'latest-mac.yml' : platform === 'win32' ? 'latest.yml' : 'latest-linux.yml'
}

/** The newest release's feed, as GitHub serves it: the same file, and the same download count, as the updater's own check. */
// Ole: its own feed (coryjett/ole), never Yogurt's
export const feedUrl = (platform: string): string => `https://github.com/coryjett/ole/releases/latest/download/${feedFile(platform)}`

/**
 * Installed copies update themselves from GitHub Releases (latest-mac.yml, latest.yml for the Windows installer,
 * latest-linux.yml). Not while developing, testing, or on a separate profile; on Linux only the AppImage can replace itself.
 * Never in a preview build (preview.yml by hand): it was never released, so there is nothing to look for.
 */
export function updatesOn(o: { packaged: boolean; fake: boolean; profile: boolean; feed: boolean; platform?: string; appImage?: boolean; preview?: boolean }): boolean {
  return o.packaged && !o.fake && !o.profile && o.feed && !o.preview && (o.platform !== 'linux' || !!o.appImage)
}

/**
 * Ole: whether pre-releases (0.1.3-rc.1) are offered. On with Settings > Updates > Get preview builds, and always while
 * a pre-release is running, so it moves on to the next one or to the release that follows it (0.1.3 is newer than
 * 0.1.3-rc.1). Turning the setting off never goes back a version: allowDowngrade stays false.
 */
export const allowsPrerelease = (previewBuilds: boolean, version: string): boolean => previewBuilds || /-/.test(version)

type Semver = { core: [number, number, number]; pre: string[] }
const SEMVER = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/
const parseSemver = (v: string): Semver | undefined => {
  const m = SEMVER.exec(v.trim())
  return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split('.') : [] } : undefined
}

/** Ole: semver precedence, a newer than b (0.1.6 is newer than 0.1.6-rc.9, rc.10 than rc.9); false when either isn't a version */
export function newerVersion(a: string, b: string): boolean {
  const x = parseSemver(a), y = parseSemver(b)
  if (!x || !y) return false
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] > y.core[i]
  // the same core: a release is newer than any of its pre-releases
  if (!x.pre.length || !y.pre.length) return !x.pre.length && !!y.pre.length
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i]
    if (p === undefined || q === undefined) return q === undefined
    if (p === q) continue
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q)
    if (pn && qn) return Number(p) > Number(q)
    if (pn !== qn) return qn // numbers sort before words
    return p > q
  }
  return false
}

/** Ole: the version line of a latest*.yml feed ("version: 0.1.6"), or undefined when there is none */
export function feedVersion(yml: string): string | undefined {
  const m = /^version:[ \t]*(['"]?)([^'"\s#]+)\1[ \t]*(?:#.*)?$/m.exec(yml)
  return m && parseSemver(m[2]) ? m[2] : undefined
}

/**
 * Ole: the newest full release's version, read from its feed (feedUrl: GitHub's latest release, never a pre-release).
 * Undefined when the fetch fails, times out or the feed has no version: the caller then keeps its usual behavior.
 */
export async function fetchLatestFull(platform: string, get: (url: string, init: RequestInit) => Promise<Response>, timeoutMs = 5_000): Promise<string | undefined> {
  try {
    const res = await get(feedUrl(platform), { signal: AbortSignal.timeout(timeoutMs), headers: { 'cache-control': 'no-cache' } })
    return res.ok ? feedVersion(await res.text()) : undefined
  } catch { return undefined }
}

/**
 * Ole: allowPrerelease for one check. electron-updater's GitHub provider, on a pre-release like 0.1.6-rc.9 with
 * pre-releases allowed, only takes releases on the same channel ("rc"), so it never offers the full release 0.1.6 that
 * follows. So a running pre-release turns pre-releases off for the check whenever the latest full release (latestFull,
 * undefined when unknown) is newer than it: the provider then reads GitHub's latest release and offers that. Otherwise
 * it keeps allowsPrerelease (a pre-release moves on to the next one). A full release follows the setting: with Get
 * preview builds on, the provider has no channel and takes the newest entry, pre-release or not.
 */
export function prereleaseFor(o: { previewBuilds: boolean; running: string; latestFull?: string }): boolean {
  if (/-/.test(o.running) && o.latestFull && newerVersion(o.latestFull, o.running)) return false
  return allowsPrerelease(o.previewBuilds, o.running)
}

/** Ole: the app's own page, ignoring its #hash: the dev server's index page while developing, the packaged index.html otherwise */
export function isOwnPage(url: string, devUrl = process.env.ELECTRON_RENDERER_URL, file = pathToFileURL(join(__dirname, '../renderer/index.html')).toString()): boolean {
  try {
    const page = new URL(url)
    page.hash = ''
    if (!devUrl) return page.toString() === file
    // the dev server: same origin and the same page (its index), never another path it serves
    const dev = new URL(devUrl), path = (p: string) => p.replace(/\/index\.html$/, '/') || '/'
    return page.origin === dev.origin && path(page.pathname) === path(dev.pathname)
  } catch { return false }
}

/** Ole: only the main frame of a window the app made, showing the app's own page, may drive the updater */
export function fromOwnPage(e: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>): boolean {
  const frame = e.senderFrame
  return !!frame && frame === e.sender.mainFrame && !!BrowserWindow.fromWebContents(e.sender) && isOwnPage(frame.url)
}

/** preview.yml marks a build made by hand (not for a release) in the packaged package.json */
export const isPreviewBuild = (packageJson: string): boolean => {
  try { return JSON.parse(packageJson).yogurtPreview === true } catch { return false }
}

let updater: AppUpdater | undefined
let installOnQuit = false

/** Ole: the menu bar's version, Check for updates and Restart to update (tray.ts), set once hookUpdates runs */
export type UpdateControls = { status(): UpdateStatus; check(): void; restart(): boolean }
let controls: UpdateControls | undefined
const statusListeners = new Set<(s: UpdateStatus) => void>()
export const updateControls = (): UpdateControls | undefined => controls
/** Ole: told on every change of the updater's state (the menu bar rebuilds its menu) */
export function onUpdateStatus(fn: (s: UpdateStatus) => void): () => void {
  statusListeners.add(fn)
  return () => { statusListeners.delete(fn) }
}

/** After quit, installs a downloaded version and reopens if that was requested via Settings. */
export function finishQuit(): void {
  if (installOnQuit && updater) updater.quitAndInstall(true, true)
  else app.quit()
}

/**
 * Settings → Updates: the version, what the updater is doing, the on/off switch, and Restart Yogurt once a version is ready.
 * available: false in a build that never updates (see updatesOn); Settings then shows only the version.
 * DOES NOT WORK WHILE RECORDING.
 */
export async function hookUpdates(d: { file: string; available: boolean; recording(): boolean; /** started by an AI app and not opened yet: no notification (#147) */ quiet?(): boolean; /** fake mode: a version already downloaded */ fake?: { version: string; restarted(): void }; /** tests */ now?(): number; /** Ole: tests; the latest full release's version, undefined when unknown */ latestFull?(): Promise<string | undefined> }): Promise<void> {
  const now = d.now ?? Date.now
  // Ole: Electron's network, as the updater's own requests (the system proxy applies)
  const latestFull = d.latestFull ?? (() => fetchLatestFull(process.platform, (url, init) => net.fetch(url, init)))
  let runningVersion = app.getVersion()
  let state: UpdateStatus['state'] = 'idle'
  let next: string | undefined, dismissedVersion: string | undefined
  const status = (): UpdateStatus => {
    const saved = loadSettings(d.file)
    return { version: runningVersion, available: d.available || !!d.fake, on: autoUpdateOn(saved), state, next, dismissed: !!next && next === dismissedVersion, preview: previewBuildsOn(saved) }
  }
  const set = (s: UpdateStatus['state'], version?: string, o: { restarted?: boolean } = {}) => {
    // Ole: once a version is ready, checking, "nothing newer", a failed check or a newer one downloading never hides it;
    // only a newer download replaces it, or a restart into it (#101)
    if (state === 'ready' && s !== 'ready' && !o.restarted) return
    state = s
    if (version) next = version
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('updates:status', status())
    for (const fn of statusListeners) fn(status())
  }

  // Ole: anything else that asks gets the status unchanged (or nothing, or false) and changes nothing
  ipcMain.handle('updates:status', status)
  ipcMain.handle('updates:set', (e, on: unknown) => {
    if (!fromOwnPage(e) || typeof on !== 'boolean') return status()
    updateSettings(d.file, { autoUpdate: on ? undefined : false })
    // off means off: a version that already downloaded doesn't install on quit either (Restart Yogurt still can)
    if (updater) updater.autoInstallOnAppQuit = on
    if (on) check()
    return status()
  })
  // Ole: Get preview builds; on checks right away, off keeps the version that's installed
  ipcMain.handle('updates:preview', (e, on: unknown) => {
    if (!fromOwnPage(e) || typeof on !== 'boolean') return status()
    updateSettings(d.file, { previewBuilds: on ? true : undefined })
    set(state)
    if (on) check()
    return status()
  })
  ipcMain.handle('updates:check', (e) => { if (fromOwnPage(e)) check() })
  ipcMain.handle('updates:later', (e) => {
    if (!fromOwnPage(e) || state !== 'ready' || !next) return
    dismissedVersion = next
    set(state)
  })
  const restart = () => {
    if (state !== 'ready' || d.recording()) return false
    // fake mode: as if Yogurt came back on the new version
    if (d.fake) {
      d.fake.restarted()
      runningVersion = d.fake.version
      next = undefined
      set('latest', undefined, { restarted: true })
      return true
    }
    installOnQuit = true
    app.quit()
    return true
  }
  ipcMain.handle('updates:restart', (e) => fromOwnPage(e) && restart())
  // Ole: keeps checking after a version is ready, so a newer release replaces the one waiting (#101)
  // Ole: pre-releases as the setting and the running version say, read before every check; never a downgrade
  // Ole: a running pre-release first asks for the latest full release (prereleaseFor), so 0.1.6-rc.9 reaches 0.1.6;
  // a failed fetch checks as before. A full release checks right away, without the fetch
  const check = () => {
    if (d.fake || !updater) return
    const s = loadSettings(d.file)
    if (!autoUpdateOn(s)) return
    const u = updater, running = app.getVersion(), previewBuilds = previewBuildsOn(s)
    const go = (full?: string) => {
      u.allowPrerelease = prereleaseFor({ previewBuilds, running, latestFull: full })
      u.allowDowngrade = false
      u.checkForUpdates().catch(() => {})
    }
    if (!/-/.test(running)) return go()
    latestFull().then(go, () => go())
  }
  controls = { status, check, restart }
  // any feed that arrived counts as a check (Yogurt's daily count; Ole keeps its own cadence below)
  const checked = () => updateSettings(d.file, { lastUpdateCheck: now() })
  if (d.fake) { set('ready', d.fake.version); return }
  if (!d.available) return

  // loaded here: it reads Electron's app as it loads, which tests don't have
  updater = (await import('electron-updater')).default.autoUpdater
  updater.autoDownload = true
  updater.autoInstallOnAppQuit = autoUpdateOn(loadSettings(d.file))
  updater.logger = null
  updater.on('checking-for-update', () => set('checking'))
  updater.on('update-not-available', () => { checked(); set('latest') })
  updater.on('update-available', (info) => { checked(); set('downloading', info.version) })
  updater.on('update-downloaded', (info) => {
    set('ready', info.version)
    if (!Notification.isSupported() || d.quiet?.()) return
    new Notification({ title: t('Yogurt {version} is ready', { version: info.version }), body: t('It installs the next time you quit Yogurt.') }).show()
  })
  updater.on('error', (err) => {
    console.warn('checking for a new version failed', err.message)
    set('error')
  })
  // Ole: its own cadence instead of Yogurt's once a day (checkEveryMs: 15 minutes for a pre-release, #101)
  setTimeout(check, 30_000)
  setInterval(check, checkEveryMs(app.getVersion()))
  // Ole: a Mac that slept may have missed a release (#101)
  powerMonitor?.on?.('resume', check)
}
