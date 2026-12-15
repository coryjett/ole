import { expect, test } from '@playwright/test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openFromCorner } from './cornerNavigation'
import { CARD_TEXT, fakeServerSettings, launchOle, record, startFakeServer } from './oleFakes'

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
    const source = page.getByTestId('ole-custom-key-source')
    await source.scrollIntoViewIfNeeded()
    await source.selectOption('command')
    const input = page.getByTestId('ole-custom-key-command')
    await input.fill(commandFor(counter))
    await input.press('Enter')
    await expect.poll(() => (JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')) as { oleCustomKeyCommand?: string }).oleCustomKeyCommand).toBe(commandFor(counter))
    await page.getByTestId('ole-custom-key-test').click()
    const result = page.getByTestId('ole-custom-key-result')
    await expect(result).toHaveText(/Got a key \(9 characters\)/)
    await expect(result).not.toContainText('e2e-key')
    await expect(page.getByTestId('ole-custom-key-status')).toContainText('Working')
    await page.getByTestId('ole-custom-test').click()
    await expect(page.getByTestId('ole-custom-result')).toContainText('Connected')
    expect(server.requests.filter((r) => r.path === '/v1/models').at(-1)?.auth).toMatch(/^Bearer e2e-key-\d+$/)
    if (process.env.OLE_KEYCMD_SHOT) await page.getByTestId('ole-custom-key-source').locator('xpath=ancestor::*[@data-testid="ole-settings"]').screenshot({ path: process.env.OLE_KEYCMD_SHOT })
    // a command that fails says so, and never crashes Settings
    await input.fill('/no/such/ole-key-helper credential')
    await input.press('Enter')
    await page.getByTestId('ole-custom-key-test').click()
    await expect(result).toHaveText(/Couldn't get a key from your command: the program was not found/)
    await expect(page.getByTestId('ole-custom-key-status')).toContainText("Couldn't get a key from your command")
  } finally { await app.close(); await server.close() }
})
