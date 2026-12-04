// Ole: proactive lookups during a call (#198 part 4). Each new transcript line is read for a moment worth a lookup (a
// question asked, a product or feature, a competitor, a ticket or bug, a person, a number) with string work only, no
// model call. The lookup runs in the background through the one lookup entry point (finder.ts: the call's local store
// first, then docs, then the servers, cached for the call, capped per minute). A Right now card is shown only when the
// result says something useful now (They just asked, Worth saying, Watch, Ask next): one line taken from the result,
// with its source. Otherwise nothing. A topic that keeps coming up gets its next likely lookups made ahead, so the
// card is instant when the question lands. Nothing here knows a particular server, tool or record shape.
//
// Lines are taken as they arrive, not from OleSession.onIncrement: increments come at the bullets turn's pace (10 to
// 45 s), too late for a card within about 5 s. The bullets turn sees the cards made here (they join its list) and does
// not repeat them, so there is no extra model round trip.
import type { LocalStore, OleBullet, OleCardType, PreparedContext } from './types'
import type { Found, FoundHit, LookupKind } from './finder'
import type { LatencyRecorder } from './latency'
import { anonymityFor, BULLET_MAX, candidateTerms, contentWords, isQuestion, nameTerms, nearDuplicate, type TranscriptLine } from './bullets'
import { KNOWN_PRODUCTS, productTerm } from './enrich'
import { anonymizeSource } from './anonymize'
import { cleanLabel, keepLink, receivedUrls } from './links'

/** how each kind of card is labeled (#198 part 3) */
export const CARD_LABEL: Record<OleCardType, string> = { asked: 'They just asked', say: 'Worth saying', watch: 'Watch', next: 'Ask next' }

/** proactive lookups a minute: below the finder's own cap (6), so Go deeper always has room */
export const PROACTIVE_PER_MINUTE = 4
/** lookups running at once, and moments waiting for a slot; past that a moment is dropped (counted as capped) */
const RUNNING_MAX = 2
const WAITING_MAX = 4
/** a moment still waiting this long after it was said is no longer "now": dropped (capped) */
export const STALE_MS = 15_000
/** a slow source's late answer still makes a card up to this long after the moment */
export const LATE_CARD_MS = 20_000
/** moments taken from one line */
const MOMENTS_PER_LINE = 2
/** a topic trends when it comes up this many times within the window: its next likely lookups are made ahead */
export const TREND_MIN = 3
export const TREND_WINDOW_MS = 3 * 60_000
/** what is looked up ahead for a trending product or feature */
export const AHEAD = ['setup', 'known issues', 'release notes'] as const
/** topics a call gets lookups ahead for */
const TRENDS_MAX = 4
/** words of a question kept for its lookup */
const QUESTION_WORDS = 8

/** a lookup-worthy moment in a line: what to look up, the card it would make, and the line it is about */
export type Moment = { kind: LookupKind; type: OleCardType; term: string; query: string; line: TranscriptLine; value?: string; unit?: string }

