// Ole on Yogurt (#201): Yogurt's database encrypted at rest. A random 256-bit key, sealed by the system keystore
// (Keychain, Windows DPAPI, libsecret) in data-key.json next to the database, opens yogurt.db as SQLCipher 4. An older
// plain database is encrypted on the first launch with a keystore, checked, and only then swapped in. No Electron here:
// the keystore and the questions come in from index.ts (dataKeystore.ts), so tests run this on a stand-in.
import { hkdfSync, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { openStore, type Store } from '../../store'
import { errorForLog } from '../core/logSafe'
import { DB_KEY_BYTES, encryptedCopy, fileKind, LockedDatabaseError, openDb, type Db } from '../../sqlite'

/** The system keystore: seal and open a short string. available() false: nothing can be sealed (Linux without a secret service) */
export type Keystore = { available(): boolean; seal(plain: string): string; open(sealed: string): string }

/** data-key.json: the sealed key, or the person's choice to run unencrypted while there is no keystore */
type KeyFile = { sealedKey?: string; plainChosenAt?: number }

export const KEY_FILE = 'data-key.json'
/** the plain database while its encrypted copy is checked; deleted once it opens */
export const backupOf = (file: string) => `${file}.unencrypted-backup`
const sidecars = (file: string) => [`${file}-wal`, `${file}-shm`, `${file}-journal`]

export type DataStore =
  | { ok: true; store: Store; encrypted: boolean; migrated?: boolean; migrationFailed?: boolean }
  /** declined: the person chose not to run unencrypted */
  | { ok: false; reason: 'declined' }
  /** locked: an encrypted database Ole can't open: no key file, the keystore refused it, or the key doesn't fit */
  | { ok: false; reason: 'locked'; why: 'no-key' | 'keystore' | 'wrong-key' }

let encryptedNow = false
/** this run's database key, while the database is open encrypted: for Ole's other databases (openSiblingDatabase) */
let activeKey: Buffer | null = null
/** Whether this run's database is encrypted. Data that may only be kept encrypted (#198's account prefetch and docs index) reads this, or the store's own `encrypted`. */
export const dataEncrypted = (): boolean => encryptedNow

/**
 * The key a meeting's files are sealed with (#204: call audio, Ole's JSON and Markdown; fileCrypt.ts wraps each
 * file's own key with it), derived from the database key so the keystore still holds the only secret. null when this
 * run isn't encrypted: then those files are written plain, as before.
 */
export function filesKey(): Buffer | null {
  return activeKey ? Buffer.from(hkdfSync('sha256', activeKey, Buffer.alloc(0), 'ole meeting files v1', 32)) : fakeFilesKey
}
/** test mode with fakeSealed (#180): a key made for this run only, so the end-to-end specs see meeting files sealed while the database stays plain */
let fakeFilesKey: Buffer | null = null

/** where openSiblingDatabase reports: openDataStore's warn and log, kept for the run */
let siblingReport: Pick<OpenOptions, 'warn' | 'log'> | null = null

/**
 * Another database of Ole's beside yogurt.db (#198's ole-context.db), encrypted with the same key. null when this run
 * isn't encrypted: then nothing may be written to disk. First, what an earlier crash mid-swap left is settled the way
 * yogurt.db's is (a plain backup goes only once the encrypted file verifies against it). A plain file of it from before
 * is then encrypted, the same way as yogurt.db. If that fails: null (keep it in memory) and the failure is logged (its
 * kind, never its message). A cache (cache: true, refetched as needed) loses every plain piece: the file, its backup,
 * the half-made copy and their WAL files. Every plain copy that survives (one that isn't a cache, or one that can't be
 * deleted) is reported, path by path, like yogurt.db's plain-copy-left. A file the key doesn't open throws
 * LockedDatabaseError, as yogurt.db's would.
 */
export function openSiblingDatabase(file: string, o: { cache?: boolean } = {}): Db | null {
  if (!activeKey) return null
  const report = (why: PlainCopyLeft['why'], paths: string[]) => { for (const path of paths) siblingReport?.warn('plain-copy-left', { path, why, of: 'sibling' }) }
  const settle = (why: PlainCopyLeft['why']) => {
    if (o.cache) dropSiblingPlain(file)
    report(o.cache ? 'delete-failed' : why, plainLeft(file))
  }

  const left = finishInterruptedSwap(file, activeKey)
  if (left) {
    if (o.cache) dropSiblingPlain(file)
    report(o.cache ? 'delete-failed' : left.why, plainLeft(file))
  }
  if (fileKind(file) === 'plain') {
    let done: { backupLeft?: string }
    try {
      done = encryptDatabase(file, activeKey)
    } catch (e) {
      siblingReport?.log?.('encrypting another of Ole\'s databases failed; it is kept in memory this run', errorForLog(e))
      settle('not-verified')
      return null
    }
    // encrypted and verified; a backup that wouldn't go is a plain copy, never an encryption failure
    if (done.backupLeft) {
      try { removeAll(done.backupLeft) } catch { /* reported below */ }
      report('delete-failed', plainLeft(file))
    }
  }
  return openDb(file, { key: activeKey })
}

/** the plain database files of a sibling still on disk: itself (while plain) and its backup */
function plainLeft(file: string): string[] {
  return [...(fileKind(file) === 'plain' ? [file] : []), ...(existsSync(backupOf(file)) ? [backupOf(file)] : [])]
}

/** every plain piece of a cache sibling: the file (if plain), its backup, the copy being made, their WAL files; best effort */
function dropSiblingPlain(file: string) {
  const tryRemove = (f: string) => { try { removeAll(f) } catch { /* reported by the caller */ } }
  if (fileKind(file) === 'plain') tryRemove(file)
  tryRemove(backupOf(file))
  // only a copy Ole wrote: anything else there (a link, a folder) is left alone
  try { clearEncrypting(file) } catch { /* left; it is checked again on the next try */ }
}

function readKeyFile(path: string): KeyFile {
  if (!existsSync(path)) return {}
  try {
    const o: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!o || typeof o !== 'object') return {}
    const { sealedKey, plainChosenAt } = o as KeyFile
    return { ...(typeof sealedKey === 'string' ? { sealedKey } : {}), ...(typeof plainChosenAt === 'number' ? { plainChosenAt } : {}) }
  } catch { return {} }
}

