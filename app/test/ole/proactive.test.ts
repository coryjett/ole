// Proactive lookups during a call (#198 part 4): moments found in each line with string work only, the one lookup entry
// point in the background (local store first), a Right now card only when the result is useful now, typed and with its
// source, a per-minute cap, lookups ahead for a trending topic, and no customer data in a docs query. Neutral fakes only.
import { describe, expect, it, vi } from 'vitest'
import { cardFor, competitorTermsOf, createProactive, groundedRewrite, momentOfHint, momentsIn, pickCard, questionWords, segmentsOf, CARD_LABEL, type Moment } from '../../src/main/ole/core/proactive'
import { createFinder, type Found, type FoundHit } from '../../src/main/ole/core/finder'
import { createLiveLookup } from '../../src/main/ole/core/liveLookup'
import { createLatencyRecorder, savedTiming, timingLine } from '../../src/main/ole/core/latency'
import { BULLETS_SYSTEM, createBulletsEngine, parseMoments, type CallToolFn, type ChatFn, type TranscriptLine } from '../../src/main/ole/core/bullets'
import type { LocalStore, OleBullet, OleTool, PreparedContext } from '../../src/main/ole/core/types'

const line = (speaker: string, text: string, startMs = 0): TranscriptLine => ({ speaker, text, startMs })
const tool = (name: string, extra: Partial<OleTool> = {}): OleTool => ({ name: `src__${name}`, serverId: 'src', serverName: 'Source', tool: name, description: '', parameters: { type: 'object', properties: { query: { type: 'string' } } }, ...extra })
const docs = tool('search_docs', { name: 'docs__search_docs', serverId: 'docs', serverName: 'Docs', description: 'Search the product documentation', openWorld: true })
const people = tool('search_records', { description: 'Records search', openWorld: false })
const store: LocalStore = { builtAt: 0, prefetch: { calls: 1, kept: 1, ms: 10 }, entries: [
  { name: 'src__get_project_status', server: 'Source', tool: 'get_project_status', args: { id: 'P1' }, result: 'SSO rollout blocked on the Okta group mapping until the next sprint', at: 0 },
  { name: 'src__get_plan', server: 'Source', tool: 'get_plan', args: { id: 'P1' }, result: 'SCIM provisioning is planned for the pilot, owner is the platform team. They run 40 clusters today.', at: 0 },
] }
const context: PreparedContext = { meetingTitle: null, focus: null, text: 'Briefing', preparedAt: 0, records: ['Example Org'], local: store }

/** a session-shaped harness: the real finder over a fake server, cards collected, time on a fake clock */
function harness(o: { call?: (name: string, args: string) => Promise<string>; tools?: OleTool[]; names?: string[]; withStore?: boolean; maxPerMinute?: number; competitors?: string[]; chat?: ChatFn; rewriteTimeoutMs?: number } = {}) {
  let now = 0
  const call = vi.fn(o.call ?? (async () => '(empty result)'))
  const tools = o.tools ?? [docs, people]
  const s = o.withStore === false ? null : store
  const rec = createLatencyRecorder()
  const live = createLiveLookup({ call, tools: () => tools, store: () => s, account: () => 'Example Org', now: () => now, after: () => {} })
  const finder = createFinder({ live, tools: () => tools, store: () => s, names: () => o.names ?? ['Example Org'], now: () => now, recorder: () => rec })
  const find = vi.fn((q: { kind: Found['kind']; query: string }) => finder.find(q))
  const cards: OleBullet[] = []
  const p = createProactive({ find, context: () => (s ? context : { ...context, local: undefined }), shown: () => cards, onCard: c => { cards.push(c) },
    names: () => o.names ?? ['Example Org'], competitorTerms: () => new Set(o.competitors ?? []), recorder: () => rec, now: () => now, log: () => {}, ...(o.maxPerMinute ? { maxPerMinute: o.maxPerMinute } : {}),
    ...(o.chat ? { chat: o.chat } : {}), ...(o.rewriteTimeoutMs ? { rewriteTimeoutMs: o.rewriteTimeoutMs } : {}) })
  return { p, call, find, cards, rec, tick: (ms: number) => { now += ms } }
}

