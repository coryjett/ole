import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { own } from './updatesSender'

// Ole: a copy on a pre-release (0.1.6-rc.9) reaches the full release that follows it (0.1.6)

const handlers = new Map<string, (...a: unknown[]) => unknown>()
let version = '0.1.6-rc.9'
vi.mock('electron', () => ({
  app: { getVersion: () => version, quit: () => {} },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: (w: { ours?: boolean }) => (w?.ours ? {} : null) },
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => handlers.set(name, fn) },
  Notification: { isSupported: () => false },
  powerMonitor: { on: () => {} },
}))
const updater = Object.assign(new EventEmitter(), {
  autoDownload: false, autoInstallOnAppQuit: false, logger: undefined, allowPrerelease: true, allowDowngrade: true,
  checkForUpdates: vi.fn(async () => {}),
})
vi.mock('electron-updater', () => ({ default: { autoUpdater: updater } }))

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }

describe('prereleaseFor', () => {
  it('a pre-release turns pre-releases off when the latest full release is newer, so the full release is offered', async () => {
    const { prereleaseFor } = await import('../src/main/updates')
    expect(prereleaseFor({ previewBuilds: false, running: '0.1.6-rc.9', latestFull: '0.1.6' })).toBe(false)
    expect(prereleaseFor({ previewBuilds: false, running: '0.1.6-rc.9', latestFull: '0.1.7' })).toBe(false)
    // with Get preview builds on too: the full release first, the next pre-release from there
    expect(prereleaseFor({ previewBuilds: true, running: '0.1.6-rc.9', latestFull: '0.1.6' })).toBe(false)
  })

  it('a pre-release newer than the latest full release keeps getting pre-releases', async () => {
    const { prereleaseFor } = await import('../src/main/updates')
    expect(prereleaseFor({ previewBuilds: false, running: '0.1.6-rc.9', latestFull: '0.1.5' })).toBe(true)
    expect(prereleaseFor({ previewBuilds: false, running: '0.1.7-rc.1', latestFull: '0.1.6' })).toBe(true)
    expect(prereleaseFor({ previewBuilds: true, running: '0.1.7-rc.1', latestFull: '0.1.6' })).toBe(true)
  })

  it('a full release follows Get preview builds, whatever the latest full release', async () => {
    const { prereleaseFor } = await import('../src/main/updates')
    expect(prereleaseFor({ previewBuilds: false, running: '0.1.6', latestFull: '0.1.6' })).toBe(false)
    expect(prereleaseFor({ previewBuilds: true, running: '0.1.6', latestFull: '0.1.6' })).toBe(true)
    expect(prereleaseFor({ previewBuilds: false, running: '0.1.6' })).toBe(false)
    expect(prereleaseFor({ previewBuilds: true, running: '0.1.6' })).toBe(true)
  })

  it('an unknown latest full release (the fetch failed) keeps today\'s behavior', async () => {
    const { prereleaseFor, allowsPrerelease } = await import('../src/main/updates')
    for (const previewBuilds of [false, true]) {
      for (const running of ['0.1.6-rc.9', '0.1.6']) {
        expect(prereleaseFor({ previewBuilds, running })).toBe(allowsPrerelease(previewBuilds, running))
        expect(prereleaseFor({ previewBuilds, running, latestFull: 'not a version' })).toBe(allowsPrerelease(previewBuilds, running))
      }
    }
  })
})

describe('newerVersion', () => {
  it('follows semver precedence', async () => {
    const { newerVersion } = await import('../src/main/updates')
    expect(newerVersion('0.1.6', '0.1.6-rc.9')).toBe(true)
    expect(newerVersion('0.1.6-rc.9', '0.1.6')).toBe(false)
    expect(newerVersion('0.1.7', '0.1.6-rc.9')).toBe(true)
    expect(newerVersion('0.1.5', '0.1.6-rc.9')).toBe(false)
    expect(newerVersion('0.1.6-rc.10', '0.1.6-rc.9')).toBe(true)
    expect(newerVersion('0.1.6-rc.9', '0.1.6-rc.10')).toBe(false)
    expect(newerVersion('0.1.6-rc.9.1', '0.1.6-rc.9')).toBe(true)
    expect(newerVersion('0.1.6-rc', '0.1.6-1')).toBe(true)
    expect(newerVersion('0.1.6-rc.1', '0.1.6-beta.2')).toBe(true)
    expect(newerVersion('0.1.6', '0.1.6')).toBe(false)
    expect(newerVersion('0.1.6-rc.9', '0.1.6-rc.9')).toBe(false)
    expect(newerVersion('0.2.0', '0.1.10')).toBe(true)
    expect(newerVersion('1.0.0', '0.99.99')).toBe(true)
    expect(newerVersion('v0.1.6', '0.1.6-rc.9')).toBe(true)
    expect(newerVersion('0.1.6+build.5', '0.1.6-rc.9')).toBe(true)
    expect(newerVersion('nope', '0.1.6-rc.9')).toBe(false)
    expect(newerVersion('0.1.6', '')).toBe(false)
  })
})

