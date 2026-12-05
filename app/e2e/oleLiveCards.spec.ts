import { expect, test } from '@playwright/test'
import { CARD_TEXT, fakeServerSettings, launchOle, record, startFakeServer, SUMMARY_TEXT } from './oleFakes'

// Ole (#180, #198): during a call the chat panel's Right now shows the cards the model returns for the fake call's
// lines (src/main/asr/fake.ts); after the call the notes come from the same fake model.
test('@everywhere a recording call shows Right now cards from the model, and its notes are written after Stop', async () => {
  const server = await startFakeServer()
  const { app, page } = await launchOle({ settings: fakeServerSettings(server), server })
  try {
    await record(page)
    const now = page.getByTestId('ole-now').first()
    await expect(now).toBeVisible({ timeout: 20_000 })
    await expect(now).toContainText('Right now')
    const card = page.getByTestId('ole-card').filter({ hasText: CARD_TEXT }).first()
    await expect(card).toBeVisible({ timeout: 30_000 })
    await expect(card).toHaveAttribute('data-kind', 'say')
    await expect(card.getByTestId('ole-card-kind')).toHaveText('Worth saying')
    await expect(card.getByTestId('ole-bullet-source')).toContainText('Fake CRM')
    // the live requests asked for JSON, and carried the call's own words
    const live = server.requests.find((r) => r.path === '/v1/chat/completions' && (r.body as { response_format?: { type?: string } })?.response_format?.type === 'json_object')
    expect(JSON.stringify(live?.body)).toContain('The site goes live on Tuesday')
    await page.getByTestId('note-stop').click()
    await expect(page.getByTestId('note-enhanced')).toHaveAttribute('data-status', 'done', { timeout: 30_000 })
    await expect(page.getByTestId('note-enhanced-editor')).toContainText(SUMMARY_TEXT.split(';')[0])
  } finally { await app.close(); await server.close() }
})
