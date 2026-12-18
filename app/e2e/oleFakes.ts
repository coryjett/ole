// Ole's end-to-end fakes (#180): the app in test mode (YOGURT_FAKE) with a fake model server, a fake MCP server and a
// fake Google Calendar on this computer, so the specs need no network, no account and no user data.
import { _electron as electron, expect, type ElectronApplication, type Page } from '@playwright/test'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const main = join(import.meta.dirname, '../out/main/index.js')

/** a `__fake__` hook in the main process (src/main/fake.ts) */
export const fake = <T>(app: ElectronApplication, fn: string, arg?: unknown): Promise<T> =>
  app.evaluate((_e, [fn, arg]) => (globalThis as unknown as Record<string, Record<string, (a?: unknown) => unknown>>).__fake__[fn as string](arg), [fn, arg] as const) as Promise<T>

/** what the fake MCP server's meeting-context tool says, and so what a briefing built from it must hold */
export const CRM_FACT = 'Acme renewal is due March 3'
/** the Right now card the fake model returns during a call: words the call never says, so it is a card */
export const CARD_TEXT = 'Priya Shah owns the launch checklist'
/** what the fake model writes after a call */
export const SUMMARY_TEXT = 'Launch moves to Tuesday; release notes owed by Friday.'

/** a Google Calendar event as the Calendar API returns it */
export type GoogleEvent = Record<string, unknown>

export type FakeServer = {
  port: number
  /** the https address Ole is given; the app's fetch is pointed at this server instead (pointFetchAt) */
  base: string
  /** every request, in order: method, path, parsed JSON body and the Authorization header it carried */
  requests: Array<{ method: string; path: string; body: unknown; auth?: string }>
  googleEvents: GoogleEvent[]
  /**
   * with `manyCards`, how many bullets turns answer at once (0.1.6: a spec scrolls between them); a later turn's reply
   * waits until releaseCards(). Unlimited unless set
   */
  cardTurns: number
  releaseCards(): void
  close(): Promise<void>
}

/**
 * with `chat` (0.1.8): the call's chat as a two-question conversation. The first answer names what the call is about;
 * the second question leans on it, so Ole rewrites it from the chat (REWRITTEN) before the docs search
 */
export const CHAT = {
  first: 'is it accurate they are connecting to the research platform through APIs?',
  firstAnswer: 'Yes: the research team wants API access with managed access, budget controls, alerts and logging.',
  second: 'does the gateway support that?',
  rewritten: 'Does the gateway support managed API access with budget controls, alerts and logging?',
  secondAnswer: 'Yes: budgets per API key and per team, with alerts and request logs.',
  docs: 'Gateway docs: budgets and spend limits per API key and per team, alerts at a threshold, request logs.',
}

/**
 * with `deal` (0.1.8): Ask outside calls on the Custom server reaches the fake CRM. Its opportunities tool holds the
 * amount, the fake model's agent calls it once and answers with it, citing the result by its ref
 */
export const DEAL = {
  question: "What is Example Corp's deal size?",
  amount: '$250,000',
  link: 'https://crm.example.com/opportunities/42',
  tool: 'fake-crm__get_opportunities',
}

/** with `nutshell`, the Live tab's running record and topics the fake model gives (0.1.6) */
export const NUTSHELL = { topic: 'Launch timing', later: 'Pilot teams', decision: 'Launch moves to Tuesday', question: 'Which regions go first?', statement: 'Site goes live Tuesday' }

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}
const readBody = (req: IncomingMessage): Promise<string> => new Promise((resolve) => {
  let s = ''
  req.setEncoding('utf8').on('data', (c: string) => { s += c }).on('end', () => resolve(s))
})

type Chat = { stream?: boolean; response_format?: { type?: string }; tools?: unknown[]; messages?: Array<{ role: string; content?: unknown }> }

/** the extra cards a server started with `manyCards` gives (three cards a turn), long enough to wrap */
export const MORE_CARDS = [
  'Release notes are owed by Friday, and the support team wants a draft by Wednesday',
  'The launch checklist lives in the shared tracker, with one owner for each step',
  'Security review signed off last week, with two small follow-ups still open',
  'Two pilot teams start in February, each with its own success criteria agreed',
  'Support hours change after launch, so the on-call rota needs a second person',
  'The pricing page update waits on legal, who asked for one more week to review',
  'The beta feedback survey closes Monday, and the results go to the whole team',
  'Docs freeze is the day before launch, and translations follow a week after it',
]

