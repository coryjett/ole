// Ole's database files are the person's only (0600) on macOS and Linux: yogurt.db, ole-context.db and their -wal and
// -shm, new or left at 0644 by an earlier version (sqlite.ts, ownerOnly). Windows keeps the profile's own permissions.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore, type Store } from '../../src/main/store'
import { encryptedCopy, openDb, plainSnapshot } from '../../src/main/sqlite'

const modeOf = (f: string) => statSync(f).mode & 0o777
const withSidecars = (f: string) => [f, `${f}-wal`, `${f}-shm`].filter(existsSync)

let dir: string
const stores: Store[] = []
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ole-modes-')) })
afterEach(() => {
  stores.splice(0).forEach((s) => { try { s.close() } catch { /* closed */ } })
  rmSync(dir, { recursive: true, force: true })
})

const meeting = (s: Store) => s.createMeeting({ title: 'Budget review', startedAt: 1, endedAt: 2, eventId: null, app: 'Zoom', state: 'done', attendees: [] })

describe.skipIf(process.platform === 'win32')('database files are owner-only', () => {
  it('a new database and its WAL files are 0600, plain or encrypted', () => {
    for (const key of [undefined, new Uint8Array(randomBytes(32))]) {
      const file = join(dir, key ? 'enc.db' : 'yogurt.db')
      const s = openStore(file, key ? { key } : {}); stores.push(s)
      meeting(s)
      const files = withSidecars(file)
      expect(files).toEqual([file, `${file}-wal`, `${file}-shm`])
      for (const f of files) expect([f, modeOf(f).toString(8)]).toEqual([f, '600'])
    }
  })
  it('changes files an earlier version left at 0644 when the database opens', () => {
    const file = join(dir, 'ole-context.db')
    const key = new Uint8Array(randomBytes(32))
    const db = openDb(file, { key })
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (a TEXT); INSERT INTO t VALUES (1)')
    db.close()
    writeFileSync(`${file}-shm`, ''); writeFileSync(`${file}-wal`, '')
    for (const f of withSidecars(file)) chmodSync(f, 0o644)
    expect(modeOf(file)).toBe(0o644)
    const again = openDb(file, { key })
    try {
      for (const f of withSidecars(file)) expect([f, modeOf(f).toString(8)]).toEqual([f, '600'])
    } finally { again.close() }
  })
  it('plain snapshots and encrypted copies are 0600 too', () => {
    const src = join(dir, 'yogurt.db')
    const s = openStore(src); stores.push(s)
    meeting(s)
    const snap = join(dir, 'snapshot.db')
    plainSnapshot(s.db, snap)
    expect(modeOf(snap)).toBe(0o600)
    const enc = join(dir, 'encrypted.db')
    encryptedCopy(snap, enc, new Uint8Array(randomBytes(32)))
    expect(modeOf(enc)).toBe(0o600)
  })
  it('an in-memory database is left alone', () => {
    const db = openDb(':memory:')
    try { expect(db.prepare('SELECT 1 AS n').get()).toEqual({ n: 1 }) } finally { db.close() }
  })
})
