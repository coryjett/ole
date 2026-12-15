// Ole: cards that state no fact (0.1.6). A Right now card says what a record holds: what was asked, decided or promised,
// a number, a date, a status. Two kinds of card said none of that on a live call and are dropped before they show:
// - a record's title or name alone ("Acme | Globex - Gateway review (2026-08-11)"), the heading of a past call a search
//   found, not anything in it;
// - scheduling chatter from another call ("Sam's Friday hard stop is at 3 PM"): a hard stop, someone out, a reschedule,
//   time zones, meeting times. True on that call, noise on this one.
// Both checks are conservative: a title inside a sentence that says something, and a fact that carries a date, stay.
// Pure, no imports, so the engine, the proactive path and the record matcher can all use it.

/** a field that holds a record's name (subject.ts matches records by it too) */
export const NAME_KEY = /^(?:name|title|display_?name|full_?name|(?:account|company|organi[sz]ation|customer|client|org)(?:_?name)?)$/i
/** a field that holds a record's title or subject besides NAME_KEY's */
const TITLE_KEY = /^(?:subject|topic|headline|(?:call|meeting|event|document|doc|page|ticket|issue|case)_?(?:title|name|subject))$/i
/** a "[Label] text" piece whose label says the text is a title (a search's title match), not an excerpt */
const TITLE_LABEL = /^\s*\[(?:title|name|subject|call|meeting|call title|meeting title|event)\]\s*(.+)$/i

/** share of each side's words a card and a title must share to be the same text */
export const TITLE_MATCH = 0.9

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\\.?'
/** a date at the end of a title, with or without brackets: 2026-08-11, 11/08/2026, 11 Aug 2026, Aug 11, 2026 */
const DATE_TAIL = new RegExp(`[\\s,;:|/–—-]*[([]?\\s*(?:\\d{4}-\\d{2}-\\d{2}(?:[t\\s][\\d:.]+z?)?|\\d{1,2}[/.]\\d{1,2}[/.]\\d{2,4}|\\d{1,2}(?:st|nd|rd|th)?\\s+${MONTH}(?:,?\\s+\\d{4})?|${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?)\\s*[)\\]]?\\s*\\.?\\s*$`, 'i')

/** a title's words for comparing: lower case, its trailing date and separators (| / - : and the like) and punctuation gone */
export function titleWords(s: string): string[] {
  let t = s.normalize('NFKC').toLowerCase().trim().replace(/[.!…\s]+$/u, '')
  for (let i = 0; i < 3 && DATE_TAIL.test(t); i++) t = t.replace(DATE_TAIL, '').trim()
  return t.replace(/['’]s\b/g, '').split(/[^\p{L}\p{N}+#]+/u).filter(Boolean)
}

/** the titles and names a lookup's result holds: NAME_KEY and title fields (JSON whole or cut short) and "[Title] ..." pieces */
export function recordTitles(result: string): string[] {
  const out = new Set<string>()
  const t = result ?? ''
  // a field's string value, read straight from the text so a result cut short still gives its complete fields
  for (const m of t.matchAll(/"([A-Za-z][A-Za-z0-9_]{0,40})"\s*:\s*"((?:[^"\\]|\\.){2,300})"/g)) {
    if (!NAME_KEY.test(m[1]) && !TITLE_KEY.test(m[1])) continue
    let v: string
    try { v = JSON.parse(`"${m[2]}"`) as string } catch { continue }
    if (v.trim()) out.add(v.trim())
  }
  // "[Title] Acme | Globex - review (2026-08-11)" in a string value or a line of text
  const pieces = [...t.matchAll(/"((?:[^"\\]|\\.){2,400})"/g)].flatMap(m => { try { return [JSON.parse(`"${m[1]}"`) as string] } catch { return [] } })
  for (const p of [...pieces, ...t.split('\n')]) {
    const lab = p.match(TITLE_LABEL)
    if (lab) out.add(lab[1].replace(/\s*(?:\.{3}|…)\s*$/u, '').trim())
  }
  return [...out].filter(s => titleWords(s).length > 0)
}

/** a card whose words are a record's title or name and nothing more: both share at least TITLE_MATCH of their words */
export function isBareTitle(text: string, titles: readonly string[]): boolean {
  const a = new Set(titleWords(text))
  if (!a.size) return false
  return titles.some(title => {
    const b = new Set(titleWords(title))
    if (!b.size) return false
    let shared = 0
    for (const w of a) if (b.has(w)) shared++
    return shared / a.size >= TITLE_MATCH && shared / b.size >= TITLE_MATCH
  })
}

