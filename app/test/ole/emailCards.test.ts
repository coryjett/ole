import { describe, expect, it, vi } from 'vitest'
import { cardDrop, createBulletsEngine, parseBulletItem, type ChatFn } from '../../src/main/ole/core/bullets'
import { decodeEntities, isMailNoise, isReplyHeader, stripReplies, withoutEmails } from '../../src/main/ole/core/emailText'
import { cleanInvite } from '../../src/main/ole/core/inviteHints'
import { pickCard, REWRITE_SYSTEM, segmentsOf, type Moment } from '../../src/main/ole/core/proactive'
import { createLatencyRecorder, savedTiming, timingLine } from '../../src/main/ole/core/latency'
import { providersOf } from '../../src/main/ole/core/providers'
import { callEnded, validateUsage } from '../../src/main/ole/core/usage'
import type { OleBullet, OleProviders } from '../../src/main/ole/core/types'
import type { FoundHit } from '../../src/main/ole/core/finder'

// Ole 0.1.6-rc.8: a Live card read "On Mon, Nov 30, 2026 at 4:31 PM <name> &lt;<address>&gt; wrote...", a reply header
// from an email thread a lookup returned, entities and all. Entities are decoded before a result is cut into pieces,
// an email's reply plumbing (headers, separators, quoted lines) never becomes a card, and an address is never a card's
// content.

const GMAIL = 'On Mon, Nov 30, 2026 at 4:31 PM Sam Lee <sam@example.com> wrote:'
const GMAIL_ENCODED = 'On Mon, Nov 30, 2026 at 4:31 PM Sam Lee &lt;sam@example.com&gt; wrote:'
const OUTLOOK = [
  'From: Sam Lee <sam@example.com>',
  'Sent: Monday, November 30, 2026 4:31 PM',
  'To: Alex Kim <alex@example.org>',
  'Cc: Platform Team <platform@example.org>',
  'Subject: RE: Renewal terms',
].join('\n')
const OUTLOOK_FLAT = 'From: Sam Lee <sam@example.com> Sent: Monday, November 30, 2026 4:31 PM To: Alex Kim <alex@example.org> Subject: RE: Renewal terms'

/** an interactions lookup's result: an email thread with its reply quoted, as a server stored it (entities encoded) */
const THREAD = JSON.stringify({ interactions: [{
  id: 'int_1', type: 'email', date: '2026-12-01', subject: 'Re: Pilot plan',
  body: `Thanks, we will start the pilot in two regions next week.\n\n${GMAIL_ENCODED}\n&gt; Can you confirm the pilot regions?\n&gt; We need SSO first.`,
}] })

describe('HTML entities read as their characters', () => {
  it('decodes the named and numeric ones, in one pass', () => {
    expect(decodeEntities('Sam &amp; Alex &lt;sam@example.com&gt; said &quot;yes&quot; &#39;today&#39;&nbsp;ok')).toBe('Sam & Alex <sam@example.com> said "yes" \'today\' ok')
    expect(decodeEntities('it&#8217;s &#x2019;n&#X41; &hellip;')).toBe('it’s ’nA …')
    // one pass: an encoded entity stays one level encoded, never decoded twice
    expect(decodeEntities('&amp;lt;b&amp;gt;')).toBe('&lt;b&gt;')
    // unknown or invalid ones stay as they are; plain text is untouched
    expect(decodeEntities('&bogus; &#xD800; &#0; R&D, AT&T')).toBe('&bogus; &#xD800; &#0; R&D, AT&T')
  })
  it('the invite reader uses the same helper', () => {
    expect(cleanInvite('Example Co POC kickoff &amp; scoping&nbsp;&#8212; agenda')).toBe('Example Co POC kickoff & scoping — agenda')
  })
})

