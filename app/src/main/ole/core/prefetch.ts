// Ole: the call's local store (#198). When a briefing with a matched record is built (before the call, or on Refresh
// briefing), what the call is likely to need is fetched once and kept: Prepare's own lookups, then narrow reads of
// the record's account summary, contacts, opportunity, POC tracker, call briefs, open commitments, risks and
// competitors, and linked docs, from the tools the servers already offer. During the call bullets, Go deeper and the
// chat read this first (the prompt carries it, and a lookup it can answer never reaches a server; liveLookup.ts).
import type { LocalEntry, LocalStore, OleTool } from './types'
import { isLiveTool } from './tools'
import { callKey } from './callKey'
import type { SourceCall } from './meetingSource'

/** what a prefetched record is about, in the order the store lists them */
export const PREFETCH_KINDS = [
  { kind: 'account', label: 'Account', test: /account_(?:summary|details?|health|overview)|^get_account$/i },
  { kind: 'contacts', label: 'Contacts', test: /contact/i },
  { kind: 'opportunity', label: 'Opportunity', test: /opportunit|deal/i },
  { kind: 'poc', label: 'POC tracker and criteria', test: /poc|tracker|criteria/i },
  { kind: 'calls', label: 'Last calls', test: /call_brief|interactions|meeting_notes|call_notes|zoom_note/i },
  { kind: 'commitments', label: 'Open commitments', test: /action_item|commitment|todo|follow_?up/i },
  { kind: 'risks', label: 'Risks and competitors', test: /risk|competit|win_loss/i },
  { kind: 'docs', label: 'Linked docs', test: /document|technical_details|product_notes?/i },
] as const
export type PrefetchKind = (typeof PREFETCH_KINDS)[number]['kind']

/** requests the prefetch may make after Prepare's own */
export const PREFETCH_MAX = 10
/** each prefetch request may take this long; the briefing is already shown, so nothing waits on it */
export const PREFETCH_TIMEOUT_MS = 8_000
/** one record's result in the prompt is cut to this */
export const LOCAL_ENTRY_CAP = 1500
/** the whole local section of a prompt is cut to this */
export const LOCAL_CAP = 12_000

/** open-ended reads (a search, a query) are never prefetched: only one record's own data is */
const OPEN_ENDED = /^(?:search|find|lookup|query)[_-]/i
/** too large to keep for a whole call */
const TOO_BIG = /transcript|recording/i

export const kindOf = (tool: string): PrefetchKind | null => PREFETCH_KINDS.find(k => k.test.test(tool))?.kind ?? null

const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '')
const singular = (k: string) => k.replace(/ies$/, 'y').replace(/s$/, '')
/** an argument name that picks one record: account_id, opportunityId, company_name */
const ID_LIKE = (k: string) => /[_-]ids?$/i.test(k) || /[a-z0-9]I[dD]s?$/.test(k) || ['accountname', 'companyname', 'customername', 'company', 'domain'].includes(norm(k))
const primitive = (v: unknown): v is string | number => (typeof v === 'string' && v.trim().length > 0 && v.length <= 200) || (typeof v === 'number' && Number.isFinite(v))

/**
 * The record ids the briefing's lookups used or returned (#198), by normalized name (accountid, opportunityid): the
 * arguments Prepare passed first, then fields of the results (a nested `account: { id }` reads as accountid; only the
 * first element of a list, the record a result leads with). The first value seen for a name wins.
 */
export function knownIds(entries: ReadonlyArray<Pick<LocalEntry, 'args' | 'result'>>): Map<string, string | number> {
  const known = new Map<string, string | number>()
  const put = (key: string, v: unknown) => { const k = norm(key); if (ID_LIKE(key) && primitive(v) && !known.has(k)) known.set(k, v) }
  for (const e of entries) for (const [k, v] of Object.entries(e.args ?? {})) put(k, v)
  const walk = (v: unknown, parent: string, depth: number) => {
    if (depth > 3 || !v || typeof v !== 'object') return
    if (Array.isArray(v)) { walk(v[0], parent, depth + 1); return }
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const n = norm(k)
      if (n === 'id') { if (parent) put(`${singular(parent)}_id`, x) }
      else if (primitive(x)) put(k, x)
      else walk(x, n, depth + 1)
    }
  }
  for (const e of entries) {
    let parsed: unknown
    try { parsed = JSON.parse(e.result) } catch { continue }
    walk(parsed, '', 0)
  }
  return known
}

type Schema = { properties?: Record<string, { type?: unknown }>; required?: unknown }

/**
 * The prefetch requests (#198): a lookup-style tool of a known kind whose required arguments all come from the known
 * ids, with every optional id-like argument filled too, so each request reads one record's data. A tool that would
 * run with no argument at all (everything of every account) is never asked; nor is one already in `have`.
 */
