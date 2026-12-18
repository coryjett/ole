import { expect, test } from '@playwright/test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openFromCorner } from './cornerNavigation'
import { CARD_TEXT, fakeServerSettings, launchOle, record, startFakeServer, SUMMARY_TEXT, type FakeServer } from './oleFakes'

// Runs on names this computer by platform: "This Mac", else "This computer"
const THIS_COMPUTER = (process.env.YOGURT_FAKE_PLATFORM ?? process.platform) === 'darwin' ? 'This Mac' : 'This computer'

// Ole: the Custom server's key from a command (core/keyCommand.ts). A small script stands in for a helper that prints a
// fresh key on each run; the fake model server must see that key as the bearer on the calls that make the cards.
const helper = join(import.meta.dirname, 'fixtures/keyHelper.cjs')
/** the command line Settings would hold: node and the script, quoted so a path with spaces still splits right */
const commandFor = (counter: string) => `'${process.execPath}' '${helper}' '${counter}'`

test('@everywhere a key from a command: the cards come from requests carrying the key the script printed', async () => {
  const server = await startFakeServer()
  const counter = join(mkdtempSync(join(tmpdir(), 'ole-keycmd-')), 'n')
  const { app, page } = await launchOle({ server, settings: { ...fakeServerSettings(server), oleCustomKeySource: 'command', oleCustomKeyCommand: commandFor(counter) } })
  try {
    await record(page)
    const card = page.getByTestId('ole-card').filter({ hasText: CARD_TEXT }).first()
    await expect(card).toBeVisible({ timeout: 30_000 })
    const chats = server.requests.filter((r) => r.path === '/v1/chat/completions')
    expect(chats.length).toBeGreaterThan(0)
    // every model request carried a key from the script, and the newest one it printed was used
    const runs = Number(readFileSync(counter, 'utf8'))
    expect(runs).toBeGreaterThanOrEqual(1)
    for (const r of chats) expect(r.auth).toMatch(/^Bearer e2e-key-\d+$/)
    expect(chats.at(-1)!.auth).toBe(`Bearer e2e-key-${runs}`)
    // within the refresh interval the key is reused, not fetched per request
    expect(runs).toBeLessThan(chats.length + 1)
    await expect(page.getByTestId('ole-key-problem')).toHaveCount(0)
  } finally { await app.close(); await server.close() }
})

