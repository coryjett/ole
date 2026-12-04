// Ole: what a calendar invite's description and location may add to matching a meeting to its record. Only short, safe
// hints ever leave this module: names of accounts Ole already keeps records for (accountStore.ts), short phrases around
// deal words ("POC", "renewal", "evaluation"), and other organizations' email domains. Call links, dial-in numbers,
// passcodes and PINs, meeting ids, URLs, email addresses (their domains only), phone numbers and long free text are
// stripped and never sent. The invite's own text stays in the main process and is never logged.
// See OLE.md "Meetings come from your calendars".
import { attendeeDomains } from './meetingSource'

/** what the host hands Ole about an event's invite: its cleaned text and the email domains named in it */
export type MeetingInvite = {
  /** the description and location with links, addresses, numbers and codes stripped, one line (cleanInvite) */
  text: string
  /** other organizations' email domains named in the invite (personal mail and the person's own left out) */
  domains: string[]
}

/** what Prepare gets from an invite */
export type InviteHints = {
  /** "Hints from the calendar invite: ..." without the prefix; '' when there is nothing */
  text: string
  /** the one account Ole keeps records for that the invite names; null when it names none or more than one */
  account: string | null
}

/** the most of an invite's text that is read at all */
export const INVITE_READ_MAX = 4000
/** the cleaned text kept per event */
export const INVITE_TEXT_MAX = 2000
/** the hints' text, at most */
export const HINTS_MAX = 200
const PHRASES_MAX = 2
const PHRASE_WORDS = 3
const PHRASE_CHARS = 60
const ACCOUNTS_MAX = 3
const NAME_MIN = 3

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi
const URL = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi
/** a bare host name with a path (zoom.us/j/123, meet.google.com/abc-defg-hij) */
const HOST_PATH = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\/\S*/gi
/** a line that is about joining by phone or with a code: dropped whole */
const CODE_LINE = /\b(?:pass ?code|passcode|password|pwd|pin|meeting id|meeting number|conference id|webinar id|access code|participant code|dial[- ]?in|dial by|one tap|tap mobile|join by phone|join with|phone conference|toll[- ]?free|by phone|sip|h\.323|vtc)\b/i
/** a run of digits with phone separators, seven digits or more */
const PHONE = /\+?\(?\d[\d\s().-]{5,}\d/g
const digits = (s: string) => (s.match(/\d/g) ?? []).length
/** words around which an opportunity is named */
const DEAL_WORD = /^\W*(?:poc|pilot|trial|renewal|renew|deal|evaluation|eval|expansion|upsell)s?\W*$/i
const PROOF = /^\W*proof of concept\b/i

const decodeEntities = (s: string) => s
  .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
  .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")

/**
 * An invite's text made safe to keep: HTML reduced to text, lines about joining by phone or with a code dropped,
 * URLs, email addresses and phone-like numbers removed, any word still holding six digits or more removed, control
 * and bidi characters removed, one line, at most INVITE_TEXT_MAX chars
 */
export function cleanInvite(raw: string | null | undefined): string {
  if (!raw) return ''
  const text = decodeEntities(raw.slice(0, INVITE_READ_MAX)
    .replace(/<\s*(?:br|\/p|\/div|\/li|\/h\d)\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ' '))
  const kept = text.split(/\r?\n/)
    .filter(l => !CODE_LINE.test(l))
    .map(l => l
      .replace(URL, ' ').replace(EMAIL, ' ').replace(HOST_PATH, ' ')
      .replace(PHONE, m => digits(m) >= 7 ? ' ' : m)
      .split(/\s+/).filter(w => digits(w) < 6).join(' '))
    .join('\n')
  const flat = kept.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim()
  return flat.slice(0, INVITE_TEXT_MAX)
}

/** the other organizations' email domains an invite names (attendeeDomains' rules: own and personal mail left out) */
export function inviteDomains(raw: string | null | undefined, ownEmails: (string | null | undefined)[] = []): string[] {
  if (!raw) return []
  const found = raw.slice(0, INVITE_READ_MAX).match(EMAIL) ?? []
  return attendeeDomains(found.map(email => ({ email })), ownEmails)
}

/** an event's invite as Ole keeps it, or null when its description and location give nothing */
export function readInvite(o: { description?: string | null; location?: string | null }, ownEmails: (string | null | undefined)[] = []): MeetingInvite | null {
  const raw = [o.description, o.location].filter(s => typeof s === 'string' && s.trim()).join('\n')
  if (!raw) return null
  const text = cleanInvite(raw), domains = inviteDomains(raw, ownEmails)
  return text || domains.length ? { text, domains } : null
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const norm = (s: string) => s.trim().replace(/\s+/g, ' ')

/** the known accounts an invite's text names, each as the invite writes it, longest names first and none inside another */
export function namedAccounts(text: string, known: readonly string[]): string[] {
  const names = [...new Set(known.map(norm).filter(n => n.length >= NAME_MIN))].sort((a, b) => b.length - a.length)
  const out: string[] = []
  const taken: Array<[number, number]> = []
  for (const name of names) {
    const re = new RegExp(`(?<![\\p{L}\\p{N}])${escape(name).replace(/ /g, '\\s+')}(?![\\p{L}\\p{N}])`, 'iu')
    const m = re.exec(text)
    if (!m) continue
    const from = m.index, to = m.index + m[0].length
    if (taken.some(([a, b]) => from < b && to > a)) continue
    taken.push([from, to])
    out.push(norm(m[0]))
  }
  return out
}

/** short phrases around deal words ("Example Co POC kickoff"), a few words either side within one clause */
export function dealPhrases(text: string): string[] {
  const out: string[] = []
  for (const clause of text.split(/[.;:!?|()[\]{}"]+|\s[-\u2013\u2014]\s/)) {
    const words = clause.trim().split(/\s+/).filter(Boolean)
    const at = words.findIndex((w, i) => DEAL_WORD.test(w) || PROOF.test(words.slice(i, i + 3).join(' ')))
    if (at < 0) continue
    const phrase = words.slice(Math.max(0, at - PHRASE_WORDS), at + PHRASE_WORDS + 1).join(' ').replace(/^[,\s]+|[,\s]+$/g, '').slice(0, PHRASE_CHARS).trim()
    if (phrase && !out.some(p => p.toLowerCase() === phrase.toLowerCase())) out.push(phrase)
    if (out.length >= PHRASES_MAX) break
  }
  return out
}

/**
 * The hints an invite gives Prepare: the known accounts it names, its deal phrases and its domains not already among
 * the attendees', at most HINTS_MAX chars. account is set only when exactly one known account is named
 */
export function inviteHints(invite: MeetingInvite | null | undefined, known: readonly string[], attendeeDomainList: readonly string[] = []): InviteHints {
  if (!invite) return { text: '', account: null }
  const accounts = namedAccounts(invite.text, known)
  const phrases = dealPhrases(invite.text)
  const have = new Set(attendeeDomainList.map(d => d.toLowerCase()))
  const domains = invite.domains.filter(d => !have.has(d))
  const parts = [
    accounts.length ? `${accounts.length === 1 ? 'account' : 'accounts'} ${accounts.slice(0, ACCOUNTS_MAX).join(', ')}` : null,
    ...phrases.map(p => `"${p}"`),
    domains.length ? `${domains.length === 1 ? 'domain' : 'domains'} ${domains.join(', ')}` : null,
  ].filter((p): p is string => !!p)
  let text = ''
  for (const p of parts) {
    const next = text ? `${text}; ${p}` : p
    if (next.length > HINTS_MAX) break
    text = next
  }
  return { text, account: accounts.length === 1 ? accounts[0] : null }
}
