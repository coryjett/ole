// Ole: the one lookup entry point during a call (#198). A query by kind (product, competitor, ticket, person or a
// question) goes to the call's local store first, then docs and product notes, then the MCP servers' searches, and
// stops at the first tier that answers. Every server request goes through the live lookup (liveLookup.ts: caches,
// the short timeout, measured), results are kept for the rest of the call, and a per-minute cap guards the servers.
// Go deeper uses it today; proactive lookups (part 4 of #198) will call the same function.
import type { LocalStore, OleTool } from './types'
import type { LiveLookup } from './liveLookup'
import type { LatencyRecorder } from './latency'
import { SLOW_RESULT } from './liveLookup'
import { usable } from './prefetch'
import { isLiveTool } from './tools'
import { mayGetNames } from './enrich'
import { searchArgs } from './subject'
import { mentions } from './anonymize'
import { overlap } from './bullets'
import { knowledgeKindOf, type KnowledgeCache, type KnowledgeIndex } from './knowledge'

export type LookupKind = 'product' | 'competitor' | 'ticket' | 'person' | 'question'
export const LOOKUP_KINDS: readonly LookupKind[] = ['product', 'competitor', 'ticket', 'person', 'question']

/** where a hit came from; slow: the server timed out, `result` is empty and live.late(name, argsJson) brings it */
export type FoundHit = { from: 'local' | 'index' | 'docs' | 'server'; name: string; argsJson: string; server: string; tool: string; result: string; slow?: true }
export type Found = { kind: LookupKind; query: string; hits: FoundHit[]; cached?: true }

/** lookups through the entry point per minute of the call; past it a lookup is dropped (counted) */
export const LOOKUPS_PER_MINUTE = 6
/** hits kept per lookup, and servers asked per tier */
const HITS_MAX = 2
const QUERY_MAX = 200
/** share of the query's words a local record must hold to answer it */
const LOCAL_MATCH = 0.5

const SEARCH = /^(?:search|find|lookup|query)[_-]/i
/** docs and product notes: public documentation, a knowledge base, release notes */
const DOCS = /doc|knowledge|\bkb\b|_kb|enablement|product|release/i
const SERVER_FOR: Partial<Record<LookupKind, RegExp>> = { ticket: /ticket|issue|bug|case|support|incident/i, person: /contact|people|person|user/i, competitor: /competit/i }

/** the kind a free-text question reads as: a ticket or bug when it names one, else a question */
export function lookupKindOf(text: string): LookupKind {
  return /(?:^|\s)#\d+|\bticket\b|\bbug\b|\bissue\b|\bincident\b/i.test(text) ? 'ticket' : 'question'
}

const clean = (q: string) => q.replace(/\s+/g, ' ').trim().slice(0, QUERY_MAX)

/** words that carry nothing for a search */
const FILLER = new Set(('a an the and or but of to in on at by for with from into is are was were be been do does did has have had will would can could '
  + 'should may might it its this that these those there their they them he she his her we our you your i me my us what which who whom whose when '
  + 'where why how if about as so not no yes any some all more most very just also than then go deeper detail behind').split(' '))

/**
 * The query cut down to an allowlist of terms, for a docs search (never an organization's or person's name in a search
 * of documentation): a version or anything with a digit, ALLCAPS, CamelCase, a term of the curated product vocabulary
 * (`productTerms`: the person's settings, never server content), and plain lower-case words. Deny by default: never
 * any other capitalized word (a name or not, at a sentence start too), anything with '@' or the shape of a domain, or any word of a name Ole knows
 * for this call (`names`: the matched record, the people heard and the attendees, the focus), in any case. '' when
 * nothing is left.
 */
export function docsQuery(query: string, names: readonly string[], productTerms: ReadonlySet<string> = new Set()): string {
  const known = new Set(names.flatMap(n => n.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []))
  const kept = query.split(/\s+/).filter(raw => !raw.includes('@')).map(raw => raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}+#]+$/gu, '').replace(/['’]s$/, '')).filter(tok => {
    if (!tok) return false
    const low = tok.toLowerCase()
    if (known.has(low) || FILLER.has(low)) return false
    // a domain or host name: letters on both sides of a dot (example.com, api.example.io)
    if (/\p{L}[\p{L}\p{N}-]*\.[\p{L}]{2,}/u.test(tok) || /[/\\:]/.test(tok)) return false
    if (/^v?\d+(?:\.\d+)*[a-z]?$/i.test(tok) || /\d/.test(tok)) return true
    if (/^[A-Z]{2,}\d*s?$/.test(tok)) return true
    if (/^[a-z]+[A-Z][A-Za-z0-9]*$|^[A-Z][a-z0-9]*[A-Z][A-Za-z0-9]*$/.test(tok)) return true
    if (productTerms.has(low)) return true
    return /^[\p{Ll}]+(?:-[\p{Ll}]+)*$/u.test(tok)
  })
  return clean(kept.join(' '))
}

