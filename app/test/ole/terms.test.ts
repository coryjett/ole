// Settings > Ole > Terms: the person's product names and competitors' names. A term is checked in the renderer and
// again in the main process, so no email, domain or URL ever becomes a query term; a product change rebuilds the docs
// index, never during a call. A neutral fake MCP server with a docs search, and a fake model: no network.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanTerms, termProblem, TERM_MAX_CHARS, TERMS_MAX } from '../../src/main/ole/core/terms'
import { providersOf, setProviders } from '../../src/main/ole/core/providers'
import { productTermsOf } from '../../src/main/ole/core/finder'
import { competitorTermsOf } from '../../src/main/ole/core/proactive'
import { termError, TermsRows } from '../../src/renderer/src/ole/OleSettings'
import type { OleHost, OleSettings, SettingsStore } from '../../src/main/ole/core/host'
import type { SecretName } from '../../src/main/ole/core/types'
import { createContextDb, type ContextDb } from '../../src/main/ole/core/contextDb'
import { openDb } from '../../src/main/sqlite'

const served: Array<[string, Record<string, unknown>]> = []
vi.mock('../../src/main/ole/core/mcp', async (orig) => {
  const real = await orig<typeof import('../../src/main/ole/core/mcp')>()
  const query = { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
  return { ...real, createMcpClient: () => ({
    listTools: async () => [{ name: 'search_docs', description: 'Search the product documentation', inputSchema: query, annotations: { openWorldHint: true } }],
    listPrompts: async () => [], getPrompt: async () => '',
    callTool: async (name: string, args?: Record<string, unknown>) => { served.push([name, args ?? {}]); return `Docs for ${String(args?.query ?? '')}: setup and limits.` },
  }) }
})
vi.mock('../../src/main/ole/core/openai', async (orig) => ({ ...(await orig<object>()), openaiChat: vi.fn(async () => ({ role: 'assistant', content: '{}' })) }))

const memoryStore = (initial: OleSettings = {}): SettingsStore & { raw: () => OleSettings } => {
  let s: OleSettings = { ...initial }
  return {
    get: () => s,
    patch: (p) => { s = { ...s, ...p }; for (const [k, v] of Object.entries(p)) if (v === undefined) delete (s as Record<string, unknown>)[k]; return s },
    raw: () => s,
  }
}

beforeEach(() => { served.length = 0 })

describe('a term (terms.ts)', () => {
  it('is never an email, a URL or anything with a domain\'s shape, in either list', () => {
    for (const kind of ['product', 'competitor'] as const) {
      expect(termProblem('jane@example.com', kind)).toBe('email')
      expect(termProblem('@handle', kind)).toBe('email')
      expect(termProblem('https://example.com', kind)).toBe('url')
      expect(termProblem('www.example', kind)).toBe('url')
      expect(termProblem('example/path', kind)).toBe('url')
      expect(termProblem('example.com', kind)).toBe('domain')
      expect(termProblem('Example.co.uk', kind)).toBe('domain')
    }
  })

  it('is one word for a product, may be several for a competitor, and 2 to 40 characters of a few kinds', () => {
    expect(termProblem('Gateway', 'product')).toBeNull()
    expect(termProblem('v2', 'product')).toBeNull()
    expect(termProblem('C++', 'product')).toBeNull()
    expect(termProblem('Big Gateway', 'product')).toBe('words')
    expect(termProblem('  Big   Gateway ', 'competitor')).toBeNull()
    expect(termProblem('x', 'product')).toBe('short')
    expect(termProblem('a'.repeat(TERM_MAX_CHARS + 1), 'competitor')).toBe('long')
    expect(termProblem('bad!', 'product')).toBe('chars')
  })

  it('a list is tidied, deduplicated whatever the case (first spelling kept), cleaned and capped', () => {
    expect(cleanTerms([' Gateway ', 'gateway', 'GATEWAY', 'jane@example.com', 'example.com', 42, 'Mesh'], 'product')).toEqual(['Gateway', 'Mesh'])
    expect(cleanTerms(['Fabrikam  Cloud', 'fabrikam cloud', 'https://fabrikam.example'], 'competitor')).toEqual(['Fabrikam Cloud'])
    expect(cleanTerms(Array.from({ length: 300 }, (_, i) => `term${i}`), 'product')).toHaveLength(TERMS_MAX.product)
    expect(cleanTerms(Array.from({ length: 300 }, (_, i) => `rival ${i}`), 'competitor')).toHaveLength(TERMS_MAX.competitor)
    expect(cleanTerms('Gateway', 'product')).toEqual([])
  })

  it('the readers leave out a hand-edited email or domain too', () => {
    expect(productTermsOf({ oleProductTerms: ['Gateway', 'acme.com', 'jane@acme.io'] })).toEqual(new Set(['gateway']))
    expect(competitorTermsOf({ oleCompetitorTerms: ['Fabrikam', 'fabrikam.example', 'sales@fabrikam.example'] })).toEqual(new Set(['fabrikam']))
  })
})

describe('saving the terms (providers.ts)', () => {
  it('saves both lists through the providers patch, checked again in main whatever the renderer sent', () => {
    const store = memoryStore()
    const p = setProviders(store, { productTerms: ['Gateway', ' gateway', 'customer@example.com', 'Mesh', 'acme.com'], competitorTerms: ['Fabrikam Cloud', 'https://fabrikam.example', 'FABRIKAM CLOUD'] })
    expect(p.productTerms).toEqual(['Gateway', 'Mesh'])
    expect(p.competitorTerms).toEqual(['Fabrikam Cloud'])
    expect(store.raw().oleProductTerms).toEqual(['Gateway', 'Mesh'])
    expect(store.raw().oleCompetitorTerms).toEqual(['Fabrikam Cloud'])
  })

  it('an empty list removes the setting; a patch without a list, or with something else, leaves it', () => {
    const store = memoryStore({ oleProductTerms: ['Gateway'], oleCompetitorTerms: ['Fabrikam'] })
    setProviders(store, { hideWhileSharing: true })
    expect(store.raw().oleProductTerms).toEqual(['Gateway'])
    setProviders(store, { productTerms: 'Gateway, Mesh' as never })
    expect(store.raw().oleProductTerms).toEqual(['Gateway'])
    setProviders(store, { productTerms: [] })
    expect(store.raw()).not.toHaveProperty('oleProductTerms')
    expect(store.raw().oleCompetitorTerms).toEqual(['Fabrikam'])
  })

  it('a hand-edited file shows only the terms that apply', () => {
    expect(providersOf({ oleProductTerms: ['Gateway', 'acme.com'], oleCompetitorTerms: ['x', 'Fabrikam'] })).toMatchObject({ productTerms: ['Gateway'], competitorTerms: ['Fabrikam'] })
    expect(providersOf({})).toMatchObject({ productTerms: [], competitorTerms: [] })
  })
})

describe('the Terms rows (OleSettings.tsx)', () => {
  it('a term that cannot be added says why; a fine one says nothing', () => {
    expect(termError('jane@example.com', [], 'product')).toBe('No emails, domains or web addresses.')
    expect(termError('example.com', [], 'competitor')).toBe('No emails, domains or web addresses.')
    expect(termError('https://x', [], 'competitor')).toBe('No emails, domains or web addresses.')
    expect(termError('Big Gateway', [], 'product')).toBe('One word per product.')
    expect(termError('bad!', [], 'product')).toBe(`2 to ${TERM_MAX_CHARS} characters: letters, numbers, + # . or -.`)
    expect(termError('GATEWAY', ['Gateway'], 'product')).toBe('Already in the list.')
    expect(termError('Mesh', Array.from({ length: TERMS_MAX.product }, (_, i) => `t${i}`), 'product')).toBe('The list is full.')
    expect(termError('Mesh', ['Gateway'], 'product')).toBe('')
    expect(termError('   ', [], 'product')).toBe('')
  })

  it('shows both lists with a Remove for each term and a field to add one; nothing saves on render', () => {
    const patch = vi.fn()
    const html = renderToStaticMarkup(createElement(TermsRows, { productTerms: ['Gateway'], competitorTerms: ['Fabrikam Cloud'], disabled: false, patch }))
    expect(html).toContain('Your products')
    expect(html).toContain('Competitors')
    expect(html).toMatch(/data-testid="ole-product-terms-list"[^>]*>.*Gateway/)
    expect(html).toMatch(/data-testid="ole-competitor-terms-remove-fabrikam cloud"[^>]*aria-label="Remove Fabrikam Cloud"/)
    expect(html).toContain('data-testid="ole-product-terms-input"')
    expect(html).toContain('placeholder="Add a term and press Enter"')
    expect(patch).not.toHaveBeenCalled()
  })
})

const DAY = 24 * 60 * 60_000

function fakeHost(extra: Partial<OleSettings> = {}) {
  const store = memoryStore({ oleAssistant: 'openai', oleMcpServers: [{ id: 'src', name: 'Source', url: 'https://source.example/mcp', enabled: true }], ...extra })
  const later: Array<() => void> = []
  const db: ContextDb = createContextDb({ file: ':memory:', open: (f) => openDb(f), memory: () => openDb(':memory:') })
  const host: OleHost = {
    settings: store,
    secrets: { read: (n: SecretName) => n === 'openai' ? 'sk-test-123456' : null, write: () => {}, remove: () => {} },
    send: () => {},
    notes: { read: () => '', append: () => {} },
    files: {},
    genericTitle: () => false,
    clock: { now: () => 100 * DAY, after: (_ms, fn) => { later.push(fn) }, every: () => {} },
    log: { warn: () => {} },
    contextDb: db,
  }
  return { host, store, runLater: () => { for (const fn of later.splice(0)) fn() }, pending: () => later.length }
}

const searched = () => served.filter(([n]) => n === 'search_docs').map(([, a]) => a.query)

describe('new product terms rebuild the docs index (session.ts)', () => {
  it('shortly after the change, searching the new terms', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const f = fakeHost()
    const s = createOleSession(f.host, { checkEveryMs: 0, autoEveryMs: 0, housekeepingEveryMs: 0 })
    setProviders(f.store, { productTerms: ['Gateway'] })
    s.productTermsChanged()
    expect(searched()).toEqual([])
    f.runLater()
    await vi.waitFor(() => expect(searched()).toEqual(['gateway']))
  })

  it('a few changes in a row make one rebuild', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const f = fakeHost()
    const s = createOleSession(f.host, { checkEveryMs: 0, autoEveryMs: 0, housekeepingEveryMs: 0 })
    setProviders(f.store, { productTerms: ['Gateway'] }); s.productTermsChanged()
    setProviders(f.store, { productTerms: ['Gateway', 'Mesh'] }); s.productTermsChanged()
    f.runLater()
    await vi.waitFor(() => expect(searched().sort()).toEqual(['gateway', 'mesh']))
    await new Promise(r => setTimeout(r, 20))
    expect(searched()).toHaveLength(2)
  })

  it('not during a call: a change made during one rebuilds once the call ends', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const f = fakeHost()
    const s = createOleSession(f.host, { checkEveryMs: 0, autoEveryMs: 0, housekeepingEveryMs: 0 })
    const id = '00000000-0000-4000-8000-000000000001'
    s.meetingStarted({ id, title: 'Weekly sync' })
    setProviders(f.store, { productTerms: ['Gateway'] })
    s.productTermsChanged()
    f.runLater()
    await new Promise(r => setTimeout(r, 20))
    expect(searched()).toEqual([])
    s.meetingStopped(id)
    f.runLater()
    await vi.waitFor(() => expect(searched()).toEqual(['gateway']))
  })
})
