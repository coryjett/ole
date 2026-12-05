import { expect, test } from '@playwright/test'
import { CRM_FACT, fakeServerSettings, launchOle, startFakeServer } from './oleFakes'

// Ole (#180): Prepare on the next meeting from the calendar (the fake calendar's standup in five minutes), with a fake
// MCP server whose meeting-context tool answers first and a fake model that writes the briefing from it.
test('@everywhere Prepare now on the next calendar meeting asks the MCP server, and the briefing shows what it said', async () => {
  const server = await startFakeServer()
  const { app, page } = await launchOle({ settings: fakeServerSettings(server), server })
  try {
    // Ole reads the next meeting five seconds after it starts
    const next = page.getByTestId('ole-next')
    await expect(next).toContainText('Next: Team standup', { timeout: 20_000 })
    await expect(page.getByTestId('ole-blocked')).toHaveCount(0)
    await page.getByTestId('ole-prepare-next').click()
    await expect(page.getByTestId('ole-prepared')).toContainText('Prepared for: Team standup', { timeout: 30_000 })
    const briefing = page.getByTestId('ole-briefing-text')
    await expect(briefing).toContainText('Before you join')
    await expect(briefing).toContainText(CRM_FACT)
    await expect(page.getByTestId('ole-error')).toHaveCount(0)
    // the fast path: the MCP tool was called with the meeting's title, then the model was asked once
    const calls = server.requests.filter((r) => r.path === '/mcp' && (r.body as { method?: string })?.method === 'tools/call')
    expect(calls.length).toBeGreaterThanOrEqual(1)
    expect(JSON.stringify(calls[0].body)).toContain('Team standup')
    expect(server.requests.some((r) => r.path === '/v1/chat/completions')).toBe(true)
  } finally { await app.close(); await server.close() }
})
