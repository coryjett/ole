// Ole: card text that reads whole (rc.4). A card's line comes from a looked-up record, often an excerpt a server cut
// out of a longer text, or a line cut to fit the card. Cut at a word boundary, it started mid-sentence ("isolation, and
// provide ...") or ended on a word that needs more after it ("... the issue and"). These helpers move a cut start to a
// sentence start, or to a clause start with a leading ellipsis, and a cut end back to a sentence or clause end with a
// trailing ellipsis, never leaving a conjunction, preposition or article last. Pure.

/** the ellipsis a cut shows (one character, as the cards always used) */
export const ELLIPSIS = '…'

/** words that need more after them: a line never ends on one (and, or, with, to, of, for, the...) */
const DANGLING = new Set(('and or but nor so yet plus with without to of for from in on at by into onto over under about as than via per '
  + 'including like versus vs the a an that which who whose whom while because if when where whether since until after before '
  + 'is are was were be been being has have had will would can could should may might must its their our your his her my this these those').split(' '))

/** a word's letters, lower case, its punctuation dropped */
const bare = (w: string) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')

/** the text with dangling words and clause punctuation taken off its end */
export function trimDangling(s: string): string {
  let t = s.replace(/[\s,;:–—-]+$/u, '')
  for (;;) {
    const m = t.match(/(?:^|\s)(\S+)$/u)
    if (!m || !DANGLING.has(bare(m[1])) || /[.!?]$/.test(m[1])) break
    const next = t.slice(0, t.length - m[0].length).replace(/[\s,;:–—-]+$/u, '')
    if (!next) break
    t = next
  }
  return t
}

/** whether a line ends on a dangling word (no sentence end after it): it was cut and needs a boundary and an ellipsis */
export function endsDangling(s: string): boolean {
  const t = s.trim()
  if (!t || /[.!?…"”)\]]$/u.test(t)) return false
  const last = t.match(/(\S+)$/u)?.[1] ?? ''
  return /[,;:–—-]$/u.test(last) || DANGLING.has(bare(last))
}

/**
 * whether a line starts mid-sentence: an ellipsis, a lower-case conjunction or preposition first ("and provide..."),
 * or a lower-case word ending its clause at once ("isolation, and..."); a first word with a colon is a label, not a cut
 */
export function startsMidSentence(s: string): boolean {
  const t = s.trim()
  if (/^(?:\.{3}|…)/u.test(t)) return true
  const first = t.match(/^(\S+)/u)?.[1] ?? ''
  if (!/^\p{Ll}/u.test(first)) return false
  return DANGLING.has(bare(first)) || /^\p{Ll}[\p{L}\p{N}'’-]*[,;]$/u.test(first)
}

const CLAUSE = /[,;:](?=\s)|\s[–—-](?=\s)/gu
const SENTENCE_END = /[.!?](?=\s|$)/gu
const SENTENCE_START = /[.!?]\s+(?=["“]?[\p{Lu}\p{N}])/u

/**
 * A text whose start was cut: from its first sentence start when one comes early, else from its first clause start
 * with a leading ellipsis (a conjunction there dropped), else the whole text after an ellipsis
 */
export function fromWholeStart(s: string): string {
  const t = s.replace(/^\s*(?:\.{3}|…)\s*/u, '').trim()
  if (!t) return t
  const sentence = t.match(SENTENCE_START)
  const clause = [...t.matchAll(CLAUSE)][0]
  if (sentence && sentence.index! <= t.length * 0.6 && (!clause || sentence.index! <= clause.index!)) {
    const rest = t.slice(sentence.index! + sentence[0].length).trim()
    if (rest.length >= 12) return rest
  }
  if (clause && clause.index! <= t.length * 0.6) {
    let rest = t.slice(clause.index! + clause[0].length).trim()
    // "and provide..." reads as "provide..."
    for (let m = rest.match(/^(\S+)\s+/u); m && DANGLING.has(bare(m[1])) && /^\p{Ll}/u.test(m[1]); m = rest.match(/^(\S+)\s+/u)) rest = rest.slice(m[0].length)
    if (rest.length >= 12) return `${ELLIPSIS}${rest}`
  }
  return `${ELLIPSIS}${t}`
}

/**
 * A text whose end was cut: to its last sentence end when it keeps enough of the text, else its last clause end, else
 * its last whole word; a cut that is not a sentence end ends with an ellipsis, never on a dangling word
 */
export function toWholeEnd(s: string, o: { sentenceMin?: number; clauseMin?: number } = {}): string {
  const t = s.replace(/\s*(?:\.{3}|…)\s*$/u, '').trim()
  if (!t) return t
  let at = -1
  for (const m of t.matchAll(SENTENCE_END)) if (m.index! >= t.length * (o.sentenceMin ?? 0.3)) at = m.index!
  if (at > 0) return t.slice(0, at + 1)
  let clause = -1
  for (const m of t.matchAll(CLAUSE)) if (m.index! >= t.length * (o.clauseMin ?? 0.45)) clause = m.index!
  const kept = trimDangling(openBracket(clause > 0 ? t.slice(0, clause) : t))
  return kept ? `${kept}${ELLIPSIS}` : t
}

/** a cut that leaves a bracket open ("named (e.g., Acme"): the text before the bracket, when that keeps most of it (0.1.6) */
function openBracket(t: string): string {
  const open = Math.max(t.lastIndexOf('('), t.lastIndexOf('['))
  const close = Math.max(t.lastIndexOf(')'), t.lastIndexOf(']'))
  return open > close && open >= t.length * 0.3 ? t.slice(0, open).replace(/[\s,;:–—-]+$/u, '') : t
}

/** a piece of a result made to read whole: a mid-sentence start or a dangling end fixed, anything else as it was */
export function wholePiece(s: string): string {
  let t = s.trim()
  if (startsMidSentence(t)) t = fromWholeStart(t)
  if (endsDangling(t)) t = toWholeEnd(t)
  return t
}

const CUT = /^(?:\.{3}|…)\s*|\s*(?:\.{3}|…)$/gu

/**
 * A card's line or excerpt as a model wrote it, made to read whole (0.1.6). A model often copies a search result's
 * excerpt with the server's cut marks ("...additional orgs were named (e.g., Acme..."). An ellipsis around an otherwise
 * complete sentence goes; a cut start begins at a sentence start, or at a clause start after "…"; a cut end stops at a
 * sentence end, or at a clause or word boundary with "…", never on a dangling word or inside an open bracket. A line
 * with no cut mark is left as it is, unless it ends on a dangling word.
 */
export function wholeLine(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim()
  const cutStart = /^(?:\.{3}|…)/u.test(t), cutEnd = /(?:\.{3}|…)$/u.test(t)
  const core = t.replace(CUT, '').trim()
  if (!core) return t
  // capital or digit first and a sentence end last: whole, whatever the marks around it said
  if (/^["“(]?[\p{Lu}\p{N}]/u.test(core) && /[.!?]["”)]?$/u.test(core)) return core
  let out = core
  // a capital after the cut reads as a start, kept after its ellipsis; a lower-case start moves to a whole one
  // (a model's own line may start in lower case: only a cut mark says its start was cut)
  if (cutStart) out = /^["“(]?[\p{Lu}\p{N}]/u.test(out) ? `${ELLIPSIS}${out}` : fromWholeStart(out)
  if (cutEnd || endsDangling(out)) {
    const lead = out.startsWith(ELLIPSIS) ? ELLIPSIS : ''
    out = `${lead}${toWholeEnd(out.slice(lead.length))}`
  }
  return out
}