describe('lookup-worthy moments (#198 part 4)', () => {
  it('finds a product, a question, a competitor, a ticket, a bug, a person and a number; never on the user\'s own line', () => {
    const kinds = (text: string, extra = {}) => momentsIn(line('Them', text), extra).map(m => `${m.kind}/${m.type}:${m.query}`)
    expect(kinds('We are rolling out SCIM next quarter.')).toEqual(['product/say:SCIM'])
    expect(kinds('We upgraded the gateway to OpenShift 4.12 last week.')).toEqual(['product/say:OpenShift 4.12'])
    expect(kinds('How do we map Okta groups for SSO?')).toEqual(['question/asked:map Okta groups SSO'])
    expect(kinds('We are also evaluating Contoso for this.')).toEqual(['competitor/watch:Contoso'])
    expect(kinds('Fabrikam quoted us less.', { competitorTerms: competitorTermsOf({ oleCompetitorTerms: ['Fabrikam', 42] }) })).toEqual(['competitor/watch:Fabrikam'])
    expect(kinds('That is ticket #4821 again.')).toEqual(['ticket/watch:#4821'])
    expect(kinds('We keep seeing 429s from the API gateway on SAML logins.')[0]).toBe('ticket/watch:API 429s')
    expect(kinds('You should talk to Dana Whitfield about it.')).toEqual(['person/say:Dana Whitfield'])
    expect(kinds('We have 120 clusters now.')).toEqual(['question/watch:clusters'])
    expect(momentsIn(line('Me', 'How do we map Okta groups for SSO?'), { own: true })).toEqual([])
    // small talk is no moment; a name Ole knows is never looked up as someone new
    expect(kinds('Can you hear me okay?')).toEqual([])
    expect(kinds('Thanks, Dana Whitfield joined late.', { names: ['Dana Whitfield'] })).toEqual([])
  })

  it('a question\'s lookup words: no filler, no known name, no email or domain', () => {
    expect(questionWords('Dana, can Example Org send logs to logs.example.com or dana@example.com with SAML?', ['Example Org', 'Dana Whitfield'])).toEqual(['send', 'logs', 'SAML'])
  })

  it('a result reads as short pieces: lines, sentences, and a JSON object\'s short fields together', () => {
    expect(segmentsOf('First fact about SCIM here. Second fact about groups too.\n- third line item here')).toEqual(['First fact about SCIM here.', 'Second fact about groups too.', 'third line item here'])
    expect(segmentsOf(JSON.stringify({ items: [{ id: 'T-9', title: '429s on SAML logins', status: 'fixed in 2.3' }] }))).toContain('429s on SAML logins: fixed in 2.3')
  })
})

