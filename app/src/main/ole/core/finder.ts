// Ole: the one lookup entry point during a call (#198). A query by kind (product, competitor, ticket, person or a
// question) goes to the call's local store first, then docs and product notes, then the MCP servers' searches, and
// stops at the first tier that answers. Every server request goes through the live lookup (liveLookup.ts: caches,
// the short timeout, measured), results are kept for the rest of the call, and a per-minute cap guards the servers.
// Go deeper and the proactive lookups (proactive.ts, part 4 of #198) use it.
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
import { docsSourceKindOf, type DocsIndex } from './docsIndex'
import { cleanTerms } from './terms'

export type LookupKind = 'product' | 'competitor' | 'ticket' | 'person' | 'question'
export const LOOKUP_KINDS: readonly LookupKind[] = ['product', 'competitor', 'ticket', 'person', 'question']

/** where a hit came from; slow: the server timed out, `result` is empty and live.late(name, argsJson) brings it */
export type FoundHit = { from: 'local' | 'index' | 'docs' | 'server'; name: string; argsJson: string; server: string; tool: string; result: string; slow?: true }
/** dropped: the per-minute cap refused it, so nothing was asked */
export type Found = { kind: LookupKind; query: string; hits: FoundHit[]; cached?: true; dropped?: true }

/**
 * lookups through the entry point per minute of the call; past it a lookup is dropped (counted). 12 since the alpha.54
 * call (was 6): above the proactive cap (8, proactive.ts) by enough that Go deeper always has room
 */
export const LOOKUPS_PER_MINUTE = 12
/**
 * a docs search that has not answered within this long gets the servers' searches started beside it (#198), instead of
 * after its own live timeout: a slow docs tier no longer adds its whole timeout before the servers are asked. The
 * servers' answer is used only when the docs give nothing, as before
 */
export const HEDGE_MS = 1_000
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

/**
 * the curated product vocabulary from the settings (`oleProductTerms`): single words, lower case, as Settings saves
 * them (terms.ts); a hand-edited email, domain or URL is left out
 */
export function productTermsOf(settings: { oleProductTerms?: unknown }): Set<string> {
  return new Set(cleanTerms(settings.oleProductTerms, 'product').map(t => t.toLowerCase()))
}

export type Finder = {
  /** quick (#198): a card waits on it (the proactive lookups), so each server gets the live lookup's shorter budget; Go deeper asks without */
  find(q: { kind: LookupKind; query: string; signal?: AbortSignal; quick?: boolean }): Promise<Found>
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
  now?: () => number
  recorder?: () => LatencyRecorder | null
  maxPerMinute?: number
  /** the local search index over docs and release notes, built on a schedule (docsIndex.ts): no network */
  index?: () => DocsIndex | null
  /** the timer the docs tier's head start waits on (the host's clock in the app; tests pass their own) */
  after?: (ms: number, fn: () => void) => void
  hedgeMs?: number
}): Finder {
  const now = o.now ?? Date.now
  const max = o.maxPerMinute ?? LOOKUPS_PER_MINUTE
  let found = new Map<string, Found>()
  let recent: number[] = []
  const count = (e: Parameters<LatencyRecorder['lookup']>[0]) => { try { o.recorder?.()?.lookup(e) } catch { /* never breaks a lookup */ } }
  const tier = (t: Parameters<LatencyRecorder['tier']>[0]) => { try { o.recorder?.()?.tier(t) } catch { /* never breaks a lookup */ } }
  const after = o.after ?? ((ms: number, fn: () => void) => { setTimeout(fn, ms) })
  const hedgeMs = o.hedgeMs ?? HEDGE_MS

  /** one tier's servers asked together; a slow one is a hit marked slow, a failure or an empty answer is none */
  const ask = async (from: 'docs' | 'server', tools: OleTool[], query: string, signal?: AbortSignal, quick?: boolean): Promise<FoundHit[]> => {
    const asked = tools.flatMap(t => { const a = searchArgs(t, query); return a ? [{ t, argsJson: JSON.stringify(a) }] : [] }).slice(0, HITS_MAX)
    const got = await Promise.all(asked.map(async ({ t, argsJson }): Promise<FoundHit | null> => {
      const opts = { ...(signal ? { signal } : {}), ...(quick ? { quick } : {}) }
      const result = await o.live.call(t.name, argsJson, Object.keys(opts).length ? opts : undefined)
      const hit = { from, name: t.name, argsJson, server: t.serverName, tool: t.tool }
      if (result === SLOW_RESULT) return { ...hit, result: '', slow: true }
      return usable(result) ? { ...hit, result } : null
    }))
    return got.filter((h): h is FoundHit => !!h)
  }

  return {
    async find({ kind, query, signal, quick }) {
      const q = clean(query)
      if (!q || !LOOKUP_KINDS.includes(kind)) return { kind, query: q, hits: [] }
      const key = `${kind}\0${q}`
      const kept = found.get(key)
      if (kept) { count('cached'); return { ...kept, cached: true } }
      const at = now()
      recent = recent.filter(t => at - t < 60_000)
      if (recent.length >= max) { count('dropped'); return { kind, query: q, hits: [], dropped: true } }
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
      const docsOk = kind !== 'person' && kind !== 'competitor'
      // 2. the local search index over docs and release notes: no network
      if (!hits.length && docsOk) {
        try {
          hits = (o.index?.()?.search(q, HITS_MAX) ?? []).map(h => ({ from: 'index' as const, name: h.name, argsJson: JSON.stringify(h.args), server: h.server, tool: h.tool, result: h.text }))
        } catch { hits = [] }
      }
      // 4. (asked below) the servers' own searches, only those allowed to get names (#86, #91), the kind's own first
      const servers = live.filter(t => mayGetNames(t) && !DOCS.test(t.tool))
      const own = SERVER_FOR[kind]
      const ordered = own ? [...servers.filter(t => own.test(t.tool)), ...servers.filter(t => !own.test(t.tool))] : servers
      const askServers = (): Promise<FoundHit[]> => ordered.length ? ask('server', ordered, q, signal, quick) : Promise.resolve([])
      let early: Promise<FoundHit[]> | null = null
      // 3. docs and product notes, never with a name in the query; never for a person or a competitor. Only docs and
      // release-notes tools (docsIndex.ts: never one that may get names or says customer data); what they answer is
      // kept for this call only, like every lookup
      if (!hits.length && docsOk) {
        const docs = live.filter(t => SEARCH.test(t.tool) && docsSourceKindOf(t) !== null)
        const dq = docsQuery(q, o.names(), o.productTerms?.() ?? new Set())
        if (docs.length && dq) {
          const asking = ask('docs', docs, dq, signal, quick)
          // docs slower than the head start (#198): the servers are asked now, beside them, not after the docs' timeout
          const first = await Promise.race([asking.then(h => ({ h })), new Promise<null>(resolve => after(hedgeMs, () => resolve(null)))])
          if (first === null) { early = askServers(); early.catch(() => {}) }
          hits = first?.h ?? await asking
        }
      }
      // 4. only when nothing above answered, as before; a search started early is used, never asked twice
      if (!hits.some(h => !h.slow)) hits = [...hits, ...await (early ?? askServers())]
      const answered = hits.find(h => !h.slow)
      if (answered) tier(answered.from)
      else if (hits.length) tier('slow')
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