test('@everywhere Settings: Get the key from a command, its Test shows only the length, a failing command is shown', async () => {
  const server = await startFakeServer()
  const counter = join(mkdtempSync(join(tmpdir(), 'ole-keycmd-')), 'n')
  const { app, page, userData } = await launchOle({ server, settings: fakeServerSettings(server) })
  try {
    await openFromCorner(page, 'settings-open', 'ole')
    const source = page.getByTestId('ole-prepare-key-source')
    await source.scrollIntoViewIfNeeded()
    await source.selectOption('command')
    const input = page.getByTestId('ole-prepare-key-command')
    await input.fill(commandFor(counter))
    await input.press('Enter')
    const saved = () => (JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')) as { oleSections?: { prepare?: { keyCommand?: string } } }).oleSections?.prepare?.keyCommand
    await expect.poll(saved).toBe(commandFor(counter))
    await page.getByTestId('ole-prepare-key-test').click()
    const result = page.getByTestId('ole-prepare-key-result')
    await expect(result).toHaveText(/Got a key \(9 characters\)/)
    await expect(result).not.toContainText('e2e-key')
    await expect(page.getByTestId('ole-prepare-key-status')).toContainText('Working')
    await page.getByTestId('ole-prepare-test').click()
    await expect(page.getByTestId('ole-prepare-result')).toContainText('Connected')
    expect(server.requests.filter((r) => r.path === '/v1/models').at(-1)?.auth).toMatch(/^Bearer e2e-key-\d+$/)
    // Live and Notes are "Same as Prepare": one row each until opened; open, their Runs on names the shared server, never the command
    await expect(page.getByTestId('ole-live-summary-text')).toHaveText('Live · Same connection as Prepare · fake-model')
    await expect(page.getByTestId('ole-live-summary')).toHaveAttribute('aria-expanded', 'false')
    await page.getByTestId('ole-live-summary').click()
    await expect(page.getByTestId('ole-live-runs-on').locator('option:checked')).toHaveText(/^Same connection as Prepare · Custom server \(.+\/v1\)$/)
    await page.getByTestId('ole-notes-summary').click()
    await expect(page.getByTestId('ole-notes-runs-on')).not.toContainText('keyHelper')
    await expect(page.getByTestId('ole-notes-key-command')).toHaveCount(0)
    await page.getByTestId('ole-live-summary').click()
    await page.getByTestId('ole-notes-summary').click()
    await expect(page.getByTestId('ole-live-summary')).toHaveAttribute('aria-expanded', 'false')
    if (process.env.OLE_KEYCMD_SHOT) await page.getByTestId('ole-section-prepare').screenshot({ path: process.env.OLE_KEYCMD_SHOT })
    // a command that fails says so, and never crashes Settings
    await input.fill('/no/such/ole-key-helper credential')
    await input.press('Enter')
    await page.getByTestId('ole-prepare-key-test').click()
    await expect(result).toHaveText(/Couldn't get a key from your command: the program was not found/)
    await expect(page.getByTestId('ole-prepare-key-status')).toContainText("Couldn't get a key from your command")
    // Live shares it: its row says so, and the error opens it
    await expect(page.getByTestId('ole-live-status')).toContainText("Couldn't get a key from your command", { timeout: 15_000 })
    await expect(page.getByTestId('ole-live-summary')).toHaveAttribute('aria-expanded', 'true')
  } finally { await app.close(); await server.close() }
})

/** a section as Settings saves it (core/sections.ts) */
const section = (o: Record<string, unknown>) => ({ sameAs: null, runsOn: 'openai', baseUrl: '', keySource: 'key', keyCommand: '', keyRefreshSec: 60, model: '', liveModel: '', ...o })
type Req = FakeServer['requests'][number]
const sys = (r: Req) => { const m = (r.body as { messages?: Array<{ content?: unknown }> })?.messages?.[0]?.content; return typeof m === 'string' ? m : '' }
const kindOf = (r: Req) => {
  const b = r.body as { stream?: boolean; response_format?: { type?: string } }
  if (sys(r).includes('surfacing short context bullets')) return 'cards'
  if (sys(r).startsWith('You keep a running record of a live call') || sys(r).startsWith('You keep the list of the main topics')) return 'running'
  if (b?.response_format?.type === 'json_object') return 'other-json'
  if (b?.stream) return 'notes'
  return 'prepare'
}

test('@everywhere sections: Prepare on a Custom server with a command, Live and Notes "Same as Prepare" with their own models, Transcription on OpenAI', async () => {
  const server = await startFakeServer({ nutshell: true, models: ['fake-prepare', 'fake-live', 'fake-notes', 'gpt-transcribe', 'gpt-live-transcribe'] })
  const counter = join(mkdtempSync(join(tmpdir(), 'ole-keycmd-')), 'n')
  const openaiKey = 'sk-e2e-transcription-only'
  const { app, page, userData } = await launchOle({ server, settings: {
    oleMcpServers: fakeServerSettings(server).oleMcpServers, oleAutoPrepare: false,
    oleSecrets: { openai: 't:' + Buffer.from(openaiKey).toString('base64') },
    oleSections: {
      prepare: section({ runsOn: 'custom', baseUrl: `${server.base}/v1`, keySource: 'command', keyCommand: commandFor(counter), model: 'fake-prepare' }),
      live: section({ sameAs: 'prepare', model: 'fake-live' }),
      notes: section({ sameAs: 'prepare', model: 'fake-notes' }),
      transcription: section({ runsOn: 'openai', model: 'gpt-transcribe', liveModel: 'gpt-live-transcribe' }),
    },
  } })
  try {
    await record(page)
    const card = page.getByTestId('ole-card').filter({ hasText: CARD_TEXT }).first()
    await expect(card).toBeVisible({ timeout: 30_000 })
    await page.getByTestId('note-stop').click()
    await expect(page.getByTestId('note-enhanced')).toHaveAttribute('data-status', 'done', { timeout: 30_000 })
    await expect(page.getByTestId('note-enhanced-editor')).toContainText(SUMMARY_TEXT.split(';')[0])
    const chats = server.requests.filter((r) => r.path === '/v1/chat/completions')
    const modelsBy = (kind: string) => [...new Set(chats.filter((r) => kindOf(r) === kind).map((r) => (r.body as { model?: string }).model))]
    // each request type asked its own section's model
    expect(modelsBy('prepare')).toEqual(['fake-prepare'])
    expect(modelsBy('cards')).toEqual(['fake-live'])
    expect(modelsBy('notes')).toEqual(['fake-notes'])
    // the running summary and topics, when they ran in this short call, are Notes' too
    for (const m of modelsBy('running')) expect(m).toBe('fake-notes')
    // and every one carried the key the command printed: the shared connection's, never the OpenAI key
    for (const r of chats) expect(r.auth).toMatch(/^Bearer e2e-key-\d+$/)
    expect(JSON.stringify(server.requests.map((r) => r.auth))).not.toContain(openaiKey)
    // Transcription is on OpenAI: nothing of it went to the Custom server
    expect(server.requests.filter((r) => /audio|realtime/.test(r.path))).toEqual([])
    // Settings shows the four sections as they apply: Live and Notes one row each, Prepare and Transcription in full
    await openFromCorner(page, 'settings-open', 'ole')
    for (const id of ['prepare', 'live', 'notes', 'transcription']) await expect(page.getByTestId(`ole-section-${id}`)).toBeVisible()
    await expect(page.getByTestId('ole-live-summary-text')).toHaveText('Live · Same connection as Prepare · fake-live')
    await expect(page.getByTestId('ole-notes-summary-text')).toHaveText('Notes · Same connection as Prepare · fake-notes')
    await expect(page.getByTestId('ole-live-status')).toHaveCount(0)
    await expect(page.getByTestId('ole-live-summary')).toHaveAttribute('aria-expanded', 'false')
    await expect(page.getByTestId('ole-prepare-summary')).toHaveCount(0)
    await expect(page.getByTestId('ole-transcription-summary')).toHaveCount(0)
    // one Runs on menu (rc.7): Prepare is the base, its own places only, and says who shares it; no Connection rows
    const server1 = /Custom server \(127\.0\.0\.1:\d+\/v1\)/
    await expect(page.getByTestId('ole-prepare-runs-on').locator('option')).toHaveText(['OpenAI', 'Custom server', THIS_COMPUTER, 'Off'])
    await expect(page.getByTestId('ole-prepare-runs-on')).toHaveValue('custom')
    await expect(page.getByTestId('ole-prepare-runs-on-reason')).toHaveText('Live and Notes share this connection.')
    for (const id of ['prepare', 'live', 'notes', 'transcription']) await expect(page.getByTestId(`ole-${id}-connection`)).toHaveCount(0)
    // Transcription: "Same as Prepare" with Prepare's server, then its own places; its own OpenAI is chosen
    const tOptions = page.getByTestId('ole-transcription-runs-on').locator('option')
    await expect(tOptions).toHaveText([new RegExp(`^Same connection as Prepare · ${server1.source}$`), 'OpenAI', 'Custom server', THIS_COMPUTER])
    await expect(page.getByTestId('ole-transcription-runs-on')).toHaveValue('openai')
    await expect(page.getByTestId('ole-key-openai-transcription-status')).toContainText('Using the key saved for Prepare')
    const shots = process.env.OLE_RUNSON_SHOTS
    const shot = async (name: string, ...open: string[]) => {
      if (!shots) return
      // a native menu isn't drawn into a page screenshot: the menus are shown as open lists instead
      await page.evaluate((ids) => { for (const id of ids) { const el = document.getElementById(id) as HTMLSelectElement | null; if (el) { el.size = el.options.length; el.style.height = 'auto' } } }, open)
      // tall enough for the four sections in one picture
      await app.evaluate(({ BrowserWindow }) => { for (const w of BrowserWindow.getAllWindows()) w.setSize(1000, 3200) })
      await page.setViewportSize({ width: 1000, height: 3200 }).catch(() => {})
      await page.getByTestId('ole-settings').screenshot({ path: join(shots, `rc7-runson-${name}.png`) })
      await page.evaluate((ids) => { for (const id of ids) { const el = document.getElementById(id) as HTMLSelectElement | null; if (el) { el.size = 0; el.style.height = '' } } }, open)
    }
    await shot('collapsed')
    await shot('transcription-open', 'ole-transcription-runs-on')
    // Live open: its menu at the top, "Same as" Prepare and Transcription with their connections, then its own; its model and Test
    await page.getByTestId('ole-live-summary').click()
    await expect(page.getByTestId('ole-live-summary')).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByTestId('ole-live-runs-on').locator('option')).toHaveText([new RegExp(`^Same connection as Prepare · ${server1.source}$`), 'Same connection as Transcription · OpenAI', 'OpenAI', 'Custom server', 'Off'])
    await expect(page.getByTestId('ole-live-runs-on')).toHaveValue('same:prepare')
    await expect(page.getByTestId('ole-live-model')).toHaveValue('fake-live')
    await expect(page.getByTestId('ole-live-test')).toBeVisible()
    for (const gone of ['ole-live-description', 'ole-live-shared', 'ole-live-url', 'ole-live-key-source']) await expect(page.getByTestId(gone)).toHaveCount(0)
    await page.getByTestId('ole-live-summary').click()
    // Transcription to "Same as Prepare": saved as sameAs, and it collapses to one row
    const savedSections = () => (JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')) as { oleSections: Record<string, { sameAs: string | null; runsOn: string }> }).oleSections
    await page.getByTestId('ole-transcription-runs-on').selectOption('same:prepare')
    await expect.poll(() => savedSections().transcription.sameAs).toBe('prepare')
    await expect(page.getByTestId('ole-transcription-summary-text')).toHaveText('Transcription · Same connection as Prepare · gpt-live-transcribe / gpt-transcribe')
    await expect(page.getByTestId('ole-transcription-summary')).toHaveAttribute('aria-expanded', 'false')
    await expect(page.getByTestId('ole-prepare-runs-on-reason')).toHaveText('Live, Notes and Transcription share this connection.')
    await shot('transcription-same')
    // and back to its own OpenAI from the same menu: its key row again
    await page.getByTestId('ole-transcription-summary').click()
    await page.getByTestId('ole-transcription-runs-on').selectOption('openai')
    await expect.poll(() => savedSections().transcription).toMatchObject({ sameAs: null, runsOn: 'openai' })
    await expect(page.getByTestId('ole-transcription-summary')).toHaveCount(0)
    await expect(page.getByTestId('ole-key-openai-transcription-status')).toContainText('Using the key saved for Prepare')
    // changing the connection Live and Notes share says so at once, before it is saved
    const url = page.getByTestId('ole-prepare-url')
    await expect(page.getByTestId('ole-prepare-dependents-note')).toHaveCount(0)
    await url.fill(`${server.base}/v2`)
    await expect(page.getByTestId('ole-prepare-dependents-note')).toHaveText('Live and Notes use this connection too.')
    await shot('prepare-editing')
    await url.fill(`${server.base}/v1`)
  } finally { await app.close(); await server.close() }
})
