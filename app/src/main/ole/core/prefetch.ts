// Ole: the call's local store (#198). When a briefing with a matched record is built (before the call, or on Refresh
// briefing), what the call is likely to need is fetched once and kept: Prepare's own lookups, then narrow reads of
// the meeting's organization, people and topics from whatever the configured MCP servers offer. Nothing here knows a
// server or its record shapes: a tool is read when it is a lookup-style read (#15) whose arguments can all be filled
// with the ids Prepare's own lookups used or got back, so each request reads one record's data. Tools the server's
// own warm-up prompt names come first (#15). During the call bullets, Go deeper and the chat read this first (the
// prompt carries it, and a lookup it can answer never reaches a server; liveLookup.ts).
import type { LocalEntry, LocalStore, OleTool } from './types'
import { isLiveTool } from './tools'
import { exactKey } from './callKey'
import { mayGetNames } from './enrich'
import { mentions } from './anonymize'
import { isRecordTool } from './bullets'
import type { SourceCall } from './meetingSource'

/**
 * What a kept record is, from the tool's own classification and nothing about a particular server: 'record' for a
 * lookup of one organization's or person's records (the #57 rule live bullets already use), 'reference' otherwise.
 */
export type RecordKind = 'record' | 'reference'
export const recordKindOf = (tool: string): RecordKind => isRecordTool({ tool }) ? 'record' : 'reference'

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

const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '')
const singular = (k: string) => k.replace(/ies$/, 'y').replace(/s$/, '')
/** an argument that picks one record by its id: account_id, opportunityId */
const ID_ARG = (k: string) => /[_-]ids?$/i.test(k) || /[a-z0-9]I[dD]s?$/.test(k)
/** an argument that picks one record by its name or domain: these carry a name, so they pass the names gate (#86, #91) */
const NAME_ARG = (k: string) => ['accountname', 'companyname', 'customername', 'company', 'organization', 'organizationname', 'orgname', 'org', 'domain'].includes(norm(k))
const ID_LIKE = (k: string) => ID_ARG(k) || NAME_ARG(k)
const primitive = (v: unknown): v is string | number => (typeof v === 'string' && v.trim().length > 0 && v.length <= 200) || (typeof v === 'number' && Number.isFinite(v))

/**
 * The record ids the briefing's lookups used or returned (#198), by normalized name (accountid, opportunityid): the
 * arguments Prepare passed first, then fields of the results (a nested `account: { id }` reads as accountid; only the
 * first element of a list, the record a result leads with). The first value seen for a name on a server wins. Each
 * value keeps the server it came from: an id is only ever sent back to that server (planPrefetch).
 */
export type KnownIds = Map<string, Array<{ value: string | number; serverId: string | undefined }>>
export function knownIds(entries: ReadonlyArray<Pick<LocalEntry, 'args' | 'result' | 'serverId'>>): KnownIds {
  const known: KnownIds = new Map()
  let serverId: string | undefined
  const put = (key: string, v: unknown) => {
    const k = norm(key)
    if (!ID_LIKE(key) || !primitive(v)) return
    const list = known.get(k) ?? []
    if (!list.some(x => x.serverId === serverId)) { list.push({ value: v, serverId }); known.set(k, list) }
  }
  for (const e of entries) { serverId = e.serverId; for (const [k, v] of Object.entries(e.args ?? {})) put(k, v) }
  // from results only ids: a name or domain in a result may be any organization's (a competitor, a partner)
  const putId = (key: string, v: unknown) => { if (ID_ARG(key)) put(key, v) }
  const walk = (v: unknown, parent: string, depth: number) => {
    if (depth > 3 || !v || typeof v !== 'object') return
    if (Array.isArray(v)) { walk(v[0], parent, depth + 1); return }
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const n = norm(k)
      if (n === 'id') { if (parent) putId(`${singular(parent)}_id`, x) }
      else if (primitive(x)) putId(k, x)
      else walk(x, n, depth + 1)
    }
  }
  for (const e of entries) {
    let parsed: unknown
    try { parsed = JSON.parse(e.result) } catch { continue }
    serverId = e.serverId
    walk(parsed, '', 0)
  }
  return known
}