describe('proactive lookups (#198 part 4)', () => {
  it('a product mention yields a Worth saying card from the local store, with its source and no server call', async () => {
    const h = harness()
    h.p.push(line('Them', 'We are rolling out SCIM next quarter.'))
    h.tick(400)
    await h.p.idle()
    expect(h.call).not.toHaveBeenCalled()
    expect(h.cards).toHaveLength(1)
    expect(h.cards[0]).toMatchObject({ type: 'say', act: true, proactive: true, source: 'get plan, Source (on file)' })
    expect(h.cards[0].text).toContain('SCIM provisioning is planned for the pilot')
    expect(CARD_LABEL[h.cards[0].type!]).toBe('Worth saying')
    const t = h.rec.timing()!
    expect(t.proactive).toMatchObject({ moments: 1, lookups: 1, shown: 1, quiet: 0, capped: 0 })
    expect(t.proactive!.toCard).toMatchObject({ count: 1, p50Ms: 400 })
    expect(t.lookups).toMatchObject({ made: 1 })
  })

  it('a question yields a They just asked card', async () => {
    const h = harness()
    h.p.push(line('Them', 'How do we map Okta groups for SSO?'))
    await h.p.idle()
    expect(h.cards).toEqual([expect.objectContaining({ type: 'asked', source: 'get project status, Source (on file)', heard: 'How do we map Okta groups for SSO?' })])
    expect(h.cards[0].text).toMatch(/blocked on the Okta group mapping/)
  })

  it('nothing useful yields no card: the lookups ran and stayed quiet', async () => {
    const h = harness({ withStore: false, call: async () => 'An unrelated page about billing exports and invoices.' })
    h.p.push(line('Them', 'We are rolling out SCIM next quarter.'))
    await h.p.idle()
    expect(h.find).toHaveBeenCalledTimes(1)
    expect(h.cards).toEqual([])
    expect(h.rec.timing()!.proactive).toMatchObject({ moments: 1, lookups: 1, shown: 0, quiet: 1 })
  })

  it('the per-minute cap drops extra lookups and counts them; the next minute has room again', async () => {
    const h = harness({ withStore: false, maxPerMinute: 2 })
    for (const term of ['SCIM', 'SAML', 'LDAP', 'OIDC']) h.p.push(line('Them', `We need ${term} support soon.`))
    await h.p.idle()
    expect(h.find).toHaveBeenCalledTimes(2)
    expect(h.rec.timing()!.proactive).toMatchObject({ moments: 4, lookups: 2, capped: 2 })
    h.tick(61_000)
    h.p.push(line('Them', 'And MTLS everywhere.'))
    await h.p.idle()
    expect(h.find).toHaveBeenCalledTimes(3)
  })

  it('a lookup the finder\'s own cap refused is counted as capped, never shown', async () => {
    const rec = createLatencyRecorder()
    const cards: OleBullet[] = []
    const p = createProactive({ find: async q => ({ kind: q.kind, query: q.query, hits: [], dropped: true }), context: () => null, shown: () => [], onCard: c => { cards.push(c) }, recorder: () => rec, log: () => {} })
    p.push(line('Them', 'We need SCIM support soon.'))
    await p.idle()
    expect(cards).toEqual([])
    expect(rec.timing()!.proactive).toMatchObject({ lookups: 1, capped: 1, quiet: 0 })
  })

  it('no customer data in a docs query: names Ole knows, emails and domains never reach a docs search', async () => {
    const h = harness({ withStore: false, names: ['Example Org', 'Dana Whitfield'], call: async () => '(empty result)' })
    h.p.push(line('Them', 'Dana Whitfield from Example Org asked: can we send audit logs to logs.example.com with SAML on Gateway 2.3?'))
    h.p.push(line('Them', 'Example Org wants OpenShift support, email dana@example.com for details.'))
    await h.p.idle()
    const docsArgs = h.call.mock.calls.filter(c => c[0] === 'docs__search_docs').map(c => c[1])
    expect(docsArgs.length).toBeGreaterThan(0)
    for (const a of docsArgs) expect(a).not.toMatch(/dana|whitfield|example|org\b|@|\.com/i)
  })

  it('a trending topic gets its next lookups made ahead; the question then lands on a card with no new lookup', async () => {
    const h = harness({ withStore: false, call: async (_n, args) => args.includes('setup') ? 'SCIM setup: enable provisioning in the admin console, then map groups to roles.' : '(empty result)' })
    h.p.push(line('Them', 'SCIM is the big one for us.'))
    h.p.push(line('Me', 'Right, SCIM came up last time too.'))
    h.p.push(line('Them', 'Yes, SCIM for every team.'))
    await h.p.idle()
    // the mention took one slot and all three lookups ahead went (#198: 8 a minute, the last slot never theirs)
    expect(h.rec.timing()!.proactive!.prefetched).toBe(3)
    const before = h.find.mock.calls.length
    h.p.push(line('Them', 'How would we configure SCIM provisioning for roles?'))
    await h.p.idle()
    expect(h.find.mock.calls.length).toBe(before)
    expect(h.cards.at(-1)).toMatchObject({ type: 'asked', source: 'search docs, Docs (docs)' })
    expect(h.rec.timing()!.proactive!.cacheHits).toBe(1)
  })

  it('a competitor: Watch with what the records say; Ask next when nothing on file mentions it', async () => {
    const withRecord = harness({ call: async () => JSON.stringify({ results: [{ title: 'Contoso lacks SAML group sync', note: 'stated gap on the last call' }] }) })
    withRecord.p.push(line('Them', 'We are also evaluating Contoso for this.'))
    await withRecord.p.idle()
    expect(withRecord.cards[0]).toMatchObject({ type: 'watch', source: 'search records, Source' })
    expect(withRecord.cards[0].text).toContain('Contoso')
    const gap = harness({ call: async () => '(empty result)' })
    gap.p.push(line('Them', 'We are also evaluating Northwind for this.'))
    await gap.p.idle()
    expect(gap.cards[0]).toMatchObject({ type: 'next', text: 'Northwind: nothing on file. Ask what they use it for' })
  })

  it('a number different from the one on file is a Watch card; the same number is none', async () => {
    const h = harness()
    h.p.push(line('Them', 'We have 120 clusters now.'))
    await h.p.idle()
    expect(h.cards[0]).toMatchObject({ type: 'watch', source: 'get plan, Source (on file)' })
    expect(h.cards[0].text).toMatch(/^On file: .*40 clusters/)
    const same = harness()
    same.p.push(line('Them', 'We run 40 clusters today.'))
    await same.p.idle()
    expect(same.cards).toEqual([])
  })

  it('a card never names another organization than the call\'s own', () => {
    const m: Moment = { kind: 'product', type: 'say', term: 'SCIM', query: 'SCIM', line: line('Them', 'We want SCIM.') }
    const hit = (result: string): FoundHit => ({ from: 'server', name: 'src__search_records', argsJson: '{}', server: 'Source', tool: 'search_records', result })
    expect(cardFor(m, [hit(JSON.stringify({ account_name: 'Globex', summary: 'Globex rolled out SCIM provisioning in March' }))], { context })).toBeNull()
    expect(cardFor(m, [hit(JSON.stringify({ account_name: 'Example Org', summary: 'Example Org asked for SCIM provisioning in March' }))], { context })).toMatchObject({ type: 'say' })
  })

  it('a card joins the engine\'s list, so pin and the bullets turn treat it as any bullet', () => {
    const onBullets = vi.fn()
    const engine = createBulletsEngine({ chat: vi.fn<ChatFn>(), tools: () => [], callTool: vi.fn<CallToolFn>(), context: () => null, onBullets })
    const card: OleBullet = { id: 'p1', text: 'SCIM ships in 2.3', source: 'get plan, Source (on file)', at: 1, act: true, type: 'say', proactive: true }
    expect(engine.add(card)).toBe(true)
    expect(engine.add(card)).toBe(false)
    expect(engine.update('p1', { pinned: true })).toMatchObject({ pinned: true, type: 'say' })
    expect(onBullets).toHaveBeenCalledTimes(2)
    engine.stop()
    expect(engine.add({ ...card, id: 'p2' })).toBe(false)
  })

  it('the call\'s timing keeps the proactive counts and reads them back', () => {
    const rec = createLatencyRecorder()
    rec.proactive('moment'); rec.proactive('lookup'); rec.proactive('shown', 1200); rec.proactive('capped'); rec.proactive('quiet'); rec.proactive('cache'); rec.proactive('prefetch')
    const t = rec.timing()!
    expect(savedTiming(JSON.parse(JSON.stringify(t)))!.proactive).toEqual(t.proactive)
    expect(timingLine(t)).toContain('proactive 1 moments, 1 lookups, 1 reused, 1 shown, 1 quiet, 1 capped (1 rate), 1 ahead, to card p50 1.2s')
  })
})

