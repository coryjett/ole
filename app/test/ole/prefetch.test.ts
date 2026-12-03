// The call's local store (#198): Prepare's own lookups, then narrow reads of the matched record's data, fetched with
// the briefing; as a prompt section; and read through before any server.
import { describe, expect, it, vi } from 'vitest'
import { buildLocalStore, capturing, fromStore, knownIds, localRecordsText, planPrefetch, recordKindOf, LOCAL_CAP } from '../../src/main/ole/core/prefetch'
import { exactKey } from '../../src/main/ole/core/callKey'
import type { LocalEntry, OleTool } from '../../src/main/ole/core/types'

// a neutral fake server: an organization's profile, its people, its projects, open items, files; nothing any real
// server is known to offer
const tool = (name: string, properties: Record<string, { type: string }> = {}, required: string[] = []): OleTool =>
  ({ name: `src__${name}`, serverId: 'src', serverName: 'Source', tool: name, description: '', parameters: { type: 'object', properties, required } })
const byOrg = (name: string, required = true) => tool(name, { org_id: { type: 'string' } }, required ? ['org_id'] : [])

const TOOLS = [
  tool('search_orgs', { query: { type: 'string' } }, ['query']),
  byOrg('get_org_profile'),
  byOrg('list_people'),
  byOrg('get_project_status'),
  byOrg('list_open_items', false),
  byOrg('get_org_transcript'),
  tool('get_thread', { thread_id: { type: 'string' } }, ['thread_id']),
  tool('list_orgs'),
  tool('create_item', { org_id: { type: 'string' } }, ['org_id']),
]
const seed: LocalEntry[] = [
  { name: 'src__search_orgs', server: 'Source', serverId: 'src', tool: 'search_orgs', args: { query: 'Example Org' }, result: JSON.stringify([{ name: 'Example Org', id: 'O1' }]), at: 0 },
  { name: 'src__get_org_profile', server: 'Source', serverId: 'src', tool: 'get_org_profile', args: { org_id: 'O1' }, result: JSON.stringify({ org: { id: 'O1', name: 'Example Org' }, lastThread: { id: 'T9' } }), at: 0 },
]

