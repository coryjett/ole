// Ole: the first run's setup screens sit together after the welcome (OpenAI, MCP servers, then the calendar), and the
// Mac's calendar screen connects Google Calendar or the Mac Calendar app, or is skipped.
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openFromCorner } from './cornerNavigation'
import { launchOle, main, pointFetchAt, startFakeServer, type FakeServer } from './oleFakes'

const firstRun = { YOGURT_FAKE_PLATFORM: 'darwin', YOGURT_FAKE_PERMISSIONS: 'unknown', YOGURT_FAKE_CALENDAR: 'notDetermined' }
const launch = async (o: { settings?: Record<string, unknown>; server?: FakeServer } = {}): Promise<{ app: ElectronApplication; page: Page; userData: string }> => {
  const userData = mkdtempSync(join(tmpdir(), 'ole-e2e-ob-'))
  if (o.settings) writeFileSync(join(userData, 'settings.json'), JSON.stringify(o.settings))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData, ...firstRun } })
  if (o.server) await pointFetchAt(app, o.server.port)
  return { app, page: await app.firstWindow(), userData }
}
const step = (page: Page, id: string) => page.locator(`[data-testid="onboarding-step"][data-step="${id}"]`)
const bar = (page: Page, n: number, total: number) => page.getByRole('img', { name: `Step ${n} of ${total}`, exact: true })
/** OLE_SCREENSHOTS=<folder> keeps pictures of the calendar screen, and of the OpenAI step's two forms */
const shot = async (page: Page, name: string, prefix = 'rc5-calendar') => {
  const dir = process.env.OLE_SCREENSHOTS
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  // the words fade in; the picture is taken once they are still
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity))
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(dir, `${prefix}-${name}.png`) })
}

test('the first run: welcome, OpenAI, MCP servers, calendar, then the other permissions, with the bar counting each', async () => {
  const { app, page } = await launch()
  try {
    await expect(bar(page, 1, 7)).toBeVisible({ timeout: 15_000 })
    await page.getByTestId('intro-next').click()
    await expect(step(page, 'openai')).toBeVisible({ timeout: 15_000 })
    await expect(bar(page, 2, 7)).toBeVisible()
    await step(page, 'openai').getByTestId('step-later').click()
    await expect(step(page, 'mcp-servers')).toBeVisible()
    await expect(bar(page, 3, 7)).toBeVisible()
    await step(page, 'mcp-servers').getByTestId('step-later').click()
    const calendar = step(page, 'calendar')
    await expect(calendar).toBeVisible()
    await expect(bar(page, 4, 7)).toBeVisible()
    await expect(page.getByTestId('step-title')).toHaveText('Connect your calendar')
    await expect(calendar.getByTestId('ole-onboarding-mac')).toHaveText('Use the Mac Calendar app')
    // a build without an OAuth client offers no Google button and no client form here
    const google = await page.evaluate(() => window.yogurt.ole.googleStatus!())
    if (google.state === 'no-client') {
      await expect(calendar.getByTestId('ole-onboarding-google')).toHaveCount(0)
      await expect(calendar.getByTestId('ole-google-client-id')).toHaveCount(0)
    }
    await calendar.getByTestId('step-later').click()
    await expect(step(page, 'record')).toBeVisible()
    await expect(bar(page, 5, 7)).toBeVisible()
    await page.getByTestId('step-later').click()
    await expect(step(page, 'notifications')).toBeVisible()
    await expect(bar(page, 6, 7)).toBeVisible()
    await page.getByTestId('step-later').click()
    await expect(step(page, 'accessibility')).toBeVisible()
    await expect(bar(page, 7, 7)).toBeVisible()
  } finally { await app.close() }
})