describe('feedVersion', () => {
  it('reads the version line of a latest*.yml feed', async () => {
    const { feedVersion } = await import('../src/main/updates')
    const yml = [
      'version: 0.1.6',
      'files:',
      '  - url: Ole-0.1.6-arm64-mac.zip',
      '    sha512: abc',
      '    size: 123',
      'path: Ole-0.1.6-arm64-mac.zip',
      "releaseDate: '2026-12-16T00:00:00.000Z'",
    ].join('\n')
    expect(feedVersion(yml)).toBe('0.1.6')
    expect(feedVersion('version: 0.1.7-rc.1\n')).toBe('0.1.7-rc.1')
    expect(feedVersion("version: '0.1.6'\r\nfiles: []\r\n")).toBe('0.1.6')
    expect(feedVersion('version: "0.1.6"')).toBe('0.1.6')
    expect(feedVersion('version: 0.1.6 # the release')).toBe('0.1.6')
    expect(feedVersion('files:\n  - url: x\nversion: 0.1.6\n')).toBe('0.1.6')
  })

  it('has no version for a feed without one, an indented or malformed one, or an HTML page', async () => {
    const { feedVersion } = await import('../src/main/updates')
    expect(feedVersion('')).toBeUndefined()
    expect(feedVersion('files: []\npath: x.zip\n')).toBeUndefined()
    expect(feedVersion('files:\n  - version: 0.1.6\n')).toBeUndefined()
    expect(feedVersion('version: latest\n')).toBeUndefined()
    expect(feedVersion('version: 0.1\n')).toBeUndefined()
    expect(feedVersion("version: '0.1.6\"\n")).toBeUndefined()
    expect(feedVersion('<!DOCTYPE html><html>Not Found</html>')).toBeUndefined()
  })
})

describe('fetchLatestFull', () => {
  it('reads the latest release\'s feed for the platform', async () => {
    const { fetchLatestFull } = await import('../src/main/updates')
    const urls: string[] = []
    const get = async (url: string, init: RequestInit) => {
      urls.push(url)
      expect(init.signal).toBeInstanceOf(AbortSignal)
      return new Response('version: 0.1.6\nfiles: []\n')
    }
    expect(await fetchLatestFull('darwin', get)).toBe('0.1.6')
    expect(await fetchLatestFull('win32', get)).toBe('0.1.6')
    expect(await fetchLatestFull('linux', get)).toBe('0.1.6')
    expect(urls).toEqual([
      'https://github.com/coryjett/ole/releases/latest/download/latest-mac.yml',
      'https://github.com/coryjett/ole/releases/latest/download/latest.yml',
      'https://github.com/coryjett/ole/releases/latest/download/latest-linux.yml',
    ])
  })

  it('is undefined, never a throw, when the fetch fails, times out, answers an error or has no version', async () => {
    const { fetchLatestFull } = await import('../src/main/updates')
    expect(await fetchLatestFull('darwin', async () => { throw new Error('offline') })).toBeUndefined()
    expect(await fetchLatestFull('darwin', async () => new Response('Not Found', { status: 404 }))).toBeUndefined()
    expect(await fetchLatestFull('darwin', async () => new Response('<html></html>'))).toBeUndefined()
    const hang = (_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason))
    })
    const started = Date.now()
    expect(await fetchLatestFull('darwin', hang, 50)).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})

describe('the check', () => {
  const hook = async (latestFull: () => Promise<string | undefined>, o: { preview?: boolean } = {}) => {
    updater.removeAllListeners()
    updater.checkForUpdates.mockClear()
    const { hookUpdates } = await import('../src/main/updates')
    const file = join(mkdtempSync(join(tmpdir(), 'ole-updates-')), 'settings.json')
    await hookUpdates({ file, available: true, recording: () => false, latestFull })
    if (o.preview) handlers.get('updates:preview')!(own, true)
    await flush()
    updater.checkForUpdates.mockClear()
  }

  it('0.1.6-rc.9 with the full release 0.1.6 out checks without pre-releases, so it is offered 0.1.6', async () => {
    vi.useFakeTimers()
    try {
      version = '0.1.6-rc.9'
      const latestFull = vi.fn(async () => '0.1.6')
      await hook(latestFull)
      latestFull.mockClear()
      handlers.get('updates:check')!(own)
      await flush()
      expect(latestFull).toHaveBeenCalledTimes(1)
      expect(updater.checkForUpdates).toHaveBeenCalledTimes(1)
      expect(updater.allowPrerelease).toBe(false)
      expect(updater.allowDowngrade).toBe(false)
    } finally { vi.clearAllTimers(); vi.useRealTimers() }
  })

  it('0.1.6-rc.9 with only 0.1.5 released keeps checking for pre-releases', async () => {
    vi.useFakeTimers()
    try {
      version = '0.1.6-rc.9'
      await hook(async () => '0.1.5')
      handlers.get('updates:check')!(own)
      await flush()
      expect(updater.checkForUpdates).toHaveBeenCalledTimes(1)
      expect(updater.allowPrerelease).toBe(true)
      expect(updater.allowDowngrade).toBe(false)
    } finally { vi.clearAllTimers(); vi.useRealTimers() }
  })

  it('a failed fetch still checks, as before (pre-releases on)', async () => {
    vi.useFakeTimers()
    try {
      version = '0.1.6-rc.9'
      for (const latestFull of [async () => { throw new Error('offline') }, async () => undefined]) {
        await hook(latestFull)
        updater.allowPrerelease = false
        handlers.get('updates:check')!(own)
        await flush()
        expect(updater.checkForUpdates).toHaveBeenCalledTimes(1)
        expect(updater.allowPrerelease).toBe(true)
      }
    } finally { vi.clearAllTimers(); vi.useRealTimers() }
  })

  it('a full release checks right away without the fetch, and follows Get preview builds', async () => {
    vi.useFakeTimers()
    try {
      version = '0.1.6'
      const latestFull = vi.fn(async () => '0.1.6')
      await hook(latestFull)
      handlers.get('updates:check')!(own)
      expect(updater.checkForUpdates).toHaveBeenCalledTimes(1)
      expect(updater.allowPrerelease).toBe(false)
      await hook(latestFull, { preview: true })
      handlers.get('updates:check')!(own)
      expect(updater.checkForUpdates).toHaveBeenCalledTimes(1)
      expect(updater.allowPrerelease).toBe(true)
      expect(latestFull).not.toHaveBeenCalled()
    } finally { version = '0.1.6-rc.9'; vi.clearAllTimers(); vi.useRealTimers() }
  })
})

