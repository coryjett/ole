// Ole: proactive lookups during a call (#198 part 4). Each new transcript line is read for a moment worth a lookup (a
// question asked, a product or feature, a competitor, a ticket or bug, a person, a number) with string work first. The
// lookup runs in the background through the one lookup entry point (finder.ts: the call's local store first, then
// docs, then the servers, cached for the call, capped per minute). A Right now card is shown only when the result says
// something useful now (They just asked, Worth saying, Watch, Ask next): a line from the result, rewritten into a short
// headline by one cheap model call when that call stays grounded in the result and answers within 2 s (else the line as
// it is), with its source. Otherwise nothing. A topic that keeps coming up (a product, a competitor, a question's
// subject) gets its next likely lookups made ahead, so the card is instant when the question lands. Nothing here knows
// a particular server, tool or record shape.
//
// Lines are taken as they arrive, not from OleSession.onIncrement: increments come at the bullets turn's pace (3 to
// 45 s), too late for a card within about 5 s. The bullets turn sees the cards made here (they join its list) and does
// not repeat them, and its reply may name up to two moments the string rules missed (hint), so the model's view of the
// call needs no extra round trip per line.
import type { LocalStore, OleBullet, OleCardType, PreparedContext } from './types'
import { LOOKUP_KINDS, type Found, type FoundHit, type LookupKind } from './finder'
import type { LatencyRecorder } from './latency'
import { anonymityFor, BULLET_MAX, candidateTerms, cardDrop, contentWords, isQuestion, nameTerms, nearDuplicate, type CardDrop, type ChatFn, type TranscriptLine } from './bullets'
import { KNOWN_PRODUCTS, productTerm } from './enrich'
import { anonymizeSource, type AnonymityRules } from './anonymize'
import { cleanLabel, keepLink, receivedUrls } from './links'
import { cleanTerms } from './terms'
import { ELLIPSIS, fromWholeStart, toWholeEnd, trimDangling, wholePiece } from './wholeText'
import { isMailNoise, isReplyHeader, stripReplies, withoutEmails } from './emailText'

/** how each kind of card is labeled (#198 part 3) */
export const CARD_LABEL: Record<OleCardType, string> = { asked: 'They just asked', say: 'Worth saying', watch: 'Watch', next: 'Ask next' }

/**
 * proactive lookups a minute: below the finder's own cap (12), so Go deeper always has room. 8 since the alpha.54 call
 * (was 4), where 9 of 17 moments were capped by this rate
 */
export const PROACTIVE_PER_MINUTE = 8
/**
 * a moment of the same kind and term as one still waiting or running, or looked up this recently, is a duplicate (#198):
 * dropped before the per-minute cap sees it, and counted as such
 */
export const DUPLICATE_MS = 60_000
/** lookups running at once, and moments waiting for a slot; past that a moment is dropped (counted as capped) */
const RUNNING_MAX = 2
const WAITING_MAX = 4
/**
 * a moment still waiting this long after its line reached Ole is no longer "now": dropped (capped). Timed from arrival
 * (#198): a 15 s line reached Ole some 16 s after it started, so timing from the start dropped it on arrival
 */
export const STALE_MS = 15_000
/** and never later than this after its line started, however late the line came */
export const STALE_MAX_MS = 30_000
/** a slow source's late answer still makes a card up to this long after the line reached Ole (within STALE_MAX_MS of its start) */
export const LATE_CARD_MS = 20_000
/** moments taken from one line */
const MOMENTS_PER_LINE = 2
/** a topic trends when it comes up this many times within the window: its next likely lookups are made ahead */
export const TREND_MIN = 3
/** competitors and questions come up less often than products: twice is a trend */
export const COMPETITOR_TREND_MIN = 2
export const QUESTION_TREND_MIN = 2
export const TREND_WINDOW_MS = 3 * 60_000
/** what is looked up ahead for a trending topic, by its kind */
export const AHEAD = {
  product: ['setup', 'known issues', 'release notes'],
  competitor: ['comparison', 'migration'],
  question: ['docs'],
} as const satisfies Record<'product' | 'competitor' | 'question', readonly string[]>
/** topics a call gets lookups ahead for */
const TRENDS_MAX = 6
/** a card's rewrite: the model has this long, then the line from the result is shown as it is */
export const REWRITE_TIMEOUT_MS = 2_000
/** the most words a rewritten card may have */
export const REWRITE_WORDS = 20
/** a line from a result this short is a headline already: no rewrite */
const REWRITE_SKIP_WORDS = 12
/** share of a rewrite's content words that must come from the result (or the line it answers) */
const REWRITE_GROUNDED = 0.8
/** moments the bullets reply may add for a turn (hint) */
export const HINTS_PER_TURN = 2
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
/**
 * A card's line within n characters (#250: a card shows its whole line): the longest whole sentence or clause that fits,
 * else whole words; a cut short of a sentence end ends with an ellipsis and never on a dangling word (rc.4); never half
 * a word
 */