test('the Mac Calendar app: the Mac is asked, then All set and Continue', async () => {
  const { app, page } = await launch()
  try {
    await page.getByTestId('intro-next').click()
    for (const id of ['openai', 'mcp-servers']) await step(page, id).getByTestId('step-later').click({ timeout: 15_000 })
    const calendar = step(page, 'calendar')
    await calendar.getByTestId('ole-onboarding-mac').click()
    await expect(page.getByTestId('step-title')).toHaveText('All set')
    await expect(page.getByTestId('step-reason')).toContainText('The Mac Calendar app is connected.')
    expect(await app.evaluate(() => (globalThis as any).__fake__.permissions())).toMatchObject({ calendar: 'granted' })
    await calendar.getByTestId('step-allow').click()
    await expect(step(page, 'record')).toBeVisible()
  } finally { await app.close() }
})

test('Google Calendar: the browser sign-in, "Waiting for the browser…", then "Connected as" and Continue', async () => {
  const server = await startFakeServer()
  const { app, page } = await launch({ server, settings: { oleGoogleClientId: 'fake-client.apps.googleusercontent.com', oleGoogleClientSecret: 'fake-secret' } })
  try {
    // the browser is the test: it keeps the sign-in address, and answers it below
    await app.evaluate(({ shell }) => { shell.openExternal = async (url: string) => { (globalThis as any).__oleSignIn__ = url } })
    await page.getByTestId('intro-next').click()
    for (const id of ['openai', 'mcp-servers']) await step(page, id).getByTestId('step-later').click({ timeout: 15_000 })
    const calendar = step(page, 'calendar')
    const connect = calendar.getByTestId('ole-onboarding-google')
    await expect(connect).toHaveText('Connect Google Calendar')
    await shot(page, 'initial')
    await connect.click()
    await expect(connect).toHaveText('Waiting for the browser…')
    await expect(connect).toBeDisabled()
    await expect(page.getByTestId('step-reason')).toHaveText('Finish signing in in your browser.')
    const signedIn = () => app.evaluate(() => (globalThis as any).__oleSignIn__ as string | undefined)
    await expect.poll(signedIn).toBeTruthy()
    const signIn = (await signedIn())!
    const u = new URL(signIn)
    const back = new URL(u.searchParams.get('redirect_uri')!)
    back.searchParams.set('code', 'fake-code')
    back.searchParams.set('state', u.searchParams.get('state')!)
    await fetch(back)
    await expect(page.getByTestId('step-title')).toHaveText('All set')
    await expect(page.getByTestId('step-reason')).toContainText('Connected as me@example.com.')
    await shot(page, 'connected')
    await calendar.getByTestId('step-allow').click()
    await expect(step(page, 'record')).toBeVisible()
    expect(await page.evaluate(() => window.yogurt.ole.googleStatus!())).toMatchObject({ state: 'connected', account: 'me@example.com' })
  } finally { await app.close(); await server.close() }
})

// "Use my own server instead" (0.1.8-rc.2): the OpenAI step switches to Settings' Custom server rows for Prepare. Continue,
// after a passing Test, puts Live and Notes on the same connection, and Transcription too when the server lists a
// transcription model; Settings then shows the sections that way.
const helper = join(import.meta.dirname, 'fixtures/keyHelper.cjs')
const commandFor = (counter: string) => `'${process.execPath}' '${helper}' '${counter}'`
type Saved = { oleSections?: Record<string, Record<string, unknown>>; oleTranscriptionChosen?: boolean; oleAssistantChosen?: boolean }
const savedSettings = (userData: string) => JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')) as Saved
const SHOTS = 'rc2-firstrun'

