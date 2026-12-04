// Ole's context database (#198): prefetched records per account (reuse, stale-only refresh, 90-day purge) and the docs
// search index (only docs and release-notes sources, only requests with no customer data); the old shared cache is
// dropped; encrypted on disk (#201), nothing written when the opener says no (an unencrypted run). In-memory and
// temp-file SQLite only, no network.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContextDb } from '../../src/main/ole/core/contextDb'
import { fileKind, openDb as openSqlite } from '../../src/main/sqlite'
import { createAccountStore, FRESH_MS, retentionDaysOf } from '../../src/main/ole/core/accountStore'
import { createDocsIndex, docsSourceKindOf, indexRequests, INDEX_REQUESTS_MAX, type IndexDoc } from '../../src/main/ole/core/docsIndex'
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

describe('the docs index (#198)', () => {
  const query = { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
  const docs = tool('search_docs', { serverId: 'docs', serverName: 'Docs', description: '[Docs] Search the public product documentation', openWorld: true, parameters: query })
  const releases = tool('list_release_notes', { serverId: 'docs', serverName: 'Docs', description: '[Docs] The latest release notes', openWorld: true, parameters: { type: 'object', properties: {} } })
  // one server with both kinds: account tools beside a docs search
  const accountDocs = tool('search_documents', { description: '[Source] Documents attached to a customer account', openWorld: true, parameters: query })
  const namedDocs = tool('get_product_brief', { description: '[Source] A product brief for an organization', openWorld: false, parameters: { type: 'object', properties: { org_id: { type: 'string' } } } })
  const scoped = tool('search_guides', { description: '[Source] Product guides', openWorld: true, parameters: { type: 'object', properties: { query: { type: 'string' }, org_id: { type: 'string' } }, required: ['query', 'org_id'] } })
  const people = tool('list_people', { description: '[Source] People at an org' })

  it('takes only docs and release-notes tools, never one that says customer data or may receive names', () => {
    expect(docsSourceKindOf(docs)).toBe('docs')
    // "release notes" is what the tool reads, not someone's notes
    expect(docsSourceKindOf(releases)).toBe('release')
    expect(docsSourceKindOf(accountDocs)).toBeNull()
    expect(docsSourceKindOf(namedDocs)).toBeNull()
    expect(docsSourceKindOf(people)).toBeNull()
    expect(docsSourceKindOf({ ...docs, description: '[Support] Search the product documentation' })).toBeNull()
  })

  it('asks only requests with no customer data: reads with no arguments, and searches for product terms', () => {
    const asked = indexRequests([docs, releases, accountDocs, namedDocs, scoped, people], ['okta', 'gateway'])
    expect(asked.map(r => [r.tool.tool, r.args])).toEqual([
      ['list_release_notes', {}],
      ['search_docs', { query: 'okta' }],
      ['search_docs', { query: 'gateway' }],
    ])
    // no terms: only the argument-free reads; and never more than the cap
    expect(indexRequests([docs, releases], []).map(r => r.tool.tool)).toEqual(['list_release_notes'])
    const many = Array.from({ length: 100 }, (_, i) => `term${i}`)
    expect(indexRequests([docs, releases], many).length).toBeLessThanOrEqual(INDEX_REQUESTS_MAX)
  })

  it('finds a product mention with no network, and a rebuild replaces it whole', () => {
    const db = openDb({ file: ':memory:', open: plainOpener })
    const index = createDocsIndex({ db })
    const doc = (id: string, result: string): IndexDoc => ({ name: 'docs__search_docs', server: 'Docs', tool: 'search_docs', args: { query: id }, result })
    index.rebuild([doc('okta', 'Okta setup: add the OIDC app, then map groups.'), doc('rate', 'Rate limiting returns 429 when the quota is spent.')])
    expect(index.search('how do we set up Okta?')[0]).toMatchObject({ tool: 'search_docs', args: { query: 'okta' } })
    expect(index.search('kubernetes')).toEqual([])
    expect(index.search('"; DROP TABLE')).toEqual([])
    index.rebuild([doc('rate', 'Rate limiting returns 429 when the quota is spent.')])
    expect(index.search('Okta')).toEqual([])
  })

  it('in memory only when the opener says no (an unencrypted run)', () => {
    const file = tempFile()
    const index = createDocsIndex({ db: openDb({ file, open: () => null, log: () => {} }) })
    index.rebuild([{ name: 'docs__search_docs', server: 'Docs', tool: 'search_docs', args: { query: 'sso' }, result: 'SSO docs' }])
    expect(index.search('sso')).toHaveLength(1)
    expect(existsSync(file)).toBe(false)
  })

  it('the shared cache of an earlier build is dropped when the file opens, so nothing from it lingers', () => {
    const file = tempFile()
    const old = openSqlite(file)
    old.exec(`CREATE TABLE ole_knowledge (lookup TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, server TEXT NOT NULL, tool TEXT NOT NULL,
      args TEXT NOT NULL, result TEXT NOT NULL, fetched_at INTEGER NOT NULL, last_used INTEGER NOT NULL, ttl_ms INTEGER NOT NULL, version TEXT, size INTEGER NOT NULL);
      CREATE INDEX ole_knowledge_used ON ole_knowledge(last_used);`)
    old.prepare("INSERT INTO ole_knowledge VALUES ('k', 'docs', 'n', 's', 't', '{}', 'quokka shared answer', 0, 0, 0, NULL, 1)").run()
    old.close()
    const { db } = openDb({ file, open: plainOpener }).get()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'ole_knowledge%'").all()).toEqual([])
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'ole_docs_index'").all()).toHaveLength(1)
  })

  it('a live lookup is never shared across accounts: another account asks the server again', async () => {
    const call = vi.fn(async () => 'SSO is in the enterprise plan')
    let account = 'Acme'
    const live = createLiveLookup({ call, tools: () => [docs], store: () => null, account: () => account, after: () => {} })
    await live.call('docs__search_docs', '{"query":"sso"}')
    live.newCall(); account = 'Globex'
    await live.call('docs__search_docs', '{"query":"sso"}')
    expect(call).toHaveBeenCalledTimes(2)
  })
})

describe('ole-context.db encrypted at rest (#201)', () => {
  const PREFETCHED = 'quokka renewal at 42 seats'
  const DOC = 'Okta setup: add the OIDC app, then map groups.'

  it('holds no plaintext of a prefetched value or an indexed doc, and its search index still works', () => {
    const file = tempFile(), key = randomBytes(32)
    const encrypted = (f: string) => openSqlite(f, { key })
    const db = openDb({ file, open: encrypted })
    createAccountStore({ db, now: () => 0 }).save('Acme', [{ ...entry('get_project_status'), result: PREFETCHED }], 'm1')
    createDocsIndex({ db }).rebuild([{ name: 'd__get_doc', server: 'Docs', tool: 'get_doc', args: { id: 'okta' }, result: DOC }])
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
    expect(createDocsIndex({ db: again }).search('how do we set up Okta?')[0]).toMatchObject({ tool: 'get_doc', args: { id: 'okta' } })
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
