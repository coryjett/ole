// Ole: prefetched records kept per account (#198), in ole-context.db (contextDb.ts). A call with an account Ole has
// seen reuses its records and refreshes only those past their freshness window; an account not used for the retention
// window (90 days unless `olePrefetchRetentionDays` says otherwise) loses its records, at app start and once a day,
// inside one transaction. Briefings, notes and transcripts are never here and never purged by it. Nothing is written
// while this run is not encrypted (#201): the call's records then live in memory for the call only.
import type { LocalEntry } from './types'
import { recordKindOf } from './prefetch'
import { exactKey } from './callKey'
import { inTransaction, type ContextDb } from './contextDb'
import { RETENTION_DAYS } from './limits'

/** a kept record is used without asking the server again for this long after it was fetched */
export const FRESH_MS = 4 * 60 * 60_000
const FRESH_MIN_HOURS = 0, FRESH_MAX_HOURS = 24 * 30

/** the freshness setting (`olePrefetchFreshHours`), clamped; 4 hours when missing or not a number */
export function freshMsOf(settings: { olePrefetchFreshHours?: unknown }): number {
  const v = settings.olePrefetchFreshHours
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(FRESH_MAX_HOURS, Math.max(FRESH_MIN_HOURS, v)) * 60 * 60_000 : FRESH_MS
}
export { RETENTION_DAYS }
const RETENTION_MIN_DAYS = 1, RETENTION_MAX_DAYS = 3650
const DAY_MS = 24 * 60 * 60_000
/** records kept per account; the newest stay */
const RECORDS_MAX = 100

/** the retention setting (`olePrefetchRetentionDays`), clamped; 90 when missing or not a number */
export function retentionDaysOf(settings: { olePrefetchRetentionDays?: unknown }): number {
  const v = settings.olePrefetchRetentionDays
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(RETENTION_MAX_DAYS, Math.max(RETENTION_MIN_DAYS, Math.round(v))) : RETENTION_DAYS
}

/** a kept record; fresh: fetched within its freshness window */
export type StoredEntry = LocalEntry & { fresh: boolean }

export type AccountStore = {
  /** the account's records, marking the account used; [] when none are kept or nothing may be written */
  load(account: string): StoredEntry[]
  /** keeps these records for the account (replacing the same lookups), marking it used; nothing when it may not write */
  save(account: string, entries: readonly LocalEntry[], meetingId: string | null): void
  /** drops the records of accounts not used for `days`; how many accounts went */
  purge(days: number): number
  /** the accounts Ole keeps records for, as kept (accountKey), most recently used first; [] when nothing is kept */
  names(): string[]
}

/** an account as it is kept: its name, trimmed, spacing collapsed, lower case */
export const accountKey = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase()

type Row = { name: string; server: string; server_id: string | null; tool: string; args: string; result: string; fetched_at: number; ttl_ms: number }

export function createAccountStore(o: { db: ContextDb; now: () => number; freshMs?: () => number }): AccountStore {
  const freshMs = () => o.freshMs?.() ?? FRESH_MS
  const writable = () => { const c = o.db.get(); return c.persistent ? c.db : null }
  const touch = (d: ReturnType<ContextDb['get']>['db'], account: string) =>
    d.prepare('INSERT INTO ole_accounts (account, last_used) VALUES (?, ?) ON CONFLICT(account) DO UPDATE SET last_used = excluded.last_used').run(account, o.now())
  return {
    load(name) {
      const account = accountKey(name)
      const d = account ? writable() : null
      if (!d) return []
      return inTransaction(d, () => {
        const rows = d.prepare('SELECT name, server, server_id, tool, args, result, fetched_at, ttl_ms FROM ole_records WHERE account = ? ORDER BY fetched_at DESC').all(account) as unknown as Row[]
        if (!rows.length) return []
        touch(d, account)
        return rows.flatMap((r): StoredEntry[] => {
          let args: unknown
          try { args = JSON.parse(r.args) } catch { return [] }
          if (!args || typeof args !== 'object' || Array.isArray(args)) return []
          return [{ name: r.name, server: r.server, ...(r.server_id ? { serverId: r.server_id } : {}), tool: r.tool, args: args as Record<string, unknown>, result: r.result, at: r.fetched_at, fresh: o.now() - r.fetched_at <= r.ttl_ms }]
        })
      })
    },
    save(name, entries, meetingId) {
      const account = accountKey(name)
      const d = account && entries.length ? writable() : null
      if (!d) return
      inTransaction(d, () => {
        touch(d, account)
        const put = d.prepare(`INSERT INTO ole_records (account, lookup, meeting_id, kind, name, server, server_id, tool, args, result, fetched_at, ttl_ms)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account, lookup) DO UPDATE SET meeting_id = excluded.meeting_id, kind = excluded.kind,
          name = excluded.name, server = excluded.server, server_id = excluded.server_id, tool = excluded.tool, args = excluded.args, result = excluded.result,
          fetched_at = excluded.fetched_at, ttl_ms = excluded.ttl_ms`)
        for (const e of entries.slice(0, RECORDS_MAX)) {
          put.run(account, exactKey(e.name, e.args), meetingId, recordKindOf(e.tool), e.name, e.server, e.serverId ?? null, e.tool, JSON.stringify(e.args), e.result, e.at, freshMs())
        }
        d.prepare(`DELETE FROM ole_records WHERE account = ? AND lookup NOT IN (SELECT lookup FROM ole_records WHERE account = ? ORDER BY fetched_at DESC LIMIT ${RECORDS_MAX})`).run(account, account)
      })
    },
    names() {
      const d = writable()
      if (!d) return []
      return (d.prepare('SELECT account FROM ole_accounts ORDER BY last_used DESC LIMIT 1000').all() as unknown as Array<{ account: string }>).map(r => r.account).filter(Boolean)
    },
    purge(days) {
      // whenever the file opens: records written in an earlier run still age out
      const d = o.db.existing()
      if (!d) return 0
      const before = o.now() - Math.max(RETENTION_MIN_DAYS, days) * DAY_MS
      return inTransaction(d, () => Number(d.prepare('DELETE FROM ole_accounts WHERE last_used < ?').run(before).changes))
    },
  }
}
