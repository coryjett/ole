import { expect, test } from '@playwright/test'
import { openFromCorner } from './cornerNavigation'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fake, launchOle } from './oleFakes'

// Ole (#201): a backup sealed with a passphrase (the default) goes into a fresh Ole; the wrong passphrase is refused and
// can be tried again. backup.spec.ts covers the unencrypted export and its failures.
test('@everywhere a backup with a passphrase restores into a fresh Ole, after a wrong passphrase is refused', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'ole-backup-')), 'Ole backup.olebackup')
  const passphrase = 'correct horse battery'
  const a = await launchOle({ env: { YOGURT_BACKUP_PATH: file } })
  let id: string
  try {
    await fake(a.app, 'manyMeetings', { n: 2, clean: true })
    id = await fake<string>(a.app, 'bigMeeting', 4)
    await openFromCorner(a.page, 'settings-open', 'storage')
    await a.page.getByTestId('backup-export').click()
    await a.page.getByTestId('backup-passphrase').fill(passphrase)
    await a.page.getByTestId('backup-passphrase-again').fill(passphrase)
    await a.page.getByTestId('backup-passphrase-go').click()
    await expect(a.page.getByTestId('backup-said')).toContainText('Exported 3 meetings')
  } finally { await a.app.close() }
  // sealed: Ole's backup header, and no transcript text in the clear
  const bytes = readFileSync(file)
  expect(bytes.subarray(0, 6).toString('latin1')).toBe('OLEBAK')
  expect(bytes.includes('Line 1 of the long meeting')).toBe(false)

  const b = await launchOle({ env: { YOGURT_BACKUP_PATH: file } })
  try {
    await openFromCorner(b.page, 'settings-open', 'storage')
    await b.page.getByTestId('backup-import').click()
    await b.page.getByTestId('backup-passphrase').fill('not the passphrase')
    await b.page.getByTestId('backup-passphrase-go').click()
    await expect(b.page.getByTestId('backup-said')).toHaveText("That passphrase doesn't open this backup.")
    await b.page.getByTestId('backup-passphrase').fill(passphrase)
    await b.page.getByTestId('backup-passphrase-go').click()
    await expect(b.page.getByTestId('backup-said')).toHaveText('Added 3 meetings.')
    // Settings is its own page since Yogurt 0.3.116: back to the meetings
    await b.page.getByTestId('settings-back').click()
    await expect(b.page.getByTestId('past-note')).toHaveCount(3)
    expect(existsSync(join(b.userData, 'meetings', id, 'me.wav'))).toBe(true)
    await fake(b.app, 'go', `/note/${id}`)
    await b.page.getByRole('tab', { name: 'Transcript', exact: true }).click()
    await expect(b.page.getByTestId('transcript-line').first()).toContainText('Line 1 of the long meeting.')
  } finally { await b.app.close() }
})
