// Ole: its own SQLite file for what it fetches during calls (#198): ole-context.db beside Yogurt's database, never
// inside it. Prefetched records per account (accountStore.ts), the shared cache of docs, release notes and issues and
// the search index over them (knowledge.ts). Encrypted at rest like yogurt.db (#201): the whole file, FTS5 index and
// WAL included, with the same key. Nothing outside core/ here: the openers come in from yogurt/session.ts (the file
// through dataProtection.ts's openSiblingDatabase, the in-memory one through sqlite.ts).
//
// One rule: the opener is the only judge of whether anything may be written. When it returns null (this run is not
// encrypted: no keystore, or the person chose to run unencrypted) nothing is written. The prefetched records then live
// in memory for the call, and the knowledge cache and its index in an in-memory database for this run; one log line
// says so. A plain ole-context.db left from an earlier build is deleted then (it is only a cache, refetched as needed),
// so the retention purge, which can't open it, never leaves old records lying around; an encrypted one is kept for a
// run that has the key again.
import { closeSync, existsSync, openSync, readSync, rmSync } from 'node:fs'

type Stmt = {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  get(...params: unknown[]): Record<string, unknown> | undefined
  all(...params: unknown[]): Record<string, unknown>[]
}
/** what Ole uses of a database (sqlite.ts's Db fits) */
export type Db = { exec(sql: string): unknown; prepare(sql: string): Stmt; close(): unknown }

/** opens the encrypted file (creating it when missing), or null when nothing may be written this run */
export type ContextOpener = (file: string) => Db | null

export type ContextDb = {
  /** the database to use now: the file when it may be written, else the in-memory one */
  get(): { db: Db; persistent: boolean }
  /** the file's database when it exists and can be opened, for purging; null when there is none */
  existing(): Db | null
  close(): void
}

/** the schema, in one transaction as Yogurt's store does since #192 */
function migrate(d: Db): void {
  d.exec('BEGIN')
  try {
    d.exec(`
      CREATE TABLE IF NOT EXISTS ole_accounts (account TEXT PRIMARY KEY, last_used INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS ole_accounts_used ON ole_accounts(last_used);
      CREATE TABLE IF NOT EXISTS ole_records (
        account TEXT NOT NULL REFERENCES ole_accounts(account) ON DELETE CASCADE,
        lookup TEXT NOT NULL, meeting_id TEXT, kind TEXT, name TEXT NOT NULL, server TEXT NOT NULL, server_id TEXT, tool TEXT NOT NULL,
        args TEXT NOT NULL, result TEXT NOT NULL, fetched_at INTEGER NOT NULL, ttl_ms INTEGER NOT NULL,
        PRIMARY KEY (account, lookup));
      CREATE TABLE IF NOT EXISTS ole_knowledge (
        lookup TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, server TEXT NOT NULL, tool TEXT NOT NULL,
        args TEXT NOT NULL, result TEXT NOT NULL, fetched_at INTEGER NOT NULL, last_used INTEGER NOT NULL,
        ttl_ms INTEGER NOT NULL, version TEXT, size INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS ole_knowledge_used ON ole_knowledge(last_used);
      CREATE VIRTUAL TABLE IF NOT EXISTS ole_docs_index USING fts5(text, meta UNINDEXED);`)
    d.exec('COMMIT')
  } catch (e) {
    try { d.exec('ROLLBACK') } catch { /* already rolled back */ }
    throw e
  }
}

/** the pragmas and schema on an opened database; closes it and throws when that fails */
function prepared(d: Db): Db {
  try {
    d.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON')
    migrate(d)
  } catch (e) { d.close(); throw e }
  return d
}

/** a plain (unencrypted) SQLite file: its first 16 bytes are SQLite's header */
function isPlainSqlite(file: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const head = Buffer.alloc(16)
    return readSync(fd, head, 0, 16, 0) === 16 && head.toString('latin1') === 'SQLite format 3\0'
  } catch { return false } finally { if (fd !== undefined) closeSync(fd) }
}

export function createContextDb(o: {
  file: string
  open: ContextOpener
  /** a new in-memory database, for a run that may not write */
  memory: () => Db
  log?: (line: string) => void
}): ContextDb {
  const log = o.log ?? ((line: string) => console.info(line))
  let disk: Db | null = null, memory: Db | null = null
  /** the opener said no (or failed) this run: memory only, never asked again */
  let refused = false
  let warned = false
  /** the opener said no: a plain file from an earlier build is only a cache, so it goes (with its WAL) */
  const dropPlain = () => {
    if (o.file === ':memory:' || !isPlainSqlite(o.file)) return
    try {
      for (const f of [o.file, `${o.file}-wal`, `${o.file}-shm`, `${o.file}-journal`]) rmSync(f, { force: true })
      log('ole context: deleted an unencrypted ole-context.db from an earlier run (this run is not encrypted, so nothing is saved)')
    } catch (e) {
      log(`ole context: could not delete an unencrypted ole-context.db (${(e as Error)?.name ?? 'error'})`)
    }
  }
  const openDisk = (): Db | null => {
    if (disk || refused) return disk
    try {
      const d = o.open(o.file)
      if (d) disk = prepared(d)
      else { refused = true; dropPlain() }
    } catch (e) {
      refused = true
      // the kind only (#201): never a path's contents or a key
      log(`ole context: ole-context.db could not be opened (${(e as Error)?.name ?? 'error'}), so this run keeps it in memory only`)
    }
    return disk
  }
  return {
    get() {
      const d = openDisk()
      if (d) return { db: d, persistent: true }
      if (!warned) { warned = true; log('ole context: this run is not encrypted, so prefetched records and looked-up docs are not saved (kept in memory only)') }
      memory ??= prepared(o.memory())
      return { db: memory, persistent: false }
    },
    existing() {
      if (disk) return disk
      if (o.file === ':memory:' || !existsSync(o.file)) return null
      return openDisk()
    },
    close() { disk?.close(); memory?.close(); disk = memory = null },
  }
}

/** fn inside one transaction on d */
export function inTransaction<T>(d: Db, fn: () => T): T {
  d.exec('BEGIN')
  try { const r = fn(); d.exec('COMMIT'); return r } catch (e) { try { d.exec('ROLLBACK') } catch { /* rolled back */ } throw e }
}
