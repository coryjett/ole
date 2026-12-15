import { describe, expect, it, vi } from 'vitest'
import { askedNow, BULLETS_SYSTEM, cardDrop, createBulletsEngine, parseBulletItem, type ChatFn } from '../../src/main/ole/core/bullets'
import { isBareTitle, isDatedTitle, isLogistics, listStyle, recordTitles, titleOnly, titleWords } from '../../src/main/ole/core/cardFilter'
import { pickCard, REWRITE_SYSTEM, segmentsOf, type Moment } from '../../src/main/ole/core/proactive'
import { wholeLine } from '../../src/main/ole/core/wholeText'
import { createLatencyRecorder, savedTiming, timingLine } from '../../src/main/ole/core/latency'
import { callEnded, validateUsage } from '../../src/main/ole/core/usage'
import type { OleBullet, OleProviders } from '../../src/main/ole/core/types'
import type { FoundHit } from '../../src/main/ole/core/finder'

// Ole 0.1.6: cards that state no fact are dropped before they show (a record's title alone, scheduling from another
// call), They just asked only for a question heard now, and excerpts from search results read whole.

const SEARCH = JSON.stringify({ acc1: { accountName: 'Globex', matches: [
  '[Title] Initech | Globex - Gateway Discussion (2026-08-11)',
  '[Call brief] ...ex asked for SSO before the pilot. Globex will pilot the gateway in two regions...',
] }, acc2: { accountName: 'Umbrella', matches: ['[Call brief] ...brella completed upgrades in the US and UK...'] } })
const CALLS = JSON.stringify({ calls: [
  { title: 'Acme quarterly review', date: '2026-08-11', brief: 'Acme agreed to a 15% discount for three years.' },
  { title: 'Acme pricing sync', date: '2026-09-02', brief: 'Pricing stays flat.' },
] })

describe('a record title alone is no card', () => {
  it('normalizes case, punctuation, a trailing date and separators', () => {
    expect(titleWords('Initech | Globex - Gateway Discussion (2026-08-11)')).toEqual(['initech', 'globex', 'gateway', 'discussion'])
    expect(titleWords('INITECH / GLOBEX: gateway discussion, Aug 11, 2026.')).toEqual(['initech', 'globex', 'gateway', 'discussion'])
    expect(titleWords('Acme review 11 Aug 2026')).toEqual(['acme', 'review'])
  })

  it('finds titles and names in a result: name fields (whole or cut short) and "[Title]" pieces', () => {
    expect(recordTitles(CALLS)).toEqual(expect.arrayContaining(['Acme quarterly review', 'Acme pricing sync']))
    expect(recordTitles(SEARCH)).toEqual(expect.arrayContaining(['Globex', 'Umbrella', 'Initech | Globex - Gateway Discussion (2026-08-11)']))
    // a result cut short still gives its complete fields
    expect(recordTitles(CALLS.slice(0, 80))).toContain('Acme quarterly review')
    // an excerpt is not a title
    expect(recordTitles(SEARCH).some(t => t.includes('SSO'))).toBe(false)
  })

  it('drops a card that is a title, with or without its date, and a near match (about 0.9 of the words)', () => {
    const titles = recordTitles(SEARCH)
    expect(isBareTitle('Initech | Globex - Gateway Discussion (2026-08-11)', titles)).toBe(true)
    expect(isBareTitle('initech/globex: gateway discussion', titles)).toBe(true)
    expect(isBareTitle('Globex', titles)).toBe(true)
    expect(cardDrop('Acme Quarterly Review (2026-08-11)', [CALLS])).toBe('title')
  })

  it('keeps a title inside a sentence that says something', () => {
    const results = [SEARCH, CALLS]
    expect(cardDrop('Globex asked for SSO in the Gateway Discussion (2026-08-11)', results)).toBeNull()
    expect(cardDrop('Acme quarterly review: 15% discount for three years', results)).toBeNull()
    expect(cardDrop('Globex will pilot the gateway in two regions', results)).toBeNull()
  })

  it('drops a bare "Title (date)" with no verb only when a list-style lookup answered', () => {
    expect(isDatedTitle('Umbrella | Hooli - Mesh Planning (2026-07-01)')).toBe(true)
    expect(isDatedTitle('Hooli renewal closed (2026-07-01)')).toBe(false)
    expect(isDatedTitle('Mesh planning')).toBe(false)
    expect(listStyle(SEARCH)).toBe(true)
    expect(listStyle('One paragraph of docs text.')).toBe(false)
    expect(titleOnly('Umbrella | Hooli - Mesh Planning (2026-07-01)', { titles: [], listed: true })).toBe(true)
    expect(titleOnly('Umbrella | Hooli - Mesh Planning (2026-07-01)', { titles: [], listed: false })).toBe(false)
  })

  it('ordinary facts with dates stay', () => {
    for (const t of ['Renewal due 2026-09-30, signed by Acme legal', 'Acme upgraded to 2.3 on 12 Nov', 'Pilot starts Jan 15 with two teams', 'Contract renews 30 June 2027'])
      expect(cardDrop(t, [SEARCH, CALLS])).toBeNull()
  })
})