export function planPrefetch(tools: readonly OleTool[], known: ReadonlyMap<string, string | number>, have: ReadonlySet<string>, max = PREFETCH_MAX): Array<{ tool: OleTool; args: Record<string, unknown> }> {
  const out: Array<{ tool: OleTool; args: Record<string, unknown>; order: number }> = []
  const keys = new Set(have)
  for (const tool of tools) {
    if (!isLiveTool(tool) || OPEN_ENDED.test(tool.tool) || TOO_BIG.test(tool.tool)) continue
    const kind = kindOf(tool.tool)
    if (!kind) continue
    const schema = tool.parameters as Schema
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {}
    const required = Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : []
    const args: Record<string, unknown> = {}
    const fill = (name: string): boolean => {
      const v = known.get(norm(name))
      if (v === undefined) return false
      const type = props[name]?.type
      args[name] = type === 'string' ? String(v) : type === 'number' || type === 'integer' ? (typeof v === 'number' ? v : Number(v)) : v
      return !(typeof args[name] === 'number' && !Number.isFinite(args[name] as number))
    }
    if (!required.every(fill)) continue
    for (const name of Object.keys(props)) if (!(name in args) && ID_LIKE(name)) fill(name)
    if (!Object.keys(args).length) continue
    const key = callKey(tool.name, args)
    if (keys.has(key)) continue
    keys.add(key)
    out.push({ tool, args, order: PREFETCH_KINDS.findIndex(k => k.kind === kind) })
  }
  return out.sort((a, b) => a.order - b.order).slice(0, max).map(({ tool, args }) => ({ tool, args }))
}

/** a result worth keeping: not a failure, not empty */
export const usable = (result: string) => !!result.trim() && !/^error:/i.test(result.trim()) && result.trim() !== '(empty result)'

/**
 * The call's local store (#198): Prepare's own lookups (`seed`), then the planned prefetch, all requests at once,
 * each with its own timeout. A failed or slow request is left out; nothing throws.
 */
export async function buildLocalStore(o: { tools: readonly OleTool[]; call: SourceCall; seed: LocalEntry[]; now: () => number; timeoutMs?: number; max?: number }): Promise<LocalStore> {
  const started = o.now()
  const entries: LocalEntry[] = []
  const have = new Set<string>()
  for (const e of o.seed) {
    const key = callKey(e.name, e.args)
    if (have.has(key) || !usable(e.result)) continue
    have.add(key); entries.push(e)
  }
  const plan = planPrefetch(o.tools, knownIds(entries), have, o.max ?? PREFETCH_MAX)
  const got = await Promise.all(plan.map(async ({ tool, args }) => {
    try {
      const result = await o.call(tool.name, JSON.stringify(args), { timeoutMs: o.timeoutMs ?? PREFETCH_TIMEOUT_MS })
      return usable(result) ? { name: tool.name, server: tool.serverName, tool: tool.tool, args, result, at: o.now() } : null
    } catch { return null }
  }))
  const kept = got.filter((e): e is LocalEntry => !!e)
  return { builtAt: o.now(), entries: [...entries, ...kept], prefetch: { calls: plan.length, kept: kept.length, ms: Math.max(0, o.now() - started) } }
}

/** the store's answer to one lookup (same tool, same arguments as callKey compares them); undefined on a miss */
export function fromStore(store: LocalStore | null | undefined, name: string, args: unknown): string | undefined {
  if (!store) return undefined
  const key = callKey(name, args)
  return store.entries.find(e => callKey(e.name, e.args) === key)?.result
}

const clip = (s: string, n: number) => s.length <= n ? s : `${s.slice(0, n)}\n[truncated]`
const argLine = (args: Record<string, unknown>) => Object.entries(args).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ')

/**
 * The store as a prompt section (#198): the records of a known kind, grouped in PREFETCH_KINDS order, each result cut
 * to LOCAL_ENTRY_CAP and the whole to LOCAL_CAP. It changes only when the briefing does, so prompt caching covers it.
 * '' when there is nothing to show.
 */
export function localRecordsText(store: LocalStore | null | undefined, cap = LOCAL_CAP): string {
  if (!store?.entries.length) return ''
  const shown = store.entries.map(e => ({ e, kind: kindOf(e.tool) })).filter(x => x.kind)
    .sort((a, b) => PREFETCH_KINDS.findIndex(k => k.kind === a.kind) - PREFETCH_KINDS.findIndex(k => k.kind === b.kind))
  if (!shown.length) return ''
  let out = ''
  for (const { e, kind } of shown) {
    const label = PREFETCH_KINDS.find(k => k.kind === kind)!.label
    const block = `### ${label}: ${e.tool.replace(/_/g, ' ')} from ${e.server}${Object.keys(e.args).length ? ` (${argLine(e.args)})` : ''}\n${clip(e.result.trim(), LOCAL_ENTRY_CAP)}\n\n`
    if (out.length + block.length > cap) break
    out += block
  }
  return out.trim()
}

/** the heading the local records go under in a prompt; their facts are cited by the record named in each block */
export const LOCAL_HEADING = 'Local records for this call (fetched with the briefing; cite the record each fact came from, never this heading)'
