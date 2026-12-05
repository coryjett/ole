// Ole's data at rest (#201): the database is SQLCipher, keyed from the keystore; an old plain one is encrypted on first
// launch; a database that can't be opened is never replaced by a new empty one.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openStore, type Store } from '../../src/main/store'
import { fileKind, openDb, plainSnapshot, LockedDatabaseError } from '../../src/main/sqlite'
import { createContextDb } from '../../src/main/ole/core/contextDb'
import { createAccountStore } from '../../src/main/ole/core/accountStore'
import { backupOf, clearEncrypting, dataEncrypted, encryptDatabase, filesKey, KEY_FILE, openSiblingDatabase, openDataStore, verifyCopy, type Keystore, type OpenOptions } from '../../src/main/ole/yogurt/dataProtection'

const LINE = 'Quarterly zanzibar forecast is confidential'
const NOTE = 'Remember the xylophone budget review'

let dir: string, file: string
const stores: Store[] = []
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ole-data-')); file = join(dir, 'yogurt.db') })
afterEach(() => {
  stores.splice(0).forEach((s) => { try { s.close() } catch { /* closed */ } })
  rmSync(dir, { recursive: true, force: true })
})

/** a keystore stand-in: sealing that only it opens */
const keystore = (available = true): Keystore & { sealed: number } => {
  const k = {
    sealed: 0,
    available: () => available,
    seal: (plain: string) => { k.sealed++; return 'k:' + Buffer.from(`ks:${plain}`).toString('base64') },
    open: (sealed: string) => {
      const s = Buffer.from(sealed.slice(2), 'base64').toString()
      if (!s.startsWith('ks:')) throw new Error('not ours')
      return s.slice(3)
    },
  }
  return k
}

function open(o: Partial<OpenOptions> = {}) {
  const warned: string[] = [], logged: string[] = [], asks: string[] = []
  let asked = 0
  const r = openDataStore({
    file, keystore: keystore(), askPlain: (why) => { asked++; asks.push(why); return 'plain' }, warn: (w, left) => warned.push(`${w} ${JSON.stringify(left)}`),
    log: (m, e) => logged.push(`${m} ${e instanceof Error ? `${e.message} ${e.stack}` : String(e ?? '')}`), ...o,
  })
  if (r.ok) stores.push(r.store)
  return { r, warned, logged, asked: () => asked, asks }
}

function fill(s: Store) {
  const m = s.createMeeting({ title: 'Planning', startedAt: 1000, endedAt: 2000, eventId: null, app: null, attendees: [{ name: 'Ada Lovelace', email: 'ada@example.com' }], state: 'done' })
  s.addSegments([{ meetingId: m.id, track: 'them', startMs: 0, endMs: 900, text: LINE, speaker: null }])
  s.setNotes(m.id, { mine: NOTE })
  return m.id
}

/** the database file and its WAL, as bytes on disk */
const onDisk = () => Buffer.concat([file, `${file}-wal`].filter(existsSync).map((f) => readFileSync(f)))
const keyHex = () => Buffer.from(JSON.parse(readFileSync(join(dir, KEY_FILE), 'utf8')).sealedKey.slice(2), 'base64').toString().slice(3)

describe('a new database with a keystore', () => {
  it('is encrypted: no transcript line, note or name on disk, and search still finds them', () => {
    const { r } = open()
    expect(r.ok && r.encrypted).toBe(true)
    if (!r.ok) return
    const id = fill(r.store)
    // the WAL is written while the store is open: it is encrypted too
    const bytes = onDisk()
    for (const plain of [LINE, 'zanzibar', NOTE, 'xylophone', 'Ada Lovelace', 'ada@example.com']) expect(bytes.includes(plain)).toBe(false)
    expect(fileKind(file)).toBe('encrypted')
    expect(r.store.search('zanzibar', 10).map((h) => h.meetingId)).toEqual([id])
    expect(r.store.search('xylophone', 10).map((h) => h.meetingId)).toEqual([id])
    expect(r.store.segmentHits(id, 'zanzibar forecast')).toHaveLength(1)
    expect(dataEncrypted()).toBe(true)
    r.store.close()
    expect(onDisk().includes('zanzibar')).toBe(false)
  })

  it('reopens with the sealed key, and the key file holds only the sealed key', () => {
    const first = open()
    if (!first.r.ok) throw new Error('not opened')
    fill(first.r.store)
    first.r.store.close()
    const saved = JSON.parse(readFileSync(join(dir, KEY_FILE), 'utf8'))
    expect(Object.keys(saved)).toEqual(['sealedKey'])
    expect(saved.sealedKey).not.toContain(keyHex())
    const again = open()
    expect(again.r.ok && again.r.store.search('zanzibar', 10)).toHaveLength(1)
  })
})