/** the model: Prepare (no stream), live cards (JSON object), notes after a call (streamed text) */
function chatReply(res: ServerResponse, body: Chat, o: { manyCards?: boolean; turn: number; nutshell?: boolean; released?: boolean; chat?: boolean; deal?: boolean }) {
  const sys = typeof body.messages?.[0]?.content === 'string' ? body.messages[0].content as string : ''
  const reply = (content: string) => json(res, 200, { id: 'c3', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  // with `deal`: library Ask's agent (its instructions name server_result) calls the CRM once, then answers from it
  if (o.deal && sys.includes('server_result')) {
    const looked = (body.messages ?? []).some((m) => m.role === 'tool' && typeof m.content === 'string' && m.content.includes(DEAL.amount))
    const offered = (body.tools ?? []).some((t) => (t as { function?: { name?: string } }).function?.name === DEAL.tool)
    if (!looked && offered) {
      return json(res, 200, { id: 'c4', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'call_deal', type: 'function', function: { name: DEAL.tool, arguments: JSON.stringify({ account: 'Example Corp' }) } }] }, finish_reason: 'tool_calls' }] })
    }
    return reply(looked ? `Example Corp's deal size is ${DEAL.amount}. [S1]` : "I couldn't find anything about it in your meetings.")
  }
  if (o.chat && sys.startsWith('You rewrite the latest question')) return reply(CHAT.rewritten)
  if (o.chat && sys.startsWith('You answer a question the user typed')) {
    const last = body.messages?.at(-1)?.content
    return reply(JSON.stringify(typeof last === 'string' && last.includes(`Question: ${CHAT.first}`) ? { answer: CHAT.firstAnswer, source: 'the call' } : { answer: CHAT.secondAnswer, source: 'Gateway docs' }))
  }
  if (o.nutshell && body.response_format?.type === 'json_object' && sys.startsWith('You keep a running record of a live call')) {
    return reply(JSON.stringify({ summary: 'Launch plan for Tuesday.', openQuestions: [{ text: NUTSHELL.question, at: '0:05' }], answeredQuestions: [],
      decisions: [{ text: NUTSHELL.decision, at: '0:06' }], commitments: [], keyStatements: [{ who: 'Them', what: NUTSHELL.statement, at: '0:04' }] }))
  }
  if (o.nutshell && body.response_format?.type === 'json_object' && sys.startsWith('You keep the list of the main topics')) {
    // a second topic once held cards were released, so a spec sees a topic arrive with them
    return reply(JSON.stringify({ topics: [{ title: NUTSHELL.topic, since: '0:04', bullets: [] }, ...(o.released ? [{ title: NUTSHELL.later, since: '0:12', bullets: [] }] : [])] }))
  }
  if (body.response_format?.type === 'json_object') {
    // manyCards: the first turn gives the usual card and two more, each later turn three more, until the list runs out
    const texts = !o.manyCards ? [CARD_TEXT] : o.turn === 0 ? [CARD_TEXT, ...MORE_CARDS.slice(0, 2)] : MORE_CARDS.slice(2 + (o.turn - 1) * 3, 5 + (o.turn - 1) * 3)
    const bullets = (texts.length ? texts : [CARD_TEXT]).map((text) => ({ text, source: 'Fake CRM', act: true, type: 'say' }))
    const content = JSON.stringify({ bullets, moments: [] })
    return json(res, 200, { id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  }
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    for (const piece of SUMMARY_TEXT.split(' ')) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: piece + ' ' } }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
    return res.end('data: [DONE]\n\n')
  }
  // Prepare: the briefing says what the MCP server's tool result said, so a briefing that holds it came through MCP
  const heard = (body.messages ?? []).some((m) => m.role === 'tool' && typeof m.content === 'string' && m.content.includes(CRM_FACT))
  const content = ['## Before you join', '- Confirm who signs for Acme', '', '## Account', heard ? `- ${CRM_FACT} (Fake CRM)` : '- No record found'].join('\n')
  return json(res, 200, { id: 'c2', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] })
}

/** with `chat`, a public docs server at /docs-mcp (0.1.8, docsServerSettings): what a rewritten follow-up searches */
const DOCS_TOOL = {
  name: 'search_docs', description: 'Search the public product documentation',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, annotations: { readOnlyHint: true, openWorldHint: true },
}

/** with `deal`, the fake CRM's opportunities tool (0.1.8): what library Ask looks up for a deal size */
const DEAL_TOOL = {
  name: 'get_opportunities', description: 'The open opportunities of an account: amount, stage, owner',
  inputSchema: { type: 'object', properties: { account: { type: 'string' } }, required: ['account'] }, annotations: { readOnlyHint: true, openWorldHint: false },
}