test('own server with a key from a command: Test command, Test, Continue; Transcription stays on This Mac; Settings shows it', async () => {
  const server = await startFakeServer()
  const counter = join(mkdtempSync(join(tmpdir(), 'ole-ob-keycmd-')), 'n')
  const { app, page, userData } = await launch({ server })
  try {
    await page.getByTestId('intro-next').click()
    const openai = step(page, 'openai')
    await expect(openai).toBeVisible({ timeout: 15_000 })
    await expect(openai.getByTestId('ole-onboarding-own-server')).toHaveText('Use my own server instead')
    await shot(page, 'openai', SHOTS)
    await openai.getByTestId('ole-onboarding-own-server').click()
    const own = step(page, 'own-server')
    await expect(own).toBeVisible()
    // the same screen: the bar does not move
    await expect(bar(page, 2, 7)).toBeVisible()
    await expect(page.getByTestId('step-title')).toHaveText('Use your own server')
    await expect(own.getByTestId('ole-onboarding-own-continue')).toBeDisabled()
    await shot(page, 'own-server', SHOTS)
    const url = own.getByTestId('ole-onboarding-own-url')
    await url.fill(`${server.base}/v1`)
    await url.press('Enter')
    await own.getByTestId('ole-onboarding-own-key-source').selectOption('command')
    const cmd = own.getByTestId('ole-prepare-key-command')
    await cmd.fill(commandFor(counter))
    await cmd.press('Enter')
    await own.getByTestId('ole-prepare-key-test').click()
    await expect(own.getByTestId('ole-prepare-key-result')).toHaveText(/Got a key \(9 characters\)/)
    await expect(own.getByTestId('ole-onboarding-own-model')).toContainText('Server default')
    await expect(own.getByTestId('ole-onboarding-own-continue')).toBeDisabled()
    await own.getByTestId('ole-onboarding-own-test').click()
    await expect(own.getByTestId('ole-onboarding-own-result')).toContainText('Connected')
    await expect(own.getByTestId('ole-onboarding-own-continue')).toBeEnabled()
    // the fake server lists no transcription model: one plain line says Transcription stays here
    await expect(page.getByTestId('ole-onboarding-own-transcription')).toHaveText('Your server lists no transcription model, so transcription stays on this Mac. You can change this in Settings.')
    await own.getByTestId('ole-onboarding-own-result').scrollIntoViewIfNeeded()
    await shot(page, 'own-server-tested', SHOTS)
    expect(server.requests.filter((r) => r.path === '/v1/models').at(-1)?.auth).toMatch(/^Bearer e2e-key-\d+$/)
    await own.getByTestId('ole-onboarding-own-continue').click()
    await expect(step(page, 'mcp-servers')).toBeVisible()
    await expect(bar(page, 3, 7)).toBeVisible()
    const s = savedSettings(userData)
    expect(s.oleSections?.prepare).toMatchObject({ sameAs: null, runsOn: 'custom', baseUrl: `${server.base}/v1`, keySource: 'command', keyCommand: commandFor(counter), model: '' })
    expect(s.oleSections?.live).toMatchObject({ sameAs: 'prepare' })
    expect(s.oleSections?.notes).toMatchObject({ sameAs: 'prepare' })
    expect(s.oleSections?.transcription).toMatchObject({ sameAs: null, runsOn: 'local' })
    // chosen, so a later OpenAI key never moves them
    expect(s).toMatchObject({ oleAssistantChosen: true, oleTranscriptionChosen: true })
  } finally { await app.close() }
  // Settings, on the next start
  const again = await launchOle({ server, userData })
  try {
    await openFromCorner(again.page, 'settings-open', 'ole')
    await expect(again.page.getByTestId('ole-prepare-runs-on')).toHaveValue('custom')
    await expect(again.page.getByTestId('ole-prepare-url')).toHaveValue(`${server.base}/v1`)
    await expect(again.page.getByTestId('ole-prepare-key-source')).toHaveValue('command')
    await expect(again.page.getByTestId('ole-live-summary-text')).toHaveText('Live · Same connection as Prepare · Server default')
    await expect(again.page.getByTestId('ole-notes-summary-text')).toHaveText('Notes · Same connection as Prepare · Server default')
    await expect(again.page.getByTestId('ole-transcription-runs-on')).toHaveValue('local')
  } finally { await again.app.close(); await server.close() }
})

