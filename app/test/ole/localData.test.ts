// Ole's local data in the session (#198): the docs index is built on a schedule, only from docs and release-notes tools
// asked requests with no customer data, never from a call's lookups; a shorter "Keep account data for" purges on save;
// the settings of the removed shared knowledge cache are dropped at start. A neutral fake MCP server with both account
// tools and docs tools, and a fake model: no network.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OleHost, OleSettings } from '../../src/main/ole/core/host'
import type { SecretName } from '../../src/main/ole/core/types'
import { createContextDb, type ContextDb } from '../../src/main/ole/core/contextDb'
import { createAccountStore } from '../../src/main/ole/core/accountStore'
import { createDocsIndex } from '../../src/main/ole/core/docsIndex'
import { openDb } from '../../src/main/sqlite'

const served: Array<[string, Record<string, unknown>]> = []
const RESULTS: Record<string, string> = {
  search_docs: 'Okta setup: add the OIDC app, then map groups.',
  list_release_notes: 'Release 2.4.0: rate limiting per route.',
  search_accounts: JSON.stringify([{ id: 'A1', name: 'Example Org' }]),
  list_account_notes: 'Example Org renewal is at risk',
}
vi.mock('../../src/main/ole/core/mcp', async (orig) => {
  const real = await orig<typeof import('../../src/main/ole/core/mcp')>()
  const query = { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
  return { ...real, createMcpClient: () => ({
    listTools: async () => [
      // one server with both kinds: customer records beside product docs
      { name: 'search_accounts', description: 'Search customer accounts', inputSchema: query },
      { name: 'list_account_notes', description: 'Notes on an account', inputSchema: { type: 'object', properties: {} } },
      { name: 'search_docs', description: 'Search the product documentation', inputSchema: query, annotations: { openWorldHint: true } },
      { name: 'list_release_notes', description: 'The latest release notes', inputSchema: { type: 'object', properties: {} }, annotations: { openWorldHint: true } },
    ],
    listPrompts: async () => [], getPrompt: async () => '',
    callTool: async (name: string, args?: Record<string, unknown>) => { served.push([name, args ?? {}]); return RESULTS[name] ?? '' },
  }) }
})
vi.mock('../../src/main/ole/core/openai', async (orig) => ({ ...(await orig<object>()), openaiChat: vi.fn(async () => ({ role: 'assistant', content: '{}' })) }))

const DAY = 24 * 60 * 60_000

function fakeHost(extra: Partial<OleSettings> & Record<string, unknown> = {}) {
  let settings: OleSettings = { oleAssistant: 'openai', oleMcpServers: [{ id: 'src', name: 'Source', url: 'https://source.example/mcp', enabled: true }], oleProductTerms: ['Okta', 'Gateway'], ...extra }
  let now = 100 * DAY
  const later: Array<() => void> = []
  const db: ContextDb = createContextDb({ file: ':memory:', open: (f) => openDb(f), memory: () => openDb(':memory:') })
  const host: OleHost = {
    settings: { get: () => settings, patch: (p) => { settings = { ...settings, ...p }; for (const [k, v] of Object.entries(p)) if (v === undefined) delete (settings as Record<string, unknown>)[k]; return settings } },
    secrets: { read: (n: SecretName) => n === 'openai' ? 'sk-test-123456' : null, write: () => {}, remove: () => {} },
    send: () => {},
    notes: { read: () => '', append: () => {} },
    files: {},
    genericTitle: () => false,
    clock: { now: () => now, after: (_ms, fn) => { later.push(fn) }, every: () => {} },
    log: { warn: () => {} },
    contextDb: db,
  }
  return { host, db, settings: () => settings, runLater: () => { for (const fn of later.splice(0)) fn() }, setNow: (t: number) => { now = t } }
}

beforeEach(() => { served.length = 0 })

describe('the docs index in the session (#198)', () => {
  it('is built at start only from docs and release-notes requests with no customer data, and answers locally', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const f = fakeHost()
    createOleSession(f.host, { checkEveryMs: 0, autoEveryMs: 0 })
    f.runLater()
    await vi.waitFor(() => expect(createDocsIndex({ db: f.db }).search('okta').length).toBeGreaterThan(0))
    // the release notes read with no arguments, the docs search once per product term; never an account tool
    expect(served).toEqual(expect.arrayContaining([['list_release_notes', {}], ['search_docs', { query: 'okta' }], ['search_docs', { query: 'gateway' }]]))
    expect(served.map(([n]) => n)).not.toContain('search_accounts')
    expect(served.map(([n]) => n)).not.toContain('list_account_notes')
    expect(createDocsIndex({ db: f.db }).search('rate limiting')[0]).toMatchObject({ tool: 'list_release_notes' })
    expect(createDocsIndex({ db: f.db }).search('renewal')).toEqual([])
  })

  it('never takes a call lookup: what an account tool returned during use is not in the index', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const f = fakeHost({ oleProductTerms: [] })
    const s = createOleSession(f.host, { checkEveryMs: 0, autoEveryMs: 0 })
    await s.handlers.prepare({ meetingTitle: 'Example Org sync' })
    f.runLater()
    await vi.waitFor(() => expect(served.map(([n]) => n)).toContain('list_release_notes'))
    await new Promise(r => setTimeout(r, 20))
    const index = createDocsIndex({ db: f.db })
    expect(index.search('renewal risk')).toEqual([])
    expect(index.search('Example Org')).toEqual([])
    // no product terms: the docs search is never asked
    expect(served.filter(([n]) => n === 'search_docs')).toEqual([])
  })
})

describe('Keep account data for (#198)', () => {
  it('a shorter retention purges accounts unused past it as soon as it is applied', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const f = fakeHost()
    const accounts = createAccountStore({ db: f.db, now: () => 100 * DAY - 10 * DAY })
    accounts.save('Old Co', [{ name: 'src__list_people', server: 'Source', serverId: 'src', tool: 'list_people', args: { org_id: 'O1' }, result: 'people', at: 0 }], null)
    const s = createOleSession(f.host, { checkEveryMs: 0, autoEveryMs: 0, housekeepingEveryMs: 0 })
    // counted without loading: a load marks the account used
    const kept = () => Number((f.db.get().db.prepare('SELECT COUNT(*) AS n FROM ole_records').get() as { n: number }).n)
    s.applyRetention()
    // 10 days unused, 90 kept: still there
    expect(kept()).toBe(1)
    f.host.settings.patch({ olePrefetchRetentionDays: 7 })
    s.applyRetention()
    expect(kept()).toBe(0)
  })
})

describe('the removed shared knowledge cache (#198)', () => {
  it('its size setting and each server\'s mark are dropped at start; everything else stays', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const f = fakeHost({ oleKnowledgeCacheMb: 300, oleMcpServers: [{ id: 'src', name: 'Source', url: 'https://source.example/mcp', enabled: true, knowledge: true } as never] })
    createOleSession(f.host, { checkEveryMs: 0, autoEveryMs: 0, housekeepingEveryMs: 0 })
    expect(f.settings()).not.toHaveProperty('oleKnowledgeCacheMb')
    expect(f.settings().oleMcpServers).toEqual([{ id: 'src', name: 'Source', url: 'https://source.example/mcp', enabled: true }])
    expect(f.settings().oleProductTerms).toEqual(['Okta', 'Gateway'])
  })
})
