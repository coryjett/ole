import { expect, test } from '@playwright/test'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isSealedFile } from '../src/main/ole/yogurt/fileCrypt'
import { workDirOf } from '../src/main/ole/yogurt/audioAtRest'
import { launchOle, record } from './oleFakes'

// Ole (#180, #204): a whole recording in an encrypted run. Test mode keeps the database plain; YOGURT_FAKE_SEALED=1
// seals the meeting's files with a key made for the run (ole/yogurt/dataProtection.ts), as an encrypted run does. The
// recorder itself writing sealed is sealedRecorder.spec.ts (the Mac helper).
test('@everywhere record, stop: the meeting has both tracks, sealed on disk, and they play and seek', async () => {
  const { app, page, userData } = await launchOle({ env: { YOGURT_FAKE_SEALED: '1' } })
  try {
    const id = await record(page)
    // the recorder writes into the 0700 working folder while it records
    await expect.poll(() => existsSync(workDirOf(userData, id))).toBe(true)
    await expect.poll(async () => (await page.evaluate((id) => window.yogurt.transcript.get(id), id)).length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2)
    // while recording, Meeting, People and Folder share one compact line; after it, the rows show as before
    await expect(page.getByTestId('note-metadata')).toHaveAttribute('data-compact', 'true')
    await page.getByTestId('note-stop').click()
    await expect(page.getByTestId('note-enhanced')).toHaveAttribute('data-status', 'done', { timeout: 30_000 })
    await expect(page.getByTestId('note-metadata')).not.toHaveAttribute('data-compact', /.*/)
    await expect.poll(() => page.evaluate((id) => window.yogurt.audio.tracks(id), id), { timeout: 30_000 }).toEqual(['me', 'them'])

    // on disk: both tracks in the meeting's folder, each an Ole sealed file (OLEFILE header); the working folder is gone
    const dir = join(userData, 'meetings', id)
    await expect.poll(() => existsSync(workDirOf(userData, id))).toBe(false)
    const tracks = readdirSync(dir).filter((f) => /^(me|them)\.(wav|m4a|ogg)$/.test(f)).sort()
    expect(tracks).toEqual(['me.wav', 'them.wav'])
    for (const f of tracks) expect(isSealedFile(join(dir, f)), f).toBe(true)

    // the meeting is on Home
    await page.getByTestId('nav-home').click()
    await expect(page.getByTestId('past-note')).toHaveCount(1)

    // playback reads the sealed files through Ole's decrypting handler: a seek lands where it was asked
    await page.getByTestId('past-note').first().click()
    await page.getByTestId('note-transcript-toggle').click()
    const scrubber = page.getByTestId('player-scrubber'), lead = page.getByTestId('player-audio-me')
    await expect.poll(async () => Number(await scrubber.getAttribute('max')), { timeout: 15_000 }).toBeGreaterThanOrEqual(4)
    await scrubber.fill('3')
    await expect.poll(() => lead.evaluate((el: HTMLAudioElement) => !el.seeking && el.readyState >= 1 && Math.round(el.currentTime) === 3)).toBe(true)
    await expect.poll(() => page.getByTestId('player-audio-them').evaluate((el: HTMLAudioElement) => Number.isFinite(el.duration) && el.duration > 3)).toBe(true)
  } finally { await app.close() }
})