// electron-updater's own GitHub provider (the version Ole ships), fed a releases page: the reason for prereleaseFor,
// and proof that it gives each case the release Ole expects
describe("electron-updater's GitHub provider", () => {
  const req = createRequire(import.meta.url)
  const { GitHubProvider } = req('electron-updater/out/providers/GitHubProvider') as { GitHubProvider: new (...a: unknown[]) => { getLatestVersion(): Promise<{ version: string }> } }
  // electron-updater's own semver (the app's may be another copy, whose versions it doesn't recognize)
  const semver = createRequire(req.resolve('electron-updater/out/providers/GitHubProvider'))('semver') as { parse(v: string): unknown }

  // newest first, as GitHub's releases.atom lists them
  const atom = (tags: string[]) => `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">${tags
    .map((t) => `<entry><id>${t}</id><title>${t}</title><link rel="alternate" type="text/html" href="https://github.com/coryjett/ole/releases/tag/${t}"/><content>notes</content></entry>`).join('')}</feed>`
  const latest = async (o: { running: string; allowPrerelease: boolean; tags: string[]; full: string }) => {
    const executor = {
      request: async (opts: { path: string }) => {
        if (opts.path.endsWith('/releases.atom')) return atom(o.tags)
        if (opts.path.endsWith('/releases/latest')) return JSON.stringify({ tag_name: o.full })
        const m = /\/releases\/download\/(v[^/]+)\/([^/]+)$/.exec(opts.path)
        if (m && /^(latest|rc)-mac\.yml$/.test(m[2])) return `version: ${m[1].slice(1)}\nfiles:\n  - url: Ole.zip\n    sha512: x\n    size: 1\npath: Ole.zip\nsha512: x\n`
        throw new Error('unexpected ' + opts.path)
      },
    }
    const provider = new GitHubProvider({ provider: 'github', owner: 'coryjett', repo: 'ole' },
      { allowPrerelease: o.allowPrerelease, currentVersion: semver.parse(o.running), channel: null },
      { executor, platform: 'darwin', isUseMultipleRangeRequest: false })
    return (await provider.getLatestVersion()).version
  }
  const tags = ['v0.1.6', 'v0.1.6-rc.9', 'v0.1.6-rc.8']

  it('on an rc pre-release with pre-releases on, it skips the full release (the bug)', async () => {
    expect(await latest({ running: '0.1.6-rc.9', allowPrerelease: true, tags, full: 'v0.1.6' })).toBe('0.1.6-rc.9')
  })

  it('with pre-releases off for that check, it offers the latest full release', async () => {
    expect(await latest({ running: '0.1.6-rc.9', allowPrerelease: false, tags, full: 'v0.1.6' })).toBe('0.1.6')
  })

  it('an rc pre-release newer than every full release still gets the next rc', async () => {
    expect(await latest({ running: '0.1.7-rc.1', allowPrerelease: true, tags: ['v0.1.7-rc.2', 'v0.1.7-rc.1', ...tags], full: 'v0.1.6' })).toBe('0.1.7-rc.2')
  })

  it('a full release with Get preview builds on has no channel and takes the newest entry, rc or not', async () => {
    expect(await latest({ running: '0.1.6', allowPrerelease: true, tags: ['v0.1.7-rc.1', ...tags], full: 'v0.1.6' })).toBe('0.1.7-rc.1')
    expect(await latest({ running: '0.1.5', allowPrerelease: true, tags, full: 'v0.1.6' })).toBe('0.1.6')
  })

  it('a full release with Get preview builds off gets only the latest full release', async () => {
    expect(await latest({ running: '0.1.6', allowPrerelease: false, tags: ['v0.1.7-rc.1', ...tags], full: 'v0.1.6' })).toBe('0.1.6')
  })
})