/** a Streamable HTTP MCP server with one read-only tool, the meeting-context fast path Prepare asks first */
function mcpReply(res: ServerResponse, msg: { id?: number; method?: string; params?: { name?: string } }, o: { docs?: boolean; deal?: boolean } = {}) {
  if (msg.id === undefined) return res.writeHead(202).end()
  const ok = (result: unknown) => json(res, 200, { jsonrpc: '2.0', id: msg.id, result })
  switch (msg.method) {
    case 'initialize': return ok({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: o.docs ? 'fake-docs' : 'fake-crm', version: '1' } })
    case 'tools/list': return ok({ tools: o.docs ? [DOCS_TOOL] : [{
      name: 'get_meeting_context', description: 'The account and record for a meeting on the calendar',
      inputSchema: { type: 'object', properties: { meeting_title: { type: 'string' }, focus: { type: 'string' } } }, annotations: { readOnlyHint: true },
    }, ...(o.deal ? [DEAL_TOOL] : [])] })
    case 'tools/call':
      if (msg.params?.name === 'search_docs') return ok({ content: [{ type: 'text', text: CHAT.docs }] })
      if (msg.params?.name === 'get_opportunities') return ok({ content: [{ type: 'text', text: JSON.stringify({ account: 'Example Corp', amount: DEAL.amount, stage: 'Proposal', url: DEAL.link }) }] })
      return ok({ content: [{ type: 'text', text: JSON.stringify({ matchedBy: 'title', account: 'Acme', facts: [CRM_FACT] }) }] })
    default: return json(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } })
  }
}

/** the fake model, MCP and Google Calendar server on 127.0.0.1, on a port of its own */
export async function startFakeServer(o: { googleEvents?: GoogleEvent[]; manyCards?: boolean; nutshell?: boolean; models?: string[]; chat?: boolean; deal?: boolean } = {}): Promise<FakeServer> {
  const requests: FakeServer['requests'] = []
  let turn = 0
  /** bullets turns waiting for releaseCards() */
  const held: Array<() => void> = []
  let released = false
  const self = { googleEvents: o.googleEvents ?? [], cardTurns: Number.POSITIVE_INFINITY,
    releaseCards: () => { released = true; self.cardTurns = Number.POSITIVE_INFINITY; for (const go of held.splice(0)) go() } }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const raw = await readBody(req)
    let body: unknown = null
    try { body = raw ? JSON.parse(raw) : null } catch { body = raw }
    requests.push({ method: req.method ?? 'GET', path: url.pathname, body, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}) })
    if (url.pathname === '/v1/models') return json(res, 200, { object: 'list', data: ['fake-model', ...(o.models ?? [])].map(id => ({ id, object: 'model' })) })
    if (url.pathname === '/v1/chat/completions') {
      const chat = (body ?? {}) as Chat
      const sys0 = chat.messages?.[0]?.content
      const bulletsTurn = typeof sys0 === 'string' && sys0.includes('surfacing short context bullets')
      if (o.manyCards && bulletsTurn && turn >= self.cardTurns) await new Promise<void>((go) => held.push(go))
      const reply = chatReply(res, chat, { manyCards: o.manyCards && bulletsTurn, turn, nutshell: o.nutshell, released, chat: o.chat, deal: o.deal })
      // a bullets turn (its system prompt) moves on to the next cards
      const sys = chat.messages?.[0]?.content
      if (chat.response_format?.type === 'json_object' && typeof sys === 'string' && sys.includes('surfacing short context bullets')) turn++
      return reply
    }
    if (url.pathname === '/mcp') return mcpReply(res, (body ?? {}) as Parameters<typeof mcpReply>[1], { deal: o.deal })
    if (o.chat && url.pathname === '/docs-mcp') return mcpReply(res, (body ?? {}) as Parameters<typeof mcpReply>[1], { docs: true })
    // a sign-in (the code from the browser) gets a refresh token too, as Google gives one
    if (url.pathname === '/oauth2/token') return json(res, 200, { access_token: 'fake-access', expires_in: 3600, token_type: 'Bearer', ...(raw.includes('grant_type=authorization_code') && { refresh_token: 'fake-refresh-token' }) })
    if (url.pathname.startsWith('/oauth2/')) return json(res, 200, {})
    if (/^\/google\/calendars\/[^/]+\/events$/.test(url.pathname)) {
      const from = Date.parse(url.searchParams.get('timeMin') ?? ''), to = Date.parse(url.searchParams.get('timeMax') ?? '')
      const at = (t: unknown) => { const v = t as { dateTime?: string; date?: string } | undefined; return Date.parse(v?.dateTime ?? `${v?.date}T00:00:00`) }
      const items = self.googleEvents.filter((e) => at(e.end) > from && at(e.start) < to)
      return json(res, 200, { kind: 'calendar#events', summary: 'me@example.com', items })
    }
    json(res, 404, { error: 'not found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return Object.assign(self, {
    port, base: `https://127.0.0.1:${port}`, requests,
    close: () => new Promise<void>((resolve) => { self.releaseCards(); server.closeAllConnections(); server.close(() => resolve()) }),
  })
}