function writeKeyFile(path: string, k: KeyFile) {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(k), { mode: 0o600 })
  renameSync(tmp, path)
}

/** the key in the file, opened by the keystore: missing (none saved) or unreadable (the keystore can't or won't open it) */
function savedKey(k: KeyFile, keystore: Keystore): Buffer | 'missing' | 'unreadable' {
  if (!k.sealedKey) return 'missing'
  if (!keystore.available()) return 'unreadable'
  try {
    const key = Buffer.from(keystore.open(k.sealedKey), 'hex')
    return key.length === DB_KEY_BYTES ? key : 'unreadable'
  } catch { return 'unreadable' }
}

type Row = Record<string, unknown>
const q = (name: string) => `"${name.replace(/"/g, '""')}"`

/** every table's row count, search tables and their shadow tables too */
function counts(db: Db): Map<string, number> {
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Row[]).map((r) => String(r.name))
  return new Map(names.map((n) => [n, Number((db.prepare(`SELECT count(*) AS n FROM ${q(n)}`).get() as Row).n)]))
}

/** a word from the first searchable line or note, to search for on both sides */
function sampleWord(db: Db, table: string, sql: string): string | null {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(table)
  if (!has) return null
  const r = db.prepare(sql).get() as Row | undefined
  return String(r?.text ?? '').match(/[\p{L}\p{N}]{3,}/u)?.[0] ?? null
}

function searchRows(db: Db, table: string, word: string): string {
  return (db.prepare(`SELECT rowid FROM ${q(table)} WHERE ${q(table)} MATCH ? ORDER BY rowid`).all(`"${word}"`) as Row[]).map((r) => String(r.rowid)).join(',')
}

const sound = (db: Db) => (db.prepare('PRAGMA integrity_check').all() as Row[]).map((r) => String(Object.values(r)[0])).join() === 'ok'

/** throws unless the encrypted database is sound and has exactly these row counts */
function matches(encrypted: Db, expected: Map<string, number>) {
  if (!sound(encrypted)) throw new Error('verify: the integrity check failed')
  const now = counts(encrypted)
  if (now.size !== expected.size) throw new Error('verify: the tables differ')
  for (const [name, n] of expected) if (now.get(name) !== n) throw new Error('verify: a table has a different number of rows')
}

/** throws (with no data in the message) unless the copy has every row of the original, is sound, and searches the same */
export function verifyCopy(plain: Db, encrypted: Db) {
  const a = counts(plain), b = counts(encrypted)
  if (a.size !== b.size) throw new Error('verify: the tables differ')
  for (const [name, n] of a) if (b.get(name) !== n) throw new Error('verify: a table has a different number of rows')
  const check = (encrypted.prepare('PRAGMA integrity_check').all() as Row[]).map((r) => String(Object.values(r)[0]))
  if (check.join() !== 'ok') throw new Error('verify: the integrity check failed')
  for (const [table, sql] of [
    ['segments_fts', 'SELECT text FROM segments WHERE hidden = 0 AND length(text) > 2 ORDER BY id LIMIT 1'],
    ['notes_fts', "SELECT coalesce(nullif(mine, ''), enhanced) AS text FROM notes WHERE length(coalesce(nullif(mine, ''), enhanced)) > 2 ORDER BY id LIMIT 1"],
  ] as const) {
    const word = sampleWord(plain, table, sql)
    if (word && searchRows(plain, table, word) !== searchRows(encrypted, table, word)) throw new Error('verify: search finds different rows')
  }
}