test('own server with a pasted key and a transcription model: Transcription shares the connection too', async () => {
  const server = await startFakeServer({ models: ['gpt-transcribe', 'gpt-live-transcribe'] })
  const { app, page, userData } = await launch({ server })
  try {
    await page.getByTestId('intro-next').click()
    await step(page, 'openai').getByTestId('ole-onboarding-own-server').click({ timeout: 15_000 })
    const own = step(page, 'own-server')
    const url = own.getByTestId('ole-onboarding-own-url')
    await url.fill(`${server.base}/v1`)
    await url.press('Enter')
    await own.getByTestId('ole-key-custom').fill('sk-own-server-key')
    await own.getByTestId('ole-key-custom-save').click()
    await expect(own.getByTestId('ole-key-custom-status')).toContainText('Saved')
    await own.getByTestId('ole-onboarding-own-model').selectOption('fake-model')
    await own.getByTestId('ole-onboarding-own-test').click()
    await expect(own.getByTestId('ole-onboarding-own-result')).toContainText('Connected')
    expect(server.requests.filter((r) => r.path === '/v1/models').at(-1)?.auth).toBe('Bearer sk-own-server-key')
    await expect(page.getByTestId('ole-onboarding-own-transcription')).toHaveCount(0)
    await own.getByTestId('ole-onboarding-own-continue').click()
    await expect(step(page, 'mcp-servers')).toBeVisible()
    const s = savedSettings(userData)
    expect(s.oleSections?.prepare).toMatchObject({ runsOn: 'custom', keySource: 'key', model: 'fake-model' })
    expect(s.oleSections?.live).toMatchObject({ sameAs: 'prepare', model: 'fake-model' })
    expect(s.oleSections?.notes).toMatchObject({ sameAs: 'prepare', model: 'fake-model' })
    expect(s.oleSections?.transcription).toMatchObject({ sameAs: 'prepare', model: 'gpt-transcribe', liveModel: 'gpt-live-transcribe' })
  } finally { await app.close() }
  const again = await launchOle({ server, userData })
  try {
    await openFromCorner(again.page, 'settings-open', 'ole')
    await expect(again.page.getByTestId('ole-live-summary-text')).toHaveText('Live · Same connection as Prepare · fake-model')
    await expect(again.page.getByTestId('ole-transcription-summary-text')).toHaveText('Transcription · Same connection as Prepare · gpt-live-transcribe / gpt-transcribe')
  } finally { await again.app.close(); await server.close() }
})

test('"Use OpenAI instead" and "Not now" leave Prepare on OpenAI as it was', async () => {
  const server = await startFakeServer()
  const { app, page, userData } = await launch({ server })
  try {
    await page.getByTestId('intro-next').click()
    await step(page, 'openai').getByTestId('ole-onboarding-own-server').click({ timeout: 15_000 })
    const own = step(page, 'own-server')
    const url = own.getByTestId('ole-onboarding-own-url')
    await url.fill(`${server.base}/v1`)
    await url.press('Enter')
    await expect.poll(() => savedSettings(userData).oleSections?.prepare?.baseUrl).toBe(`${server.base}/v1`)
    await own.getByTestId('ole-onboarding-use-openai').click()
    await expect(step(page, 'openai')).toBeVisible()
    await expect.poll(() => savedSettings(userData).oleSections?.prepare).toMatchObject({ runsOn: 'openai', baseUrl: '' })
    await step(page, 'openai').getByTestId('ole-onboarding-own-server').click()
    await expect(step(page, 'own-server').getByTestId('ole-onboarding-own-url')).toHaveValue('')
    await step(page, 'own-server').getByTestId('step-later').click()
    await expect(step(page, 'mcp-servers')).toBeVisible()
    expect(savedSettings(userData).oleSections?.prepare).toMatchObject({ runsOn: 'openai', baseUrl: '' })
    expect(savedSettings(userData).oleTranscriptionChosen).toBeUndefined()
  } finally { await app.close(); await server.close() }
})
