// Ole's context database (#198): prefetched records per account (reuse, stale-only refresh, 90-day purge), the shared
// knowledge cache (allowlist, per-kind freshness, LRU by size) and its search index; encrypted on disk (#201), nothing
// written when the opener says no (an unencrypted run). In-memory and temp-file SQLite only, no network.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContextDb } from '../../src/main/ole/core/contextDb'
import { fileKind, openDb as openSqlite } from '../../src/main/sqlite'
import { createAccountStore, FRESH_MS, retentionDaysOf } from '../../src/main/ole/core/accountStore'
import { createKnowledgeCache, createKnowledgeIndex, knowledgeKindOf, knowledgeServers, KNOWLEDGE_FRESH_MS } from '../../src/main/ole/core/knowledge'
import { buildLocalStore } from '../../src/main/ole/core/prefetch'
import { createLiveLookup } from '../../src/main/ole/core/liveLookup'
import type { LocalEntry, OleTool } from '../../src/main/ole/core/types'

const DAY = 24 * 60 * 60_000
let dirs: string[] = []
// every database a test opens, closed before its folder is removed (Windows refuses to delete an open file)
let opened: { close(): void }[] = []
const openDb = (o: Omit<Parameters<typeof createContextDb>[0], 'memory'>) => { const d = createContextDb({ memory: () => openSqlite(':memory:'), ...o }); opened.push(d); return d }
afterEach(() => {
  for (const d of opened) try { d.close() } catch { /* already closed */ }
  opened = []
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  dirs = []
})
const plainOpener = (f: string) => openSqlite(f)
const tempFile = () => { const d = mkdtempSync(join(tmpdir(), 'ole-ctx-')); dirs.push(d); return join(d, 'ole-context.db') }

const entry = (tool: string, account = 'A1', at = 0): LocalEntry => ({ name: `src__${tool}`, server: 'Source', serverId: 'src', tool, args: { org_id: account }, result: `${tool} for ${account}`, at })
const tool = (name: string, extra: Partial<OleTool> = {}): OleTool => ({ name: `${extra.serverId ?? 'src'}__${name}`, serverId: 'src', serverName: 'Source', tool: name, description: '', parameters: { type: 'object', properties: { org_id: { type: 'string' } }, required: ['org_id'] }, ...extra })

describe('prefetched records per account (#198)', () => {
  it('are reused by the next call with that account, and only stale ones are fetched again', async () => {
    let now = 1_000_000
    const db = openDb({ file: ':memory:', open: plainOpener })
    const accounts = createAccountStore({ db, now: () => now })
    accounts.save('Acme Corp', [entry('list_people', 'A1', now), entry('get_project_status', 'A1', now - FRESH_MS - 1)], null)
    now += 60_000
    // another call, same account (any case or spacing)
    const kept = accounts.load('  acme   corp ')
    expect(kept.map(e => [e.tool, e.fresh])).toEqual([['list_people', true], ['get_project_status', false]])
    const call = vi.fn(async (name: string) => `${name} fresh`)
    const seed: LocalEntry[] = [{ name: 'src__search_orgs', server: 'Source', serverId: 'src', tool: 'search_orgs', args: { query: 'Acme' }, result: '[{"org":{"id":"A1"}}]', at: now }]
    const store = await buildLocalStore({ tools: [tool('list_people'), tool('get_project_status')], call, seed, now: () => now, kept })
    // the fresh contacts came from the store; the stale opportunity was fetched again
    expect(call.mock.calls.map(c => c[0])).toEqual(['src__get_project_status'])
    expect(store.entries.find(e => e.tool === 'list_people')!.result).toBe('list_people for A1')
    expect(store.entries.find(e => e.tool === 'get_project_status')!.result).toBe('src__get_project_status fresh')
  })

  it('a stale record whose refetch fails is still better than nothing', async () => {
    const kept = [{ ...entry('get_project_status'), fresh: false }]
    const store = await buildLocalStore({ tools: [tool('get_project_status')], call: async () => 'error: timed out', seed: [entry('get_org_profile')], now: () => 5, kept })
    expect(store.entries.map(e => e.tool)).toContain('get_project_status')
  })

  it('an account unused for the retention window loses its records; a recently used one keeps them', () => {
    let now = 0
    const db = openDb({ file: ':memory:', open: plainOpener })
    const accounts = createAccountStore({ db, now: () => now })
    accounts.save('Old Co', [entry('list_people', 'O1')], null)
    now = 80 * DAY
    accounts.save('New Co', [entry('list_people', 'N1')], 'm1')
    now = 91 * DAY
    expect(accounts.purge(retentionDaysOf({}))).toBe(1)
    expect(accounts.load('Old Co')).toEqual([])
    expect(accounts.load('New Co')).toHaveLength(1)
    // briefings, notes and transcripts are not in this database at all; the setting is clamped
    expect(retentionDaysOf({ olePrefetchRetentionDays: 0 })).toBe(1)
    expect(retentionDaysOf({ olePrefetchRetentionDays: 30 })).toBe(30)
  })

  it('nothing is written when the opener says no (an unencrypted run), and one line says so', () => {
    const file = tempFile()
    const log = vi.fn()
    const db = openDb({ file, open: () => null, log })
    const accounts = createAccountStore({ db, now: () => 0 })
    accounts.save('Acme', [entry('list_people')], null)
    expect(accounts.load('Acme')).toEqual([])
    expect(existsSync(file)).toBe(false)
    accounts.save('Acme', [entry('list_people')], null)
    expect(log).toHaveBeenCalledTimes(1)
    expect(accounts.purge(90)).toBe(0)
  })

  it('records are written to the file when the opener gives one', () => {
    const file = tempFile()
    const accounts = createAccountStore({ db: openDb({ file, open: plainOpener }), now: () => 0 })
    accounts.save('Acme', [entry('list_people')], 'm1')
    const again = createAccountStore({ db: openDb({ file, open: plainOpener }), now: () => 1 })
    expect(again.load('Acme').map(e => e.result)).toEqual(['list_people for A1'])
  })
})

