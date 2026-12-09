// MCP requests go through the host's fetch when it has one (Yogurt: Chromium's network stack, mcpFetch.ts), in a
// session of their own that sends no cookies; the core and the replay keep the runtime's fetch.
import { describe, expect, it, vi } from 'vitest'
import type { OleHost, OleSettings } from '../../src/main/ole/core/host'
import type { SecretName } from '../../src/main/ole/core/types'

const own = { setUserAgent: vi.fn(), fetch: vi.fn(async (_u: string, _i?: RequestInit) => new Response('{}')) }
const fromPartition = vi.fn(() => own)
vi.mock('electron', () => ({ session: { fromPartition } }))

const clients: Array<{ key?: string | null; url: string; fetch?: typeof globalThis.fetch }> = []
vi.mock('../../src/main/ole/core/mcp', async (orig) => {
  const real = await orig<typeof import('../../src/main/ole/core/mcp')>()
  return {
    ...real,
    createMcpClient: (o: (typeof clients)[number]) => {
      clients.push(o)
      return { listTools: async () => [], listPrompts: async () => [], getPrompt: async () => '', callTool: async () => '[]' }
    },
  }
})

function memoryHost(fetch?: typeof globalThis.fetch): OleHost {
  let settings: OleSettings = { oleMcpServers: [{ id: 'crm', name: 'CRM', url: 'https://crm.example/mcp', enabled: true }] }
  const secrets = new Map<SecretName, string>([['mcp:crm', 'mcp-key-123']])
  return {
    settings: { get: () => settings, patch: (p) => (settings = { ...settings, ...p }) },
    secrets: { read: (n) => secrets.get(n) ?? null, write: () => {}, remove: () => {} },
    send: () => {},
    files: {},
    genericTitle: () => false,
    clock: { now: () => Date.now(), after: () => {}, every: () => {} },
    log: { warn: () => {} },
    ...(fetch ? { fetch } : {}),
  }
}

describe("the host's fetch for MCP requests", () => {
  it('the session hands the host fetch to every MCP client, and leaves the default without one', async () => {
    const { createOleSession } = await import('../../src/main/ole/core/session')
    const fetch = vi.fn() as unknown as typeof globalThis.fetch
    clients.length = 0
    await createOleSession(memoryHost(fetch), { summaryEveryMs: 0 }).handlers.retryServers()
    expect(clients.length).toBeGreaterThan(0)
    expect(clients.every(c => c.fetch === fetch && c.key === 'mcp-key-123')).toBe(true)
    clients.length = 0
    await createOleSession(memoryHost(), { summaryEveryMs: 0 }).handlers.retryServers()
    expect(clients.length).toBeGreaterThan(0)
    expect(clients.every(c => !('fetch' in c))).toBe(true)
  })

  it('Yogurt: one in-memory session of its own, Ole as the user agent, no cookies, the key passed on', async () => {
    const { mcpFetch, MCP_PARTITION } = await import('../../src/main/ole/yogurt/mcpFetch')
    const { OLE_USER_AGENT } = await import('../../src/main/ole/core/openai')
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer mcp-key-123' }
    await mcpFetch('https://crm.example/mcp', { method: 'POST', headers, body: '{}' })
    await mcpFetch(new URL('https://crm.example/mcp'), { method: 'POST', headers, body: '{}' })
    expect(MCP_PARTITION).not.toMatch(/^persist:/)
    expect(fromPartition).toHaveBeenCalledTimes(1)
    expect(fromPartition).toHaveBeenCalledWith(MCP_PARTITION, { cache: false })
    expect(own.setUserAgent).toHaveBeenCalledWith(OLE_USER_AGENT)
    expect(own.fetch.mock.calls).toEqual([
      ['https://crm.example/mcp', { method: 'POST', headers, body: '{}', credentials: 'omit', redirect: 'error' }],
      ['https://crm.example/mcp', { method: 'POST', headers, body: '{}', credentials: 'omit', redirect: 'error' }],
    ])
  })

  it('Yogurt: a redirect is never followed, and only an address Settings accepts is fetched', async () => {
    const { mcpFetch } = await import('../../src/main/ole/yogurt/mcpFetch')
    own.fetch.mockClear()
    // the caller's own redirect choice can't turn following back on
    await mcpFetch('https://crm.example/mcp', { method: 'POST', redirect: 'follow', headers: { Authorization: 'Bearer k' } })
    expect(own.fetch.mock.calls[0][1]).toMatchObject({ redirect: 'error', credentials: 'omit' })
    for (const bad of ['http://crm.example/mcp', 'http://localhost:8080/mcp', 'file:///etc/hosts', 'https://u:p@crm.example/mcp', 'not a url']) {
      await expect(mcpFetch(bad, { method: 'POST', headers: { Authorization: 'Bearer k' } })).rejects.toThrow(TypeError)
    }
    expect(own.fetch).toHaveBeenCalledTimes(1)
  })

  it("Yogurt: Settings' Test button goes the same way", async () => {
    own.fetch.mockClear()
    vi.doMock('../../src/main/ole/core/serverTest', () => ({ TEST_TIMEOUT_MS: 10_000, testServer: vi.fn(async (_s: unknown, _k: unknown, o: { fetch?: unknown }) => ({ ok: true, tools: 0, fetch: o.fetch })) }))
    const { testServer } = await import('../../src/main/ole/yogurt/session')
    const { mcpFetch } = await import('../../src/main/ole/yogurt/mcpFetch')
    const r = await testServer({ id: 'crm', name: 'CRM', url: 'https://crm.example/mcp', enabled: true }, 'mcp-key-123') as unknown as { fetch: unknown }
    expect(r.fetch).toBe(mcpFetch)
  })
})
