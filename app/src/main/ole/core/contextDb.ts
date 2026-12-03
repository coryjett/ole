// Ole: its own SQLite file for what it fetches during calls (#198): ole-context.db beside Yogurt's database, never
// inside it. Prefetched records per account (accountStore.ts), the shared cache of docs, release notes and issues and
// the search index over them (knowledge.ts). Plain columns: encryption at rest is #201 (the whole database).
//
// One rule until then: when the OS keystore can't protect anything (safeStorage encryption is not available, e.g.
// Linux without a secret service), nothing is written. The prefetched records then live in memory for the call, and
// the knowledge cache and its index in an in-memory database for this run; one log line says so.
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

export type ContextDb = {
  /** the database to use now: the file when it may be written, else the in-memory one */
  get(): { db: DatabaseSync; persistent: boolean }
  /** the file's database when it exists, for purging (with or without the keystore); null when there is none */
  existing(): DatabaseSync | null
  close(): void
}

/** the schema, in one transaction as Yogurt's store does since #192 */
function migrate(d: DatabaseSync): void {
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

function openDb(file: string): DatabaseSync {
  const d = new DatabaseSync(file)
  try {
    d.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON')
    migrate(d)
  } catch (e) { d.close(); throw e }
  return d
}

export function createContextDb(o: { file: string; persist: () => boolean; log?: (line: string) => void }): ContextDb {
  const log = o.log ?? ((line: string) => console.info(line))
  let disk: DatabaseSync | null = null, memory: DatabaseSync | null = null
  let warned = false
  return {
    get() {
      if (o.persist()) { disk ??= openDb(o.file); return { db: disk, persistent: true } }
      if (!warned) { warned = true; log('ole context: secure storage is not available, so prefetched records and looked-up docs are not saved (kept in memory only)') }
      memory ??= openDb(':memory:')
      return { db: memory, persistent: false }
    },
    existing() {
      if (disk) return disk
      if (o.file === ':memory:' || !existsSync(o.file)) return null
      disk = openDb(o.file)
      return disk
    },
    close() { disk?.close(); memory?.close(); disk = memory = null },
  }
}

/** fn inside one transaction on d */
export function inTransaction<T>(d: DatabaseSync, fn: () => T): T {
  d.exec('BEGIN')
  try { const r = fn(); d.exec('COMMIT'); return r } catch (e) { try { d.exec('ROLLBACK') } catch { /* rolled back */ } throw e }
}