/**
 * Points the app's fetch at the fake server: Ole takes only https addresses (the model, MCP servers) and Google's own
 * hosts, so those go to the plain http server here instead. Done right after launch, before Ole's first server check
 * (five seconds in); the MCP client and the model calls read the global fetch on each use.
 */
export async function pointFetchAt(app: ElectronApplication, port: number): Promise<void> {
  await app.evaluate((_e, port) => {
    const g = globalThis as unknown as { fetch: typeof fetch; __oleFetch__?: typeof fetch }
    const real = g.__oleFetch__ ??= g.fetch
    const local = `http://127.0.0.1:${port}`
    g.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const to = url
        .replace(`https://127.0.0.1:${port}`, local)
        .replace('https://www.googleapis.com/calendar/v3', `${local}/google`)
        .replace('https://oauth2.googleapis.com', `${local}/oauth2`)
      return to === url ? real(input, init) : real(to, typeof input === 'string' || input instanceof URL ? init : { method: input.method, headers: input.headers, body: input.body, ...init })
    }) as typeof fetch
  }, port)
}

/** Ole's settings for the fake server: the Assistant is a custom server, one MCP server, no keys */
export const fakeServerSettings = (server: FakeServer): Record<string, unknown> => ({
  oleAssistant: 'custom', oleCustomBaseUrl: `${server.base}/v1`, oleCustomModel: 'fake-model',
  oleMcpServers: [{ id: 'fake-crm', name: 'Fake CRM', url: `${server.base}/mcp`, enabled: true }],
  // Ole writes the briefing only when asked here, never on its own
  oleAutoPrepare: false,
})

/** with `chat`: the fake CRM and a second server, a public docs search (0.1.8) */
export const docsServerSettings = (server: FakeServer): Record<string, unknown> => ({
  ...fakeServerSettings(server),
  oleMcpServers: [{ id: 'fake-crm', name: 'Fake CRM', url: `${server.base}/mcp`, enabled: true }, { id: 'fake-docs', name: 'Fake Docs', url: `${server.base}/docs-mcp`, enabled: true }],
})

/** a Google Calendar connection in test mode: the token is kept as test mode keeps keys (`t:`, ole/yogurt/secrets.ts) */
export const googleSettings = (): Record<string, unknown> => ({
  oleGoogleClientId: 'fake-client.apps.googleusercontent.com', oleGoogleClientSecret: 'fake-secret',
  oleGoogleToken: 't:' + Buffer.from('fake-refresh-token').toString('base64'), oleGoogleAccount: 'me@example.com',
})

export type Launched = { app: ElectronApplication; page: Page; userData: string }

/** Ole in test mode with these settings written before it starts; home is showing when this returns */
export async function launchOle(o: { settings?: Record<string, unknown>; env?: Record<string, string>; server?: FakeServer; userData?: string } = {}): Promise<Launched> {
  const userData = o.userData ?? mkdtempSync(join(tmpdir(), 'ole-e2e-'))
  if (o.settings) writeFileSync(join(userData, 'settings.json'), JSON.stringify(o.settings))
  const app = await electron.launch({ args: [main], env: { ...process.env, YOGURT_FAKE: '1', YOGURT_USER_DATA: userData, ...o.env } })
  if (o.server) await pointFetchAt(app, o.server.port)
  const page = await app.firstWindow()
  await expect(page.getByTestId('home')).toBeVisible({ timeout: 20_000 })
  return { app, page, userData }
}

/** starts a recording from Home's New note; returns its meeting id */
export async function record(page: Page): Promise<string> {
  await page.getByTestId('new-note').click()
  await expect(page.getByTestId('note-state')).toHaveAttribute('data-state', 'recording')
  return (await page.evaluate(() => window.yogurt.nav.current())).slice('/note/'.length)
}