describe('an email\'s reply plumbing is no card', () => {
  it('a Gmail reply header, plain and entity-encoded, and cut short', () => {
    expect(isReplyHeader(GMAIL)).toBe(true)
    expect(isReplyHeader(GMAIL_ENCODED)).toBe(true)
    expect(isReplyHeader('On Mon, Nov 30, 2026 at 4:31 PM Sam Lee &lt;sam@example.com&gt; wrote...')).toBe(true)
    expect(isReplyHeader('On Mon, Nov 30, 2026 at 4:31 PM Sam Lee <sam@example.com> wrote…')).toBe(true)
    expect(isReplyHeader('On 30 Nov 2026, at 16:31, Sam Lee wrote:')).toBe(true)
  })
  it('an Outlook header, line by line or on one line, and the separators', () => {
    for (const l of OUTLOOK.split('\n').slice(0, 4)) expect(isReplyHeader(l), l).toBe(true)
    expect(isReplyHeader(OUTLOOK_FLAT)).toBe(true)
    expect(isReplyHeader('-----Original Message-----')).toBe(true)
    expect(isReplyHeader('---------- Forwarded message ---------')).toBe(true)
  })
  it('a quoted line', () => {
    expect(isReplyHeader('> Can you confirm the pilot regions?')).toBe(true)
    expect(isReplyHeader('&gt; We need SSO first.')).toBe(true)
    expect(isReplyHeader('>> nested quote from an older reply')).toBe(true)
  })
  it('ordinary sentences with "wrote", "on Monday" or a field-like word stay', () => {
    for (const t of ['Sam wrote the migration plan on Monday.', 'On Monday the team wrote up the rollout steps.', 'On Monday, Sam wrote.',
      'On Monday Sam said the pilot starts in March.', 'Alex wrote that the gateway handles 2,000 requests a second.',
      'From the security team: SSO is required before the pilot.', 'Subject to legal review, the discount is 10%.',
      'Sent the signed order form to procurement on Nov 30.', 'Pilot regions: us-east and eu-west, 3 > 2 clusters planned.'])
      expect(isReplyHeader(t), t).toBe(false)
  })
  it('a thread is stripped of its headers and quoted lines; what the messages say stays', () => {
    const t = stripReplies(`Approved for three years.\n\n${OUTLOOK}\n\nWe can offer a 10% discount.\n\n-----Original Message-----\nPricing stays flat.\n> quoted line`)
    expect(t).toContain('Approved for three years.')
    expect(t).toContain('We can offer a 10% discount.')
    expect(t).toContain('Pricing stays flat.')
    expect(t).not.toMatch(/From:|Sent:|To:|Cc:|Subject:|Original Message|quoted line/)
    // inside one line (a thread flattened by its server)
    const flat = stripReplies(`Approved. ${OUTLOOK_FLAT}\nWe can offer a 10% discount. ${GMAIL} Pricing stays flat.`)
    expect(flat).not.toMatch(/wrote|Sent:|sam@example\.com/)
    expect(flat).toContain('We can offer a 10% discount.')
    expect(flat).toContain('Pricing stays flat.')
    // a text with no thread in it is returned as it was, its "> " lines too (a docs page's blockquote is content)
    expect(stripReplies('> Rate limits apply per route.\nSee the gateway docs.')).toBe('> Rate limits apply per route.\nSee the gateway docs.')
    expect(segmentsOf('> Rate limits apply per route, not per gateway.\nSee the gateway docs.')).toContain('Rate limits apply per route, not per gateway.')
    expect(stripReplies('Sam wrote the plan.\nOn Monday the pilot starts.')).toBe('Sam wrote the plan.\nOn Monday the pilot starts.')
  })
})

describe('an email address is never a card\'s content', () => {
  it('addresses are taken out and the line tidied', () => {
    expect(withoutEmails('Sam Lee (sam@example.com) confirmed the pilot starts in March')).toBe('Sam Lee confirmed the pilot starts in March')
    expect(withoutEmails('Pilot owner is Sam Lee <sam@example.com>, renewal in May')).toBe('Pilot owner is Sam Lee, renewal in May')
    expect(withoutEmails('Send the order form to mailto:legal@example.com by Friday')).toBe('Send the order form by Friday')
    expect(withoutEmails('No address here')).toBe('No address here')
  })
  it('a card that is an address with little else is mail noise', () => {
    for (const t of ['Sam Lee <sam@example.com>', 'Contact: sam@example.com', 'The renewal contact is sam@example.com', GMAIL, GMAIL_ENCODED, '> We need SSO first.'])
      expect(isMailNoise(t), t).toBe(true)
    for (const t of ['Sam Lee (sam@example.com) confirmed the pilot starts in March', 'Globex will pilot the gateway in two regions'])
      expect(isMailNoise(t), t).toBe(false)
    expect(cardDrop(GMAIL_ENCODED, [])).toBe('email')
    expect(cardDrop('Sam Lee <sam@example.com>', [])).toBe('email')
  })
})

