// Ole (#201): the one place a SQLite file is opened. better-sqlite3-multiple-ciphers stands in for node:sqlite so the
// whole database can be encrypted (SQLCipher 4 format: every page, the FTS5 indexes and the WAL). The types below are
// node:sqlite's, so the code written against DatabaseSync reads the same; nothing else here knows about keys.
import Database from 'better-sqlite3-multiple-ciphers'
import { closeSync, constants, existsSync, fchmodSync, fstatSync, openSync, readSync, rmSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

export type SqlValue = null | number | bigint | string | Uint8Array
export type SqlRow = Record<string, SqlValue>
export type Stmt = {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  get(...params: unknown[]): SqlRow | undefined
  all(...params: unknown[]): SqlRow[]
  iterate(...params: unknown[]): IterableIterator<SqlRow>
}
/** What Yogurt's code uses of a database: node:sqlite's DatabaseSync and this library's Database both fit */
export type Db = { exec(sql: string): unknown; prepare(sql: string): Stmt; close(): unknown }

/** A database key: 32 random bytes (256 bits) */
export const DB_KEY_BYTES = 32

/** The file can't be read with the key given: needs-key (encrypted, none given) or wrong-key. Never says more. */
export class LockedDatabaseError extends Error {
  constructor(readonly reason: 'needs-key' | 'wrong-key') {
    super(reason === 'needs-key' ? 'The database is encrypted and no key was given' : 'The database key does not open this database')
    this.name = 'LockedDatabaseError'
  }
}

/** the keys of open databases, kept out of reach of anything that prints the database object */
const keys = new WeakMap<Db, string>()

const PLAIN_HEADER = 'SQLite format 3\0'

/** missing (or empty: SQLite makes a new database in it), plain SQLite, or anything else (encrypted, or not a database) */
export function fileKind(file: string): 'missing' | 'plain' | 'encrypted' {
  if (!existsSync(file) || statSync(file).size === 0) return 'missing'
  const fd = openSync(file, 'r')
  try {
    const head = Buffer.alloc(16)
    const n = readSync(fd, head, 0, 16, 0)
    return n === 16 && head.toString('latin1') === PLAIN_HEADER ? 'plain' : 'encrypted'
  } finally { closeSync(fd) }
}

/** a path SQLite treats as a file on disk (not in memory, not a URI) */
const onDisk = (file: string) => file !== '' && file !== ':memory:' && !file.startsWith('file:')

/**
 * Takes away every group and other permission on path (0644 becomes 0600, 0755 becomes 0700; the person's own bits
 * stay as they are) through a descriptor opened without following a symlink (and without blocking on a FIFO), only
 * when it is the person's own regular file (or directory, for 'dir'). Anything else, or anything that can't be
 * opened, is left as it is.
 */
function tighten(path: string, kind: 'file' | 'dir') {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (kind === 'dir' ? constants.O_DIRECTORY : 0))
    const st = fstatSync(fd)
    if ((kind === 'dir' ? st.isDirectory() : st.isFile()) && st.uid === process.getuid?.() && (st.mode & 0o077) !== 0) fchmodSync(fd, st.mode & 0o700)
  } catch { /* missing, a symlink, or not the person's to change */ } finally { if (fd !== undefined) closeSync(fd) }
}

/**
 * Ole: a database file and its -wal, -shm and -journal are the person's only (0600) on macOS and Linux, like the key
 * file. SQLite gives the -wal, -shm and -journal it makes the main file's mode, so once the main file is 0600 they
 * are too; files an earlier version left at 0644 are changed when the database opens. A symlink in any of their places
 * is never followed. Windows: nothing (the profile folder's own permissions apply).
 */
export function ownerOnly(file: string) {
  if (process.platform === 'win32' || !onDisk(file)) return
  for (const f of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) tighten(f, 'file')
}

/**
 * Ole: the folder a database is made in is the person's only (no group or other access, so 0755 becomes 0700) on
 * macOS and Linux, so a new file is never reachable by anyone else in the moment before ownerOnly sets its mode (SQLite
 * and VACUUM INTO make it with the process's umask, which is process-wide and not ours to change). Windows: nothing.
 */
export function privateFolder(file: string) {
  if (process.platform === 'win32' || !onDisk(file)) return
  tighten(dirname(resolve(file)), 'dir')
}

const hexOf = (key: Uint8Array) => {
  if (key.length !== DB_KEY_BYTES) throw new Error('A database key is 32 bytes')
  return Buffer.from(key).toString('hex')
}