describe('scheduling from another call is no card', () => {
  it('drops hard stops, someone out, reschedules, time zones and meeting times', () => {
    for (const t of ["Sam's Friday hard stop is at 3 PM.", 'Priya is out next week', 'Jordan is OOO until Monday', 'Call rescheduled to Thursday 10am ET',
      'Can we push the sync to 4 PM?', 'Meeting time moved to 9:30 PT', 'Time zones: Sam is in CET', "Sam Lee's hard stop is at 3 PM"]) expect(isLogistics(t), t).toBe(true)
  })
  it('keeps facts that mention a date or a move', () => {
    for (const t of ['Gateway upgrade rescheduled to Friday after the CVE fix', 'Renewal moved to March after the budget freeze', 'Pilot starts Monday with two teams',
      'Out of scope: multi-region failover', 'Security review signed off last week', 'Rate limits are per time window, not per call', 'Gateway 2.0 is out next week',
      'Sam Lee is out next week, so the POC review needs a new owner']) expect(isLogistics(t), t).toBe(false)
  })
})

describe('They just asked only answers a question heard now', () => {
  const q = { speaker: 'Them', text: 'How do you handle SSO for agents?', startMs: 0 }
  const s = { speaker: 'Them', text: 'We rolled out the gateway last month.', startMs: 1000 }
  it('needs a question from the other side in the turn, and the card\'s heard from it', () => {
    expect(askedNow(undefined, [q])).toBe(true)
    expect(askedNow('handle SSO for agents', [q, s])).toBe(true)
    expect(askedNow('rolled out the gateway', [q, s])).toBe(false)
    expect(askedNow(undefined, [s])).toBe(false)
    // the user's own question is not theirs
    expect(askedNow(undefined, [{ ...q, speaker: 'Me' }])).toBe(false)
  })

  it('the engine demotes an asked card with no question heard to worth saying, and drops title and logistics cards', async () => {
    const tool = { name: 's__search_calls', serverId: 's', serverName: 'S', tool: 'search_calls', description: '', parameters: { type: 'object' } }
    const answer = JSON.stringify({ bullets: [
      { text: 'Initech | Globex - Gateway Discussion (2026-08-11)', source: 'search calls', act: true, type: 'say' },
      { text: "Sam's Friday hard stop is at 3 PM.", source: 'search calls', act: true, type: 'asked' },
      { text: 'Globex asked for SSO before the pilot', source: 'search calls', act: true, type: 'asked' },
    ] })
    const chat = vi.fn<ChatFn>()
      .mockImplementationOnce(async () => ({ content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 's__search_calls', arguments: '{"query":"gateway"}' } }] }))
      .mockImplementationOnce(async () => ({ content: answer }))
    let last: OleBullet[] = []
    const drops: string[] = []
    const logs: string[] = []
    const engine = createBulletsEngine({ chat, tools: () => [tool], callTool: async () => SEARCH, context: () => null, onBullets: all => { last = all }, now: () => 0, log: l => logs.push(l),
      onDrop: kind => drops.push(kind) })
    engine.push({ speaker: 'Them', text: 'We rolled out the gateway last month.', startMs: 0 })
    await vi.waitFor(() => expect(logs).toHaveLength(1))
    engine.stop()
    expect(drops).toEqual(['title', 'logistics'])
    expect(last.map(b => [b.text, b.type])).toEqual([['Globex asked for SSO before the pilot', 'say']])
  })

  it('a question heard in the turn keeps the label', async () => {
    const answer = JSON.stringify({ bullets: [{ text: 'SSO for agents goes through the token exchange', source: 'product docs', act: true, type: 'asked' }] })
    let last: OleBullet[] = []
    const logs: string[] = []
    const engine = createBulletsEngine({ chat: async () => ({ content: answer }), tools: () => [], callTool: async () => '', context: () => null, onBullets: all => { last = all }, now: () => 0, log: l => logs.push(l) })
    engine.push({ speaker: 'Them', text: 'How do you handle SSO for agents?', startMs: 0 })
    await vi.waitFor(() => expect(logs).toHaveLength(1))
    engine.stop()
    expect(last[0].type).toBe('asked')
  })

  it('the prompts say it', () => {
    expect(BULLETS_SYSTEM).toContain("A record's title or name alone (a past call's title and date, a document's name) is never a bullet")
    expect(BULLETS_SYSTEM).toContain('Scheduling and availability from other calls')
    expect(BULLETS_SYSTEM).toContain('a question from a past call is never "asked"')
    expect(REWRITE_SYSTEM).toContain("A record's title or name alone is never a card")
    expect(REWRITE_SYSTEM).toContain('Scheduling and availability from other calls')
  })
})

