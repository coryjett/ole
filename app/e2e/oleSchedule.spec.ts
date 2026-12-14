import { expect, test } from '@playwright/test'
import { openFromCorner } from './cornerNavigation'
import { fake, googleSettings, launchOle, startFakeServer, type GoogleEvent } from './oleFakes'

// Ole (#200, #222): the menu bar schedule and the Agenda's Today and Tomorrow, from a fake Google Calendar whose
// working-location events stay out of both, merged on a Mac with the fake Mac calendar (a standup in five minutes, a
// design review tomorrow at 10; Windows and Linux have no Mac calendar). Runs happen near midday
// (playwright.config.ts), so "in 30 minutes" is still today.
const mac = (process.env.YOGURT_FAKE_PLATFORM ?? process.platform) === 'darwin'
const at = (d: Date) => ({ dateTime: d.toISOString() })
const inMinutes = (m: number) => new Date(Date.now() + m * 60_000)
const tomorrowAt = (h: number) => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(h, 0, 0, 0); return d }
const today = new Date().toLocaleDateString('en-CA')
const google: GoogleEvent[] = [
  { id: 'g-acme', status: 'confirmed', eventType: 'default', summary: 'Acme sync', start: at(inMinutes(30)), end: at(inMinutes(60)),
    hangoutLink: 'https://meet.google.com/abc-defg-hij', attendees: [{ email: 'me@example.com', self: true }, { email: 'pat@acme.example', displayName: 'Pat Doe' }] },
  { id: 'g-office', status: 'confirmed', eventType: 'workingLocation', summary: 'Office', start: at(inMinutes(-120)), end: at(inMinutes(240)) },
  { id: 'g-home', status: 'confirmed', eventType: 'workingLocation', summary: 'Home', start: { date: today }, end: { date: tomorrowAt(0).toLocaleDateString('en-CA') } },
  { id: 'g-plan', status: 'confirmed', eventType: 'default', summary: 'Quarter planning', start: at(tomorrowAt(11)), end: at(tomorrowAt(12)),
    attendees: [{ email: 'me@example.com', self: true }, { email: 'kim@example.com', displayName: 'Kim Ito' }] },
]

test('@everywhere the menu bar schedule and the Agenda show today and tomorrow from both calendars, without working locations', async () => {
  const server = await startFakeServer({ googleEvents: google })
  const { app, page } = await launchOle({ settings: googleSettings(), server })
  try {
    // the menu: what starts next, then Today and Tomorrow (labels carry the times off a Mac)
    const has = (labels: string[], text: string) => labels.some((l) => l === text || l.startsWith(`${text} `))
    await expect.poll(async () => {
      const labels = await fake<string[]>(app, 'tray')
      // with only Acme sync today it is the menu's top meeting, and Today has nothing more to list
      return [...(mac ? ['Team standup', 'Today', 'Design review'] : []), 'Acme sync', 'Tomorrow', 'Quarter planning'].filter((t) => !has(labels, t))
    }, { timeout: 30_000 }).toEqual([])
    const labels = await fake<string[]>(app, 'tray')
    expect(labels.some((l) => /^Starts in \d+m$/.test(l))).toBe(true)
    expect(labels).toContain('Join and record')
    expect(has(labels, 'Office') || has(labels, 'Home')).toBe(false)
    if (mac) expect(labels.indexOf('Today')).toBeLessThan(labels.indexOf('Tomorrow'))

    // the Agenda: Today with Tomorrow below it
    const todayList = page.getByTestId('coming-up'), tomorrowList = page.getByTestId('coming-up-tomorrow')
    await expect(todayList).toContainText('Acme sync')
    await expect(tomorrowList).toContainText('Quarter planning')
    if (mac) {
      await expect(todayList).toContainText('Team standup')
      await expect(tomorrowList).toContainText('Design review')
    }
    for (const list of [todayList, tomorrowList]) {
      await expect(list).not.toContainText('Office')
      await expect(list.getByTestId('event').filter({ hasText: /^Home\b/ })).toHaveCount(0)
    }
    // Google was read with the token, and Settings says it is connected
    expect(server.requests.some((r) => r.path === '/oauth2/token')).toBe(true)
    await openFromCorner(page, 'settings-open', 'ole')
    await expect(page.getByTestId('ole-google-status')).toContainText('Connected as me@example.com')
  } finally { await app.close(); await server.close() }
})
