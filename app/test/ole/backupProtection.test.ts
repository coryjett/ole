// A backup out of an encrypted Ole (#201): sealed with a passphrase by default, its plain pieces staged in Ole's own
// data folder (never the system temp folder) and gone once the archive is written.
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, type Store } from '../../src/main/store'
import { clearStaging, exportBackup, importBackup, stagingIn } from '../../src/main/backup'
import { isSealed, openBackup, sealBackup, WrongPassphraseError } from '../../src/main/backupSeal'

const dirs: string[] = [], stores: Store[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ole-backup-')); dirs.push(d); return d }
afterEach(() => {
  stores.splice(0).forEach((s) => s.close())
  dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true }))
})
/** an encrypted store, as Ole runs it */
const encrypted = (): Store => { const s = openStore(join(tmp(), 'yogurt.db'), { key: Buffer.alloc(32, 5) }); stores.push(s); return s }
const plain = (): Store => { const s = openStore(join(tmp(), 'yogurt.db')); stores.push(s); return s }
const SECRET = 'pangolin quarterly numbers'
function fill(s: Store) {
  const m = s.createMeeting({ title: 'Board prep', startedAt: 1000, endedAt: 2000, eventId: null, app: null, attendees: [], state: 'done' })
  s.addSegments([{ meetingId: m.id, track: 'them', startMs: 0, endMs: 900, text: `We went over the ${SECRET}`, speaker: null }])
  s.setNotes(m.id, { mine: 'my pangolin notes' })
  return m
}
const PASS = 'correct horse battery'
// a small scrypt cost keeps the tests quick; the app uses BACKUP_COST
const COST = 10

// real files, zips and scrypt: a busy Windows runner can take over the default 5 s
describe('a sealed backup', { timeout: 20_000 }, () => {
  it('holds nothing readable, and imports only with its passphrase', async () => {
    const s = encrypted(), m = fill(s)
    const staging = join(tmp(), 'staging'), out = join(tmp(), 'Ole backup.olebackup')
    expect(await exportBackup({ db: s.db, meetingsDir: tmp(), out, appVersion: '1', staging, passphrase: PASS, cost: COST })).toEqual({ meetings: 1 })
    const bytes = readFileSync(out)
    expect(await isSealed(out)).toBe(true)
    expect(bytes.subarray(0, 2).toString()).not.toBe('PK')
    expect(bytes.includes('pangolin')).toBe(false)
    expect(bytes.includes('yogurt.db')).toBe(false)
    // nothing of it is left staged
    expect(readdirSync(staging)).toEqual([])

    const into = plain(), intoStaging = join(tmp(), 'staging')
    expect(await importBackup({ db: into.db, meetingsDir: tmp(), zip: out, staging: intoStaging, cost: COST })).toEqual({ ok: false, error: 'passphrase' })
    expect(await importBackup({ db: into.db, meetingsDir: tmp(), zip: out, staging: intoStaging, passphrase: 'not the passphrase', cost: COST })).toEqual({ ok: false, error: 'wrong-passphrase' })
    expect(into.meetings({ limit: 10 })).toEqual([])
    expect(await importBackup({ db: into.db, meetingsDir: tmp(), zip: out, staging: intoStaging, passphrase: PASS, cost: COST })).toEqual({ ok: true, added: 1, skipped: 0 })
    expect(into.segments(m.id).map((l) => l.text)).toEqual([`We went over the ${SECRET}`])
    expect(into.search('pangolin', 10).map((h) => h.meetingId)).toEqual([m.id])
    expect(readdirSync(intoStaging)).toEqual([])
  })

  it('a changed file is refused like a wrong passphrase, and nothing is added', async () => {
    const s = encrypted(); fill(s)
    const out = join(tmp(), 'b.olebackup')
    await exportBackup({ db: s.db, meetingsDir: tmp(), out, appVersion: '1', staging: join(tmp(), 'st'), passphrase: PASS, cost: COST })
    const bytes = readFileSync(out)
    bytes[bytes.length - 40] ^= 0xff
    writeFileSync(out, bytes)
    const into = plain()
    expect(await importBackup({ db: into.db, meetingsDir: tmp(), zip: out, staging: join(tmp(), 'st'), passphrase: PASS, cost: COST })).toEqual({ ok: false, error: 'wrong-passphrase' })
    expect(into.meetings({ limit: 10 })).toEqual([])
  })

  it('seals and opens any file; a wrong passphrase writes nothing', async () => {
    const d = tmp(), src = join(d, 'plain.bin'), sealed = join(d, 'sealed'), back = join(d, 'back.bin')
    writeFileSync(src, Buffer.concat([Buffer.from(SECRET), Buffer.alloc(300_000, 7)]))
    await sealBackup(src, sealed, PASS, COST)
    await expect(openBackup(sealed, back, 'wrong passphrase', COST)).rejects.toBeInstanceOf(WrongPassphraseError)
    expect(existsSync(back)).toBe(false)
    await openBackup(sealed, back, PASS, COST)
    expect(readFileSync(back).equals(readFileSync(src))).toBe(true)
  })

  it('a cost in the file other than Ole\'s is refused before any key is derived', async () => {
    const d = tmp(), src = join(d, 'plain.bin'), sealed = join(d, 'sealed'), back = join(d, 'back.bin')
    writeFileSync(src, SECRET)
    await sealBackup(src, sealed, PASS, COST)
    const costAt = 8 // after the 8-byte magic
    for (const crafted of [22, 30, COST + 1, COST - 1]) {
      const bytes = readFileSync(sealed)
      bytes[costAt] = crafted
      const file = join(d, `crafted-${crafted}`)
      writeFileSync(file, bytes)
      const t0 = performance.now()
      await expect(openBackup(file, back, PASS, COST)).rejects.toBeInstanceOf(WrongPassphraseError)
      // scrypt at 2^22 would take seconds and 4 GiB; refused at once instead
      expect(performance.now() - t0).toBeLessThan(1000)
      expect(existsSync(back)).toBe(false)
    }
    // the app's own cost is what it pins: a test-cost file is refused there too
    await expect(openBackup(sealed, back, PASS)).rejects.toBeInstanceOf(WrongPassphraseError)
  })
})