const moveIfThere = (from: string, to: string) => { if (existsSync(from)) renameSync(from, to) }
const removeAll = (file: string) => { for (const f of [file, ...sidecars(file)]) rmSync(f, { force: true }) }

/** where the encrypted copy is written before the swap */
export const encryptingOf = (file: string) => `${file}.encrypting`

/**
 * A copy left by an earlier try is removed, but only when it is what Ole writes there: a plain file of this user's with
 * one link. Anything else (a link to elsewhere, a folder, someone else's file) is refused: Ole won't write through it.
 */
export function clearEncrypting(file: string): 'clear' | 'refused' {
  const tmp = encryptingOf(file)
  let st
  try { st = lstatSync(tmp) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'clear'
    throw e
  }
  const ours = st.isFile() && st.nlink === 1 && (typeof process.getuid !== 'function' || st.uid === process.getuid())
  if (!ours) return 'refused'
  removeAll(tmp)
  return 'clear'
}

/**
 * Encrypts a plain database in place: an encrypted copy beside it, checked against the original (rows per table,
 * integrity, search), then swapped in. The original is kept as a backup only until the swapped-in file opens with the
 * key and still has every row; then it goes. Any failure before that leaves the original where it was and throws.
 * backupLeft: the swap worked but the plain backup could not be deleted; the person is told where it is.
 */
export function encryptDatabase(file: string, key: Uint8Array): { backupLeft?: string } {
  const tmp = encryptingOf(file), backup = backupOf(file)
  if (clearEncrypting(file) === 'refused') throw new Error(`refusing to encrypt: ${tmp} is not a file Ole wrote`)
  // everything in the WAL into the file first, so the copy and the backup are the whole database
  const plain = openDb(file)
  try { plain.exec('PRAGMA wal_checkpoint(TRUNCATE)') } finally { plain.close() }
  let before: Map<string, number>
  try {
    encryptedCopy(file, tmp, key)
    const src = openDb(file), copy = openDb(tmp, { key })
    try { verifyCopy(src, copy); before = counts(src) } finally { src.close(); copy.close() }
  } catch (e) { removeAll(tmp); throw e }
  removeAll(backup)
  renameSync(file, backup)
  for (const [from, to] of sidecars(file).map((f, i) => [f, sidecars(backup)[i]] as const)) moveIfThere(from, to)
  try {
    renameSync(tmp, file)
    const after = openDb(file, { key })
    try { matches(after, before) } finally { after.close() }
  } catch (e) {
    removeAll(file)
    renameSync(backup, file)
    for (const [from, to] of sidecars(backup).map((f, i) => [f, sidecars(file)[i]] as const)) moveIfThere(from, to)
    removeAll(tmp)
    throw e
  }
  // verified: the encrypted file is the database now, and the plain copy goes at once
  try { removeAll(backup) } catch { return { backupLeft: backup } }
  return {}
}

/** a plain copy of the database is still on disk: why it was kept */
export type PlainCopyLeft = {
  path: string
  why: 'not-verified' | 'delete-failed'
  /** sibling: another of Ole's databases (openSiblingDatabase) that couldn't be encrypted, not yogurt.db's copy */
  of?: 'sibling'
}

/**
 * What a crash mid-swap left. No database but its plain backup: put the backup back. An encrypted database and a plain
 * backup: the backup goes only once the encrypted database opens with the key, passes integrity_check and has the
 * backup's row count in every table. Otherwise (no readable key, a mismatch) it is kept and the person is told, never
 * deleted silently.
 */
function finishInterruptedSwap(file: string, key: Buffer | null): PlainCopyLeft | undefined {
  const backup = backupOf(file)
  if (!existsSync(backup)) return undefined
  const kind = fileKind(file)
  if (kind === 'missing') {
    removeAll(file)
    renameSync(backup, file)
    for (const [from, to] of sidecars(backup).map((f, i) => [f, sidecars(file)[i]] as const)) moveIfThere(from, to)
    return undefined
  }
  if (kind !== 'encrypted') return undefined
  if (!key) return { path: backup, why: 'not-verified' }
  try {
    const plain = openDb(backup)
    let expected: Map<string, number>
    try { expected = counts(plain) } finally { plain.close() }
    const enc = openDb(file, { key })
    try { matches(enc, expected) } finally { enc.close() }
  } catch { return { path: backup, why: 'not-verified' } }
  try { removeAll(backup) } catch { return { path: backup, why: 'delete-failed' } }
  return undefined
}

/** plain: run unencrypted (this time); retry: try again (a keychain unlocked, a disk freed); quit */
export type PlainAnswer = 'plain' | 'retry' | 'quit'