describe('proactive cards: the same filters and the same label rule', () => {
  const line = { speaker: 'Them', text: 'We are looking at the Gateway for Globex', startMs: 0 }
  const m: Moment = { kind: 'product', type: 'say', term: 'Gateway', query: 'Gateway', line }
  const hit = (result: string): FoundHit => ({ from: 'server', name: 's__search_calls', argsJson: '{}', server: 'S', tool: 'search_calls', result })
  it('skips a title line for the next best, and counts the drop', () => {
    const drops: string[] = []
    const result = JSON.stringify({ a: { accountName: 'Globex', matches: ['[Title] Initech | Globex - Gateway Discussion (2026-08-11)', '[Call brief] ...ex will pilot the Gateway in two regions next quarter...'] } })
    const picked = pickCard(m, [hit(result)], { onDrop: k => drops.push(k) })
    // the half word the server cut ("...ex") goes, and the card starts after an ellipsis, never with the title
    expect(picked?.card.text).toBe('…will pilot the Gateway in two regions next…')
    expect(drops).toEqual(['title'])
  })
  it('a line that is only scheduling makes no card', () => {
    const drops: string[] = []
    const picked = pickCard({ ...m, kind: 'person', term: 'Sam Lee', query: 'Sam Lee' }, [hit("Sam Lee's Friday hard stop is at 3 PM.")], { onDrop: k => drops.push(k) })
    expect(picked).toBeNull()
    expect(drops).toEqual(['logistics'])
  })
  it('They just asked only when its line asks', () => {
    const asked: Moment = { kind: 'question', type: 'asked', term: 'gateway regions', query: 'gateway regions', line }
    const r = hit('Globex runs the gateway in two regions with failover between them.')
    expect(pickCard(asked, [r])?.card.type).toBe('say')
    expect(pickCard({ ...asked, line: { ...line, text: 'Which gateway regions do you run?' } }, [r])?.card.type).toBe('asked')
  })
})