describe('prefetch (#198)', () => {
  it('reads the record ids from what Prepare passed and got back', () => {
    const known = knownIds(seed)
    expect(known.get('orgid')).toEqual([{ value: 'O1', serverId: 'src' }])
    // a nested { lastThread: { id } } reads as lastthreadid
    expect(known.get('lastthreadid')).toEqual([{ value: 'T9', serverId: 'src' }])
    // a plain "name" is not an id
    expect(known.has('name')).toBe(false)
  })

  it('plans narrow reads from the ids alone: never a search, a read of everything, a transcript, a write or a repeat', () => {
    const have = new Set([exactKey('src__get_org_profile', { org_id: 'O1' })])
    const plan = planPrefetch(TOOLS, knownIds(seed), have)
    expect(plan.map(p => p.tool.tool)).toEqual(['list_people', 'get_project_status', 'list_open_items'])
    // an optional id argument is filled, so the read is about this record only
    expect(plan.find(p => p.tool.tool === 'list_open_items')!.args).toEqual({ org_id: 'O1' })
    // get_thread needs thread_id, which nothing gave as such: not asked
    expect(plan.some(p => p.tool.tool === 'get_thread')).toBe(false)
    expect(planPrefetch(TOOLS, knownIds(seed), have, 2)).toHaveLength(2)
    // the tools a server's warm-up prompt names go first
    expect(planPrefetch(TOOLS, knownIds(seed), have, 10, [], new Set(['src__list_open_items']))[0].tool.tool).toBe('list_open_items')
  })

  it('a name or domain goes only to a tool allowed to get names, and only when it is the matched record', () => {
    const byName = (name: string, extra: Partial<OleTool> = {}) => ({ ...tool(name, { company_name: { type: 'string' } }, ['company_name']), ...extra })
    const entries: LocalEntry[] = [
      { name: 'src__search_orgs', server: 'Source', tool: 'search_orgs', args: { company_name: 'Acme Corp' }, result: JSON.stringify({ other: { company: 'Globex' } }), at: 0 },
    ]
    const known = knownIds(entries)
    expect(known.get('companyname')?.[0].value).toBe('Acme Corp')
    // a name in a result is never taken: it may be any organization's
    expect(known.has('company')).toBe(false)
    const tools = [byName('list_people', { openWorld: false }), byName('get_project_status', { openWorld: true }), byName('get_doc_page', { description: 'Search the public documentation' })]
    expect(planPrefetch(tools, known, new Set(), 10, ['Acme Corp']).map(p => p.tool.tool)).toEqual(['list_people'])
    // not the call's record: nothing carries it
    expect(planPrefetch(tools, known, new Set(), 10, ['Initech'])).toEqual([])
    expect(planPrefetch(tools, known, new Set(), 10)).toEqual([])
  })

  it('an id one server gave is only ever sent back to that server, by its unique id, even when two share a name', () => {
    const fromA: LocalEntry[] = [{ name: 'a__search_orgs', server: 'Records', serverId: 'a', tool: 'search_orgs', args: { query: 'x' }, result: JSON.stringify({ org: { id: 'A-7' } }), at: 0 }]
    // both servers are shown as "Records"
    const onA = { ...tool('get_org_profile', { org_id: { type: 'string' } }, ['org_id']), name: 'a__get_org_profile', serverId: 'a', serverName: 'Records' }
    const onB = { ...tool('get_org_profile', { org_id: { type: 'string' } }, ['org_id']), name: 'b__get_org_profile', serverId: 'b', serverName: 'Records' }
    const plan = planPrefetch([onA, onB], knownIds(fromA), new Set())
    expect(plan.map(p => [p.tool.name, p.args])).toEqual([['a__get_org_profile', { org_id: 'A-7' }]])
    const both = knownIds([...fromA, { name: 'b__search_orgs', server: 'Records', serverId: 'b', tool: 'search_orgs', args: { query: 'x' }, result: JSON.stringify({ org: { id: 'B-1' } }), at: 0 }])
    expect(planPrefetch([onA, onB], both, new Set()).map(p => p.args.org_id)).toEqual(['A-7', 'B-1'])
    // an id of unknown origin (a record kept before server ids were saved) goes nowhere
    const unknown = knownIds([{ ...fromA[0], serverId: undefined }])
    expect(planPrefetch([onA, onB], unknown, new Set())).toEqual([])
  })

  it('a slow result from one Prepare never lands in a later one\'s store', async () => {
    let release!: (v: string) => void
    const call = vi.fn((name: string) => name === 'src__slow' ? new Promise<string>(r => { release = r }) : Promise.resolve(`${name} result`))
    let current: LocalEntry[] | null = []
    const first = current
    const wrapped = capturing(call, () => current, n => ({ serverName: 'Source', serverId: 'src', tool: n.replace('src__', '') }), () => 0)
    const slow = wrapped('src__slow', '{}')
    // a new Prepare starts before the slow result comes back
    const second: LocalEntry[] = []
    current = second
    await wrapped('src__fast', '{}')
    release('slow result')
    await slow
    expect(second.map(e => e.tool)).toEqual(['fast'])
    expect(first.map(e => e.tool)).toEqual(['slow'])
    current = null
    await wrapped('src__fast', '{}')
    expect(second).toHaveLength(1)
  })

  it('builds the store from the seed and the prefetch, in parallel, leaving out failures and empty results', async () => {
    let t = 1000
    const running: string[] = []
    const call = vi.fn(async (name: string, _args: string, opts?: { timeoutMs?: number }) => {
      running.push(name); expect(opts?.timeoutMs).toBeGreaterThan(0)
      await Promise.resolve()
      t += 10
      if (name.endsWith('list_people')) return 'error: the server timed out'
      if (name.endsWith('list_open_items')) return ''
      return `${name} data`
    })
    const store = await buildLocalStore({ tools: TOOLS, call, seed, now: () => t })
    // all requests started before any finished
    expect(running).toHaveLength(3)
    expect(store.entries.map(e => e.tool)).toEqual(['search_orgs', 'get_org_profile', 'get_project_status'])
    expect(store.prefetch).toEqual({ calls: 3, kept: 1, ms: 30 })
    expect(fromStore(store, 'src__get_project_status', { org_id: ' O1 ' })).toBe('src__get_project_status data')
    // case is kept: o1 is another record
    expect(fromStore(store, 'src__get_project_status', { org_id: 'o1' })).toBeUndefined()
    expect(fromStore(store, 'src__get_project_status', { org_id: 'B2' })).toBeUndefined()
  })

  it('a prompt section of every kept read but searches, record lookups first, capped', () => {
    const store = { builtAt: 0, prefetch: { calls: 0, kept: 0, ms: 0 }, entries: [
      { name: 'src__get_release_info', server: 'Source', tool: 'get_release_info', args: { v: '2' }, result: 'Release 2', at: 0 },
      { name: 'src__search_orgs', server: 'Source', tool: 'search_orgs', args: { query: 'Example' }, result: 'Example', at: 0 },
      { name: 'src__get_customer_profile', server: 'Source', tool: 'get_customer_profile', args: { org_id: 'O1' }, result: 'x'.repeat(5000), at: 0 },
    ] }
    const text = localRecordsText(store)
    // a record lookup (#57's own rule) before reference reads
    expect(recordKindOf('get_customer_profile')).toBe('record')
    expect(recordKindOf('get_release_info')).toBe('reference')
    expect(text.indexOf('get customer profile')).toBeLessThan(text.indexOf('get release info'))
    expect(text).toContain('get customer profile from Source (org_id: O1)')
    expect(text).not.toContain('search orgs')
    expect(text).toContain('[truncated]')
    expect(localRecordsText(store, 200)).toBe('')
    expect(localRecordsText(null)).toBe('')
    expect(text.length).toBeLessThanOrEqual(LOCAL_CAP)
  })
})