/** the curated product vocabulary from the settings (`oleProductTerms`): single words, lower case, at most 500 */
export function productTermsOf(settings: { oleProductTerms?: unknown }): Set<string> {
  const v = settings.oleProductTerms
  if (!Array.isArray(v)) return new Set()
  return new Set(v.filter((t): t is string => typeof t === 'string').map(t => t.trim().toLowerCase()).filter(t => /^[\p{L}\p{N}+#.-]{2,40}$/u.test(t)).slice(0, 500))
}

export type Finder = {
  find(q: { kind: LookupKind; query: string; signal?: AbortSignal }): Promise<Found>
  /** a new call: its found results start empty, and so does the per-minute count */
  newCall(): void
}

export function createFinder(o: {
  live: LiveLookup
  tools: () => readonly OleTool[]
  store: () => LocalStore | null | undefined
  /** names Ole knows for this call (the matched record, the people heard, the focus): never sent to a docs search */
  names: () => readonly string[]
  /**
   * the curated product vocabulary (`oleProductTerms` in the settings, lower case): the only capitalized words a docs
   * query may keep besides product-shaped ones. Never learned from what a server returns
   */
  productTerms?: () => ReadonlySet<string>
  /** the servers the person marked as knowledge: the docs tier asks and shares only their tools (knowledge.ts) */
  knowledgeServers?: () => ReadonlySet<string>
  now?: () => number
  recorder?: () => LatencyRecorder | null
  maxPerMinute?: number
  /** the in-memory search index over the most used docs and release notes (knowledge.ts): no network */
  index?: () => KnowledgeIndex | null
  /** the shared cache: a docs answer found on an earlier call is reused on any later one */
  knowledge?: () => KnowledgeCache | null
}): Finder {
  const now = o.now ?? Date.now
  const max = o.maxPerMinute ?? LOOKUPS_PER_MINUTE
  let found = new Map<string, Found>()
  let recent: number[] = []
  const count = (e: Parameters<LatencyRecorder['lookup']>[0]) => { try { o.recorder?.()?.lookup(e) } catch { /* never breaks a lookup */ } }

  /** one tier's servers asked together; a slow one is a hit marked slow, a failure or an empty answer is none */
  const ask = async (from: 'docs' | 'server', tools: OleTool[], query: string, signal?: AbortSignal): Promise<FoundHit[]> => {
    const asked = tools.flatMap(t => { const a = searchArgs(t, query); return a ? [{ t, argsJson: JSON.stringify(a) }] : [] }).slice(0, HITS_MAX)
    const got = await Promise.all(asked.map(async ({ t, argsJson }): Promise<FoundHit | null> => {
      const result = await o.live.call(t.name, argsJson, signal ? { signal } : undefined)
      const hit = { from, name: t.name, argsJson, server: t.serverName, tool: t.tool }
      if (result === SLOW_RESULT) return { ...hit, result: '', slow: true }
      return usable(result) ? { ...hit, result } : null
    }))
    return got.filter((h): h is FoundHit => !!h)
  }

  return {
    async find({ kind, query, signal }) {
      const q = clean(query)
      if (!q || !LOOKUP_KINDS.includes(kind)) return { kind, query: q, hits: [] }
      const key = `${kind}\0${q}`
      const kept = found.get(key)
      if (kept) { count('cached'); return { ...kept, cached: true } }
      const at = now()
      recent = recent.filter(t => at - t < 60_000)
      if (recent.length >= max) { count('dropped'); return { kind, query: q, hits: [] } }
      recent.push(at)
      count('made')
      let hits: FoundHit[] = []
      // 1. the local store: records whose text holds most of the query's words
      const store = o.store()
      if (store) {
        hits = store.entries.map(e => ({ e, score: overlap(q, e.result) })).filter(x => x.score >= LOCAL_MATCH)
          .sort((a, b) => b.score - a.score).slice(0, HITS_MAX)
          .map(({ e }) => ({ from: 'local' as const, name: e.name, argsJson: JSON.stringify(e.args), server: e.server, tool: e.tool, result: e.result }))
      }
      const live = o.tools().filter(t => isLiveTool(t) && SEARCH.test(t.tool))
      const shared = kind !== 'person' && kind !== 'competitor'
      // 2. the local search index over docs and release notes, then an earlier docs answer: no network
      if (!hits.length && shared) {
        try {
          hits = (o.index?.()?.search(q, HITS_MAX) ?? []).map(h => ({ from: 'index' as const, name: h.name, argsJson: JSON.stringify(h.args), server: h.server, tool: h.tool, result: h.text }))
        } catch { hits = [] }
      }
      const answerKey = { name: `finder__${kind}`, args: { query: docsQuery(q, o.names(), o.productTerms?.() ?? new Set()) } }
      if (!hits.length && shared && answerKey.args.query) {
        let before: string | undefined
        try { before = o.knowledge?.()?.get(answerKey.name, answerKey.args) } catch { before = undefined }
        if (before) hits = [{ from: 'docs', name: answerKey.name, argsJson: JSON.stringify(answerKey.args), server: 'Ole', tool: 'earlier docs answer', result: before }]
      }
      // 3. docs and product notes, never with a name in the query; never for a person or a competitor
      if (!hits.length && shared) {
        // only knowledge tools (an allowed server, never one that may get names or holds customer data): what they
        // answer may be shared by every call, and nothing else ever is
        const marked = o.knowledgeServers?.() ?? new Set<string>()
        const docs = live.filter(t => SEARCH.test(t.tool) && knowledgeKindOf(t, marked) !== null && !mayGetNames(t))
        const dq = answerKey.args.query
        if (docs.length && dq) {
          hits = await ask('docs', docs, dq, signal)
          // the answer docs gave is shared by every later call, as fresh as docs are (knowledge.ts)
          const text = hits.filter(h => h.result).map(h => h.result).join('\n\n')
          if (text) try { o.knowledge?.()?.put({ ...answerKey, server: 'Ole', tool: 'earlier docs answer', result: text.slice(0, 12_000), kind: 'answer', source: 'docs' }) } catch { /* never breaks a lookup */ }
        }
      }
      // 4. the servers' own searches, only those allowed to get names (#86, #91), the kind's own first
      if (!hits.some(h => !h.slow)) {
        const servers = live.filter(t => mayGetNames(t) && !DOCS.test(t.tool))
        const own = SERVER_FOR[kind]
        const ordered = own ? [...servers.filter(t => own.test(t.tool)), ...servers.filter(t => !own.test(t.tool))] : servers
        if (ordered.length) hits = [...hits, ...await ask('server', ordered, q, signal)]
      }
      const result: Found = { kind, query: q, hits }
      if (!hits.length) count('empty')
      // a slow hit is not kept: the next lookup takes its result from the live cache once it has come
      if (!hits.some(h => h.slow)) found.set(key, result)
      return result
    },
    newCall() { found = new Map(); recent = [] },
  }
}

/** the hits as a prompt section: where each came from, cut so a prompt stays small; '' when none answered */
export function foundText(f: Found | null | undefined, cap = 6000): string {
  const label = { local: 'Local record', index: 'Docs (local index)', docs: 'Docs', server: 'Server' } as const
  const parts = (f?.hits ?? []).filter(h => h.result).map(h => `${label[h.from]}: ${h.tool.replace(/_/g, ' ')} from ${h.server}\n${h.result.trim().slice(0, 3000)}`)
  return parts.join('\n\n').slice(0, cap)
}

/** how Go deeper (#177) asks: the bullet's text follows this */
export const DEEPER_PREFIX = 'Go deeper on: '

/** the bullet a Go deeper question is about; null for any other question */
export function deeperSubject(question: string): string | null {
  if (!question.startsWith(DEEPER_PREFIX)) return null
  const rest = question.slice(DEEPER_PREFIX.length)
  const end = rest.search(/\.\s+(?:It came from|What is the detail)/)
  return clean(end === -1 ? rest : rest.slice(0, end)) || null
}
