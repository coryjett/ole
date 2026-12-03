// Ole: what Ole looks up that is not about a customer (#198): product docs, release notes, GitHub issues, internal
// runbooks and FAQs, and the answers lookups gave from them. One cache shared by every call and account, in
// ole-context.db (contextDb.ts; plain columns, encryption at rest is #201, nothing written while the OS keystore is
// unavailable). Fresh by kind: docs 7 days, release notes 7 days or until a newer release is seen, issues 1 day; an
// answer follows its source. Bounded by size (200 MB unless `oleKnowledgeCacheMb` says otherwise), the least recently
// used going first, never by age alone.
//
// Only servers the person marked as knowledge (McpServerConfig.knowledge, Settings > Ole) feed it, and even there a
// tool that may receive names (mayGetNames) or whose name or description says customer data never does: everything
// else stays per call and per account. Beside it, a search index (SQLite FTS5, the same database) over the most used
// docs and release notes, rebuilt at app start and once a day, so a product or feature name is a local search.
import type { McpServerConfig, OleTool } from './types'
import { mayGetNames } from './enrich'
import { exactKey } from './callKey'
import { inTransaction, type ContextDb } from './contextDb'

export type KnowledgeKind = 'docs' | 'release' | 'issue' | 'answer'
const DAY_MS = 24 * 60 * 60_000
export const KNOWLEDGE_FRESH_MS: Record<Exclude<KnowledgeKind, 'answer'>, number> = { docs: 7 * DAY_MS, release: 7 * DAY_MS, issue: DAY_MS }
export const KNOWLEDGE_MB = 200
const MB_MIN = 10, MB_MAX = 10_000
/** documents the search index takes, most used first */
export const INDEX_DOCS_MAX = 500

/** the size setting (`oleKnowledgeCacheMb`), clamped; 200 when missing or not a number */
export function knowledgeMbOf(settings: { oleKnowledgeCacheMb?: unknown }): number {
  const v = settings.oleKnowledgeCacheMb
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(MB_MAX, Math.max(MB_MIN, Math.round(v))) : KNOWLEDGE_MB
}

const RELEASE = /release|changelog|what_?s_?new/i
const ISSUE = /issue|github|\bbug/i
const DOCS = /doc|knowledge|\bkb\b|_kb|faq|runbook|enablement|product|guide|manual/i
/** words that say a tool holds a customer's data, in its name or its description: never shared */
const CUSTOMER = /ticket|\bcase|support|account|customer|client|contact|opportunit|deal|\bpoc\b|_poc|call|meeting|note|interaction|crm|zendesk|salesforce|hubspot|person|people/i

/**
 * The shared kind of a tool's results, or null: per account only. Shared only when its server is one the person
 * marked as knowledge, the tool may not receive names (mayGetNames false), and neither its name nor its description
 * says customer data; then release notes, issues or docs by what it says it reads.
 */
export function knowledgeKindOf(t: Pick<OleTool, 'tool' | 'description' | 'serverId' | 'openWorld'> & { serverName?: string }, knowledgeServers: ReadonlySet<string>): Exclude<KnowledgeKind, 'answer'> | null {
  if (!knowledgeServers.has(t.serverId)) return null
  const what = `${t.tool} ${t.description}`
  if (CUSTOMER.test(what) || mayGetNames(t as OleTool)) return null
  if (RELEASE.test(what)) return 'release'
  if (ISSUE.test(what)) return 'issue'
  if (DOCS.test(what)) return 'docs'
  return null
}

/** the servers marked as knowledge, by id */
export const knowledgeServers = (servers: readonly McpServerConfig[]): Set<string> => new Set(servers.filter(s => s.knowledge).map(s => s.id))

/** the newest version a text names (2.3, v1.24.0), as numbers; null when none */
export function newestVersion(text: string): number[] | null {
  let best: number[] | null = null
  for (const m of text.matchAll(/\bv?(\d{1,4})\.(\d{1,4})(?:\.(\d{1,4}))?\b/g)) {
    const v = [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)]
    if (!best || compareVersions(v, best) > 0) best = v
  }
  return best
}
export const compareVersions = (a: number[], b: number[]) => { for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0); return 0 }

export type KnowledgeEntry = { name: string; server: string; tool: string; args: Record<string, unknown>; result: string; kind: KnowledgeKind; at: number }

export type KnowledgeCache = {
  /** a fresh result for this lookup (marking it used), or undefined */
  get(name: string, args: Record<string, unknown>): string | undefined
  /** keeps a result; `source`: the kind an answer follows for its freshness */
  put(e: Omit<KnowledgeEntry, 'at'> & { source?: Exclude<KnowledgeKind, 'answer'> }): void
  /** the most used docs and release notes, for the search index */
  mostUsed(n: number): KnowledgeEntry[]
}

type Row = { name: string; server: string; tool: string; args: string; result: string; kind: KnowledgeKind; fetched_at: number; ttl_ms: number; version: string | null }
const versionOf = (v: string | null) => v ? v.split('.').map(Number) : null

