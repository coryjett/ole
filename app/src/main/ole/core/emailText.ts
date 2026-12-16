// Ole: text from records that holds HTML entities or email threads (0.1.6-rc.8). A lookup's result can be an email
// thread as a server stored it: entities left encoded ("&lt;" for "<"), a reply's header ("On Mon, Nov 30, 2026 at
// 4:31 PM Sam Lee <sam@example.com> wrote:", "-----Original Message-----", "From: ... Sent: ... To: ... Subject: ...")
// and quoted lines ("> ..."). None of that is a fact a card can state, and an email address in a card is noise. These
// helpers decode entities, take a thread's headers and quoted lines out before a result is cut into pieces, and tell a
// card whose text is only such plumbing. Pure, no imports, so the invite reader, the proactive path and the bullets
// engine can all use them.

/** named entities a record's text holds, besides the numeric ones */
const NAMED: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™',
}

/**
 * HTML entities decoded in one pass (so "&amp;lt;" reads "&lt;", never "<"): the common named ones, any decimal or
 * hex numeric one; a no-break space reads as a space, a control character as a space; an unknown entity stays as it is
 */
export function decodeEntities(s: string): string {
  if (!s || !s.includes('&')) return s
  return s.replace(/&(#[xX][0-9a-fA-F]{1,6}|#\d{1,7}|[a-zA-Z][a-zA-Z0-9]{1,7});/g, (m, name: string) => {
    if (name[0] !== '#') return NAMED[name.toLowerCase()] ?? m
    const cp = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1))
    if (!(cp > 0 && cp <= 0x10ffff) || (cp >= 0xd800 && cp <= 0xdfff)) return m
    if (cp === 0xa0 || (cp < 0x20 && cp !== 0x0a) || cp === 0x7f) return ' '
    return String.fromCodePoint(cp)
  })
}

/** an email address, with or without mailto: */
const EMAIL_RE = '(?:mailto:)?[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}'
export const EMAIL = new RegExp(EMAIL_RE, 'g')
const HAS_EMAIL = new RegExp(EMAIL_RE)

/**
 * The text with its email addresses taken out: "<a@b.com>", "(a@b.com)" and "[a@b.com]" whole, a bare address with
 * an "at", "to", "via" or colon before it; the spaces and punctuation left behind tidied
 */
export function withoutEmails(s: string): string {
  if (!HAS_EMAIL.test(s)) return s
  return s
    .replace(new RegExp(`\\s*[<(\\[]\\s*${EMAIL_RE}\\s*[>)\\]]`, 'g'), '')
    .replace(new RegExp(`(?:\\s+(?:at|to|via|email|e-mail)\\b|\\s*:)?\\s*${EMAIL_RE}`, 'gi'), '')
    .replace(/\(\s*\)|\[\s*\]|<\s*>/g, '')
    .replace(/\s+([,.;:!?)])/g, '$1')
    .replace(/([,;:])(?=[,;:.])/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;:–—-]+|[\s,;:–—-]+$/gu, '')
    .trim()
}

/** the verbs a reply header ends on, in the languages mail clients write them */
const WROTE = '(?:wrote|schrieb|a écrit|escribió|ha scritto|schreef|escreveu)'
/** "On <date> <name> <address> wrote:" as a whole line (its colon, or a cut mark, may be gone) */
const ON_WROTE_LINE = new RegExp(`^\\s*(?:On|Am|Le|El|Il|Op|Em)\\s[^\\n]{4,240}?\\s${WROTE}\\s*(?::|\\.{3}|…)?\\s*(?::|\\.{3}|…)?\\s*$`, 'iu')
/** the same inside a longer line (a thread flattened to one line); it must end on its colon */
const ON_WROTE_INLINE = new RegExp(`(?<![\\p{L}\\p{N}])(?:On|Am|Le|El|Il|Op|Em)\\s(?:(?!\\b(?:On|Am|Le|El)\\s)[^\\n]){4,240}?\\s${WROTE}\\s*:`, 'gu')
/** what makes "On ... wrote" a header and not a sentence: a year, a time, an address or angle brackets */
const HEADER_EVIDENCE = /\b\d{4}\b|\b\d{1,2}:\d{2}\b|@|<[^>]*>/
/** "-----Original Message-----", "---------- Forwarded message ---------", "Begin forwarded message:" */
const SEPARATOR = /-{2,}\s*(?:original message|forwarded message|reply message|message d'origine|ursprüngliche nachricht|mensaje original)\s*-{2,}|^\s*begin forwarded message\s*:/gimu
/** a line that is one of an email's header fields */
const FIELD_LINE = /^\s*\*{0,2}(?:from|sent|date|to|cc|bcc|subject|reply-to|importance)\s*:\*{0,2}(?:\s|$)/i
const FIELD = /(?<![\p{L}\p{N}])(?:From|Sent|Date|To|Cc|CC|Bcc|Subject|Reply-To)\s*:/gu
/** "From: ... Sent: ... [To: ...] [Cc: ...] Subject:" inside one line */
const FIELDS_INLINE = /(?<![\p{L}\p{N}])From:\s[^\n]{1,200}?\b(?:Sent|Date):\s[^\n]{1,120}?(?:\bTo:\s[^\n]{0,300}?)?(?:\b[Cc][Cc]:\s[^\n]{0,300}?)?\bSubject:/gu
/** a date or time inside a header field (Sent:, Date:) */
const DATEISH = /\b\d{4}\b|\b\d{1,2}:\d{2}\b|\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}\b/i