export type OpenOptions = {
  /** yogurt.db */
  file: string
  keystore: Keystore
  /** test mode (YOGURT_FAKE): plain, never asks, never touches the key file; an encrypted database still refuses to open */
  fake?: boolean
  /**
   * test mode only (YOGURT_FAKE_SEALED=1, #180): the database stays plain, but meeting files (call audio, Ole's files)
   * are sealed with a key made for this run and never saved, the way an encrypted run seals them. Ignored without fake.
   */
  fakeSealed?: boolean
  /**
   * May Ole run unencrypted? Asked when there is no keystore (the answer plain is saved, so it is asked once) and when
   * encrypting the existing database failed (never saved: asked again at the next start). Anything but plain is no.
   */
  askPlain: (why: 'no-keystore' | 'migration-failed') => PlainAnswer
  /** a plain copy of the database is still on disk (left.path): not verified against the encrypted one, or not deletable */
  warn: (what: 'plain-copy-left', left: PlainCopyLeft) => void
  /** where a failure's details go: never the key, never data */
  log?: (message: string, error?: unknown) => void
}

/**
 * Opens Yogurt's store encrypted whenever the computer has a keystore. Fails closed: never makes a new empty database
 * where an encrypted one can't be opened (locked: index.ts says why and quits), and runs unencrypted only when the
 * person says so.
 */
export function openDataStore(o: OpenOptions): DataStore {
  siblingReport = { warn: o.warn, log: o.log }
  const keyPath = join(dirname(o.file), KEY_FILE)
  const opened = (store: Store, key?: Buffer): DataStore => {
    encryptedNow = store.encrypted
    activeKey = store.encrypted && key ? key : null
    return { ok: true, store, encrypted: store.encrypted }
  }
  const locked = (why: 'no-key' | 'keystore' | 'wrong-key'): DataStore => ({ ok: false, reason: 'locked', why })
  const tryOpen = (key?: Buffer): DataStore => {
    encryptedNow = false
    activeKey = null
    try { return opened(openStore(o.file, key ? { key } : {}), key) } catch (e) {
      if (e instanceof LockedDatabaseError) return locked(e.reason === 'wrong-key' ? 'wrong-key' : 'no-key')
      throw e
    }
  }

  let checkedLeftover = false
  for (;;) {
    const k = readKeyFile(keyPath)
    const saved = o.fake ? 'missing' : savedKey(k, o.keystore)
    if (!o.fake && !checkedLeftover) {
      checkedLeftover = true
      const left = finishInterruptedSwap(o.file, Buffer.isBuffer(saved) ? saved : null)
      if (left) o.warn('plain-copy-left', left)
    }
    const kind = fileKind(o.file)

    if (kind === 'encrypted') {
      if (clearEncrypting(o.file) === 'refused') o.log?.('a leftover encrypted copy is not a file Ole wrote; left as it is')
      if (Buffer.isBuffer(saved)) return tryOpen(saved)
      // never a new database over it, never the plain path
      return locked(saved === 'unreadable' ? 'keystore' : 'no-key')
    }
    if (o.fake) {
      const r = tryOpen()
      fakeFilesKey = r.ok && o.fakeSealed ? randomBytes(32) : null
      return r
    }

    if (o.keystore.available()) {
      let key = Buffer.isBuffer(saved) ? saved : null
      if (!key) {
        // nothing is encrypted with an unreadable key here (the database is plain or new), so a fresh one replaces it
        key = randomBytes(DB_KEY_BYTES)
        writeKeyFile(keyPath, { sealedKey: o.keystore.seal(key.toString('hex')) })
      }
      if (kind === 'missing') return tryOpen(key)
      let done: { backupLeft?: string }
      try {
        done = encryptDatabase(o.file, key)
      } catch (e) {
        o.log?.('encrypting the database failed; it is unchanged', e)
        // fail closed: unencrypted only when the person says so, for this run only
        const answer = o.askPlain('migration-failed')
        if (answer === 'retry') continue
        if (answer !== 'plain') return { ok: false, reason: 'declined' }
        const r = tryOpen()
        return r.ok ? { ...r, migrationFailed: true } : r
      }
      if (done.backupLeft) o.warn('plain-copy-left', { path: done.backupLeft, why: 'delete-failed' })
      const r = tryOpen(key)
      return r.ok ? { ...r, migrated: true } : r
    }

    // no keystore: ask once, then keep the answer
    if (k.plainChosenAt == null) {
      const answer = o.askPlain('no-keystore')
      if (answer === 'retry') continue
      if (answer !== 'plain') return { ok: false, reason: 'declined' }
      writeKeyFile(keyPath, { ...k, plainChosenAt: Date.now() })
    }
    return tryOpen()
  }
}
