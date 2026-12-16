import { expect, test } from '@playwright/test'
import { openFromCorner } from './cornerNavigation'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchOle } from './oleFakes'

// Runs on names this computer by platform: "This Mac", else "This computer"
const THIS_COMPUTER = (process.env.YOGURT_FAKE_PLATFORM ?? process.platform) === 'darwin' ? 'This Mac' : 'This computer'

// Ole (#180): Settings' Ole sections open and save: Prepare, Live, Notes and Transcription (0.1.6), Google Calendar (not
// connected; the test build has no built-in client), MCP servers and Terms.
test('@everywhere Settings shows the four sections, Google Calendar, MCP servers and Terms, and a term is saved', async () => {
  const { app, page, userData } = await launchOle()
  try {
    await openFromCorner(page, 'settings-open', 'ole')
    await expect(page.getByTestId('ole-settings')).toBeVisible()
    // where each part runs (0.1.6): four sections, in order, each with its one Runs on menu (rc.7), the shared ones once opened
    const ids = ['prepare', 'live', 'notes', 'transcription']
    for (const id of ids) {
      await expect(page.getByTestId(`ole-section-${id}`)).toBeVisible()
      const summary = page.getByTestId(`ole-${id}-summary`)
      if (await summary.count() && await summary.getAttribute('aria-expanded') === 'false') await summary.click()
      await expect(page.getByTestId(`ole-${id}-runs-on`)).toBeVisible()
      await expect(page.getByTestId(`ole-${id}-connection`)).toHaveCount(0)
    }
    await expect(page.getByTestId('ole-prepare-description')).not.toBeEmpty()
    const tops = await Promise.all(ids.map(async (id) => (await page.getByTestId(`ole-section-${id}`).boundingBox())!.y))
    expect([...tops].sort((a, b) => a - b)).toEqual(tops)
    // a new install: Prepare on OpenAI with its own key, Live the same as Prepare
    await expect(page.getByTestId('ole-prepare-runs-on')).toHaveValue('openai')
    await expect(page.getByTestId('ole-prepare-runs-on').locator('option')).toHaveText(['OpenAI', 'Custom server', THIS_COMPUTER, 'Off'])
    // Live shares Prepare's: one row with its menu at the top once opened, "Same connection as Prepare · OpenAI" then its own places
    const live = page.getByTestId('ole-live-summary')
    await expect(page.getByTestId('ole-live-summary-text')).toContainText('Live · Same connection as Prepare')
    await expect(live).toHaveAttribute('aria-expanded', 'true')
    await expect(page.getByTestId('ole-live-runs-on')).toHaveValue('same:prepare')
    await expect(page.getByTestId('ole-live-runs-on').locator('option')).toHaveText(['Same connection as Prepare · OpenAI', 'OpenAI', 'Custom server', 'Off'])
    await expect(page.getByTestId('ole-live-description')).toHaveCount(0)
    // Prepare is the base: no "Same as", who shares it under its menu, and typing in its connection says Live uses it too
    await expect(page.getByTestId('ole-prepare-runs-on-reason')).toHaveText('Live shares this connection.')
    await page.getByTestId('ole-key-openai').fill('sk-not-saved')
    await expect(page.getByTestId('ole-prepare-dependents-note')).toHaveText('Live uses this connection too.')
    await page.getByTestId('ole-key-openai').fill('')
    const google = page.getByTestId('ole-google')
    await google.scrollIntoViewIfNeeded()
    await expect(page.getByTestId('ole-google-status')).toHaveText(/OAuth client ID|Read-only access to your events/)
    await expect(page.getByTestId('ole-google-connect').or(page.getByTestId('ole-google-client-id')).first()).toBeVisible()
    await expect(page.getByTestId('ole-servers')).toBeVisible()
    await expect(page.getByTestId('ole-server-add-url')).toBeVisible()

    const terms = page.getByTestId('ole-terms')
    await terms.scrollIntoViewIfNeeded()
    const input = page.getByTestId('ole-product-terms-input')
    await input.fill('Olecloud')
    await input.press('Enter')
    await expect(page.getByTestId('ole-product-terms-list')).toContainText('Olecloud')
    await expect.poll(() => (JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')) as { oleProductTerms?: string[] }).oleProductTerms).toEqual(['Olecloud'])
    await page.getByTestId('ole-product-terms-remove-olecloud').click()
    await expect(page.getByTestId('ole-product-terms-list')).toHaveCount(0)
  } finally { await app.close() }
})