/** a result that lists records (a search's hits): a JSON array, several objects, or several list lines */
export function listStyle(result: string): boolean {
  const t = (result ?? '').trim()
  if (/^\[\s*[{"]/.test(t)) return true
  if ((t.match(/\{/g) ?? []).length >= 3) return true
  if ((t.match(/"matches"\s*:\s*\[/g) ?? []).length >= 1) return true
  return t.split('\n').filter(l => /^\s*(?:[-*•]|\d+[.)])\s+\S/.test(l)).length >= 2
}

/** words that make a line say something: auxiliaries and the verbs records use for what happened or stands */
const VERBS = new Set(('is are was were be been being am has have had will would can could should may might must do does did '
  + 'said says asked asks agreed agrees decided decides promised promises wants wanted needs needed plans planned uses used runs ran '
  + 'owns owned signed signs requires required prefers preferred expects expected completed completes approved approves blocked blocks '
  + 'fixed fixes closed closes opened opens renewed renews launches launched ships shipped moved moves went goes got gets made makes '
  + 'due overdue pending open live won lost churned paid pays costs cost raised reported reports confirmed confirms').split(' '))

/** whether a line has a verb, by a short list and the -ed form (a title is mostly nouns) */
export function hasVerb(s: string): boolean {
  const words = s.toLowerCase().match(/[\p{L}']+/gu) ?? []
  return words.some(w => VERBS.has(w) || (w.length > 4 && /[^e]ed$/.test(w)))
}

/** "Acme | Globex - review (2026-08-11)": a title and its date, no verb; only a list-style lookup's hit reads like this */
export function isDatedTitle(text: string): boolean {
  const t = text.trim()
  if (!DATE_TAIL.test(t)) return false
  const head = t.replace(DATE_TAIL, '').trim()
  return head.length >= 3 && titleWords(head).length >= 2 && !hasVerb(head) && !/[.!?]$/.test(head)
}

/**
 * Whether a card is only a record's title (0.1.6): its words are one of the titles or names the lookups returned (case,
 * punctuation, a trailing date and separators aside, about 0.9 of the words each way), or it is a bare "Title (date)"
 * with no verb while a list-style lookup answered
 */
export function titleOnly(text: string, o: { titles: readonly string[]; listed: boolean }): boolean {
  return isBareTitle(text, o.titles) || (o.listed && isDatedTitle(text))
}

/** what a lookup's results give the title check: every title or name in them, and whether one listed records */
export function titlesIn(results: readonly string[]): { titles: string[]; listed: boolean } {
  const titles = new Set<string>()
  let listed = false
  for (const r of results) {
    if (!r) continue
    for (const t of recordTitles(r)) titles.add(t)
    if (!listed && listStyle(r)) listed = true
  }
  return { titles: [...titles], listed }
}

/** scheduling and availability on a call: a hard stop, someone out, a reschedule, time zones, meeting times */
const LOGISTICS: readonly RegExp[] = [
  /\bhard[\s-](?:stop|out)\b/i,
  /\b(?:out of (?:the )?office|OOO|on (?:PTO|vacation|holiday|leave|parental leave|sick leave))\b/i,
  /\b(?:is|are|will be|'s|’s) (?:out|off|away)\b(?! of scope)/i,
  /\breschedul\w*/i,
  /\btime[\s-]?zones?\b/i,
  /\b(?:can|could|shall) we (?:push|move|bump|shift)\b/i,
  /\b(?:push|move|bump|shift)(?:ed|ing|s)? (?:the |this |our |that |next |tomorrow's |today's )?(?:call|meeting|sync|session|standup|check-?in|catch-?up)\b/i,
  /\b(?:meeting|call|sync|standup) (?:time|slot|invite|link)s?\b/i,
  /\b(?:availability|available|free) (?:on|at|until|after|before|next|this|tomorrow|today|for a call)\b/i,
  /\b(?:has|have|got) to (?:leave|drop|jump)\b|\b(?:leaving|drops? off|dropping off|jumps? off) (?:at|by|early)\b/i,
]
/** words a logistics line is made of (with names, days, times and filler they leave nothing else) */
const LOGISTIC_WORDS = new Set(('hard stop out off away office ooo pto vacation holiday leave parental sick reschedule rescheduled rescheduling '
  + 'push pushed pushing move moved moving bump bumped shift shifted call calls meeting meetings sync session standup checkin check catchup catch '
  + 'time times timezone timezones zone zones slot slots invite invites link available availability free leaving drop drops dropping jump jumps '
  + 'early late minute minutes min mins hour hours half day days week weeks today tomorrow tonight yesterday next this last morning afternoon evening '
  + 'noon midnight am pm et pt ct mt est edt pst pdt cst cdt mst mdt cet cest gmt utc bst ist aest calendar back end ends start starts until '
  + 'monday tuesday wednesday thursday friday saturday sunday weekend eod eow').split(' '))
const FILLER = new Set(('a an the and or but so of to in on at by for with from is are was were be been will would can could shall should '
  + 'has have had got it its this that their they them he she his her we our you your i me my us not no just only also then there here '
  + 'up about after before as if when what which who').split(' '))

/**
 * Whether a card is only scheduling or availability logistics (0.1.6): one of the LOGISTICS patterns, and nothing left
 * besides logistics words, days, times, numbers, filler and a person's name (up to three capitalized words), or one other
 * word when no name is there. "Sam Lee's Friday hard stop is at 3 PM" is; "the gateway upgrade was rescheduled to
 * Friday" says what moved, so it is not
 */
export function isLogistics(text: string): boolean {
  if (!LOGISTICS.some(re => re.test(text))) return false
  const words = text.replace(/['’]s\b/g, '').match(/[\p{L}\p{N}]+/gu) ?? []
  const rest = words.filter(w => { const l = w.toLowerCase(); return !LOGISTIC_WORDS.has(l) && !FILLER.has(l) && !/^\d+(?:st|nd|rd|th|am|pm|h|m)?$/.test(l)
    && !/^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*$/.test(l) })
  // a person's name is up to three capitalized words ("Sam Lee"); one more word of anything else is allowed
  const names = new Set(rest.filter(w => /^\p{Lu}\p{Ll}/u.test(w)).map(w => w.toLowerCase()))
  const other = new Set(rest.map(w => w.toLowerCase()).filter(w => !names.has(w)))
  // a version ("2.0 is out next week") is a release, not someone's availability
  if (/\bv?\d+\.\d+(?!\s*(?:am|pm)\b)/i.test(text)) return false
  return names.size <= 3 && other.size <= (names.size ? 0 : 1)
}
