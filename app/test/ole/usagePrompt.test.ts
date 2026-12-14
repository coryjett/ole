// Anonymous usage stats, rc.6: the one-time "Help improve ¡ole!?" prompt on Home for installs that never saw the welcome
// box, and the opt-in that sends app_started at once instead of after the 30 second batch.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UsageStatus } from '../../src/main/ole/core/usage'

const handlers = new Map<string, (...a: unknown[]) => unknown>()
vi.mock('electron', () => {
  const ipcMain = { handle: (ch: string, fn: (...a: unknown[]) => unknown) => { handlers.set(ch, fn) } }
  const app = { getVersion: () => '0.1.4-rc.6' }
  return { app, ipcMain, safeStorage: { isEncryptionAvailable: () => false }, default: { app, ipcMain } }
})

const { UsagePrompt, UsageOptIn, showsUsagePrompt, answerUsagePrompt, USAGE_PROMPT_TITLE, USAGE_PROMPT_TEXT } = await import('../../src/renderer/src/ole/OleUsageStats')
const { hookUsageStats } = await import('../../src/main/ole/yogurt/usageStats')

const status = (s: Partial<UsageStatus> = {}): UsageStatus => ({ available: true, on: false, asked: false, recent: [], ...s })
const api = () => ({ usageStatus: vi.fn(async () => status()), setUsage: vi.fn(async (on: boolean) => status({ on, asked: true })), usageAsked: vi.fn(async () => status({ asked: true })) })
const render = (initial: UsageStatus, recording = false) => renderToStaticMarkup(createElement(UsagePrompt, { api: api(), initial, recording }))

describe('the one-time stats prompt on Home', () => {
  it('shows to an install that never answered, with the title, the line and both buttons', () => {
    const html = render(status())
    expect(html).toContain('data-testid="ole-usage-prompt"')
    expect(html).toContain(USAGE_PROMPT_TITLE)
    expect(USAGE_PROMPT_TITLE).toBe('Help improve ¡ole!?')
    expect(USAGE_PROMPT_TEXT).toBe("Share anonymous usage stats: counts and timings only, never what's said.")
    expect(html).toContain('Share anonymous usage stats: counts and timings only, never what&#x27;s said.')
    expect(html).toMatch(/data-testid="ole-usage-prompt-share"[^>]*>Share<\/button>/)
    expect(html).toMatch(/data-testid="ole-usage-prompt-no"[^>]*>No thanks<\/button>/)
  })

  it('never shows once asked, when already opted in, without a key, before main answers, or while recording', () => {
    expect(render(status({ asked: true }))).toBe('')
    expect(render(status({ on: true }))).toBe('')
    expect(render(status({ available: false }))).toBe('')
    expect(render(status(), true)).toBe('')
    expect(renderToStaticMarkup(createElement(UsagePrompt, { api: undefined }))).toBe('')
    expect(showsUsagePrompt(null, false)).toBe(false)
    expect(showsUsagePrompt(status(), false)).toBe(true)
  })

  it('Share opts in; No thanks only marks it asked and leaves them off', async () => {
    const a = api()
    expect(await answerUsagePrompt(a, true)).toEqual(status({ on: true, asked: true }))
    expect(a.setUsage).toHaveBeenCalledWith(true)
    expect(a.usageAsked).not.toHaveBeenCalled()
    const b = api()
    expect(await answerUsagePrompt(b, false)).toEqual(status({ asked: true }))
    expect(b.usageAsked).toHaveBeenCalledTimes(1)
    expect(b.setUsage).not.toHaveBeenCalled()
    expect(await answerUsagePrompt(undefined, true)).toBeUndefined()
  })

  it('the welcome box still renders the same; seeing it is the offer, so Home never repeats it', () => {
    expect(renderToStaticMarkup(createElement(UsageOptIn, { api: api(), initial: status() }))).toContain('ole-usage-optin')
    const src = readFileSync(join(__dirname, '../../src/renderer/src/ole/OleUsageStats.tsx'), 'utf8')
    expect(src).toMatch(/if \(offered\) void api\?\.usageAsked\?\.\(\)/)
  })

  it('sits on Home in Ole\'s panel only, never on the note page\'s compact panel', () => {
    const src = readFileSync(join(__dirname, '../../src/renderer/src/ole/OlePanel.tsx'), 'utf8')
    expect(src).toContain('{!compact && <UsagePrompt api={window.yogurt.ole} recording={!!state.meetingId} />}')
  })
})

describe('the main process: answering the prompt', () => {
  const realFetch = globalThis.fetch
  afterEach(() => { globalThis.fetch = realFetch; handlers.clear() })
  const hook = () => {
    const dir = mkdtempSync(join(tmpdir(), 'ole-usage-'))
    const settingsFile = join(dir, 'settings.json')
    const fetch = vi.fn(async () => new Response('{"status":"Ok"}', { status: 200 }))
    globalThis.fetch = fetch as unknown as typeof globalThis.fetch
    hookUsageStats({ settingsFile, dataDir: dir, built: { key: 'phc_test', host: 'https://us.i.posthog.com' } })
    const settings = () => JSON.parse(readFileSync(settingsFile, 'utf8')) as Record<string, unknown>
    return { fetch, settings, dir }
  }

  it('Share sends app_started at once, not after the batch wait, and lists it once accepted', async () => {
    const t = hook()
    expect(t.fetch).not.toHaveBeenCalled()
    const s = await handlers.get('ole:usage:set')!({}, true) as UsageStatus
    expect(s).toMatchObject({ on: true, asked: true })
    await vi.waitFor(() => expect(t.fetch).toHaveBeenCalledTimes(1))
    const [url, init] = t.fetch.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://us.i.posthog.com/batch/')
    const body = JSON.parse(String(init.body)) as { batch: Array<{ event: string; properties: Record<string, unknown> }> }
    expect(body.batch.map(e => e.event)).toEqual(['app_started'])
    expect(body.batch[0].properties.app_version).toBe('0.1.4-rc.6')
    await vi.waitFor(async () => expect(((await handlers.get('ole:usage:status')!({})) as UsageStatus).recent).toHaveLength(1))
    expect(t.settings()).toMatchObject({ oleUsageStats: true, oleUsageAsked: true })
  })

  it('No thanks marks asked, sends nothing and keeps the stats off', async () => {
    const t = hook()
    const s = await handlers.get('ole:usage:asked')!({}) as UsageStatus
    expect(s).toMatchObject({ on: false, asked: true })
    expect(t.settings()).toEqual({ oleUsageAsked: true })
    await new Promise(r => setTimeout(r, 10))
    expect(t.fetch).not.toHaveBeenCalled()
  })
})