/** a docs result with one long line about SCIM, and a second matching line naming someone Ole knows */
const LONG = 'SCIM provisioning ships in release 2.3 with group sync, role mapping and an audit log for each tenant.'
const longDocs = async () => `${LONG}\nSCIM provisioning questions go to Dana Whitfield, who set up group sync for the pilot tenants last spring.`
const reply = (content: string): ChatFn => vi.fn<ChatFn>(async () => ({ content }))

describe('a card\'s short rewrite (#198 part 4)', () => {
  it('rewrites a long result line into a short card grounded in it, with the line kept as its quote, and counts it', async () => {
    const chat = reply(JSON.stringify({ card: 'SCIM provisioning ships in 2.3 with group sync and role mapping' }))
    const h = harness({ withStore: false, call: longDocs, chat, names: ['Example Org', 'Dana Whitfield'] })
    h.p.push(line('Them', 'We are rolling out SCIM next quarter, ping ops@example.com if needed.'))
    await h.p.idle()
    expect(h.cards).toHaveLength(1)
    expect(h.cards[0]).toMatchObject({ text: 'SCIM provisioning ships in 2.3 with group sync and role mapping', type: 'say', source: 'search docs, Docs (docs)' })
    expect(h.cards[0].quote).toContain('SCIM provisioning ships in release 2.3')
    expect(chat).toHaveBeenCalledTimes(1)
    // what the rewrite was sent: the matched line and the line said, no email, domain or name Ole knows
    const sent = vi.mocked(chat).mock.calls[0][0].messages.map(m => m.content).join('\n')
    expect(sent).toContain('SCIM provisioning ships in release 2.3')
    expect(sent).not.toMatch(/@|example\.com|dana|whitfield|example org/i)
    expect(h.rec.timing()!.proactive).toMatchObject({ shown: 1, rewritten: 1, verbatim: 0 })
  })

  it('falls back to the line as found when the model adds a fact, answers empty, fails or is too slow', async () => {
    const cases: ChatFn[] = [
      reply(JSON.stringify({ card: 'SCIM provisioning ships in 3.0 next week' })),
      reply(JSON.stringify({ card: 'SCIM provisioning ships in 2.3 and Globex uses it already' })),
      reply(JSON.stringify({ card: '' })),
      reply('not json'),
      vi.fn<ChatFn>(async () => { throw new Error('rate limited') }),
      vi.fn<ChatFn>(() => new Promise(() => {})),
    ]
    for (const chat of cases) {
      const h = harness({ withStore: false, call: longDocs, chat, rewriteTimeoutMs: 30 })
      h.p.push(line('Them', 'We are rolling out SCIM next quarter.'))
      await h.p.idle()
      expect(h.cards).toHaveLength(1)
      expect(h.cards[0].text).toMatch(/^SCIM provisioning ships in release 2\.3/)
      expect(h.cards[0].quote).toBeUndefined()
      expect(h.rec.timing()!.proactive).toMatchObject({ shown: 1, rewritten: 0, verbatim: 1 })
    }
  })

  it('a short line is a headline already: no model call', async () => {
    const chat = reply(JSON.stringify({ card: 'unused' }))
    const h = harness({ chat })
    h.p.push(line('Them', 'How do we map Okta groups for SSO?'))
    await h.p.idle()
    expect(h.cards).toHaveLength(1)
    expect(chat).not.toHaveBeenCalled()
  })

  it('a rewrite must keep the term, stay short and name nothing the result lacks', () => {
    const m: Moment = { kind: 'product', type: 'say', term: 'SCIM', query: 'SCIM', line: line('Them', 'We want SCIM.') }
    const lines = [LONG]
    expect(groundedRewrite('SCIM ships in 2.3 with group sync', { m, lines })).toBe('SCIM ships in 2.3 with group sync')
    expect(groundedRewrite('Group sync and role mapping in 2.3', { m, lines })).toBeNull()
    expect(groundedRewrite('SCIM ships in 2.3 with group sync, as Northwind found', { m, lines })).toBeNull()
    expect(groundedRewrite(`SCIM ${'and group sync '.repeat(8)}`, { m, lines })).toBeNull()
    expect(groundedRewrite('SCIM', { m, lines })).toBeNull()
  })

  it('pickCard keeps the other matched lines for the rewrite, never one naming another organization', () => {
    const m: Moment = { kind: 'product', type: 'say', term: 'SCIM', query: 'SCIM', line: line('Them', 'We want SCIM.') }
    const hit = (result: string): FoundHit => ({ from: 'docs', name: 'docs__search_docs', argsJson: '{}', server: 'Docs', tool: 'search_docs', result })
    const picked = pickCard(m, [hit(LONG), hit('SCIM group sync runs every 40 minutes by default for each tenant.'), hit(JSON.stringify({ account_name: 'Globex', summary: 'Globex turned SCIM group sync off for all of its tenants' }))], { context })
    expect(picked!.line).toBe(LONG)
    expect(picked!.others).toEqual(['SCIM group sync runs every 40 minutes by default for each tenant.'])
  })
})