export function fitLine(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  if (t.length <= n) return t
  const head = t.slice(0, n + 1)
  // a sentence end first, then a semicolon, colon or dash, then a comma: the last of the first kind found in reach
  let at = -1
  // (a whole sentence may be shorter than a clause: at least 30% of n, a clause 45%)
  for (const [re, min] of [[/[.!?](?=\s)/g, 0.3], [/[;:](?=\s)|\s[-–]\s/g, 0.45], [/,(?=\s)/g, 0.45]] as const) {
    for (const m of head.matchAll(re)) if (m.index! >= n * min && m.index! < n) at = m.index!
    if (at > 0) break
  }
  if (at > 0) {
    if (/[.!?]/.test(t[at])) return t.slice(0, at + 1)
    const kept = trimDangling(t.slice(0, at))
    if (kept.length >= n * 0.3) return `${kept}${ELLIPSIS}`
  }
  return clip(t, n)
}
/** whole words within n characters, an ellipsis after them, never a dangling word last */
const clip = (s: string, n: number) => {
  if (s.length <= n) return s
  const cut = s.slice(0, n - 1)
  const space = cut.lastIndexOf(' ')
  const words = (space > n * 0.6 ? cut.slice(0, space) : cut).replace(/[;,:\s]+$/, '')
  return `${trimDangling(words) || words}${ELLIPSIS}`
}