type Schema = { properties?: Record<string, { type?: unknown }>; required?: unknown }

/**
 * The prefetch requests (#198): a lookup-style read (never a search or a query) whose required arguments all come from the known
 * ids, with every optional id-like argument filled too, so each request reads one record's data. A tool that would
 * run with no argument at all (everything of every account) is never asked; nor is one already in `have`.
 * A name or domain argument goes only to a tool allowed to get names (mayGetNames, the enrich gate, #86, #91), and
 * only when it is the call's matched record (`allowedNames`, the anonymity allowlist, #109): never another
 * organization's name. Without that, the argument is left out, and a tool that requires it is not asked.
 */
export function planPrefetch(tools: readonly OleTool[], known: KnownIds, have: ReadonlySet<string>, max = PREFETCH_MAX, allowedNames: readonly string[] = [],
  /** tools the servers' warm-up prompts name (narrowForPrepare's first list when a prompt names any): asked first */
  preferred: ReadonlySet<string> = new Set()): Array<{ tool: OleTool; args: Record<string, unknown> }> {
  const out: Array<{ tool: OleTool; args: Record<string, unknown>; order: number }> = []
  const keys = new Set(have)
  for (const tool of tools) {
    if (!isLiveTool(tool) || OPEN_ENDED.test(tool.tool) || TOO_BIG.test(tool.tool)) continue
    const schema = tool.parameters as Schema
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {}
    const required = Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : []
    const args: Record<string, unknown> = {}
    const fill = (name: string): boolean => {
      const values = known.get(norm(name)) ?? []
      // an id only goes back to the server that gave it (by its unique id, never its display name: two servers may share
      // one; an id of unknown origin goes nowhere); a name may go to any, through the names gate below
      const v = NAME_ARG(name) ? values[0]?.value : values.find(x => x.serverId !== undefined && x.serverId === tool.serverId)?.value
      if (v === undefined) return false
      if (NAME_ARG(name) && !(mayGetNames(tool) && namesRecord(String(v), allowedNames))) return false
      const type = props[name]?.type
      args[name] = type === 'string' ? String(v) : type === 'number' || type === 'integer' ? (typeof v === 'number' ? v : Number(v)) : v
      return !(typeof args[name] === 'number' && !Number.isFinite(args[name] as number))
    }
    if (!required.every(fill)) continue
    for (const name of Object.keys(props)) if (!(name in args) && ID_LIKE(name)) fill(name)
    if (!Object.keys(args).length) continue
    const key = exactKey(tool.name, args)
    if (keys.has(key)) continue
    keys.add(key)
    out.push({ tool, args, order: preferred.has(tool.name) ? 0 : 1 })
  }
  return out.sort((a, b) => a.order - b.order).slice(0, max).map(({ tool, args }) => ({ tool, args }))
}

/** the value is the matched record's own name (either way round, as anonymize.ts compares names) */
const namesRecord = (value: string, records: readonly string[]) => records.some(r => r.trim() && (mentions(value, r) > 0 || mentions(r, value) > 0))

/** a result worth keeping: not a failure, not empty */
export const usable = (result: string) => !!result.trim() && !/^error:/i.test(result.trim()) && result.trim() !== '(empty result)'

/**
 * The call's local store (#198): Prepare's own lookups (`seed`), then the planned prefetch, all requests at once,
 * each with its own timeout. A failed or slow request is left out; nothing throws.
 */