describe('an existing plain database', () => {
  function plainWithData() {
    const s = openStore(file)
    const id = fill(s)
    s.close()
    return id
  }

  it('is encrypted on first launch: every row kept, search works, the backup is gone', () => {
    const id = plainWithData()
    expect(readFileSync(file).includes('zanzibar')).toBe(true)
    const { r, warned, logged } = open()
    expect(r.ok && r.encrypted && r.migrated).toBe(true)
    if (!r.ok) return
    expect(warned).toEqual([])
    expect(r.store.segments(id).map((s) => s.text)).toEqual([LINE])
    expect(r.store.notes(id).mine).toBe(NOTE)
    expect(r.store.meeting(id)?.attendees).toEqual([{ name: 'Ada Lovelace', email: 'ada@example.com' }])
    expect(r.store.search('zanzibar', 10).map((h) => h.meetingId)).toEqual([id])
    expect(existsSync(backupOf(file))).toBe(false)
    expect(existsSync(`${file}.encrypting`)).toBe(false)
    expect(onDisk().includes('zanzibar')).toBe(false)
    expect(onDisk().includes('xylophone')).toBe(false)
    expect(logged).toEqual([])
  })

  /** the encrypted copy can't be written: a folder with something in it stands where it goes */
  const blockCopy = () => { mkdirSync(`${file}.encrypting`); writeFileSync(join(`${file}.encrypting`, 'x'), 'x') }

  it('a failed encryption leaves the original as it was', () => {
    plainWithData()
    const before = readFileSync(file)
    blockCopy()
    expect(() => encryptDatabase(file, Buffer.alloc(32, 3))).toThrow()
    expect(readFileSync(file).equals(before)).toBe(true)
    expect(existsSync(backupOf(file))).toBe(false)
  })

  it('a failed encryption fails closed: Quit starts nothing, and nothing is remembered', () => {
    const id = plainWithData()
    blockCopy()
    const answers: string[] = []
    const first = open({ askPlain: (why) => { answers.push(why); return 'quit' } })
    expect(first.r).toEqual({ ok: false, reason: 'declined' })
    expect(answers).toEqual(['migration-failed'])
    expect(fileKind(file)).toBe('plain')
    // the next start asks again: the refusal isn't saved, nor is any answer
    const second = open({ askPlain: (why) => { answers.push(why); return 'plain' } })
    expect(answers).toEqual(['migration-failed', 'migration-failed'])
    expect(second.r.ok && second.r.migrationFailed && !second.r.encrypted).toBe(true)
    expect(second.r.ok && second.r.store.segments(id).map((s) => s.text)).toEqual([LINE])
    expect(dataEncrypted()).toBe(false)
    expect(JSON.parse(readFileSync(join(dir, KEY_FILE), 'utf8'))).not.toHaveProperty('plainChosenAt')
    // the log says what failed, never the key
    expect([...first.logged, ...second.logged].join('\n')).not.toContain(keyHex())
  })

  it('Retry tries again, and encrypts once the problem is gone', () => {
    const id = plainWithData()
    blockCopy()
    const { r } = open({ askPlain: () => { rmSync(`${file}.encrypting`, { recursive: true }); return 'retry' } })
    expect(r.ok && r.migrated && r.encrypted).toBe(true)
    expect(r.ok && r.store.segments(id).map((s) => s.text)).toEqual([LINE])
  })

  it('a stale encrypted copy Ole wrote is cleared at start', () => {
    plainWithData()
    writeFileSync(`${file}.encrypting`, 'half a copy from a crash')
    const { r } = open()
    expect(r.ok && r.migrated).toBe(true)
    expect(existsSync(`${file}.encrypting`)).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('a link where the copy goes is refused, not written through', () => {
    plainWithData()
    const target = join(dir, 'elsewhere.db')
    writeFileSync(target, 'not Ole\'s')
    symlinkSync(target, `${file}.encrypting`)
    expect(clearEncrypting(file)).toBe('refused')
    const asked: string[] = []
    const { r } = open({ askPlain: (why) => { asked.push(why); return 'quit' } })
    expect(r).toEqual({ ok: false, reason: 'declined' })
    expect(asked).toEqual(['migration-failed'])
    expect(readFileSync(target, 'utf8')).toBe('not Ole\'s')
    expect(fileKind(file)).toBe('plain')
  })

  it('the check refuses a copy that lost rows', () => {
    plainWithData()
    const a = openDb(file)
    const copyFile = join(dir, 'copy.db')
    plainSnapshot(a, copyFile)
    const b = openDb(copyFile)
    b.exec('DELETE FROM notes')
    expect(() => verifyCopy(a, b)).toThrow(/different number of rows/)
    a.close(); b.close()
  })

  it('a crash between the swap steps puts the plain database back', () => {
    plainWithData()
    // as if the original had been moved aside and the encrypted copy never moved in
    writeFileSync(backupOf(file), readFileSync(file))
    rmSync(file)
    const { r } = open({ keystore: keystore(false) })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.store.search('zanzibar', 10)).toHaveLength(1)
    expect(existsSync(backupOf(file))).toBe(false)
  })

  /** an encrypted database and, beside it, a plain backup as a crash after the swap leaves them */
  function encryptedWithBackup(change?: (backup: DatabaseSync) => void) {
    const first = open()
    if (!first.r.ok) throw new Error('not opened')
    fill(first.r.store)
    plainSnapshot(first.r.store.db, backupOf(file))
    first.r.store.close()
    if (change) { const b = new DatabaseSync(backupOf(file)); change(b); b.close() }
  }

  it('a plain backup beside an encrypted database goes at start once the encrypted one verifies', () => {
    encryptedWithBackup()
    const { r, warned } = open()
    expect(r.ok && r.encrypted).toBe(true)
    expect(existsSync(backupOf(file))).toBe(false)
    expect(warned).toEqual([])
  })

  it('with the key unreadable the plain backup is kept, and the person is told where it is', () => {
    encryptedWithBackup()
    const { r, warned } = open({ keystore: keystore(false) })
    expect(r).toEqual({ ok: false, reason: 'locked', why: 'keystore' })
    expect(existsSync(backupOf(file))).toBe(true)
    expect(warned).toEqual([`plain-copy-left ${JSON.stringify({ path: backupOf(file), why: 'not-verified' })}`])
  })

  it('when the counts don\'t match the plain backup is kept, and the person is told', () => {
    encryptedWithBackup((b) => b.exec('DELETE FROM notes'))
    const { r, warned } = open()
    expect(r.ok && r.encrypted).toBe(true)
    expect(existsSync(backupOf(file))).toBe(true)
    expect(warned).toEqual([`plain-copy-left ${JSON.stringify({ path: backupOf(file), why: 'not-verified' })}`])
  })

  it('encryptDatabase leaves nothing readable behind', () => {
    plainWithData()
    const key = Buffer.alloc(32, 7)
    encryptDatabase(file, key)
    expect(fileKind(file)).toBe('encrypted')
    expect(readFileSync(file).includes('zanzibar')).toBe(false)
    expect(() => openDb(file)).toThrow(LockedDatabaseError)
    const db = openDb(file, { key })
    expect(db.prepare('SELECT text FROM segments').all()).toEqual([{ text: LINE }])
    db.close()
  })
})

describe('a database Ole can\'t open', () => {
  function encrypted() {
    const first = open()
    if (!first.r.ok) throw new Error('not opened')
    fill(first.r.store)
    first.r.store.close()
    return readFileSync(file)
  }

  it('with the wrong key: refuses, and the file is untouched', () => {
    const before = encrypted()
    const other = keystore()
    writeFileSync(join(dir, KEY_FILE), JSON.stringify({ sealedKey: other.seal(Buffer.alloc(32, 1).toString('hex')) }))
    const { r } = open()
    expect(r).toEqual({ ok: false, reason: 'locked', why: 'wrong-key' })
    expect(readFileSync(file).equals(before)).toBe(true)
  })

  it('with the key file gone: refuses, never a new empty database', () => {
    const before = encrypted()
    rmSync(join(dir, KEY_FILE))
    const { r, asked } = open()
    expect(r).toEqual({ ok: false, reason: 'locked', why: 'no-key' })
    expect(asked()).toBe(0)
    expect(readFileSync(file).equals(before)).toBe(true)
    // no new key was made over the missing one
    expect(existsSync(join(dir, KEY_FILE))).toBe(false)
  })

  it('with the keystore unavailable: refuses, and doesn\'t offer to run unencrypted', () => {
    const before = encrypted()
    const { r, asked } = open({ keystore: keystore(false) })
    expect(r).toEqual({ ok: false, reason: 'locked', why: 'keystore' })
    expect(asked()).toBe(0)
    expect(readFileSync(file).equals(before)).toBe(true)
  })

  it('opening it with no key at all throws, it never reads as empty', () => {
    encrypted()
    expect(() => openStore(file)).toThrow(LockedDatabaseError)
    expect(() => openStore(file, { key: Buffer.alloc(32, 9) })).toThrow(LockedDatabaseError)
  })
})

describe('no keystore', () => {
  it('asks before running unencrypted; no: Ole doesn\'t start and nothing is written', () => {
    const { r, asked } = open({ keystore: keystore(false), askPlain: () => 'quit' })
    expect(r).toEqual({ ok: false, reason: 'declined' })
    expect(asked()).toBe(0)
    expect(existsSync(file)).toBe(false)
    expect(existsSync(join(dir, KEY_FILE))).toBe(false)
  })

  it('yes: runs unencrypted, says so to #198 (encrypted false), and remembers the answer', () => {
    let asked = 0
    const ask = () => { asked++; return 'plain' as const }
    const first = open({ keystore: keystore(false), askPlain: ask })
    expect(first.r.ok && first.r.encrypted).toBe(false)
    expect(first.r.ok && first.r.store.encrypted).toBe(false)
    expect(dataEncrypted()).toBe(false)
    if (first.r.ok) first.r.store.close()
    const second = open({ keystore: keystore(false), askPlain: ask })
    expect(second.r.ok).toBe(true)
    expect(asked).toBe(1)
  })

  it('once a keystore is there, the plain database is encrypted', () => {
    const first = open({ keystore: keystore(false) })
    if (!first.r.ok) throw new Error('not opened')
    fill(first.r.store)
    first.r.store.close()
    const second = open()
    expect(second.r.ok && second.r.migrated && second.r.encrypted).toBe(true)
  })
})

describe('test mode and backups', () => {
  it('fake mode stays plain and writes no key', () => {
    const { r } = open({ fake: true })
    expect(r.ok && r.encrypted).toBe(false)
    expect(existsSync(join(dir, KEY_FILE))).toBe(false)
    expect(filesKey()).toBe(null)
  })

  it('fake mode with fakeSealed seals meeting files with a key for that run, the database still plain (#180)', () => {
    const { r } = open({ fake: true, fakeSealed: true })
    expect(r.ok && r.encrypted).toBe(false)
    expect(existsSync(join(dir, KEY_FILE))).toBe(false)
    expect(filesKey()?.length).toBe(32)
    if (r.ok) r.store.close()
    open({ fake: true })
    expect(filesKey()).toBe(null)
  })

  it('a backup\'s snapshot of an encrypted database is plain, so it opens on another computer', () => {
    const { r } = open()
    if (!r.ok) throw new Error('not opened')
    fill(r.store)
    const snap = join(dir, 'snapshot.db')
    plainSnapshot(r.store.db, snap)
    expect(fileKind(snap)).toBe('plain')
    const other = new DatabaseSync(snap)
    expect(other.prepare('SELECT text FROM segments').all()).toEqual([{ text: LINE }])
    other.close()
  })
})

describe('Ole\'s other databases (#198\'s ole-context.db)', () => {
  it('open with the same key while yogurt.db is encrypted, and a plain one from before is encrypted first', () => {
    const { r } = open()
    expect(r.ok && r.encrypted).toBe(true)
    const other = join(dir, 'ole-context.db')
    const old = new DatabaseSync(other)
    old.exec("CREATE TABLE ole_records (result TEXT); INSERT INTO ole_records VALUES ('prefetched quokka revenue')")
    old.close()
    const db = openSiblingDatabase(other)
    expect(db).not.toBeNull()
    expect(db!.prepare('SELECT result FROM ole_records').all()).toEqual([{ result: 'prefetched quokka revenue' }])
    db!.close()
    expect(fileKind(other)).toBe('encrypted')
    expect(readFileSync(other).includes('quokka')).toBe(false)
  })

  it('are not opened (nothing persisted) when this run is unencrypted', () => {
    const { r } = open({ keystore: keystore(false) })
    expect(r.ok && r.encrypted).toBe(false)
    expect(openSiblingDatabase(join(dir, 'ole-context.db'))).toBeNull()
    expect(existsSync(join(dir, 'ole-context.db'))).toBe(false)
  })

  it('a plain one that can\'t be encrypted: logged without its message, deleted when it is a cache, else reported', () => {
    const logged: string[] = [], warned: string[] = []
    const r = openDataStore({ file, keystore: keystore(), askPlain: () => 'plain', warn: (w, left) => warned.push(`${w} ${JSON.stringify(left)}`), log: (m, e) => logged.push(`${m} ${String(e ?? '')}`) })
    if (r.ok) stores.push(r.store)
    expect(r.ok && r.encrypted).toBe(true)
    const plainSibling = (name: string) => {
      const f = join(dir, name)
      const old = new DatabaseSync(f)
      old.exec("CREATE TABLE ole_records (result TEXT); INSERT INTO ole_records VALUES ('prefetched quokka revenue')")
      old.close()
      // a folder where the encrypted copy goes: encrypting refuses, with the path in its message
      mkdirSync(`${f}.encrypting`)
      return f
    }
    const cache = plainSibling('ole-context.db')
    expect(openSiblingDatabase(cache, { cache: true })).toBeNull()
    expect(existsSync(cache)).toBe(false)
    expect(logged).toHaveLength(1)
    expect(logged[0]).not.toContain('refusing')
    expect(logged[0]).not.toContain(dir)
    expect(warned).toEqual([])

    const kept = plainSibling('other.db')
    expect(openSiblingDatabase(kept)).toBeNull()
    expect(fileKind(kept)).toBe('plain')
    expect(warned).toEqual([`plain-copy-left ${JSON.stringify({ path: kept, why: 'not-verified', of: 'sibling' })}`])
  })

  /** an encrypted run (stores are closed by afterEach) with what openSiblingDatabase reports */
  const encryptedRun = () => {
    const logged: string[] = [], warned: Array<{ path: string; why: string; of?: string }> = []
    const r = openDataStore({ file, keystore: keystore(), askPlain: () => 'plain', warn: (_w, left) => warned.push(left), log: (m, e) => logged.push(`${m} ${String(e ?? '')}`) })
    if (r.ok) stores.push(r.store)
    expect(r.ok && r.encrypted).toBe(true)
    return { logged, warned }
  }
  const plainDb = (f: string, rows: string[]) => {
    const db = new DatabaseSync(f)
    db.exec('CREATE TABLE ole_records (result TEXT)')
    for (const row of rows) db.prepare('INSERT INTO ole_records VALUES (?)').run(row)
    db.close()
  }

  it('a plain backup an earlier crash left beside a cache is removed on the next open, verified or not', () => {
    const { warned } = encryptedRun()
    const ctx = join(dir, 'ole-context.db')
    plainDb(ctx, ['prefetched quokka revenue'])
    openSiblingDatabase(ctx, { cache: true })!.close()
    expect(fileKind(ctx)).toBe('encrypted')
    // a crash after the swap: the plain backup is still there and matches the encrypted file
    plainDb(backupOf(ctx), ['prefetched quokka revenue'])
    openSiblingDatabase(ctx, { cache: true })!.close()
    expect(existsSync(backupOf(ctx))).toBe(false)
    // one that doesn't match (the cache moved on since): still only a cache, so it goes too
    plainDb(backupOf(ctx), ['older quokka', 'and more'])
    const db = openSiblingDatabase(ctx, { cache: true })!
    expect(db.prepare('SELECT result FROM ole_records').all()).toEqual([{ result: 'prefetched quokka revenue' }])
    db.close()
    expect(existsSync(backupOf(ctx))).toBe(false)
    expect(warned).toEqual([])
  })

  it('a plain backup beside a sibling that is not a cache is kept and reported unless it verifies', () => {
    const { warned } = encryptedRun()
    const other = join(dir, 'other.db')
    plainDb(other, ['a'])
    openSiblingDatabase(other)!.close()
    plainDb(backupOf(other), ['a', 'b'])
    openSiblingDatabase(other)!.close()
    expect(fileKind(backupOf(other))).toBe('plain')
    expect(warned).toEqual([{ path: backupOf(other), why: 'not-verified', of: 'sibling' }])
  })

  it.skipIf(process.platform === 'win32')('a cache whose plain pieces can\'t be deleted is reported, path by path', () => {
    const { warned } = encryptedRun()
    const sub = join(dir, 'locked')
    mkdirSync(sub)
    const ctx = join(sub, 'ole-context.db')
    plainDb(ctx, ['prefetched quokka revenue'])
    plainDb(backupOf(ctx), ['older quokka'])
    // a folder Ole can't write in: encrypting fails, and so does deleting
    chmodSync(sub, 0o555)
    try {
      expect(openSiblingDatabase(ctx, { cache: true })).toBeNull()
      expect(warned).toEqual([
        { path: ctx, why: 'delete-failed', of: 'sibling' },
        { path: backupOf(ctx), why: 'delete-failed', of: 'sibling' },
      ])
    } finally { chmodSync(sub, 0o755) }
  })

  it('back Ole\'s context store: encrypted on disk while the run is, in memory only while it is not', () => {
    const file = join(dir, 'ole-context.db')
    const { r } = open()
    expect(r.ok && r.encrypted).toBe(true)
    const ctx = createContextDb({ file, open: (f) => openSiblingDatabase(f, { cache: true }), memory: () => openDb(':memory:'), log: () => {} })
    createAccountStore({ db: ctx, now: () => 0 }).save('Acme', [{ name: 'src__get', server: 'S', serverId: 's', tool: 'get', args: {}, result: 'prefetched quokka revenue', at: 0 }], null)
    expect(ctx.get().persistent).toBe(true)
    ctx.close()
    if (r.ok) r.store.close()
    expect(fileKind(file)).toBe('encrypted')
    expect(readFileSync(file).includes('quokka')).toBe(false)

    rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true })
    const plainRun = open({ keystore: keystore(false) })
    expect(plainRun.r.ok && plainRun.r.encrypted).toBe(false)
    const mem = createContextDb({ file, open: (f) => openSiblingDatabase(f, { cache: true }), memory: () => openDb(':memory:'), log: () => {} })
    createAccountStore({ db: mem, now: () => 0 }).save('Acme', [{ name: 'src__get', server: 'S', serverId: 's', tool: 'get', args: {}, result: 'x', at: 0 }], null)
    expect(mem.get().persistent).toBe(false)
    mem.close()
    if (plainRun.r.ok) plainRun.r.store.close()
    expect(existsSync(file)).toBe(false)
  })
})
