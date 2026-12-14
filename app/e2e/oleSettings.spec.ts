import { expect, test } from '@playwright/test'
import { openFromCorner } from './cornerNavigation'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchOle } from './oleFakes'

// Ole (#180): Settings' Ole sections open and save: Google Calendar (not connected; the test build has no built-in
// client), MCP servers and Terms.
test('@everywhere Settings shows Google Calendar, MCP servers and Terms, and a term is saved', async () => {
  const { app, page, userData } = await launchOle()
  try {
    await openFromCorner(page, 'settings-open', 'ole')
    await expect(page.getByTestId('ole-settings')).toBeVisible()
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
