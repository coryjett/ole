import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
import { CARD_TEXT, fakeServerSettings, launchOle, record, startFakeServer } from './oleFakes'

// Ole: during a call the chat sits beside the note when the note column is wide, and docks under it when narrow,
// including when the calendar panel takes part of the window. Docked, it never covers the Live tab.
// the main window by its id: a call opens more windows, so "the first window" is not it then
const mainWindow = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.id)
const resize = async (app: ElectronApplication, id: number, page: Page, width: number, height: number) => {
  await app.evaluate(({ BrowserWindow }, [i, w, h]) => { BrowserWindow.fromId(i)?.setSize(w, h) }, [id, width, height])
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width)
}
const noteWidth = (page: Page) => page.getByTestId('note-state').evaluate(el => el.getBoundingClientRect().width)
/** a screenshot of the window during the call, when OLE_E2E_SHOTS names a folder (a person checking the layout) */
const shot = async (page: Page, name: string) => {
  const dir = process.env.OLE_E2E_SHOTS
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` })
}
/** while recording, Meeting, People and Folder share one compact line, so the Live tab keeps the height */
const compactProperties = async (page: Page) => {
  const rows = page.getByTestId('note-metadata')
  await expect(rows).toHaveAttribute('data-compact', 'true')
  expect((await rows.boundingBox())!.height).toBeLessThanOrEqual(44)
}
const setAgenda = async (page: Page, open: boolean) => {
  const toggle = page.locator('#home-agenda-toggle')
  if (await toggle.count() === 0) return false
  if ((await toggle.getAttribute('aria-expanded')) !== String(open)) await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', String(open))
  return true
}

test('@everywhere the docked chat never covers the Live tab; a wide note column gets the side column', async () => {
  const server = await startFakeServer()
  const { app, page } = await launchOle({ settings: fakeServerSettings(server), server })
  try {
    const win = await mainWindow(app)
    await resize(app, win, page, 1100, 760)
    await record(page)
    await expect(page.getByTestId('ole-nutshell')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('ole-card').filter({ hasText: CARD_TEXT }).first()).toBeVisible({ timeout: 30_000 })

    await compactProperties(page)

    // narrow note column: the dock, at most 30% of the window, with the Live tab's tiles above it
    await setAgenda(page, false)
    await resize(app, win, page, 900, 760)
    await compactProperties(page)
    await expect.poll(() => noteWidth(page)).toBeLessThan(1000)
    const dock = page.getByTestId('ole-ask-dock')
    await expect(dock).toBeVisible()
    await expect(page.getByTestId('ole-ask-column')).toHaveCount(0)
    const inner = await page.evaluate(() => window.innerHeight)
    const dockBox = (await dock.boundingBox())!
    expect(dockBox.height).toBeLessThanOrEqual(inner * 0.3 + 1)
    // capped however many cards come: the cap is on the panel itself, not on what it holds today
    expect(parseFloat(await dock.evaluate(el => getComputedStyle(el).maxHeight))).toBeCloseTo(inner * 0.3, 0)
    // the note page scrolls above the dock: a short screen may need a scroll to reach the tiles, but they never sit under it
    const scroll = (await page.getByTestId('note-page-scroll').boundingBox())!
    expect(scroll.y + scroll.height).toBeLessThanOrEqual(dockBox.y + 1)
    const tile = page.getByTestId('ole-nutshell').locator('section').first()
    await tile.scrollIntoViewIfNeeded()
    await expect(tile).toBeVisible()
    const tileBox = (await tile.boundingBox())!
    expect(tileBox.y).toBeLessThan(dockBox.y)
    // the tiles' items show, not only their headings
    await expect(page.getByTestId('ole-nutshell-topics')).toBeVisible()
    await page.getByTestId('note-page-scroll').evaluate(el => el.scrollTo(0, 0))
    await shot(page, 'rc4-900x760-docked')

    // wide window, calendar closed: the column on the right, as on 0.1.x
    await resize(app, win, page, 1400, 860)
    await expect.poll(() => noteWidth(page)).toBeGreaterThanOrEqual(1000)
    await expect(page.getByTestId('ole-ask-column')).toBeVisible()
    await expect(dock).toHaveCount(0)
    // the cards fill the column down to the chat box: no empty band under them
    const above = (await page.getByTestId('ole-ask-above').boundingBox())!
    const input = (await page.getByTestId('ole-ask-input').boundingBox())!
    expect(input.y - (above.y + above.height)).toBeLessThanOrEqual(80)
    expect(above.height).toBeGreaterThan((input.y - above.y) * 0.75)
    await shot(page, 'rc4-1400x860-column')

    // the calendar panel narrows the note column below the breakpoint: the dock again
    if (await setAgenda(page, true)) {
      await expect.poll(() => noteWidth(page)).toBeLessThan(1000)
      await expect(dock).toBeVisible()
      await expect(page.getByTestId('ole-ask-column')).toHaveCount(0)
      await compactProperties(page)
      await shot(page, 'rc4-1400x860-calendar')
      await setAgenda(page, false)
      await expect(page.getByTestId('ole-ask-column')).toBeVisible()
    }
  } finally { await app.close(); await server.close() }
})
