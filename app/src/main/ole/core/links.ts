// Ole: which links a bullet, answer or fact may carry, and how a web-address source reads (#42, #102, #107).
// Host-agnostic: no electron imports.

/** a link longer than this is never kept */
export const LINK_MAX = 500
/** a label built from an address is cut to this many characters */
export const LABEL_MAX = 80

/** what splits material into candidate addresses: whitespace, quotes, angle brackets, parentheses */
const SPLIT = /[\s"'`“”‘’<>()]+/u
/** punctuation that ends a sentence or a bracket, not an address */
const TRAILING = /[.,;:)\]]+$/

/** every https address in what Ole received, exactly as written there (#107) */
export function receivedUrls(material: string): Set<string> {
  const out = new Set<string>()
  for (const token of material.split(SPLIT)) {
    const t = token.replace(TRAILING, '')
    if (/^https:\/\//i.test(t)) out.add(t)
  }
  return out
}

/** characters a kept link never contains: they could end a markdown link or an attribute early (#111) */
const BREAKS_MARKUP = /[()[\]<>"']/

/**
 * A link is kept only if Ole received that exact address (not a longer or shorter one), it is https, it carries no
 * username or password, it holds nothing that could break the markdown it is written into (parentheses, square or
 * angle brackets, quotes), and it isn't absurdly long (#42, #107, #111).
 */
export function keepLink(url: string | undefined, received: ReadonlySet<string>): url is string {
  if (typeof url !== 'string' || !url || url.length > LINK_MAX || !received.has(url)) return false
  if (BREAKS_MARKUP.test(url)) return false
  if (url.slice(0, 8).toLowerCase() !== 'https://') return false
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && !u.username && !u.password
  } catch { return false }
}

/** Unicode control and format characters: bidi overrides and isolates, zero-width characters, and the like */
const INVISIBLE = /[\p{Cc}\p{Cf}]/gu

/** a label with no hidden characters, at most LABEL_MAX characters (#107) */
export function cleanLabel(s: string): string {
  const chars = [...s.replace(INVISIBLE, '').trim()]
  return chars.length > LABEL_MAX ? `${chars.slice(0, LABEL_MAX - 1).join('').trimEnd()}…` : chars.join('')
}

/** a short label for a web-address source: the site and the last part of the path ("docs.example.com › jwt") (#102) */
export function sourceLabel(address: string): string {
  try {
    const u = new URL(address)
    const last = u.pathname.split('/').filter(Boolean).at(-1)
    return cleanLabel(last ? `${u.host} › ${decodeURIComponent(last).replace(/\.[a-z0-9]{1,5}$/i, '').replace(/[-_]+/g, ' ')}` : u.host)
  } catch { return cleanLabel(address.slice(0, 60)) }
}

/**
 * A source that is itself a web address (#102): shown as a short label, and used as the link only when Ole received
 * that exact address (#42, #107). null when the source isn't an address.
 */
export function urlSource(source: string, received: ReadonlySet<string>): { source: string; url?: string } | null {
  const address = source.trim().replace(TRAILING, '')
  if (!/^https?:\/\/[^\s"<>]{3,500}$/i.test(address)) return null
  return { source: sourceLabel(address), ...(keepLink(address, received) ? { url: address } : {}) }
}

/**
 * The link and label a bullet or answer ends up with (#107): the model's own link if Ole received it, else the source
 * when that is a received address. A source that was an address is labeled from the link actually used; a text
 * source keeps the model's words, cleaned and capped like every label (#111).
 */
export function linkAndLabel(given: string | undefined, source: string | undefined, received: ReadonlySet<string>): { source?: string; url?: string } {
  const g = typeof given === 'string' ? given.trim() : undefined
  const kept = keepLink(g, received) ? g : undefined
  const asAddress = source ? urlSource(source, received) : null
  const url = kept ?? asAddress?.url
  const label = asAddress ? (url ? sourceLabel(url) : asAddress.source) : source ? cleanLabel(source) : undefined
  return { ...(label ? { source: label } : {}), ...(url ? { url } : {}) }
}

/**
 * The address a UI may put in an href, checked again where it is shown (#111): https only, else undefined. The core
 * already kept only received https links; this also covers saved meetings written by older versions.
 */
export function httpsHref(url: string | undefined): string | undefined {
  if (typeof url !== 'string' || !url) return undefined
  try { return new URL(url).protocol === 'https:' ? url : undefined } catch { return undefined }
}

/**
 * A source as a UI shows it (#102, #111): a bare web address reads as "site › page", anything else is cleaned and
 * capped. The same functions the core labels with, so a saved source and a live one read alike.
 */
export function shownSource(source: string): string {
  const t = source.trim()
  return /^https?:\/\/\S+$/i.test(t) ? sourceLabel(t) : cleanLabel(t)
}

/**
 * Structured links only (0.1.9): model-written text never carries an address. Markdown images keep their alt text,
 * links their label, reference definitions and autolinks go, and so does every address-shaped token: anything with
 * a scheme (`https:`, `mailto:`, any RFC 3986 `name:` followed by more than a space), `//host` and `www.`. A link
 * reaches an answer only from a lookup's own fields, rendered by Ole (linkFromResult).
 */
export function withoutLinks(text: string): string {
  return text
    .replace(/^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*\S.*$/gm, '')
    .replace(/!\[([^\]\n]*)\](?:\([^)\n]*\)|\[[^\]\n]*\])/g, '$1')
    .replace(/\[([^\]\n]+)\](?:\([^)\n]*\)|\[[^\]\n]*\])/g, '$1')
    .replace(/<[a-z][a-z0-9+.-]*:[^>\s]*>/gi, '')
    .replace(/(?<![\p{L}\p{N}])(?:[a-z][a-z0-9+.-]*:(?=[^\s<>"'`])|\/\/(?=[\p{L}\p{N}])|www\.)[^\s<>"'`)\]]*/giu, '')
    .replace(/\(\s*\)|\[\s*\]/g, '').replace(/[ \t]{2,}/g, ' ').replace(/ +([.,;:!?])/g, '$1').replace(/\n{3,}/g, '\n\n').trim()
}

/** field names that hold a record's own address */
const LINK_FIELD = /^(?:url|link|href|permalink|web_?url|html_?url|record_?url)$/i

/**
 * The one address a lookup's result gives as a field of its own (`url`, `link`, `href` and the like, at any depth of
 * its JSON), when it gives exactly one that keepLink accepts; undefined otherwise. Never an address from free text,
 * which a source's content could choose.
 */
export function linkFromResult(result: string): string | undefined {
  let v: unknown
  try { v = JSON.parse(result) } catch { return undefined }
  const found = new Set<string>()
  const walk = (x: unknown, depth: number) => {
    if (depth > 6 || !x || typeof x !== 'object') return
    for (const [k, y] of Object.entries(x as Record<string, unknown>)) {
      if (typeof y === 'string' && LINK_FIELD.test(k)) found.add(y.trim())
      else walk(y, depth + 1)
    }
  }
  walk(v, 0)
  const urls = [...found].filter(u => keepLink(u, found))
  return urls.length === 1 && found.size === 1 ? urls[0] : undefined
}
