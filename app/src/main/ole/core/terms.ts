// Ole: the person's two term lists (Settings > Ole > Terms): their own product names (`oleProductTerms`, finder.ts and
// docsIndex.ts) and competitors' names (`oleCompetitorTerms`, proactive.ts). Pure, no imports, so the Settings screen
// and the main process check a term the same way. A term never carries an email, a domain or a URL: a customer's
// address must never become a query term.

export type TermKind = 'product' | 'competitor'

/** the longest term, in characters */
export const TERM_MAX_CHARS = 40
/** the most terms each list keeps */
export const TERMS_MAX: Record<TermKind, number> = { product: 200, competitor: 100 }

export type TermProblem = 'short' | 'long' | 'email' | 'url' | 'domain' | 'words' | 'chars'

const URL = /:\/\/|^www\.|^(?:https?|ftp|mailto):/i
/** a word, a dot and two letters or more: example.com, acme.co.uk, node.js */
const DOMAIN = /[\p{L}\p{N}][\p{L}\p{N}-]*\.\p{L}{2,}/u
const PRODUCT = /^[\p{L}\p{N}+#.-]+$/u
const COMPETITOR = /^[\p{L}\p{N}+#. -]+$/u

/** a term as it is kept: trimmed, inner spaces collapsed */
export const tidyTerm = (v: string): string => v.trim().replace(/\s+/g, ' ')

/**
 * Why a term can't be kept, or null when it can. Products are one word (the docs query keeps words one at a time);
 * competitors may be several. Never an email, a URL or anything with a domain's shape.
 */
export function termProblem(raw: string, kind: TermKind): TermProblem | null {
  const v = tidyTerm(raw)
  if (v.includes('@')) return 'email'
  if (URL.test(v) || /[/\\]/.test(v)) return 'url'
  if (DOMAIN.test(v)) return 'domain'
  if ([...v].length < 2) return 'short'
  if ([...v].length > TERM_MAX_CHARS) return 'long'
  if (kind === 'product' && /\s/.test(v)) return 'words'
  if (!(kind === 'product' ? PRODUCT : COMPETITOR).test(v)) return 'chars'
  return null
}

/**
 * A list as it is saved: every term tidied, the ones with a problem left out, the same term in another case kept once
 * (the first spelling wins), cut to the list's cap. Anything that is not an array of strings is an empty list.
 */
export function cleanTerms(v: unknown, kind: TermKind): string[] {
  if (!Array.isArray(v)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of v) {
    if (typeof raw !== 'string') continue
    const term = tidyTerm(raw)
    const low = term.toLowerCase()
    if (termProblem(term, kind) || seen.has(low)) continue
    seen.add(low)
    out.push(term)
    if (out.length >= TERMS_MAX[kind]) break
  }
  return out
}