describe('an unencrypted backup (the person chose it)', { timeout: 20_000 }, () => {
  it('is a plain zip whose database opens anywhere, staged in Ole\'s folder and cleaned up', async () => {
    const s = encrypted(); fill(s)
    const staging = join(tmp(), 'staging'), out = join(tmp(), 'b.zip')
    const before = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('yogurt-export-')))
    await exportBackup({ db: s.db, meetingsDir: tmp(), out, appVersion: '1', staging })
    expect(readFileSync(out).subarray(0, 2).toString()).toBe('PK')
    expect(readdirSync(staging)).toEqual([])
    // nothing went through the system temp folder
    expect(readdirSync(tmpdir()).filter((n) => n.startsWith('yogurt-export-') && !before.has(n))).toEqual([])
    const into = plain()
    expect(await importBackup({ db: into.db, meetingsDir: tmp(), zip: out, staging })).toEqual({ ok: true, added: 1, skipped: 0 })
  })
})

describe('the staging folder', () => {
  it.skipIf(process.platform === 'win32')('is only the person\'s (0700)', async () => {
    const root = join(tmp(), 'staging')
    const work = await stagingIn(root)
    expect(statSync(root).mode & 0o777).toBe(0o700)
    expect(statSync(work).mode & 0o777).toBe(0o700)
  })

  it('what a crash left there is removed at start', async () => {
    const root = join(tmp(), 'staging')
    mkdirSync(join(root, 'backup-left'), { recursive: true })
    writeFileSync(join(root, 'backup-left', 'yogurt.db'), 'plain snapshot')
    await clearStaging(root)
    expect(existsSync(root)).toBe(false)
  })
})
