// Ole's specs: what Ole changed about the app these upstream specs drive (#183)
import type { Page } from '@playwright/test'

/**
 * Ole's first-run steps after the welcome (#18, #29): an OpenAI key, then an MCP server. A test run has neither, so
 * each is skipped with Not now, the way a person without them would.
 */
export async function pastOleSetup(page: Page): Promise<void> {
  for (const step of ['openai', 'mcp-servers']) {
    await page.locator(`[data-testid="onboarding-step"][data-step="${step}"]`).getByTestId('step-later').click({ timeout: 15_000 })
  }
}