describe('the shared knowledge cache (#198)', () => {
  const docs = tool('search_docs', { serverId: 'docs', serverName: 'Docs', description: 'Search the public product documentation', openWorld: true, parameters: { type: 'object', properties: { query: { type: 'string' } } } })
  const ghIssues = tool('search_issues', { serverId: 'docs', serverName: 'Docs', description: 'Search GitHub issues', openWorld: true })
  const tickets = tool('search_issues', { serverId: 'support', serverName: 'Support', description: 'Search support issues reported by customers', openWorld: true })
  const ticketsOnDocs = tool('search_issues_list', { serverId: 'docs', serverName: 'Docs', description: 'Customer tickets and their issues', openWorld: true })

  it('only tools of servers marked as knowledge, never one that may hold customer data', () => {
    const marked = knowledgeServers([{ id: 'docs', name: 'Docs', url: 'https://docs.example', enabled: true, knowledge: true }, { id: 'support', name: 'Support', url: 'https://s.example', enabled: true }])
    expect(knowledgeKindOf(docs, marked)).toBe('docs')
    expect(knowledgeKindOf(ghIssues, marked)).toBe('issue')
    // a customer-ticket tool named like an issues tool: not on a knowledge server, or its description says customers
    expect(knowledgeKindOf(tickets, marked)).toBeNull()
    expect(knowledgeKindOf(ticketsOnDocs, marked)).toBeNull()
    // a tool that may receive names is never shared
    expect(knowledgeKindOf({ ...ghIssues, serverName: 'Engineering', tool: 'get_issue', description: 'GitHub issue by number', openWorld: false }, marked)).toBeNull()
    expect(knowledgeKindOf(docs, new Set())).toBeNull()
  })

  it('reused across accounts: a docs lookup on one call answers the same lookup on another account\'s call', async () => {
    const db = openDb({ file: ':memory:', open: plainOpener })
    const knowledge = createKnowledgeCache({ db, now: () => 0, maxBytes: () => 1e9 })
    const call = vi.fn(async () => 'SSO is in the enterprise plan')
    let account = 'Acme'
    const tools = [docs, tickets]
    const marked = new Set(['docs'])
    const live = createLiveLookup({ call, tools: () => tools, store: () => null, account: () => account, after: () => {}, knowledge: () => knowledge, knowledgeServers: () => marked })
    await live.call('docs__search_docs', '{"query":"sso"}')
    live.newCall(); account = 'Globex'
    expect(await live.call('docs__search_docs', '{"query":"sso"}')).toBe('SSO is in the enterprise plan')
    expect(call).toHaveBeenCalledTimes(1)
    // a customer's ticket search is never shared
    await live.call('src__search_issues', '{"org_id":"A1"}')
    live.newCall(); account = 'Initech'
    await live.call('src__search_issues', '{"org_id":"A1"}')
    expect(call).toHaveBeenCalledTimes(3)
  })

  it('fresh by kind: issues a day, docs a week, release notes until a newer release is seen', () => {
    let now = 0
    const k = createKnowledgeCache({ db: openDb({ file: ':memory:', open: plainOpener }), now: () => now, maxBytes: () => 1e9 })
    k.put({ name: 'gh__search_issues', server: 'GH', tool: 'search_issues', args: { q: '429' }, result: 'fixed in 2.3', kind: 'issue' })
    k.put({ name: 'd__search_docs', server: 'D', tool: 'search_docs', args: { q: 'sso' }, result: 'SSO docs', kind: 'docs' })
    k.put({ name: 'd__list_release_notes', server: 'D', tool: 'list_release_notes', args: { v: 'a' }, result: 'Release 2.3.0 notes', kind: 'release' })
    k.put({ name: 'finder__question', server: 'Ole', tool: 'earlier docs answer', args: { query: 'sso' }, result: 'answer', kind: 'answer', source: 'docs' })
    now = KNOWLEDGE_FRESH_MS.issue + 1
    expect(k.get('gh__search_issues', { q: '429' })).toBeUndefined()
    expect(k.get('d__search_docs', { q: 'sso' })).toBe('SSO docs')
    expect(k.get('finder__question', { query: 'sso' })).toBe('answer')
    expect(k.get('d__list_release_notes', { v: 'a' })).toBe('Release 2.3.0 notes')
    // a newer release seen: the older notes are stale at once
    k.put({ name: 'd__list_release_notes', server: 'D', tool: 'list_release_notes', args: { v: 'b' }, result: 'Release 2.4.0 notes', kind: 'release' })
    expect(k.get('d__list_release_notes', { v: 'a' })).toBeUndefined()
    expect(k.get('d__list_release_notes', { v: 'b' })).toBe('Release 2.4.0 notes')
    now = 7 * DAY + 1
    expect(k.get('d__search_docs', { q: 'sso' })).toBeUndefined()
  })

  it('bounded by size: the least recently used go first', () => {
    let now = 0
    const k = createKnowledgeCache({ db: openDb({ file: ':memory:', open: plainOpener }), now: () => now, maxBytes: () => 2500 })
    const put = (q: string) => { now++; k.put({ name: 'd__search_docs', server: 'D', tool: 'search_docs', args: { q }, result: 'x'.repeat(1000), kind: 'docs' }) }
    put('a'); put('b')
    now++; expect(k.get('d__search_docs', { q: 'a' })).toBeDefined()
    put('c')
    // b was the least recently used
    expect(k.get('d__search_docs', { q: 'b' })).toBeUndefined()
    expect(k.get('d__search_docs', { q: 'a' })).toBeDefined()
    expect(k.get('d__search_docs', { q: 'c' })).toBeDefined()
  })

  it('the search index finds a product mention in the most used docs, with no network', () => {
    const db = openDb({ file: ':memory:', open: plainOpener })
    const k = createKnowledgeCache({ db, now: () => 0, maxBytes: () => 1e9 })
    k.put({ name: 'd__get_doc', server: 'Docs', tool: 'get_doc', args: { id: 'okta' }, result: 'Okta setup: add the OIDC app, then map groups.', kind: 'docs' })
    k.put({ name: 'd__get_doc', server: 'Docs', tool: 'get_doc', args: { id: 'rate' }, result: 'Rate limiting returns 429 when the quota is spent.', kind: 'docs' })
    const index = createKnowledgeIndex({ db })
    index.rebuild(k.mostUsed(500))
    const hits = index.search('how do we set up Okta?')
    expect(hits[0]).toMatchObject({ tool: 'get_doc', args: { id: 'okta' } })
    expect(index.search('kubernetes')).toEqual([])
    expect(index.search('"; DROP TABLE')).toEqual([])

  })

  it('in memory only when the opener says no (an unencrypted run)', () => {
    const file = tempFile()
    const k = createKnowledgeCache({ db: openDb({ file, open: () => null, log: () => {} }), now: () => 0, maxBytes: () => 1e9 })
    k.put({ name: 'd__search_docs', server: 'D', tool: 'search_docs', args: { q: 'sso' }, result: 'SSO docs', kind: 'docs' })
    expect(k.get('d__search_docs', { q: 'sso' })).toBe('SSO docs')
    expect(existsSync(file)).toBe(false)
  })
})