describe('proactive cards from an email thread', () => {
  const line = { speaker: 'Them', text: 'Sam Lee is driving the pilot for us', startMs: 0 }
  const hit = (result: string): FoundHit => ({ from: 'local', name: 'store__record', argsJson: '{}', server: 'Records', tool: 'get_interactions', result })
  it('segments: entities decoded, no reply header, no quoted line', () => {
    const segs = segmentsOf(THREAD)
    expect(segs).toContain('Thanks, we will start the pilot in two regions next week.')
    expect(segs.some(s => /wrote|&lt;|&gt;|sam@example\.com|confirm the pilot regions|SSO first/.test(s)), segs.join(' | ')).toBe(false)
    // a plain-text result too
    const plain = segmentsOf(`The pilot starts in two regions next week.\n${GMAIL}\n> Can you confirm the pilot regions?`)
    expect(plain).toEqual(['The pilot starts in two regions next week.'])
  })
  it('the header is never the card; the reply\'s own words are', () => {
    const m: Moment = { kind: 'product', type: 'say', term: 'regions', query: 'regions', line: { ...line, text: 'How many regions will the pilot cover?' } }
    const picked = pickCard(m, [hit(THREAD)])
    expect(picked?.card.text).toBe('Thanks, we will start the pilot in two regions next week.')
    expect(picked?.card.type).toBe('say')
  })
  it('a thread that is only a header and quoted lines makes no card', () => {
    const m: Moment = { kind: 'person', type: 'say', term: 'Sam Lee', query: 'Sam Lee', line }
    expect(pickCard(m, [hit(JSON.stringify({ body: `${GMAIL_ENCODED}\n&gt; Sam Lee will check the pilot regions.` }))])).toBeNull()
    expect(pickCard(m, [hit(OUTLOOK)])).toBeNull()
  })
  it('a line that is only an address is dropped and counted as email; an address in a line is taken out', () => {
    const m: Moment = { kind: 'person', type: 'say', term: 'Sam Lee', query: 'Sam Lee', line }
    const drops: string[] = []
    expect(pickCard({ ...m, line: { ...line, text: 'We should loop in Sam Lee' } }, [hit('Sam Lee <sam@example.com>, pilot owner')], { onDrop: k => drops.push(k) })).toBeNull()
    expect(drops).toEqual(['email'])
    const pilot: Moment = { kind: 'product', type: 'say', term: 'pilot', query: 'pilot', line: { ...line, text: 'Tell us about the pilot' } }
    const kept = pickCard(pilot, [hit('The pilot owner (sam@example.com) confirmed it starts in March.')])
    expect(kept?.card.text).toBe('The pilot owner confirmed it starts in March.')
  })
  it('the rewrite prompt says it', () => {
    expect(REWRITE_SYSTEM).toContain('reply header')
  })
})

describe('model-written cards', () => {
  it('a bullet\'s text and quote have their entities decoded', () => {
    const b = parseBulletItem({ text: 'Pilot &amp; SSO start &quot;next week&quot;', source: 'interactions', quote: 'We&#39;ll start the pilot &amp; SSO next week.' })
    expect(b?.text).toBe('Pilot & SSO start "next week"')
    expect(b?.quote).toBe("We'll start the pilot & SSO next week.")
  })
  it('the engine drops a reply header or an address as email, and takes addresses out of a card', async () => {
    const answer = JSON.stringify({ bullets: [
      { text: 'On Mon, Nov 30, 2026 at 4:31 PM Sam Lee &lt;sam@example.com&gt; wrote...', source: 'interactions', act: true, type: 'say' },
      { text: 'Renewal contact: legal@example.org', source: 'interactions', act: true, type: 'say' },
      { text: 'Sam Lee (sam@example.com) confirmed the pilot starts in March', source: 'interactions', act: true, type: 'say' },
    ] })
    let last: OleBullet[] = []
    const drops: string[] = []
    const logs: string[] = []
    const chat: ChatFn = async () => ({ content: answer })
    const engine = createBulletsEngine({ chat, tools: () => [], callTool: async () => '', context: () => null, onBullets: all => { last = all }, now: () => 0, log: l => logs.push(l),
      onDrop: kind => drops.push(kind) })
    engine.push({ speaker: 'Them', text: 'When does the pilot start?', startMs: 0 })
    await vi.waitFor(() => expect(logs).toHaveLength(1))
    engine.stop()
    expect(drops).toEqual(['email', 'email'])
    expect(last.map(b => b.text)).toEqual(['Sam Lee confirmed the pilot starts in March'])
  })
})

describe('email drops are counted: the timing line and usage stats', () => {
  it('the recorder counts them, the line says so, a saved timing reads them back', () => {
    const r = createLatencyRecorder()
    r.dropped('email'); r.dropped('email'); r.dropped('title')
    const t = r.timing()!
    expect(t.dropped).toEqual({ titles: 1, logistics: 0, emails: 2 })
    expect(timingLine(t)).toBe('ole timing: cards dropped 1 title, 0 logistics, 2 email')
    expect(savedTiming(JSON.parse(JSON.stringify(t)))?.dropped).toEqual({ titles: 1, logistics: 0, emails: 2 })
    // a call saved before rc.8 reads as it did
    expect(savedTiming({ dropped: { titles: 2, logistics: 1 } })?.dropped).toEqual({ titles: 2, logistics: 1 })
  })
  it('call_ended carries email_cards_dropped and passes the schema', () => {
    const providers: OleProviders = providersOf({ oleAssistant: 'openai', oleTranscription: 'openai', oleChatModel: 'm', olePrepareModel: 'm', oleTranscribeModel: 't' })
    const e = callEnded({ durationMs: 60_000, bullets: [], timing: { dropped: { titles: 0, logistics: 0, emails: 4 } }, servers: 1, tools: 2, providers, firstCardMs: null, goDeeper: 0, asks: 0, briefing: 'ready' })
    expect(e.properties).toMatchObject({ email_cards_dropped: 4 })
    expect(() => validateUsage(e as never)).not.toThrow()
    const none = callEnded({ durationMs: 0, bullets: [], timing: undefined, servers: 0, tools: 0, providers, firstCardMs: null, goDeeper: 0, asks: 0, briefing: 'none' })
    expect(none.properties).toMatchObject({ email_cards_dropped: 0 })
  })
})