/** SQLCipher 4 with a raw 256-bit key (no passphrase stretching: the key is already random) */
function useKey(db: Database.Database, hex: string, pragma: 'key' | 'rekey') {
  db.pragma("cipher = 'sqlcipher'")
  db.pragma('legacy = 4')
  db.pragma(`${pragma} = "x'${hex}'"`)
}

const notADatabase = (e: unknown) => (e as { code?: string })?.code === 'SQLITE_NOTADB'

/**
 * Opens a database, encrypted with key when one is given. Reads its schema once, so a wrong key, or an encrypted file
 * opened without one, throws LockedDatabaseError here and not on some later query.
 */
export function openDb(file: string, o: { key?: Uint8Array; readonly?: boolean; timeout?: number } = {}): Db {
  privateFolder(file)
  ownerOnly(file)
  const db = new Database(file, { readonly: !!o.readonly, ...(o.timeout == null ? {} : { timeout: o.timeout }) })
  try {
    const hex = o.key ? hexOf(o.key) : undefined
    if (hex) useKey(db, hex, 'key')
    db.prepare('SELECT count(*) FROM sqlite_master').get()
    if (hex) keys.set(db as unknown as Db, hex)
    ownerOnly(file)
  } catch (e) {
    db.close()
    if (notADatabase(e)) throw new LockedDatabaseError(o.key ? 'wrong-key' : 'needs-key')
    throw e
  }
  cachePrepared(db)
  return db as unknown as Db
}

/** how many prepared statements a connection keeps for reuse */
const PREPARED_MAX = 500

/**
 * Prepared statements reused by their SQL text. Yogurt prepares at the call site (db.prepare(sql).get()), as node:sqlite
 * made cheap; this library's prepare costs about twice node:sqlite's and about 17 times a reused statement's get
 * (measured: 2000 lookups by id, 16.5 ms against 0.9 ms). A search of a thousand meetings prepares two statements per
 * meeting, so without this the speed test went over its 200 ms on CI's runners after #201 (the database being
 * encrypted made no measurable difference: cache_size, mmap and cipher_memory_security changed nothing). A statement is
 * never shared while busy: nothing iterates, and get, all and run finish before they return. SQLite re-prepares a
 * statement whose schema changed underneath it.
 */
function cachePrepared(db: Database.Database) {
  const prepare = db.prepare.bind(db)
  const cache = new Map<string, Database.Statement>()
  ;(db as { prepare: (sql: string) => Database.Statement }).prepare = (sql: string) => {
    const hit = cache.get(sql)
    if (hit) { cache.delete(sql); cache.set(sql, hit); return hit }
    const st = prepare(sql)
    cache.set(sql, st)
    if (cache.size > PREPARED_MAX) cache.delete(cache.keys().next().value as string)
    return st
  }
}

/** whether this database was opened with a key */
export const isEncrypted = (db: Db): boolean => keys.has(db)

/**
 * A plain copy of the database at this moment (safe while it is in use): a backup carries one, so it opens on another
 * computer. VACUUM INTO keeps the source's encryption, so an encrypted source's copy is decrypted in place after.
 */
export function plainSnapshot(db: Db, file: string) {
  privateFolder(file)
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`)
  ownerOnly(file)
  const hex = keys.get(db)
  if (!hex) return
  const copy = new Database(file)
  try {
    useKey(copy, hex, 'key')
    copy.pragma('journal_mode = DELETE')
    copy.pragma("rekey = ''")
  } finally { copy.close() }
}

/** An encrypted copy of a plain database file at out, which must not exist. The source's rows are only read. */
export function encryptedCopy(plainFile: string, out: string, key: Uint8Array) {
  const hex = hexOf(key)
  // never through whatever is at out already: the caller clears it, and VACUUM INTO refuses a file that exists
  if (existsSync(out)) throw new Error('the encrypted copy\'s path is taken')
  for (const f of [`${out}-wal`, `${out}-shm`, `${out}-journal`]) rmSync(f, { force: true })
  privateFolder(out)
  const src = new Database(plainFile)
  try { src.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`) } finally { src.close() }
  const copy = new Database(out)
  try {
    // SQLite3 Multiple Ciphers encrypts an existing file only outside WAL mode; the store turns WAL on again
    copy.pragma('journal_mode = DELETE')
    useKey(copy, hex, 'rekey')
  } finally { copy.close(); ownerOnly(out) }
}