const TICKET_ID = /(?:^|[\s(])#(\d{2,})\b|\b(?:ticket|case|issue|bug|incident)\s+(?:no\.?\s*|number\s*)?#?([A-Z]{0,6}-?\d{2,})\b|\b([A-Z]{2,6}-\d{2,})\b/i
const BUG = /\b(bugs?|errors?|crash(?:es|ing)?|broken|outages?|regressions?|failing|fails|failures?|timeouts?|leaks?|[45]\d\ds)\b/i
const COMPETITOR_CUE = /\b(?:compared (?:to|with)|versus|vs\.?|evaluat(?:e|ing|ed)|switch(?:ing|ed)? (?:from|to)|mov(?:e|ing) (?:off|away from)|migrat(?:e|ing) (?:off|away from)|instead of|alternatives? to|replac(?:e|ing)|looking at|competitors? (?:like|such as)?)\s+([\p{Lu}][\p{L}\p{N}.+-]*)/u
const NUMBER_UNIT = /(?<![\p{L}\p{N}.])(\d[\d,]*(?:\.\d+)?\s*(?:k|m)?)\s*(%|percent|users|seats|clusters|nodes|services|apis|requests|rps|tps|qps|ms|milliseconds|seconds|gb|tb|regions|teams|engineers|developers|licenses|licences|namespaces|workloads|pods|tenants|environments|sites|locations|employees)\b/iu

/**
 * the competitors' names in the settings (`oleCompetitorTerms`): lower case, as Settings saves them (terms.ts); the
 * person's own list, and a hand-edited email, domain or URL is left out
 */
export function competitorTermsOf(settings: { oleCompetitorTerms?: unknown }): Set<string> {
  return new Set(cleanTerms(settings.oleCompetitorTerms, 'competitor').map(t => t.toLowerCase()))
}

/**
 * The competitors a line names, as said: one of the person's competitor names, or a capitalized name after "compared
 * to", "switching from" and the like that is no product of theirs, no known product and no name Ole knows
 */
export function competitorsIn(text: string, o: { competitors: ReadonlySet<string>; products: ReadonlySet<string>; known: ReadonlySet<string> }): string[] {
  const out: string[] = []
  for (const c of o.competitors) { const said = text.match(wordRe(c))?.[0]; if (said) out.push(said) }
  const cue = text.match(COMPETITOR_CUE)?.[1]?.replace(/[.,]+$/, '')
  if (cue && cue.length >= 2 && !o.products.has(cue.toLowerCase()) && !o.known.has(cue.toLowerCase()) && !KNOWN_PRODUCTS.has(cue.toLowerCase())
    && !out.some(c => c.toLowerCase() === cue.toLowerCase())) out.push(cue)
  return out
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
  for (const c of competitorsIn(text, { competitors, products, known })) add({ kind: 'competitor', type: 'watch', term: c, query: c })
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
/**
 * An excerpt as a line can show it: a leading [label] dropped, and an ellipsis cut ("...n exchange, policy...") trimmed
 * to whole words, its half words gone (#250). A cut start then begins at a sentence start, or at a clause start after an
 * ellipsis; a cut end stops at a sentence end, or at a clause end with an ellipsis, never on a dangling word (rc.4)
 */
export function excerptOf(s: string): string {
  let t = s.replace(/^\s*\[[^\]\n]{1,40}\]\s*/, '')
  const cutStart = /^\s*(?:\.{3}|…)/.test(t), cutEnd = /(?:\.{3}|…)\s*$/.test(t)
  if (cutStart) t = t.replace(/^\s*(?:\.{3}|…)\S*\s*/, '')
  if (cutEnd) t = t.replace(/\s*\S*(?:\.{3}|…)\s*$/, '')
  t = t.trim()
  if (!t) return t
  if (cutStart) t = fromWholeStart(t)
  if (cutEnd) t = toWholeEnd(t)
  return t
}

export function segmentsOf(result: string): string[] {
  const out: string[] = []
  const t = result.trim()
  const texts: string[] = []
  /** texts already read whole (a record's short fields joined): not cut again */
  const read = new Set<string>()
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
        // each field read whole first (0.1.6): a "title: ...excerpt..." pair kept the excerpt's cut marks inside it
        // (entities decoded and an email's reply plumbing taken out first, rc.8)
        if (short.length >= 2) { const joined = short.map(x => excerptOf(stripReplies(x))).filter(Boolean).join(': '); texts.push(joined); read.add(joined) }
        for (const x of Object.values(v as Record<string, unknown>)) walk(x, depth + 1)
      }
    }
    walk(json, 0)
  } else if (/^[[{]/.test(t)) {
    // JSON cut short (another server's own limit, or an older cut): its complete string values, never the raw text
    for (const m of t.matchAll(/"((?:[^"\\]|\\.)*)"/g)) { let s: string; try { s = JSON.parse(`"${m[1]}"`) as string } catch { continue } if (s.length >= 12) texts.push(s) }
  } else texts.push(t)
  // a text's HTML entities decoded, and an email thread's reply headers and quoted lines taken out, before it is cut (rc.8)
  for (const x of texts.map(x => read.has(x) ? x : excerptOf(stripReplies(x)))) {
    for (const piece of x.split(/\n+|(?<=[.!?])\s+(?=[\p{Lu}\p{N}"“])/u)) {
      // a header the line breaks did not set apart ("... Thanks. On Mon, ... wrote:") is no piece either (a quoted
      // line left here is from a text with no thread in it, a docs blockquote: kept)
      if (isReplyHeader(piece, { quoted: false })) continue
      // a piece that starts mid-sentence or ends on a dangling word (a server's own cut) reads whole (rc.4)
      const s = wholePiece(piece.replace(/^\s*(?:[>*#•-]+|\d+[.)])\s+/u, '').replace(/[`*_]{1,3}/g, '').replace(/\s+/g, ' ').trim())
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

/** a card and what it was made from: the line from the result as it was, other lines that matched, and the anonymity rules it passed */
export type Picked = { card: Omit<OleBullet, 'id' | 'at'>; line: string; others: string[]; rules: AnonymityRules | null }

/**
 * The card a lookup's hits make for a moment, or null when nothing in them is useful now: one line from a result that
 * holds the moment's term (a question: most of its words), says more than the line did, and names no organization a
 * source may not name; the source from the hit it came from. A number makes a Watch card only when the records give a
 * different one for the same unit. Ask next only for a competitor nothing on file mentions, on a call with records.
 */
export function cardFor(m: Moment, hits: readonly FoundHit[], o: { context?: PreparedContext | null; shown?: readonly string[] } = {}): Omit<OleBullet, 'id' | 'at'> | null {
  return pickCard(m, hits, o)?.card ?? null
}

/** cardFor, with the lines the card was made from (for its rewrite) */
export function pickCard(m: Moment, hits: readonly FoundHit[], o: { context?: PreparedContext | null; shown?: readonly string[]; onDrop?: (kind: CardDrop, text: string) => void } = {}): Picked | null {
  const said = contentWords(m.line.text)
  const want = m.kind === 'question' && !m.unit ? contentWords(m.query) : null
  const found: Array<{ text: string; raw: string; hit: FoundHit; score: number; url?: string }> = []
  for (const h of hits) {
    if (!h.result || h.slow) continue
    for (const seg of segmentsOf(h.result)) {
      // an email address is never a card's content (rc.8): taken out of the line, and a line that was only an address,
      // a reply header or a quoted line is dropped below (as email)
      const plain = withoutEmails(seg.replace(URL_IN, '')).replace(/\s+/g, ' ').replace(/[\s:,;(-]+$/, '').trim()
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
      if (found.some(f => f.text === plain)) continue
      const urls = (seg.match(URL_IN) ?? []).map(u => u.replace(/[.,;:)\]]+$/, ''))
      const url = urls.find(u => keepLink(u, receivedUrls(h.result)))
      found.push({ text: plain, raw: seg, hit: h, score, ...(url ? { url } : {}) })
    }
  }
  // the best first; the first of equals stays first
  found.sort((x, y) => y.score - x.score)
  // a line that is only a record's title, or only scheduling from another call, is no card (0.1.6), nor an email's
  // reply header, quoted line or bare address (rc.8): the next best is taken instead, and the drop counted when the best
  // one was such a line
  const results = hits.map(h => h.result).filter(Boolean)
  const drops = found.map(f => isMailNoise(f.raw) ? 'email' as const : cardDrop(f.text, results))
  if (found.length && drops[0]) try { o.onDrop?.(drops[0], found[0].text) } catch { /* counting never breaks a card */ }
  for (let i = found.length - 1; i >= 0; i--) if (drops[i]) found.splice(i, 1)
  const best = found[0]
  const context = o.context ?? null
  if (!best) {
    // a competitor nothing on file mentions, on a call with records: a gap worth asking about
    const store: LocalStore | undefined = context?.local
    if (m.kind === 'competitor' && store?.entries.length && !store.entries.some(e => wordRe(m.term).test(e.result)) && !hits.some(h => h.result && wordRe(m.term).test(h.result))) {
      const text = clip(`${m.term}: nothing on file. Ask what they use it for`, BULLET_MAX)
      return { card: { text, source: 'Records fetched for this call', heard: clip(m.line.text, 80), act: true, type: 'next', proactive: true }, line: text, others: [], rules: null }
    }
    return null
  }
  let type: OleCardType = m.type
  let text = best.text
  if (m.kind === 'ticket' && FIXED.test(text)) type = 'say'
  // They just asked only for a question heard on this call (0.1.6): a hint or a kept result about a line that asks nothing is worth saying
  if (type === 'asked' && !isQuestion(m.line.text)) type = 'say'
  if (m.unit) text = `On file: ${text}`
  else if ((m.kind === 'competitor' || m.kind === 'ticket' || m.kind === 'person') && !wordRe(m.term).test(text.slice(0, m.term.length + 2))) text = `${m.term}: ${text}`
  text = fitLine(text, BULLET_MAX)
  // a card that only restates the line, or one already on screen, is no card (an answer shares a question's words, so
  // for a question the new words it adds, checked above, are the test)
  if ((m.kind !== 'question' && nearDuplicate(text, [m.line.text])) || nearDuplicate(text, [...(o.shown ?? [])])) return null
  // never another organization's name: what one customer's records hold stays out of a card unless it is this call's own
  const rules = anonymityFor(context, best.hit.result)
  if (anonymizeSource(text, rules) !== text) return null
  const source = anonymizeSource(hitSource(best.hit), rules)
  // other lines that matched, for the rewrite: only ones that name no organization their own result may not name
  const others = found.slice(1).filter(f => !nearDuplicate(f.text, [best.text]) && anonymizeSource(f.text, anonymityFor(context, f.hit.result)) === f.text).slice(0, 2)
  const rewriteRules = anonymityFor(context, [...new Set([best.hit.result, ...others.map(f => f.hit.result)])])
  return { card: { text, source, heard: clip(m.line.text, 80), ...(best.url ? { url: best.url } : {}), act: true, type, proactive: true }, line: best.text, others: others.map(f => f.text), rules: rewriteRules }
}

export const REWRITE_SYSTEM = [
  'A person is on a live call. A lookup found the result lines below about something just said. Turn them into one card they can read mid-sentence.',
  'Reply with JSON only: {"card":"..."}.',
  `The card: at most 15 words and under ${BULLET_MAX} characters, the fact first, no advice verbs (consider, note that, assess).`,
  'Use only facts the result lines state. The line said on the call only tells you what the card is about; never take facts from it. Keep numbers, versions and names exactly as written.',
  'The card states a fact (what was asked, decided or promised, a number, a date, a status). A record\'s title or name alone is never a card; when a past call matters, say what in it matters now.',
  'Scheduling and availability from other calls (a hard stop, someone being out, a reschedule, time zones, meeting times) are never a card: reply {"card":""}.',
  'An email\'s reply header ("On <date> <name> wrote:", "From: ... Sent: ...") or quoted line is never a card: reply {"card":""}. Never put an email address in a card.',
  'When the result lines do not say anything about it, reply {"card":""}.',
].join('\n')

const ADDRESS = /\S+@\S+|https?:\/\/\S+|\b[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.[\p{L}]{2,}\b/gu
/** text for the rewrite: no email, web address or domain */
const noAddress = (s: string) => s.replace(ADDRESS, ' ').replace(/\s+/g, ' ').trim()
const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length

/**
 * a moment's kind and term, normalized (#198): lower case, punctuation dropped; a question's words in any order; a
 * number by its unit and value. Two moments with the same key look up the same thing
 */
export function momentKey(m: Pick<Moment, 'kind' | 'term' | 'unit' | 'value'>): string {
  if (m.unit) return `${m.kind}\0${m.unit.toLowerCase()}\0${m.value ?? ''}`
  const words = m.term.toLowerCase().match(/[\p{L}\p{N}+#]+/gu) ?? []
  return `${m.kind}\0${(m.kind === 'question' ? [...new Set(words)].sort() : words).join(' ')}`
}

/**
 * A card's rewrite checked against what it was made from, or null when it cannot be shown: empty, too long, a word
 * with a digit or a capitalized word the result lines lack, under 80% of its content words from them, without the
 * moment's term (a question: without most of its words), adding fewer than two words to the line, a repeat of a card on
 * screen, or naming an organization the card may not name
 */
export function groundedRewrite(rewrite: string, o: { m: Moment; lines: readonly string[]; shown?: readonly string[]; rules?: AnonymityRules | null }): string | null {
  const text = rewrite.replace(/\s+/g, ' ').trim().replace(/^["“]|["”]$/g, '')
  if (!text || wordCount(text) > REWRITE_WORDS) return null
  const source = o.lines.join('\n')
  const from = contentWords(`${source}\n${o.m.term}`)
  const words = [...contentWords(text)]
  if (!words.length) return null
  if (words.some(w => /\d/.test(w) && !from.has(w))) return null
  if (words.filter(w => from.has(w)).length / words.length < REWRITE_GROUNDED) return null
  const lower = source.toLowerCase()
  // a capitalized word (a name, a product) must be one the result lines or the term have; the first word of the card may
  // be capitalized as any word is, and the share above already covers it
  for (const cap of text.slice(text.indexOf(' ') + 1 || text.length).match(/(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{N}.+-]*/gu) ?? []) {
    const c = cap.replace(/[.]+$/, '').toLowerCase()
    if (c.length > 1 && !lower.includes(c) && !o.m.term.toLowerCase().includes(c)) return null
  }
  if (o.m.kind === 'question' && !o.m.unit) {
    const want = contentWords(o.m.query)
    if (want.size && [...want].filter(w => contentWords(text).has(w)).length / want.size < 0.5) return null
  } else if (!wordRe(o.m.term).test(text)) return null
  const said = contentWords(o.m.line.text)
  if (words.filter(w => !said.has(w)).length < 2) return null
  const card = fitLine(text, BULLET_MAX)
  if (nearDuplicate(card, [...(o.shown ?? [])])) return null
  if (o.rules && anonymizeSource(card, o.rules) !== card) return null
  return card
}

/** the timer a rewrite's timeout waits on: the host's by default; the replay harness passes its virtual clock's */
export type Timers = { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void }
const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: h => clearTimeout(h as ReturnType<typeof setTimeout>) }

/**
 * One cheap model call that turns a card's result line(s) into a short headline (at most about 20 words), grounded in
 * them only. null on no answer, a failure, the timeout, or a rewrite groundedRewrite refuses: the line is then shown as
 * it is. Sent: the result lines that already passed the card's checks (no other organization), the line said and the
 * moment's term, with no email, web address or domain; lines naming someone Ole knows are left out.
 */
export async function rewriteCard(chat: ChatFn, o: { m: Moment; picked: Picked; names?: readonly string[]; shown?: readonly string[]; timeoutMs?: number; timers?: Timers }): Promise<string | null> {
  const known = (o.names ?? []).map(n => n.trim()).filter(n => n.length >= 2)
  const named = (s: string) => known.some(n => wordRe(n).test(s))
  // the card's own line goes into the next bullets turn's prompt anyway; the others only when they name no one Ole knows
  const lines = [o.picked.line, ...o.picked.others.filter(l => !named(l))].map(noAddress).filter(Boolean)
  if (!lines.length) return null
  const ctrl = new AbortController()
  const timers = o.timers ?? realTimers
  let timer: unknown
  try {
    const reply = await Promise.race([
      chat({ messages: [
        { role: 'system', content: REWRITE_SYSTEM },
        { role: 'user', content: `Said on the call: ${noAddress(o.m.line.text)}\nAbout: ${noAddress(o.m.term)}\n\nResult lines:\n${lines.map(l => `- ${l}`).join('\n')}` },
      ], response_format: { type: 'json_object' }, signal: ctrl.signal, fast: true }),
      new Promise<null>(resolve => { timer = timers.set(() => { ctrl.abort(); resolve(null) }, o.timeoutMs ?? REWRITE_TIMEOUT_MS) }),
    ])
    if (!reply) return null
    const parsed = JSON.parse((reply.content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')) as { card?: unknown }
    if (typeof parsed?.card !== 'string') return null
    return groundedRewrite(parsed.card, { m: o.m, lines, shown: o.shown, rules: o.picked.rules })
  } catch { return null } finally { if (timer !== undefined) timers.clear(timer) }
}

/**
 * The moment in a line of the other side that brings the next bullets turn forward (#198) when the engine's own
 * question and new-term rules miss it: a ticket or bug, a competitor, or a number with its unit. A key per moment
 * (the engine lets each one do so once a call); null when the line has none. Pure string work.
 */
export function urgentKey(line: TranscriptLine, o: Parameters<typeof momentsIn>[1] = {}): string | null {
  for (const m of momentsIn(line, o)) {
    if (m.kind === 'ticket' || m.kind === 'competitor' || m.unit) return `moment\0${m.kind}\0${(m.unit ? `${m.unit}\0${m.value}` : m.term).toLowerCase()}`
  }
  return null
}

/** a moment the bullets reply named (hint): what kind, the words to look up, and the line it is about */
export type Hint = { kind: LookupKind; subject: string; line: TranscriptLine }

/**
 * A hint as a moment, or null: its subject cut to the words a lookup may carry (no filler, no name Ole knows, no email
 * or domain; a person's name only when it is someone Ole does not know). Same card types as the string rules.
 */
export function momentOfHint(h: Hint, o: { names?: readonly string[]; competitorTerms?: ReadonlySet<string> } = {}): Moment | null {
  if (!LOOKUP_KINDS.includes(h.kind) || !h.line?.text?.trim()) return null
  const subject = noAddress(String(h.subject ?? '')).split(/\s+/).slice(0, 8).join(' ')
  if (!subject) return null
  const known = new Set((o.names ?? []).map(n => n.trim().toLowerCase()).filter(Boolean))
  if (h.kind === 'person') {
    const name = subject.split(/\s+/).map(strip).filter(Boolean).join(' ')
    if (name.split(/\s+/).length < 2 || known.has(name.toLowerCase()) || !/^\p{Lu}/u.test(name)) return null
    return { kind: 'person', type: 'say', term: name, query: name, line: h.line }
  }
  if (h.kind === 'competitor') {
    const name = subject.split(/\s+/).map(strip).filter(Boolean).join(' ')
    if (name.length < 2 || known.has(name.toLowerCase())) return null
    return { kind: 'competitor', type: 'watch', term: name, query: name, line: h.line }
  }
  const words = questionWords(subject, o.names ?? [])
  if (!words.length || (h.kind === 'question' && words.length < 2)) return null
  const term = words.join(' ')
  if (h.kind === 'product' && o.competitorTerms?.has(term.toLowerCase())) return null
  return { kind: h.kind, type: h.kind === 'question' ? 'asked' : h.kind === 'ticket' ? 'watch' : 'say', term, query: term, line: h.line }
}

export type Proactive = {
  /**
   * a transcript line as it reaches Ole; own: the user's own track (never makes a moment, still counts for trends).
   * early (#198): a line cut from live words before its final (earlyLines.ts): moments only, trends wait for the final.
   * replaces: the early lines a final stands for: a moment they already took (same kind and term, or any question) is
   * not taken again
   */
  push(line: TranscriptLine, own?: boolean, o?: { early?: boolean; replaces?: readonly TranscriptLine[] }): void
  /**
   * moments the bullets reply named that the string rules missed (at most HINTS_PER_TURN a turn): the same queue, caps,
   * dedupe and staleness as a line's own moments, timed from the line each is about
   */
  hint(hints: readonly Hint[]): void
  stop(): void
  /** lookups still running or waiting (tests wait on it) */
  idle(): Promise<void>
}

export function createProactive(o: {
  find: (q: { kind: LookupKind; query: string; quick?: boolean }) => Promise<Found>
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
  /** the cheap model a card's rewrite goes to (the bullets' own provider); none: the line from the result as it is */
  chat?: ChatFn
  rewriteTimeoutMs?: number
  /** the timer the rewrite's timeout waits on; the host's by default (the replay harness passes a virtual one) */
  timers?: Timers
  recorder?: () => LatencyRecorder | null
  now?: () => number
  maxPerMinute?: number
  log?: (line: string) => void
  /** a card dropped before it showed (0.1.6, as the bullets engine's onDrop): the kind is counted, the text never logged */
  onDrop?: (kind: CardDrop, text: string) => void
}): Proactive {
  const now = o.now ?? Date.now
  const max = Math.min(o.maxPerMinute ?? PROACTIVE_PER_MINUTE, PROACTIVE_PER_MINUTE * 3)
  const log = o.log ?? ((l: string) => console.info(l))
  const arrived = new WeakMap<TranscriptLine, number>()
  const saidAt = (l: TranscriptLine) => { try { const t = o.saidAt?.(l); if (typeof t === 'number' && Number.isFinite(t)) return t } catch { /* the default */ } return arrived.get(l) ?? now() }
  /** when a line reached Ole; a line never pushed here (a hint about one) counts from when it was said */
  const arrivedAt = (l: TranscriptLine) => arrived.get(l) ?? saidAt(l)
  /** still "now" (#198): within `ms` of reaching Ole, and within STALE_MAX_MS of being said */
  const fresh = (l: TranscriptLine, ms: number) => { const t = now(); return t - arrivedAt(l) <= ms && t - saidAt(l) <= STALE_MAX_MS }
  /** the moments each early line took (#198), by kind and term, so its final does not take them again */
  const earlyTook = new WeakMap<TranscriptLine, Array<{ kind: LookupKind; term: string }>>()
  const count = (e: Parameters<LatencyRecorder['proactive']>[0], ms?: number) => { try { o.recorder?.()?.proactive(e, ms) } catch { /* never breaks a lookup */ } }
  let stopped = false, seq = 0, running = 0
  let recent: number[] = []
  const waiting: Array<{ m: Moment; ahead?: true }> = []
  /** moments on the call waiting or running, by momentKey; and when each was last looked up (#198: duplicates) */
  const flight = new Map<string, number>()
  const answered = new Map<string, number>()
  const landed = (key: string) => {
    answered.set(key, now())
    if (answered.size > 200) answered.delete(answered.keys().next().value!)
  }
  /** moments already handled this call, by kind and term */
  const done = new Set<string>()
  /** what this call's lookups found, kept for the rest of the call: a later moment reads them before any lookup */
  const kept: Found[] = []
  /** mentions of each topic (kind and term), for trends; topics that already got their lookups ahead */
  const mentions = new Map<string, number[]>()
  const trended = new Set<string>()
  /** the other side's recent questions, by their subject words, for a question topic that keeps coming up */
  let questions: Array<{ at: number; words: string[] }> = []
  const busy = new Set<Promise<void>>()
  const track = (p: Promise<void>) => { busy.add(p); void p.finally(() => busy.delete(p)) }

  const slot = (ahead: boolean): boolean => {
    const at = now()
    recent = recent.filter(t => at - t < 60_000)
    // a lookup ahead never takes the last slot: a moment on the call comes first
    if (recent.length >= (ahead ? max - 1 : max)) return false
    recent.push(at)
    return true
  }

  /** the card's rewrite (one cheap model call, about 2 s at most), else the line from the result as it is; then shown */
  const deliver = async (m: Moment, picked: Picked) => {
    let card = picked.card
    const verbatim = picked.line
    const rewrite = o.chat && card.type !== 'next' && !m.unit && (wordCount(verbatim) > REWRITE_SKIP_WORDS || verbatim.length > BULLET_MAX)
    if (rewrite) {
      const started = now()
      const text = await rewriteCard(o.chat!, { m, picked, names: o.names?.() ?? [], shown: o.shown().map(b => b.text), timeoutMs: o.rewriteTimeoutMs, ...(o.timers ? { timers: o.timers } : {}) })
      if (stopped) return
      // a rewrite that came out as a bare title or scheduling (0.1.6) keeps the line as found
      if (text && !cardDrop(text, [verbatim])) { card = { ...card, text, quote: clip(verbatim, 160) }; count('rewrite', now() - started) }
      else count('verbatim', now() - started)
    }
    show(m, card)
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

  const fromKept = (m: Moment): Picked | null => {
    const shown = o.shown().map(b => b.text)
    for (const f of kept) {
      const picked = pickCard(m, f.hits, { context: o.context(), shown })
      if (picked) return picked
    }
    return null
  }

  const run = async (m: Moment, ahead?: true) => {
    if (stopped) return
    if (!ahead && !fresh(m.line, STALE_MS)) { count('stale'); return }
    if (!slot(!!ahead)) { count('capped'); return }
    count(ahead ? 'prefetch' : 'lookup')
    if (!ahead) landed(momentKey(m))
    let found: Found
    // quick (#198): a card waits on it, so a slow server gets the shorter budget and its late answer fills the card in
    try { found = await o.find({ kind: m.kind, query: m.query, quick: true }) } catch { found = { kind: m.kind, query: m.query, hits: [] } }
    if (stopped) return
    if (found.dropped) { count('dropped'); return }
    if (found.hits.length) { kept.push(found); if (kept.length > 60) kept.shift() }
    if (ahead) return
    const onDrop = (kind: CardDrop, text: string) => o.onDrop?.(kind, text)
    let picked = pickCard(m, found.hits, { context: o.context(), shown: o.shown().map(b => b.text), onDrop })
    // a slow source: its late answer can still make the card while the moment is fresh
    if (!picked && found.hits.some(h => h.slow) && o.late) {
      const lates = found.hits.filter(h => h.slow).flatMap(h => { const p = o.late?.(h.name, h.argsJson); return p ? [p.then(result => ({ ...h, result, slow: undefined }))] : [] })
      const got = (await Promise.allSettled(lates)).flatMap(r => r.status === 'fulfilled' && r.value.result ? [r.value as FoundHit] : [])
      if (stopped) return
      if (got.length) { kept.push({ ...found, hits: got }); if (fresh(m.line, LATE_CARD_MS)) picked = pickCard(m, got, { context: o.context(), shown: o.shown().map(b => b.text), onDrop }) }
    }
    if (picked) await deliver(m, picked)
    else count('quiet')
  }

  const pump = () => {
    while (!stopped && running < RUNNING_MAX && waiting.length) {
      const next = waiting.shift()!
      running++
      const p: Promise<void> = run(next.m, next.ahead).catch(() => { count('quiet') }).finally(() => {
        running--
        if (!next.ahead) { const k = momentKey(next.m); const n = (flight.get(k) ?? 1) - 1; if (n > 0) flight.set(k, n); else flight.delete(k) }
        busy.delete(p)
        pump()
      })
      busy.add(p)
    }
  }

  const enqueue = (m: Moment, ahead?: true) => {
    if (waiting.length >= WAITING_MAX) {
      // the oldest lookup ahead goes first; else the new moment is dropped
      const i = waiting.findIndex(w => w.ahead)
      if (i === -1 || ahead) { if (!ahead) count('full'); return }
      waiting.splice(i, 1)
    }
    if (!ahead) { const k = momentKey(m); flight.set(k, (flight.get(k) ?? 0) + 1) }
    // a moment on the call goes before any lookup ahead
    if (ahead) waiting.push({ m, ahead })
    else { const i = waiting.findIndex(w => w.ahead); if (i === -1) waiting.push({ m }); else waiting.splice(i, 0, { m }) }
    pump()
  }

  /** a moment, once a call: answered from what the call already found (no lookup), else queued */
  const take = (m: Moment, hinted = false) => {
    const key = `${m.kind}\0${m.unit ? `${m.unit}\0${m.value}` : m.query.toLowerCase()}`
    if (done.has(key)) return
    done.add(key)
    count('moment')
    if (hinted) count('hint')
    // the same kind and term as a moment still waiting or running, or looked up within DUPLICATE_MS (#198): dropped
    // before the per-minute cap, so a repeat never takes a slot a new moment needs
    const k = momentKey(m)
    const last = answered.get(k)
    if (flight.has(k) || (last !== undefined && now() - last < DUPLICATE_MS)) { count('duplicate'); return }
    const picked = fromKept(m)
    if (picked) { count('cache'); landed(k); track(deliver(m, picked).catch(() => {})); return }
    enqueue(m)
  }

  /** a topic said often lately gets its next likely lookups made ahead, once per call, the queries by its kind */
  const mention = (kind: keyof typeof AHEAD, term: string, at: number, line: TranscriptLine, min: number) => {
    const key = `${kind}\0${term.toLowerCase()}`
    const list = (mentions.get(key) ?? []).filter(x => at - x < TREND_WINDOW_MS)
    list.push(at)
    mentions.set(key, list)
    if (list.length < min || trended.has(key) || trended.size >= TRENDS_MAX) return
    trended.add(key)
    const type: OleCardType = kind === 'competitor' ? 'watch' : kind === 'question' ? 'asked' : 'say'
    for (const what of AHEAD[kind]) enqueue({ kind, type, term, query: `${term} ${what}`, line }, true)
  }

  /** trends: products and competitors said by either side, and the subject of the other side's questions */
  const trend = (line: TranscriptLine, own: boolean) => {
    const products = o.productTerms?.() ?? new Set<string>()
    const competitors = o.competitorTerms?.() ?? new Set<string>()
    const names = o.names?.() ?? []
    const known = new Set(names.map(n => n.trim().toLowerCase()).filter(Boolean))
    const at = saidAt(line)
    const productish = (t: string) => products.has(t.toLowerCase()) || KNOWN_PRODUCTS.has(t.toLowerCase()) || /\d/.test(t) && /\p{L}/u.test(t) || /^[A-Z]{2,}\d*s?$/.test(t) || /^[A-Za-z]*[a-z][A-Z][A-Za-z0-9]*$/.test(t)
    const terms = new Set([...candidateTerms(line.text), ...line.text.split(/\s+/).map(strip).filter(t => products.has(t.toLowerCase()) || KNOWN_PRODUCTS.has(t.toLowerCase()))]
      .filter(t => productish(t) && !competitors.has(t.toLowerCase())))
    for (const t of terms) mention('product', t, at, line, TREND_MIN)
    for (const c of competitorsIn(line.text, { competitors, products, known })) mention('competitor', c, at, line, COMPETITOR_TREND_MIN)
    // a question topic: the subject words two of the other side's recent questions share (two words, or one
    // product-shaped word), looked up in the docs ahead
    if (own || !isQuestion(line.text)) return
    const words = questionWords(line.text, names)
    if (!words.length) return
    questions = questions.filter(q => at - q.at < TREND_WINDOW_MS)
    for (const q of questions) {
      const theirs = new Set(q.words.map(w => w.toLowerCase()))
      const shared = words.filter(w => theirs.has(w.toLowerCase())).slice(0, 4)
      if (shared.length >= 2 || (shared.length === 1 && productish(shared[0]))) {
        const topic = shared.join(' ')
        // each earlier question that shares it counts as a mention, once
        const key = `question\0${topic.toLowerCase()}`
        if (!mentions.has(key)) mentions.set(key, [q.at])
        mention('question', topic, at, line, QUESTION_TREND_MIN)
        break
      }
    }
    questions.push({ at, words })
    if (questions.length > 20) questions.shift()
  }

  return {
    push(line, own = false, p = {}) {
      if (stopped || !line.text.trim()) return
      if (!arrived.has(line)) arrived.set(line, now())
      // an early line's words come again in its final: trends count the final only
      if (!p.early) try { trend(line, own) } catch { /* trends never break a line */ }
      let moments: Moment[] = []
      try {
        moments = momentsIn(line, { own, productTerms: o.productTerms?.(), competitorTerms: o.competitorTerms?.(), names: o.names?.() ?? [], material: o.material?.() ?? '' })
      } catch { moments = [] }
      // what the early lines of this stretch already took (#198): a question there is the same question, worded as the final words it
      const before = (p.replaces ?? []).flatMap(l => earlyTook.get(l) ?? [])
      moments = moments.filter(m => !before.some(b => b.kind === m.kind && (m.kind === 'question' || b.term.toLowerCase() === m.term.toLowerCase())))
      if (p.early) earlyTook.set(line, moments.map(m => ({ kind: m.kind, term: m.term })))
      for (const m of moments) take(m)
    },
    hint(hints) {
      if (stopped) return
      for (const h of hints.slice(0, HINTS_PER_TURN)) {
        let m: Moment | null = null
        try { m = momentOfHint(h, { names: o.names?.() ?? [], competitorTerms: o.competitorTerms?.() }) } catch { m = null }
        if (m) take(m, true)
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