describe('moments from the bullets reply (#198 part 4)', () => {
  it('the bullets prompt asks for moments; the reply\'s moments are read, at most two, malformed ones dropped', () => {
    expect(BULLETS_SYSTEM).toContain('"moments"')
    expect(parseMoments(JSON.stringify({ bullets: [], moments: [{ kind: 'Product', subject: 'user sync', heard: 'sync our users' }, { kind: 'vendor', subject: 'x' }, { kind: 'question', subject: '' }, { kind: 'competitor', subject: 'Contoso' }, { kind: 'ticket', subject: 'login loop' }] })))
      .toEqual([{ kind: 'product', subject: 'user sync', heard: 'sync our users' }, { kind: 'competitor', subject: 'Contoso' }])
    expect(parseMoments('{"bullets":[]}')).toEqual([])
    expect(parseMoments('oops')).toEqual([])
  })

  it('a bullets turn hands its moments over with the line each is about, never the user\'s own', async () => {
    const chat = vi.fn<ChatFn>(async () => ({ content: JSON.stringify({ bullets: [], moments: [
      { kind: 'product', subject: 'SCIM provisioning', heard: 'the thing that syncs our users' },
      { kind: 'question', subject: 'rollout plan', heard: 'we will roll it out' },
    ] }) }))
    const onMoments = vi.fn()
    const engine = createBulletsEngine({ chat, tools: () => [], callTool: vi.fn<CallToolFn>(), context: () => null, onBullets: () => {}, onMoments, log: () => {}, minIntervalMs: 0 })
    const theirs = line('Them', 'We need the thing that syncs our users into every app.', 1000)
    const mine = line('Me', 'Got it, we will roll it out next month.', 2000)
    engine.push(theirs)
    engine.push(mine)
    await vi.waitFor(() => expect(onMoments).toHaveBeenCalled())
    const got = onMoments.mock.calls.flatMap(c => c[0])
    expect(got).toContainEqual({ kind: 'product', subject: 'SCIM provisioning', line: theirs })
    expect(got.some((x: { line: TranscriptLine }) => x.line === mine)).toBe(false)
    engine.stop()
  })

  it('a hint becomes a moment: no name Ole knows, no email or domain, a person only when unknown', () => {
    const l = line('Them', 'something')
    expect(momentOfHint({ kind: 'product', subject: 'Example Org SAML login', line: l }, { names: ['Example Org'] })).toMatchObject({ kind: 'product', type: 'say', query: 'SAML login' })
    expect(momentOfHint({ kind: 'question', subject: 'export logs to logs.example.com', line: l })).toMatchObject({ kind: 'question', type: 'asked', query: 'export logs' })
    expect(momentOfHint({ kind: 'person', subject: 'Dana Whitfield', line: l }, { names: ['Dana Whitfield'] })).toBeNull()
    expect(momentOfHint({ kind: 'person', subject: 'Sam Rivera', line: l })).toMatchObject({ kind: 'person', query: 'Sam Rivera' })
    expect(momentOfHint({ kind: 'competitor', subject: 'Contoso', line: l })).toMatchObject({ kind: 'competitor', type: 'watch' })
    expect(momentOfHint({ kind: 'nope' as never, subject: 'x y', line: l })).toBeNull()
  })

  it('a hint goes through the same queue: a card, counted as a moment and a hint; deduped; dropped when stale', async () => {
    const h = harness()
    const said = line('Them', 'We need the thing that keeps our users in sync.')
    h.p.push(said)
    await h.p.idle()
    expect(h.cards).toEqual([])
    h.p.hint([{ kind: 'product', subject: 'SCIM provisioning', line: said }])
    await h.p.idle()
    expect(h.cards).toHaveLength(1)
    expect(h.cards[0].text).toContain('SCIM provisioning is planned')
    // the same moment again is no new lookup
    const before = h.find.mock.calls.length
    h.p.hint([{ kind: 'product', subject: 'SCIM provisioning', line: said }])
    await h.p.idle()
    expect(h.find.mock.calls.length).toBe(before)
    // a moment whose line was said more than 15 s ago is dropped
    h.tick(16_000)
    h.p.hint([{ kind: 'question', subject: 'Okta group mapping', line: said }])
    await h.p.idle()
    expect(h.cards).toHaveLength(1)
    const t = h.rec.timing()!.proactive!
    expect(t).toMatchObject({ hinted: 2, capped: 1 })
    expect(t.moments).toBeGreaterThanOrEqual(2)
  })
})