export async function buildLocalStore(o: { tools: readonly OleTool[]; call: SourceCall; seed: LocalEntry[]; now: () => number; timeoutMs?: number; max?: number
  /** the call's matched record(s) (PreparedContext.records): the only names a prefetch request may carry */
  records?: readonly string[]
  /**
   * what an earlier call kept for this account (accountStore.ts): fresh ones are used as they are and not asked again;
   * stale ones are asked again, and kept only when asking again fails
   */
  kept?: ReadonlyArray<LocalEntry & { fresh: boolean }>
  /** tools the servers' warm-up prompts name, asked first */
  preferred?: ReadonlySet<string> }): Promise<LocalStore> {
  const started = o.now()
  const entries: LocalEntry[] = []
  const have = new Set<string>()
  const kept = o.kept ?? []
  for (const e of [...o.seed, ...kept.filter(k => k.fresh).map(({ fresh: _f, ...e }) => e)]) {
    const key = exactKey(e.name, e.args)
    if (have.has(key) || !usable(e.result)) continue
    have.add(key); entries.push(e)
  }
  const plan = planPrefetch(o.tools, knownIds(entries), have, o.max ?? PREFETCH_MAX, o.records ?? [], o.preferred)
  const got = await Promise.all(plan.map(async ({ tool, args }): Promise<LocalEntry | null> => {
    try {
      const result = await o.call(tool.name, JSON.stringify(args), { timeoutMs: o.timeoutMs ?? PREFETCH_TIMEOUT_MS })
      return usable(result) ? { name: tool.name, server: tool.serverName, serverId: tool.serverId, tool: tool.tool, args, result, at: o.now() } : null
    } catch { return null }
  }))
  const fetched = got.filter((e): e is LocalEntry => !!e)
  for (const e of fetched) have.add(exactKey(e.name, e.args))
  // a stale record not fetched again (not planned, or the request failed) is still better than nothing
  const fallback = kept.filter(k => !k.fresh && !have.has(exactKey(k.name, k.args))).map(({ fresh: _f, ...e }) => e)
  return { builtAt: o.now(), entries: [...entries, ...fetched, ...fallback], prefetch: { calls: plan.length, kept: fetched.length, ms: Math.max(0, o.now() - started) } }
}

/** the store's answer to one lookup (same tool, same arguments, case kept: exactKey); undefined on a miss */
export function fromStore(store: LocalStore | null | undefined, name: string, args: unknown): string | undefined {
  if (!store) return undefined
  const key = exactKey(name, args)
  return store.entries.find(e => exactKey(e.name, e.args) === key)?.result
}

const clip = (s: string, n: number) => s.length <= n ? s : `${s.slice(0, n)}\n[truncated]`
const argLine = (args: Record<string, unknown>) => Object.entries(args).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ')

/**
 * The store as a prompt section (#198): every kept record but open-ended searches, record lookups first, each result
 * cut to LOCAL_ENTRY_CAP and the whole to LOCAL_CAP. It changes only when the briefing does, so prompt caching covers
 * it. '' when there is nothing to show.
 */
export function localRecordsText(store: LocalStore | null | undefined, cap = LOCAL_CAP): string {
  if (!store?.entries.length) return ''
  const shown = store.entries.filter(e => !OPEN_ENDED.test(e.tool))
    .map((e, i) => ({ e, order: recordKindOf(e.tool) === 'record' ? 0 : 1, i })).sort((a, b) => a.order - b.order || a.i - b.i)
  let out = ''
  for (const { e } of shown) {
    const block = `### ${e.tool.replace(/_/g, ' ')} from ${e.server}${Object.keys(e.args).length ? ` (${argLine(e.args)})` : ''}\n${clip(e.result.trim(), LOCAL_ENTRY_CAP)}\n\n`
    if (out.length + block.length > cap) break
    out += block
  }
  return out.trim()
}

/** the heading the local records go under in a prompt; their facts are cited by the record named in each block */
export const LOCAL_HEADING = 'Local records for this call (fetched with the briefing; cite the record each fact came from, never this heading)'

/**
 * A tool call that also hands every usable result to the run that asked for it (#198): the receiving buffer is read
 * when the call starts, never when it ends, so a slow result from one Prepare never lands in a later one's store.
 */
export function capturing(call: SourceCall, current: () => LocalEntry[] | null, toolOf: (name: string) => Pick<OleTool, 'serverName' | 'serverId' | 'tool'> | undefined, now: () => number): SourceCall {
  return async (name, argsJson, opts) => {
    const into = current()
    const result = await call(name, argsJson, opts)
    if (into && usable(result)) {
      const t = toolOf(name)
      let args: unknown = null
      try { args = argsJson?.trim() ? JSON.parse(argsJson) : {} } catch { args = null }
      if (t && args && typeof args === 'object' && !Array.isArray(args)) into.push({ name, server: t.serverName, serverId: t.serverId, tool: t.tool, args: args as Record<string, unknown>, result, at: now() })
    }
    return result
  }
}
