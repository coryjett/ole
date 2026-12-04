// Ole: a local search index over product docs and release notes (#198), so a product or feature name is a local search
// during a call, with no network. SQLite FTS5 in ole-context.db (contextDb.ts; encrypted like yogurt.db, #201).
//
// Built on a schedule only, at app start and once a day (session.ts housekeeping), and replaced whole each time. Its
// documents come from docs and release-notes tools (by what their name and description say they read, never one that
// says customer data or may receive names) asked requests that carry no customer data: a read with no arguments, or a
// search for one of the person's own product terms (`oleProductTerms`) as the docs query rules keep it (finder.ts
// docsQuery). Never from a call's lookups, an account's records or anything a server returned about a customer.
// Nothing Ole looks up during a call is shared with another call or account: lookups cache per call and per account.
import type { OleTool } from './types'
import { mayGetNames } from './enrich'
import { isLiveTool } from './tools'
import { searchArgs } from './subject'
import { inTransaction, type ContextDb } from './contextDb'

/** documents the index keeps, and the most text kept of one */
export const INDEX_DOCS_MAX = 500
export const INDEX_DOC_CHARS = 20_000
/** requests one build makes at most, across every tool */
export const INDEX_REQUESTS_MAX = 40
/** product terms one build searches for */
export const INDEX_TERMS_MAX = 20

const RELEASE = /release|changelog|what_?s_?new/i
const DOCS = /doc|knowledge|\bkb\b|_kb|faq|runbook|enablement|product|guide|manual/i
/** words that say a tool holds a customer's data, in its name or its description: never a source */
const CUSTOMER = /ticket|\bcase|support|account|customer|client|contact|opportunit|deal|\bpoc\b|_poc|call|meeting|note|interaction|crm|zendesk|salesforce|hubspot|person|people/i
const SEARCH = /^(?:search|find|lookup|query)[_-]/i

/**
 * Whether a tool may feed the index: 'release' or 'docs' by what its name and description say it reads, or null.
 * Never a tool whose name or description (the server's name in brackets first, tools.ts) says customer data, and
 * never one that may receive names (enrich.ts mayGetNames).
 */
export function docsSourceKindOf(t: Pick<OleTool, 'tool' | 'description' | 'openWorld'> & { serverName?: string }): 'docs' | 'release' | null {
  const what = `${t.tool} ${t.description}`
  // "release notes" names what the tool reads, not a person's notes
  if (CUSTOMER.test(what.replace(/release[\s_-]?notes?/gi, 'release')) || mayGetNames(t as OleTool)) return null
  if (RELEASE.test(what)) return 'release'
  if (DOCS.test(what)) return 'docs'
  return null
}

export type IndexRequest = { tool: OleTool; args: Record<string, string> }

const required = (t: OleTool): string[] => {
  const r = (t.parameters as { required?: unknown }).required
  return Array.isArray(r) ? r.filter((k): k is string => typeof k === 'string') : []
}

/**
 * The requests one build makes: every docs or release-notes read that needs no arguments, once with none; every docs
 * search whose only required argument is its query, once per term. `terms`: the person's product terms as the docs
 * query rules keep them (the caller runs docsQuery), never anything heard on a call or returned by a server. Capped.
 */
export function indexRequests(tools: readonly OleTool[], terms: readonly string[]): IndexRequest[] {
  const sources = tools.filter(t => isLiveTool(t) && docsSourceKindOf(t) !== null)
  const reads = sources.filter(t => !SEARCH.test(t.tool) && required(t).length === 0).map(tool => ({ tool, args: {} }))
  const searches = sources.filter(t => SEARCH.test(t.tool)).flatMap(tool => terms.slice(0, INDEX_TERMS_MAX).flatMap(term => {
    const args = searchArgs(tool, term)
    return args && required(tool).every(k => k in args) ? [{ tool, args }] : []
  }))
  return [...reads, ...searches].slice(0, INDEX_REQUESTS_MAX)
}

/** one document of the index: the request that read it and its text */
export type IndexDoc = { name: string; server: string; tool: string; args: Record<string, unknown>; result: string }

/** a hit of the search index */
export type IndexHit = { name: string; server: string; tool: string; args: Record<string, unknown>; text: string; rank: number }

export type DocsIndex = {
  /** replaces the index with these documents, in one transaction */
  rebuild(docs: readonly IndexDoc[]): void
  search(query: string, limit?: number): IndexHit[]
}

/** the search index (#198): an FTS5 table in the context database, rebuilt from the scheduled docs reads */
export function createDocsIndex(o: { db: ContextDb }): DocsIndex {
  return {
    rebuild(docs) {
      const { db: d } = o.db.get()
      inTransaction(d, () => {
        d.exec('DELETE FROM ole_docs_index')
        const put = d.prepare('INSERT INTO ole_docs_index (text, meta) VALUES (?, ?)')
        for (const e of docs.slice(0, INDEX_DOCS_MAX)) put.run(e.result.slice(0, INDEX_DOC_CHARS), JSON.stringify({ name: e.name, server: e.server, tool: e.tool, args: e.args }))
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