describe('lookups made ahead by kind (#198 part 4)', () => {
  it('a competitor said twice gets comparison and migration looked up ahead', async () => {
    const h = harness({ withStore: false, competitors: ['contoso'] })
    h.p.push(line('Them', 'We use Contoso today.'))
    h.p.push(line('Them', 'Contoso is cheaper though.'))
    await h.p.idle()
    const queries = h.find.mock.calls.map(c => `${c[0].kind}:${c[0].query}`)
    expect(queries).toEqual(expect.arrayContaining(['competitor:Contoso comparison', 'competitor:Contoso migration']))
    expect(h.rec.timing()!.proactive!.prefetched).toBe(2)
  })

  it('two of their questions on the same subject get its docs looked up ahead; the user\'s own never count', async () => {
    const h = harness({ withStore: false })
    h.p.push(line('Them', 'How do audit logs get exported?'))
    h.p.push(line('Me', 'Do audit logs include reads?'), true)
    expect(h.find.mock.calls.map(c => c[0].query)).not.toContain('audit logs docs')
    h.p.push(line('Them', 'Can audit logs go to object storage?'))
    await h.p.idle()
    expect(h.find.mock.calls.map(c => `${c[0].kind}:${c[0].query}`)).toContain('question:audit logs docs')
  })

  it('lookups ahead use the competitor terms as Settings validates them: a refused term never trends', async () => {
    const competitors = [...competitorTermsOf({ oleCompetitorTerms: ['Contoso', 'rival.com', 'ops@rival.io'] })]
    expect(competitors).toEqual(['contoso'])
    const h = harness({ withStore: false, competitors })
    h.p.push(line('Them', 'We also asked rival.com and Contoso.'))
    h.p.push(line('Them', 'rival.com and Contoso both quoted.'))
    await h.p.idle()
    const queries = h.find.mock.calls.map(c => c[0].query)
    expect(queries).toContain('Contoso comparison')
    expect(queries.some(q => /rival/i.test(q))).toBe(false)
  })

  it('a lookup ahead never takes the minute\'s last slot', async () => {
    const h = harness({ withStore: false, competitors: ['contoso'], maxPerMinute: 2 })
    h.p.push(line('Them', 'We use Contoso today.'))
    h.p.push(line('Them', 'Contoso is cheaper though.'))
    await h.p.idle()
    expect(h.rec.timing()!.proactive).toMatchObject({ lookups: 1, prefetched: 0 })
  })
})

describe('proactive timing, new counts (#198 part 4)', () => {
  it('hints and rewrites are saved and read back; a call saved before them still reads', () => {
    const rec = createLatencyRecorder()
    rec.proactive('moment'); rec.proactive('hint'); rec.proactive('rewrite', 800); rec.proactive('verbatim', 2000); rec.proactive('shown', 1500)
    const t = rec.timing()!
    expect(t.proactive).toMatchObject({ hinted: 1, rewritten: 1, verbatim: 1, rewrite: { count: 2 } })
    expect(savedTiming(JSON.parse(JSON.stringify(t)))!.proactive).toEqual(t.proactive)
    expect(timingLine(t)).toContain('1 from the bullets reply, 1 rewritten, 1 kept as found, rewrite p50')
    const old = savedTiming({ proactive: { moments: 2, lookups: 1, cacheHits: 0, shown: 1, quiet: 0, capped: 0, prefetched: 0 } })!.proactive!
    expect(old.hinted).toBeUndefined()
    expect(timingLine({ proactive: old })).not.toContain('rewritten')
  })
})
