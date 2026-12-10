import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brand, PRODUCT_NAME } from '../src/shared/brand'

const main = join(import.meta.dirname, '../out/main/index.js')

test('@everywhere opens a window called by the product name with the app shell', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'yogurt-e2e-'))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData } })
  try {
    const page = await app.firstWindow()
    await expect(page.getByTestId('app-shell')).toBeVisible()
    await expect(page).toHaveTitle(PRODUCT_NAME)
    // the bridge is there, and knows it's a test run
    expect(await page.evaluate(() => window.yogurt.fake)).toBe(true)
  } finally { await app.close() }
})

test('@everywhere shows the product logo', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'yogurt-e2e-'))
  const app = await electron.launch({ args: [main], env: {
    ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData, YOGURT_FAKE_BOOT_MS: '8000',
  } })
  try {
    const page = await app.firstWindow()
    // the corner button's mark (inside an aria-hidden span since Yogurt 0.3.116, the button is named)
    await expect(page.locator(`img[data-testid="logo"][alt="${PRODUCT_NAME}"]`).first()).toBeAttached({ timeout: 15_000 })
  } finally { await app.close() }
})