/** a line quoted from an earlier message: it starts with ">" */
export function isQuotedLine(s: string): boolean {
  return /^\s*>/.test(s)
}

/**
 * Whether a line is an email's reply plumbing, not content: a quoted line (unless quoted is false), a reply header
 * ("On <date> <name> wrote:"), a separator ("-----Original Message-----"), or header fields ("From: ... Sent: ...",
 * "To: a@b.com"). An ordinary sentence with "wrote" or "on Monday" in it is not
 */
export function isReplyHeader(s: string, o: { quoted?: boolean } = {}): boolean {
  const t = decodeEntities(s).replace(/\s+/g, ' ').trim()
  if (!t) return false
  if (o.quoted !== false && isQuotedLine(t)) return true
  if (ON_WROTE_LINE.test(t) && (/:\s*$/.test(t) || HEADER_EVIDENCE.test(t))) return true
  SEPARATOR.lastIndex = 0
  if (SEPARATOR.test(t)) return true
  // two header fields or more in one line, From or Sent among them ("From: ... Sent: ... To: ... Subject: ..."); a
  // record's own "Subject: ... Date: ..." fields are not an email's
  const fields = new Set([...t.matchAll(FIELD)].map(m => m[0].replace(/\s*:$/, '').toLowerCase()))
  if (fields.size >= 2 && (fields.has('from') || fields.has('sent'))) return true
  // one field: From or Sent with an address or a date, To or Cc with an address
  const one = t.match(/^\s*(from|sent|date|to|cc|bcc|reply-to)\s*:\s*(.+)$/i)
  if (one) {
    const k = one[1].toLowerCase(), v = one[2]
    if ((k === 'from' || k === 'reply-to') && (HAS_EMAIL.test(v) || /<[^>]*>/.test(v))) return true
    if ((k === 'sent' || k === 'date') && DATEISH.test(v) && v.split(/\s+/).length <= 10) return true
    if ((k === 'to' || k === 'cc' || k === 'bcc') && HAS_EMAIL.test(v)) return true
  }
  return false
}

/**
 * A text with an email thread's plumbing taken out (entities decoded first): reply headers and separators (on their
 * own line or inside one), an Outlook header block (a From: line with a Sent: or Date: line soon after, and the To:,
 * Cc: and Subject: lines with it), and, in a text that held any of those, its quoted ("> ") lines. A text with no
 * thread in it keeps its "> " lines (a docs page's blockquote is content). What the messages say stays
 */
export function stripReplies(s: string): string {
  const decoded = decodeEntities(s)
  if (!/wrote|schrieb|écrit|escribió|scritto|schreef|escreveu|message|from\s*:|sent\s*:/i.test(decoded)) return decoded
  // inside a line: a header becomes a line break, so what was before and after it stay apart
  let t = decoded.replace(ON_WROTE_INLINE, m => HEADER_EVIDENCE.test(m) ? '\n' : m)
  t = t.replace(SEPARATOR, '\n')
  t = t.replace(FIELDS_INLINE, '\n')
  let thread = t !== decoded
  const lines = t.split('\n')
  const kept: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    // an Outlook block: From: with Sent: or Date: within the next few lines; every header field line from here goes
    if (/^\s*\*{0,2}from\s*:/i.test(line) && lines.slice(i + 1, i + 5).some(l => /^\s*\*{0,2}(?:sent|date)\s*:/i.test(l))) {
      while (i < lines.length && (FIELD_LINE.test(lines[i]) || !lines[i].trim())) i++
      i--
      thread = true
      continue
    }
    if (isReplyHeader(line, { quoted: false })) { thread = true; continue }
    kept.push(line)
  }
  return (thread ? kept.filter(l => !isQuotedLine(l)) : kept).join('\n')
}

/**
 * Whether a card's text is an email's plumbing and nothing more: a reply header, a quoted line or header fields, or an
 * address with little else ("Sam Lee <sam@example.com>", "Contact: sam@example.com"): four words or fewer once the
 * addresses are gone
 */
export function isMailNoise(text: string): boolean {
  const t = decodeEntities(text)
  if (isReplyHeader(t)) return true
  if (!HAS_EMAIL.test(t)) return false
  const words = withoutEmails(t).match(/[\p{L}\p{N}]+/gu) ?? []
  return words.length <= 4
}