const STOP = new Set(('a an the and or but nor so of to in on at by for with from into onto over under about as than then is are was were be been being am '
  + 'do does did done has have had having will would can could should may might must shall it its this that these those there here their they them '
  + 'he she his her we our you your i me my us not no yes also too very just only still already again now same more most less some any all each per '
  + 'via what which who whom whose when where why how if while after before since until up down out off new get got go going want wanted need needed '
  + 'like know think thing things really actually maybe kind sort lot okay ok yeah right well so um uh hey hi thanks thank please sure tell say said').split(' '))

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const wordRe = (term: string) => new RegExp(`(?<![\\p{L}\\p{N}])${term.trim().split(/\s+/).map(escapeRe).join('\\s+')}(?![\\p{L}\\p{N}])`, 'iu')
const strip = (tok: string) => tok.replace(/^[^\p{L}\p{N}#]+|[^\p{L}\p{N}+#]+$/gu, '').replace(/['’]s$/, '')
const clip = (s: string, n: number) => {
  if (s.length <= n) return s
  const cut = s.slice(0, n - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > n * 0.6 ? cut.slice(0, space) : cut).replace(/[;,:\s]+$/, '')}…`
}

const TICKET_ID = /(?:^|[\s(])#(\d{2,})\b|\b(?:ticket|case|issue|bug|incident)\s+(?:no\.?\s*|number\s*)?#?([A-Z]{0,6}-?\d{2,})\b|\b([A-Z]{2,6}-\d{2,})\b/i
const BUG = /\b(bugs?|errors?|crash(?:es|ing)?|broken|outages?|regressions?|failing|fails|failures?|timeouts?|leaks?|[45]\d\ds)\b/i
const COMPETITOR_CUE = /\b(?:compared (?:to|with)|versus|vs\.?|evaluat(?:e|ing|ed)|switch(?:ing|ed)? (?:from|to)|mov(?:e|ing) (?:off|away from)|migrat(?:e|ing) (?:off|away from)|instead of|alternatives? to|replac(?:e|ing)|looking at|competitors? (?:like|such as)?)\s+([\p{Lu}][\p{L}\p{N}.+-]*)/u
const NUMBER_UNIT = /(?<![\p{L}\p{N}.])(\d[\d,]*(?:\.\d+)?\s*(?:k|m)?)\s*(%|percent|users|seats|clusters|nodes|services|apis|requests|rps|tps|qps|ms|milliseconds|seconds|gb|tb|regions|teams|engineers|developers|licenses|licences|namespaces|workloads|pods|tenants|environments|sites|locations|employees)\b/iu

/** the competitors' names in the settings (`oleCompetitorTerms`): lower case, at most 200; the person's own list */
export function competitorTermsOf(settings: { oleCompetitorTerms?: unknown }): Set<string> {
  const v = settings.oleCompetitorTerms
  if (!Array.isArray(v)) return new Set()
  return new Set(v.filter((t): t is string => typeof t === 'string').map(t => t.trim().toLowerCase()).filter(t => /^[\p{L}\p{N}+#. -]{2,40}$/u.test(t)).slice(0, 200))
}

/** the words of a question that carry its subject, in order: no filler, no name Ole knows, no address or email */
export function questionWords(text: string, names: readonly string[] = []): string[] {
  const known = new Set(names.flatMap(n => n.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []))
  const out: string[] = []
  for (const raw of text.split(/\s+/)) {
    if (raw.includes('@') || /[/\\:]/.test(raw) || /\p{L}[\p{L}\p{N}-]*\.[\p{L}]{2,}/u.test(strip(raw))) continue
    const tok = strip(raw)
    const low = tok.toLowerCase()
    if (tok.length < 2 || STOP.has(low) || known.has(low) || out.some(w => w.toLowerCase() === low)) continue
    out.push(tok)
    if (out.length >= QUESTION_WORDS) break
  }
  return out
}

/**
 * The moments in one line of the other side worth a lookup, at most two, most useful first: a ticket or bug, a
 * competitor, a question, a product or feature (with its version when one follows), a person, a number. The user's own
 * lines never make one. Pure string work.
 */
export function momentsIn(line: TranscriptLine, o: { own?: boolean; productTerms?: ReadonlySet<string>; competitorTerms?: ReadonlySet<string>; names?: readonly string[]; material?: string } = {}): Moment[] {
  const text = line.text.trim()
  if (o.own || !text) return []
  const products = o.productTerms ?? new Set<string>()
  const competitors = o.competitorTerms ?? new Set<string>()
  const known = new Set((o.names ?? []).map(n => n.trim().toLowerCase()).filter(Boolean))
  const out: Moment[] = []
  const add = (m: Omit<Moment, 'line'>) => { if (out.length < MOMENTS_PER_LINE && !out.some(x => x.kind === m.kind && x.term.toLowerCase() === m.term.toLowerCase())) out.push({ ...m, line }) }

  // products and features said in the line: product-shaped terms, the person's own product words, known products
  const isCompetitor = (t: string) => competitors.has(t.toLowerCase())
  const productish = (t: string) => {
    const low = t.toLowerCase()
    if (isCompetitor(t) || known.has(low)) return false
    if (products.has(low) || KNOWN_PRODUCTS.has(low)) return true
    if (/\d/.test(t) || /^[A-Z]{2,}\d*s?$/.test(t) || /^[A-Za-z]*[a-z][A-Z][A-Za-z0-9]*$/.test(t)) return true
    return productTerm(t, { said: text, material: o.material ?? '' })
  }
  const termsSaid = [...new Set([
    ...candidateTerms(text).filter(t => !/^\d[\d.,]*$/.test(t)),
    ...text.split(/\s+/).map(strip).filter(t => products.has(t.toLowerCase()) || KNOWN_PRODUCTS.has(t.toLowerCase())),
  ])].filter(productish)
  const versionAfter = (term: string) => text.match(new RegExp(`${escapeRe(term)}\\s+(v?\\d+(?:\\.\\d+)+)`, 'i'))?.[1]
  const withVersion = (t: string) => { const v = versionAfter(t); return v ? `${t} ${v}` : t }

  // 1. a ticket or bug: an id, or a bug word beside a product
  const id = text.match(TICKET_ID)
  const ticket = id ? (id[1] ? `#${id[1]}` : id[2] && /^\d+$/.test(id[2]) ? `#${id[2]}` : id[2] ?? id[3]) : null
  if (ticket) add({ kind: 'ticket', type: 'watch', term: ticket, query: ticket })
  else {
    const bug = text.match(BUG)?.[1]
    if (bug && termsSaid[0]) add({ kind: 'ticket', type: 'watch', term: termsSaid[0], query: `${withVersion(termsSaid[0])} ${bug.toLowerCase()}` })
  }
  // 2. a competitor: one of the person's competitor names, or a name after "compared to", "switching from" and the like
  for (const c of competitors) if (wordRe(c).test(text)) { const said = text.match(wordRe(c))![0]; add({ kind: 'competitor', type: 'watch', term: said, query: said }) }
  const cue = text.match(COMPETITOR_CUE)?.[1]?.replace(/[.,]+$/, '')
  if (cue && cue.length >= 2 && !products.has(cue.toLowerCase()) && !known.has(cue.toLowerCase()) && !KNOWN_PRODUCTS.has(cue.toLowerCase()))
    add({ kind: 'competitor', type: 'watch', term: cue, query: cue })
  // 3. a question with a subject
  if (isQuestion(text)) {
    const words = questionWords(text, o.names ?? [])
    if (words.length >= 2 || (words.length === 1 && termsSaid.length)) add({ kind: 'question', type: 'asked', term: words.join(' '), query: words.join(' ') })
  }
  // 4. a product or feature, unless the question already carries it
  const asked = out.some(m => m.kind === 'question')
  if (!asked) for (const t of termsSaid) add({ kind: 'product', type: 'say', term: t, query: withVersion(t) })
  // 5. a person: a name of two or more words that reads as no product and isn't someone Ole already knows
  for (const n of nameTerms(text)) {
    if (n.split(/\s+/).length < 2 || known.has(n.toLowerCase()) || isCompetitor(n) || productTerm(n, { said: text, material: o.material ?? '' })) continue
    if (out.some(m => m.term.toLowerCase().includes(n.toLowerCase()))) continue
    add({ kind: 'person', type: 'say', term: n, query: n })
  }
  // 6. a number with its unit: checked against what the records say
  const num = text.match(NUMBER_UNIT)
  if (num && !asked) {
    const unit = num[2].toLowerCase()
    add({ kind: 'question', type: 'watch', term: unit, query: termsSaid[0] ? `${termsSaid[0]} ${unit}` : unit, value: num[1].replace(/[\s,]/g, '').toLowerCase(), unit })
  }
  return out
}

/** a result's text as short pieces a card can be: lines and sentences, and per JSON object its short fields together */
export function segmentsOf(result: string): string[] {
  const out: string[] = []
  const t = result.trim()
  const texts: string[] = []
  let json: unknown
  if (/^[[{]/.test(t)) try { json = JSON.parse(t) } catch { json = undefined }
  if (json !== undefined) {
    const walk = (v: unknown, depth: number) => {
      if (depth > 6) return
      if (typeof v === 'string') { if (v.length >= 12) texts.push(v); return }
      if (Array.isArray(v)) { for (const x of v.slice(0, 50)) walk(x, depth + 1); return }
      if (v && typeof v === 'object') {
        const short = Object.entries(v as Record<string, unknown>).flatMap(([k, x]) =>
          (typeof x === 'string' && x.length < 120 && !/^https?:/i.test(x) && !/^(?:id|uuid|.*_id|url|href|link)$/i.test(k)) || (typeof x === 'number' && !/id$/i.test(k)) ? [String(x)] : [])
        if (short.length >= 2) texts.push(short.join(': '))
        for (const x of Object.values(v as Record<string, unknown>)) walk(x, depth + 1)
      }
    }
    walk(json, 0)
  } else texts.push(t)
  for (const x of texts) {
    for (const piece of x.split(/\n+|(?<=[.!?])\s+(?=[\p{Lu}\p{N}"“])/u)) {
      const s = piece.replace(/^\s*(?:[>*#•-]+|\d+[.)])\s+/u, '').replace(/[`*_]{1,3}/g, '').replace(/\s+/g, ' ').trim()
      if (s.length >= 12 && s.length <= 400 && !out.includes(s)) out.push(s)
    }
  }
  return out.slice(0, 200)
}

/** the source a card shows for a hit: the tool in plain words and the server, and where it came from */
export function hitSource(h: FoundHit): string {
  const tool = h.tool.replace(/[_-]+/g, ' ').trim()
  const where = h.from === 'local' ? ' (on file)' : h.from === 'index' || h.from === 'docs' ? ' (docs)' : ''
  return cleanLabel(`${tool}, ${h.server}${where}`)
}

const FIXED = /\b(?:fixed|resolved|patched|addressed|closed)\b/i
const URL_IN = /https:\/\/[^\s"'<>()[\]]+/g

/**
 * The card a lookup's hits make for a moment, or null when nothing in them is useful now: one line from a result that
 * holds the moment's term (a question: most of its words), says more than the line did, and names no organization a
 * source may not name; the source from the hit it came from. A number makes a Watch card only when the records give a
 * different one for the same unit. Ask next only for a competitor nothing on file mentions, on a call with records.
 */
export function cardFor(m: Moment, hits: readonly FoundHit[], o: { context?: PreparedContext | null; shown?: readonly string[] } = {}): Omit<OleBullet, 'id' | 'at'> | null {
  const said = contentWords(m.line.text)
  const want = m.kind === 'question' && !m.unit ? contentWords(m.query) : null
  let best: { text: string; hit: FoundHit; score: number; url?: string } | null = null
  for (const h of hits) {
    if (!h.result || h.slow) continue
    for (const seg of segmentsOf(h.result)) {
      const plain = seg.replace(URL_IN, '').replace(/\s+/g, ' ').replace(/[\s:,;(-]+$/, '').trim()
      if (plain.length < 12) continue
      const words = contentWords(plain)
      const added = [...words].filter(w => !said.has(w)).length
      if (added < 2) continue
      let score: number
      if (m.unit) {
        if (h.from !== 'local' || !new RegExp(`(\\d[\\d,.]*\\s*(?:k|m)?)\\s*${escapeRe(m.unit)}\\b`, 'i').test(plain)) continue
        const on = plain.match(new RegExp(`(\\d[\\d,.]*\\s*(?:k|m)?)\\s*${escapeRe(m.unit)}\\b`, 'i'))![1].replace(/[\s,]/g, '').toLowerCase()
        if (on === m.value) continue
        score = 1
      } else if (want) {
        if (!want.size) continue
        const shared = [...want].filter(w => words.has(w)).length
        const share = shared / want.size
        if (share < 0.5 || shared < 1) continue
        score = share
      } else {
        if (!wordRe(m.term).test(plain)) continue
        score = 1
      }
      score += Math.min(added, 6) * 0.05 - (plain.length > 140 ? 0.2 : 0) + (h.from === 'local' ? 0.05 : 0)
      if (!best || score > best.score) {
        const urls = (seg.match(URL_IN) ?? []).map(u => u.replace(/[.,;:)\]]+$/, ''))
        const url = urls.find(u => keepLink(u, receivedUrls(h.result)))
        best = { text: plain, hit: h, score, ...(url ? { url } : {}) }
      }
    }
  }
  const context = o.context ?? null
  if (!best) {
    // a competitor nothing on file mentions, on a call with records: a gap worth asking about
    const store: LocalStore | undefined = context?.local
    if (m.kind === 'competitor' && store?.entries.length && !store.entries.some(e => wordRe(m.term).test(e.result)) && !hits.some(h => h.result && wordRe(m.term).test(h.result))) {
      return { text: clip(`${m.term}: nothing on file. Ask what they use it for`, BULLET_MAX), source: 'Records fetched for this call', heard: clip(m.line.text, 80), act: true, type: 'next', proactive: true }
    }
    return null
  }
  let type: OleCardType = m.type
  let text = best.text
  if (m.kind === 'ticket' && FIXED.test(text)) type = 'say'
  if (m.unit) text = `On file: ${text}`
  else if ((m.kind === 'competitor' || m.kind === 'ticket' || m.kind === 'person') && !wordRe(m.term).test(text.slice(0, m.term.length + 2))) text = `${m.term}: ${text}`
  text = clip(text, BULLET_MAX)
  // a card that only restates the line, or one already on screen, is no card (an answer shares a question's words, so
  // for a question the new words it adds, checked above, are the test)
  if ((m.kind !== 'question' && nearDuplicate(text, [m.line.text])) || nearDuplicate(text, [...(o.shown ?? [])])) return null
  // never another organization's name: what one customer's records hold stays out of a card unless it is this call's own
  const rules = anonymityFor(context, best.hit.result)
  if (anonymizeSource(text, rules) !== text) return null
  const source = anonymizeSource(hitSource(best.hit), rules)
  return { text, source, heard: clip(m.line.text, 80), ...(best.url ? { url: best.url } : {}), act: true, type, proactive: true }
}

export type Proactive = {
  /** a transcript line as it reaches Ole; own: the user's own track (never makes a moment, still counts for trends) */
  push(line: TranscriptLine, own?: boolean): void
  stop(): void
  /** lookups still running or waiting (tests wait on it) */
  idle(): Promise<void>
}

export function createProactive(o: {
  find: (q: { kind: LookupKind; query: string }) => Promise<Found>
  /** a slow server's late answer (liveLookup.ts); undefined when there is none */
  late?: (name: string, argsJson: string) => Promise<string> | undefined
  context: () => PreparedContext | null
  /** the bullets on screen now: a card restating one is not shown */
  shown: () => readonly OleBullet[]
  /** a card to show, with the line it is about; false when it was not shown (the call ended meanwhile) */
  onCard: (card: OleBullet, line: TranscriptLine) => boolean | void
  productTerms?: () => ReadonlySet<string>
  competitorTerms?: () => ReadonlySet<string>
  /** names Ole knows for this call (the matched record, the people heard, the focus): never looked up as people, never in a question's lookup */
  names?: () => readonly string[]
  /** what this call's lookups returned so far, to tell products from names (enrich.ts productTerm) */
  material?: () => string
  /** when a line was said on Ole's clock; by default when it reached proactive */
  saidAt?: (line: TranscriptLine) => number
  recorder?: () => LatencyRecorder | null
  now?: () => number
  maxPerMinute?: number
  log?: (line: string) => void
}): Proactive {
  const now = o.now ?? Date.now
  const max = Math.min(o.maxPerMinute ?? PROACTIVE_PER_MINUTE, PROACTIVE_PER_MINUTE * 3)
  const log = o.log ?? ((l: string) => console.info(l))
  const arrived = new WeakMap<TranscriptLine, number>()
  const saidAt = (l: TranscriptLine) => { try { const t = o.saidAt?.(l); if (typeof t === 'number' && Number.isFinite(t)) return t } catch { /* the default */ } return arrived.get(l) ?? now() }
  const count = (e: Parameters<LatencyRecorder['proactive']>[0], ms?: number) => { try { o.recorder?.()?.proactive(e, ms) } catch { /* never breaks a lookup */ } }
  let stopped = false, seq = 0, running = 0
  let recent: number[] = []
  const waiting: Array<{ m: Moment; ahead?: true }> = []
  /** moments already handled this call, by kind and term */
  const done = new Set<string>()
  /** what this call's lookups found, kept for the rest of the call: a later moment reads them before any lookup */
  const kept: Found[] = []
  /** mentions of each product term, for trends; terms that already got their lookups ahead */
  const mentions = new Map<string, number[]>()
  const trended = new Set<string>()
  const busy = new Set<Promise<void>>()

  const slot = (ahead: boolean): boolean => {
    const at = now()
    recent = recent.filter(t => at - t < 60_000)
    // a lookup ahead never takes the last slot: a moment on the call comes first
    if (recent.length >= (ahead ? max - 1 : max)) return false
    recent.push(at)
    return true
  }

  const show = (m: Moment, card: Omit<OleBullet, 'id' | 'at'>) => {
    if (stopped) return
    const shownAt = now()
    const b: OleBullet = { ...card, id: `p${++seq}`, at: shownAt }
    let ok: boolean | void = true
    try { ok = o.onCard(b, m.line) } catch { ok = false }
    if (ok === false) return
    count('shown', shownAt - saidAt(m.line))
  }

  const fromKept = (m: Moment) => {
    const shown = o.shown().map(b => b.text)
    for (const f of kept) {
      const card = cardFor(m, f.hits, { context: o.context(), shown })
      if (card) return card
    }
    return null
  }

  const run = async (m: Moment, ahead?: true) => {
    if (stopped) return
    if (!ahead && now() - saidAt(m.line) > STALE_MS) { count('capped'); return }
    if (!slot(!!ahead)) { count('capped'); return }
    count(ahead ? 'prefetch' : 'lookup')
    let found: Found
    try { found = await o.find({ kind: m.kind, query: m.query }) } catch { found = { kind: m.kind, query: m.query, hits: [] } }
    if (stopped) return
    if (found.dropped) { count('capped'); return }
    if (found.hits.length) { kept.push(found); if (kept.length > 60) kept.shift() }
    if (ahead) return
    let card = cardFor(m, found.hits, { context: o.context(), shown: o.shown().map(b => b.text) })
    // a slow source: its late answer can still make the card while the moment is fresh
    if (!card && found.hits.some(h => h.slow) && o.late) {
      const lates = found.hits.filter(h => h.slow).flatMap(h => { const p = o.late?.(h.name, h.argsJson); return p ? [p.then(result => ({ ...h, result, slow: undefined }))] : [] })
      const got = (await Promise.allSettled(lates)).flatMap(r => r.status === 'fulfilled' && r.value.result ? [r.value as FoundHit] : [])
      if (stopped) return
      if (got.length) { kept.push({ ...found, hits: got }); if (now() - saidAt(m.line) <= LATE_CARD_MS) card = cardFor(m, got, { context: o.context(), shown: o.shown().map(b => b.text) }) }
    }
    if (card) show(m, card)
    else count('quiet')
  }

  const pump = () => {
    while (!stopped && running < RUNNING_MAX && waiting.length) {
      const next = waiting.shift()!
      running++
      const p: Promise<void> = run(next.m, next.ahead).catch(() => { count('quiet') }).finally(() => { running--; busy.delete(p); pump() })
      busy.add(p)
    }
  }

  const enqueue = (m: Moment, ahead?: true) => {
    if (waiting.length >= WAITING_MAX) {
      // the oldest lookup ahead goes first; else the new moment is dropped
      const i = waiting.findIndex(w => w.ahead)
      if (i === -1 || ahead) { if (!ahead) count('capped'); return }
      waiting.splice(i, 1)
    }
    // a moment on the call goes before any lookup ahead
    if (ahead) waiting.push({ m, ahead })
    else { const i = waiting.findIndex(w => w.ahead); if (i === -1) waiting.push({ m }); else waiting.splice(i, 0, { m }) }
    pump()
  }

  /** a product term said often lately, by either side, gets its next likely lookups made ahead, once per call */
  const trend = (line: TranscriptLine) => {
    const products = o.productTerms?.() ?? new Set<string>()
    const at = saidAt(line)
    const terms = new Set([...candidateTerms(line.text), ...line.text.split(/\s+/).map(strip).filter(t => products.has(t.toLowerCase()) || KNOWN_PRODUCTS.has(t.toLowerCase()))]
      .filter(t => products.has(t.toLowerCase()) || KNOWN_PRODUCTS.has(t.toLowerCase()) || /\d/.test(t) && /\p{L}/u.test(t) || /^[A-Z]{2,}\d*s?$/.test(t) || /^[A-Za-z]*[a-z][A-Z][A-Za-z0-9]*$/.test(t)))
    for (const t of terms) {
      const key = t.toLowerCase()
      const list = (mentions.get(key) ?? []).filter(x => at - x < TREND_WINDOW_MS)
      list.push(at)
      mentions.set(key, list)
      if (list.length >= TREND_MIN && !trended.has(key) && trended.size < TRENDS_MAX) {
        trended.add(key)
        for (const what of AHEAD) enqueue({ kind: 'product', type: 'say', term: t, query: `${t} ${what}`, line }, true)
      }
    }
  }

  return {
    push(line, own = false) {
      if (stopped || !line.text.trim()) return
      if (!arrived.has(line)) arrived.set(line, now())
      try { trend(line) } catch { /* trends never break a line */ }
      let moments: Moment[] = []
      try {
        moments = momentsIn(line, { own, productTerms: o.productTerms?.(), competitorTerms: o.competitorTerms?.(), names: o.names?.() ?? [], material: o.material?.() ?? '' })
      } catch { moments = [] }
      for (const m of moments) {
        const key = `${m.kind}\0${m.unit ? `${m.unit}\0${m.value}` : m.query.toLowerCase()}`
        if (done.has(key)) continue
        done.add(key)
        count('moment')
        // what this call already found answers it: the card is instant, no lookup
        const card = fromKept(m)
        if (card) { count('cache'); show(m, card); continue }
        enqueue(m)
      }
    },
    stop() {
      if (!stopped) log(`ole proactive: ${done.size} moments, ${kept.length} lookups kept`)
      stopped = true
      waiting.length = 0
    },
    async idle() {
      while (busy.size || waiting.length) await Promise.allSettled([...busy])
    },
  }
}