describe('ole-context.db encrypted at rest (#201)', () => {
  const PREFETCHED = 'quokka renewal at 42 seats'
  const DOC = 'Okta setup: add the OIDC app, then map groups.'

  it('holds no plaintext of a prefetched value or a cached doc, and its search index still works', () => {
    const file = tempFile(), key = randomBytes(32)
    const encrypted = (f: string) => openSqlite(f, { key })
    const db = openDb({ file, open: encrypted })
    createAccountStore({ db, now: () => 0 }).save('Acme', [{ ...entry('get_project_status'), result: PREFETCHED }], 'm1')
    const k = createKnowledgeCache({ db, now: () => 0, maxBytes: () => 1e9 })
    k.put({ name: 'd__get_doc', server: 'Docs', tool: 'get_doc', args: { id: 'okta' }, result: DOC, kind: 'docs' })
    createKnowledgeIndex({ db }).rebuild(k.mostUsed(500))
    db.close()
    expect(fileKind(file)).toBe('encrypted')
    for (const f of [file, `${file}-wal`]) {
      if (!existsSync(f)) continue
      const bytes = readFileSync(f)
      expect(bytes.includes('quokka')).toBe(false)
      expect(bytes.includes('Okta')).toBe(false)
    }
    // opened again with the key: the record and the search both come back
    const again = openDb({ file, open: encrypted })
    expect(createAccountStore({ db: again, now: () => 1 }).load('Acme').map(e => e.result)).toEqual([PREFETCHED])
    expect(createKnowledgeIndex({ db: again }).search('how do we set up Okta?')[0]).toMatchObject({ tool: 'get_doc', args: { id: 'okta' } })
  })

  it('an unencrypted run deletes a plain ole-context.db left from before, so no old record lingers, and says so once', () => {
    const file = tempFile()
    const before = openDb({ file, open: plainOpener })
    createAccountStore({ db: before, now: () => 0 }).save('Acme', [{ ...entry('get_project_status'), result: PREFETCHED }], null)
    before.close()
    expect(existsSync(file)).toBe(true)
    const log = vi.fn()
    const ctx = openDb({ file, open: () => null, log })
    // the retention purge can't open it, so the file goes instead of lingering
    expect(createAccountStore({ db: ctx, now: () => 0 }).purge(90)).toBe(0)
    expect(existsSync(file)).toBe(false)
    expect(existsSync(`${file}-wal`)).toBe(false)
    expect(log.mock.calls.filter(([l]) => /deleted an unencrypted/.test(String(l)))).toHaveLength(1)
    createAccountStore({ db: ctx, now: () => 0 }).save('Acme', [entry('list_people')], null)
    expect(existsSync(file)).toBe(false)
  })

  it('an unencrypted run keeps an encrypted ole-context.db for a run that has the key again', () => {
    const file = tempFile(), key = randomBytes(32)
    const enc = openDb({ file, open: (f) => openSqlite(f, { key }) })
    createAccountStore({ db: enc, now: () => 0 }).save('Acme', [entry('list_people')], null)
    enc.close()
    const ctx = openDb({ file, open: () => null, log: () => {} })
    expect(createAccountStore({ db: ctx, now: () => 0 }).purge(90)).toBe(0)
    expect(fileKind(file)).toBe('encrypted')
  })

  it('a file the key does not open is never overwritten: this run keeps everything in memory', () => {
    const file = tempFile()
    const first = openDb({ file, open: (f) => openSqlite(f, { key: randomBytes(32) }) })
    createAccountStore({ db: first, now: () => 0 }).save('Acme', [entry('list_people')], null)
    first.close()
    const log = vi.fn()
    const other = openDb({ file, open: (f) => openSqlite(f, { key: randomBytes(32) }), log })
    const accounts = createAccountStore({ db: other, now: () => 0 })
    expect(accounts.load('Acme')).toEqual([])
    accounts.save('Acme', [entry('list_people')], null)
    expect(accounts.load('Acme')).toEqual([])
    expect(other.get().persistent).toBe(false)
    expect(log).toHaveBeenCalled()
  })
})