export function createKnowledgeCache(o: { db: ContextDb; now: () => number; maxBytes: () => number }): KnowledgeCache {
  /** the newest release any release note named, per database (the file, or this run's memory) */
  const newest = new WeakMap<object, number[] | null>()
  const newestIn = (d: ReturnType<ContextDb['get']>['db']) => {
    if (!newest.has(d)) {
      let best: number[] | null = null
      for (const r of d.prepare("SELECT version FROM ole_knowledge WHERE kind = 'release' AND version IS NOT NULL").all() as Array<{ version: string }>) {
        const v = versionOf(r.version)!
        if (!best || compareVersions(v, best) > 0) best = v
      }
      newest.set(d, best)
    }
    return newest.get(d) ?? null
  }
  const stale = (d: ReturnType<ContextDb['get']>['db'], r: Pick<Row, 'kind' | 'fetched_at' | 'ttl_ms' | 'version'>) => {
    if (o.now() - r.fetched_at > r.ttl_ms) return true
    const v = versionOf(r.version), top = r.kind === 'release' ? newestIn(d) : null
    return !!v && !!top && compareVersions(v, top) < 0
  }
  const evict = (d: ReturnType<ContextDb['get']>['db']) => {
    const cap = o.maxBytes()
    let total = Number((d.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM ole_knowledge').get() as { n: number }).n)
    if (total <= cap) return
    const drop = d.prepare('DELETE FROM ole_knowledge WHERE lookup = ?')
    for (const r of d.prepare('SELECT lookup, size FROM ole_knowledge ORDER BY last_used ASC').all() as Array<{ lookup: string; size: number }>) {
      if (total <= cap) break
      drop.run(r.lookup); total -= r.size
    }
  }
  return {
    get(name, args) {
      const { db: d } = o.db.get()
      const lookup = exactKey(name, args)
      const r = d.prepare('SELECT name, server, tool, args, result, kind, fetched_at, ttl_ms, version FROM ole_knowledge WHERE lookup = ?').get(lookup) as Row | undefined
      if (!r || stale(d, r)) return undefined
      d.prepare('UPDATE ole_knowledge SET last_used = ? WHERE lookup = ?').run(o.now(), lookup)
      return r.result
    },
    put(e) {
      const { db: d } = o.db.get()
      const version = e.kind === 'release' ? newestVersion(e.result) : null
      const top = newestIn(d)
      if (version && (!top || compareVersions(version, top) > 0)) newest.set(d, version)
      const ttl = KNOWLEDGE_FRESH_MS[e.kind === 'answer' ? e.source ?? 'issue' : e.kind]
      const args = JSON.stringify(e.args)
      const size = Buffer.byteLength(e.result) + Buffer.byteLength(args) + e.name.length + e.server.length + e.tool.length
      inTransaction(d, () => {
        d.prepare(`INSERT INTO ole_knowledge (lookup, kind, name, server, tool, args, result, fetched_at, last_used, ttl_ms, version, size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(lookup) DO UPDATE SET kind = excluded.kind, name = excluded.name, server = excluded.server, tool = excluded.tool, args = excluded.args,
          result = excluded.result, fetched_at = excluded.fetched_at, last_used = excluded.last_used, ttl_ms = excluded.ttl_ms, version = excluded.version, size = excluded.size`)
          .run(exactKey(e.name, e.args), e.kind, e.name, e.server, e.tool, args, e.result, o.now(), o.now(), ttl, version ? version.join('.') : null, size)
        evict(d)
      })
    },
    mostUsed(n) {
      const { db: d } = o.db.get()
      const rows = d.prepare("SELECT name, server, tool, args, result, kind, fetched_at, ttl_ms, version FROM ole_knowledge WHERE kind IN ('docs', 'release') ORDER BY last_used DESC LIMIT ?").all(n) as unknown as Row[]
      return rows.flatMap(r => { try { return [{ name: r.name, server: r.server, tool: r.tool, args: JSON.parse(r.args) as Record<string, unknown>, result: r.result, kind: r.kind, at: r.fetched_at }] } catch { return [] } })
    },
  }
}

/** a hit of the search index */
export type IndexHit = { name: string; server: string; tool: string; args: Record<string, unknown>; text: string; rank: number }

export type KnowledgeIndex = {
  /** replaces the index with these documents, in one transaction */
  rebuild(docs: readonly KnowledgeEntry[]): void
  search(query: string, limit?: number): IndexHit[]
  /** capitalized product and feature words the indexed docs use at least twice, lower case (finder.ts docsQuery) */
  terms(): ReadonlySet<string>
}

/** the search index (#198): an FTS5 table in the same database, rebuilt from the most used docs and release notes */
export function createKnowledgeIndex(o: { db: ContextDb }): KnowledgeIndex {
  let terms = new Set<string>()
  return {
    terms: () => terms,
    rebuild(docs) {
      const counts = new Map<string, number>()
      for (const e of docs.slice(0, INDEX_DOCS_MAX)) for (const w of e.result.match(/\b[A-Z][A-Za-z0-9]{2,}\b/g) ?? []) counts.set(w.toLowerCase(), (counts.get(w.toLowerCase()) ?? 0) + 1)
      terms = new Set([...counts].filter(([, n]) => n >= 2).map(([w]) => w))
      const { db: d } = o.db.get()
      inTransaction(d, () => {
        d.exec('DELETE FROM ole_docs_index')
        const put = d.prepare('INSERT INTO ole_docs_index (text, meta) VALUES (?, ?)')
        for (const e of docs.slice(0, INDEX_DOCS_MAX)) put.run(e.result, JSON.stringify({ name: e.name, server: e.server, tool: e.tool, args: e.args }))
      })
    },
    search(query, limit = 3) {
      // the query's words as quoted FTS5 terms, any of them: punctuation would be FTS5 syntax
      const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])].slice(0, 12)
      if (!words.length) return []
      try {
        const { db: d } = o.db.get()
        const rows = d.prepare('SELECT text, meta, bm25(ole_docs_index) AS rank FROM ole_docs_index WHERE ole_docs_index MATCH ? ORDER BY rank LIMIT ?').all(words.map(w => `"${w}"`).join(' OR '), limit) as Array<{ text: string; meta: string; rank: number }>
        return rows.map(r => ({ ...(JSON.parse(r.meta) as Omit<IndexHit, 'text' | 'rank'>), text: r.text, rank: r.rank }))
      } catch { return [] }
    },
  }
}
