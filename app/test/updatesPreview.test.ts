import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { UpdateStatus } from '../src/shared/types'

const handlers = new Map<string, (...a: unknown[]) => unknown>()
let version = '0.1.1'
vi.mock('electron', () => ({
  app: { getVersion: () => version, quit: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => handlers.set(name, fn) },
  Notification: { isSupported: () => false },
  powerMonitor: { on: () => {} },
}))
const updater = Object.assign(new EventEmitter(), {
  autoDownload: false, autoInstallOnAppQuit: false, logger: undefined, allowPrerelease: true, allowDowngrade: true,
  checkForUpdates: vi.fn(async () => {}),
})
vi.mock('electron-updater', () => ({ default: { autoUpdater: updater } }))

const status = () => handlers.get('updates:status')!() as UpdateStatus

it('offers pre-releases only when Get preview builds is on or a pre-release is running', async () => {
  const { allowsPrerelease } = await import('../src/main/updates')
  expect(allowsPrerelease(false, '0.1.1')).toBe(false)
  expect(allowsPrerelease(true, '0.1.1')).toBe(true)
  expect(allowsPrerelease(false, '0.1.3-rc.1')).toBe(true)
  expect(allowsPrerelease(true, '0.1.3-rc.1')).toBe(true)
})

it('Get preview builds is off by default, persists, checks right away when turned on, and never allows a downgrade', async () => {
  vi.useFakeTimers()
  try {
    version = '0.1.1'
    const { hookUpdates } = await import('../src/main/updates')
    const { loadSettings } = await import('../src/main/settings')
    const file = join(mkdtempSync(join(tmpdir(), 'yogurt-updates-')), 'settings.json')
    await hookUpdates({ file, available: true, recording: () => false })
    expect(status().preview).toBe(false)

    // a full release with the setting off: the first check leaves pre-releases out
    vi.advanceTimersByTime(30_000)
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(updater.allowPrerelease).toBe(false)
    expect(updater.allowDowngrade).toBe(false)

    // on: saved, and a check right away that includes pre-releases
    expect((handlers.get('updates:preview')!({}, true) as UpdateStatus).preview).toBe(true)
    expect(loadSettings(file).previewBuilds).toBe(true)
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(2)
    expect(updater.allowPrerelease).toBe(true)
    expect(updater.allowDowngrade).toBe(false)

    // off: saved, no check of its own, and the next check leaves pre-releases out without going back a version
    expect((handlers.get('updates:preview')!({}, false) as UpdateStatus).preview).toBe(false)
    expect(loadSettings(file).previewBuilds).toBeUndefined()
    expect(updater.checkForUpdates).toHaveBeenCalledTimes(2)
    handlers.get('updates:check')!()
    expect(updater.allowPrerelease).toBe(false)
    expect(updater.allowDowngrade).toBe(false)

    // anything but a boolean changes nothing
    handlers.get('updates:preview')!({}, 'yes')
    expect(loadSettings(file).previewBuilds).toBeUndefined()
  } finally { vi.clearAllTimers(); vi.useRealTimers() }
})

it('a running pre-release keeps checking for pre-releases with the setting off, so it reaches the next release', async () => {
  vi.useFakeTimers()
  try {
    version = '0.1.3-rc.1'
    updater.removeAllListeners()
    const { hookUpdates } = await import('../src/main/updates')
    const file = join(mkdtempSync(join(tmpdir(), 'yogurt-updates-')), 'settings.json')
    await hookUpdates({ file, available: true, recording: () => false })
    handlers.get('updates:check')!()
    expect(updater.allowPrerelease).toBe(true)
    expect(updater.allowDowngrade).toBe(false)
  } finally { version = '0.1.1'; vi.clearAllTimers(); vi.useRealTimers() }
})

it('Settings shows the Get preview builds switch with its description, and names a running preview build', async () => {
  const { PreviewBuildsSetting } = await import('../src/renderer/src/screens/Settings')
  const row = (s: Partial<UpdateStatus>) => renderToStaticMarkup(createElement(PreviewBuildsSetting, {
    status: { version: '0.1.1', available: true, on: true, state: 'idle', ...s }, onChange: () => {},
  }))
  const off = row({})
  expect(off).toContain('>Get preview builds</p>')
  expect(off).toContain('aria-label="Get preview builds"')
  expect(off).toContain('aria-checked="false"')
  expect(off).toContain('Preview builds are for testing. They may have bugs, and going back to a released version needs a reinstall. Export a backup first.')
  expect(off).not.toContain('updates-preview-running')
  expect(row({ preview: true })).toContain('aria-checked="true"')
  expect(row({ preview: true })).not.toContain('updates-preview-running')
  expect(row({ preview: true, version: '0.1.3-rc.1' })).toContain('Running preview build 0.1.3-rc.1')
  expect(row({ preview: false, version: '0.1.3-rc.1' })).not.toContain('updates-preview-running')
})
