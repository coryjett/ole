// The call's local store (#198): Prepare's own lookups, then narrow reads of the matched record's data, fetched with
// the briefing; as a prompt section; and read through before any server.
import { describe, expect, it, vi } from 'vitest'
import { buildLocalStore, fromStore, kindOf, knownIds, localRecordsText, planPrefetch, LOCAL_CAP } from '../../src/main/ole/core/prefetch'
import type { LocalEntry, OleTool } from '../../src/main/ole/core/types'

const tool = (name: string, properties: Record<string, { type: string }> = {}, required: string[] = []): OleTool =>
  ({ name: `crm__${name}`, serverId: 'crm', serverName: 'CRM', tool: name, description: '', parameters: { type: 'object', properties, required } })
const byAccount = (name: string, required = true) => tool(name, { account_id: { type: 'string' } }, required ? ['account_id'] : [])

const TOOLS = [
  tool('search_accounts', { query: { type: 'string' } }, ['query']),
  byAccount('get_account_summary'),
  byAccount('get_contacts'),
  byAccount('get_opportunities'),
  byAccount('get_poc_tracker'),
  byAccount('get_action_items', false),
  byAccount('get_competitive_analysis'),
  byAccount('list_account_documents'),
  byAccount('get_call_transcript'),
  tool('get_call_brief', { call_id: { type: 'string' } }, ['call_id']),
  tool('list_accounts'),
  tool('create_note', { account_id: { type: 'string' } }, ['account_id']),
]
const seed: LocalEntry[] = [
  { name: 'crm__search_accounts', server: 'CRM', tool: 'search_accounts', args: { query: 'Acme' }, result: JSON.stringify([{ name: 'Acme', id: 'A1' }]), at: 0 },
  { name: 'crm__get_account_summary', server: 'CRM', tool: 'get_account_summary', args: { account_id: 'A1' }, result: JSON.stringify({ account: { id: 'A1', name: 'Acme' }, lastCall: { id: 'C9' } }), at: 0 },
]

describe('prefetch (#198)', () => {
  it('reads the record ids from what Prepare passed and got back', () => {
    const known = knownIds(seed)
    expect(known.get('accountid')).toBe('A1')
    // a nested { lastCall: { id } } reads as lastcallid
    expect(known.get('lastcallid')).toBe('C9')
    // a plain "name" is not an id
    expect(known.has('name')).toBe(false)
  })

  it('plans one narrow read per kind: never a search, a list of everything, a transcript, a write or a repeat', () => {
    const have = new Set(['crm__get_account_summary {"account_id":"a1"}'])
    const plan = planPrefetch(TOOLS, knownIds(seed), have)
    expect(plan.map(p => p.tool.tool)).toEqual(['get_contacts', 'get_opportunities', 'get_poc_tracker', 'get_action_items', 'get_competitive_analysis', 'list_account_documents'])
    // an optional id argument is filled, so the read is about this record only
    expect(plan.find(p => p.tool.tool === 'get_action_items')!.args).toEqual({ account_id: 'A1' })
    // get_call_brief needs call_id, which nothing gave: not asked
    expect(plan.some(p => p.tool.tool === 'get_call_brief')).toBe(false)
    expect(planPrefetch(TOOLS, knownIds(seed), have, 2)).toHaveLength(2)
  })

  it('builds the store from the seed and the prefetch, in parallel, leaving out failures and empty results', async () => {
    let t = 1000
    const running: string[] = []
    const call = vi.fn(async (name: string, _args: string, opts?: { timeoutMs?: number }) => {
      running.push(name); expect(opts?.timeoutMs).toBeGreaterThan(0)
      await Promise.resolve()
      t += 10
      if (name.endsWith('get_contacts')) return 'error: the server timed out'
      if (name.endsWith('get_poc_tracker')) return ''
      return `${name} data`
    })
    const store = await buildLocalStore({ tools: TOOLS, call, seed, now: () => t })
    // all requests started before any finished
    expect(running).toHaveLength(6)
    expect(store.entries.map(e => e.tool)).toEqual(['search_accounts', 'get_account_summary', 'get_opportunities', 'get_action_items', 'get_competitive_analysis', 'list_account_documents'])
    expect(store.prefetch).toEqual({ calls: 6, kept: 4, ms: 60 })
    expect(fromStore(store, 'crm__get_opportunities', { account_id: 'a1' })).toBe('crm__get_opportunities data')
    expect(fromStore(store, 'crm__get_opportunities', { account_id: 'B2' })).toBeUndefined()
  })

  it('a prompt section of the known kinds, in order, capped', () => {
    const store = { builtAt: 0, prefetch: { calls: 0, kept: 0, ms: 0 }, entries: [
      { name: 'crm__get_opportunities', server: 'CRM', tool: 'get_opportunities', args: { account_id: 'A1' }, result: 'Renewal in March', at: 0 },
      { name: 'crm__search_accounts', server: 'CRM', tool: 'search_accounts', args: { query: 'Acme' }, result: 'Acme', at: 0 },
      { name: 'crm__get_account_summary', server: 'CRM', tool: 'get_account_summary', args: { account_id: 'A1' }, result: 'x'.repeat(5000), at: 0 },
    ] }
    const text = localRecordsText(store)
    expect(text.indexOf('### Account')).toBeLessThan(text.indexOf('### Opportunity'))
    expect(text).toContain('get opportunities from CRM (account_id: A1)')
    expect(text).not.toContain('search accounts')
    expect(text).toContain('[truncated]')
    expect(localRecordsText(store, 200)).toBe('')
    expect(localRecordsText(null)).toBe('')
    expect(text.length).toBeLessThanOrEqual(LOCAL_CAP)
    expect(kindOf('get_poc_tracker')).toBe('poc')
    expect(kindOf('list_account_documents')).toBe('docs')
  })
})