describe('search-result excerpts read whole', () => {
  it('a model line copied with the server\'s cut marks: a whole start, a whole end, never inside a bracket', () => {
    expect(wholeLine('...additional large orgs were named (e.g., Acme...')).toBe('…additional large orgs were named…')
    expect(wholeLine('...Umbrella completed upgrades in the US and UK...')).toBe('…Umbrella completed upgrades in the US and UK…')
    // a clause start after the ellipsis, its leading conjunction and article dropped; never a dangling word last
    expect(wholeLine('...the policy applies, but the request is refused before the gateway and')).toBe('…request is refused before the gateway…')
    // an ellipsis around a complete sentence goes
    expect(wholeLine('...Globex signed the renewal in May.')).toBe('Globex signed the renewal in May.')
    expect(wholeLine('Globex signed the renewal in May....')).toBe('Globex signed the renewal in May.')
    // no cut: as it was
    expect(wholeLine('Same 429s at a fintech, fixed in 2.3')).toBe('Same 429s at a fintech, fixed in 2.3')
    expect(wholeLine('has source')).toBe('has source')
  })
  it('a bullet\'s text and quote are cleaned as they are parsed', () => {
    const b = parseBulletItem({ text: '...an authentication policy is applied, but the request is denied...', source: 'search calls', quote: '...ex asked for SSO. Globex will pilot the gateway...' })
    expect(b?.text.startsWith('…')).toBe(true)
    expect(b?.text.endsWith('...')).toBe(false)
    expect(b?.text).not.toMatch(/\b(?:the|and|of)…$/)
    expect(b?.quote).toBe('Globex will pilot the gateway…')
  })
  it('search results\' "[label] ...excerpt..." pieces, and a short field joined with an excerpt, start and end whole', () => {
    const segs = segmentsOf(SEARCH)
    // a sentence start after the cut, the half word the server cut at the end dropped
    expect(segs).toContain('Globex will pilot the gateway in two…')
    expect(segs).toContain('…completed upgrades in the US…')
    expect(segs.every(s => !/^(?:\.{3})/.test(s) && !/\.{3}$/.test(s))).toBe(true)
    const pair = segmentsOf(JSON.stringify([{ title: 'Acme sync', snippet: '...me agreed to the pilot, and legal signs next week...' }, { title: 'x', snippet: 'y' }]))
    // each field is read whole once: the excerpt keeps its words, starting at a clause after an ellipsis
    expect(pair).toContain('Acme sync: …legal signs next…')
    expect(pair.some(s => s.includes('...'))).toBe(false)
  })
})

describe('the drops are counted: the timing line and usage stats', () => {
  it('the recorder counts each kind and the line says so; a saved timing reads it back', () => {
    const r = createLatencyRecorder()
    expect(r.timing()).toBeUndefined()
    r.dropped('title'); r.dropped('title'); r.dropped('logistics')
    const t = r.timing()!
    expect(t.dropped).toEqual({ titles: 2, logistics: 1 })
    expect(timingLine(t)).toBe('ole timing: cards dropped 2 title, 1 logistics')
    expect(savedTiming(JSON.parse(JSON.stringify(t)))?.dropped).toEqual({ titles: 2, logistics: 1 })
    expect(savedTiming({ dropped: { titles: 'x' } })).toBeUndefined()
  })
  it('call_ended carries title_cards_dropped and logistics_cards_dropped, and passes the schema', () => {
    const providers = { assistant: 'openai', transcription: 'openai', openaiChatModel: 'm', openaiPrepareModel: 'm', openaiTranscribeModel: 't', customModel: '', customKeySource: 'key', customKeyCommand: '', customKeyRefreshSec: 60, prepareOn: 'assistant' } as unknown as OleProviders
    const e = callEnded({ durationMs: 60_000, bullets: [], timing: { dropped: { titles: 3, logistics: 2 } }, servers: 1, tools: 2, providers, firstCardMs: null, goDeeper: 0, asks: 0, briefing: 'ready' })
    expect(e.properties).toMatchObject({ title_cards_dropped: 3, logistics_cards_dropped: 2 })
    expect(() => validateUsage(e as never)).not.toThrow()
    const none = callEnded({ durationMs: 0, bullets: [], timing: undefined, servers: 0, tools: 0, providers, firstCardMs: null, goDeeper: 0, asks: 0, briefing: 'none' })
    expect(none.properties).toMatchObject({ title_cards_dropped: 0, logistics_cards_dropped: 0 })
  })
})
