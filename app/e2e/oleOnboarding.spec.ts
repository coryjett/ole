// Ole: the first run's setup screens sit together after the welcome (OpenAI, MCP servers, then the calendar), and the
// Mac's calendar screen connects Google Calendar or the Mac Calendar app, or is skipped.
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main, pointFetchAt, startFakeServer, type FakeServer } from './oleFakes'

const firstRun = { YOGURT_FAKE_PLATFORM: 'darwin', YOGURT_FAKE_PERMISSIONS: 'unknown', YOGURT_FAKE_CALENDAR: 'notDetermined' }
const launch = async (o: { settings?: Record<string, unknown>; server?: FakeServer } = {}): Promise<{ app: ElectronApplication; page: Page }> => {
  const userData = mkdtempSync(join(tmpdir(), 'ole-e2e-ob-'))
  if (o.settings) writeFileSync(join(userData, 'settings.json'), JSON.stringify(o.settings))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData, ...firstRun } })
  if (o.server) await pointFetchAt(app, o.server.port)
  return { app, page: await app.firstWindow() }
}
const step = (page: Page, id: string) => page.locator(`[data-testid="onboarding-step"][data-step="${id}"]`)
const bar = (page: Page, n: number, total: number) => page.getByRole('img', { name: `Step ${n} of ${total}`, exact: true })
/** OLE_SCREENSHOTS=<folder> keeps pictures of the calendar screen */
const shot = async (page: Page, name: string) => {
  const dir = process.env.OLE_SCREENSHOTS
  if (!dir) return
  mkdirSync(dir, { recursive: true })
  // the words fade in; the picture is taken once they are still
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity))
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(dir, `rc5-calendar-${name}.png`) })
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
