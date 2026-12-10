// Corrections (#185): the person fixes something Ole got wrong during a call ("it's Dana, not Donna"). A correction
// rewrites Ole's own record of the call (the call memory and the live bullets), is kept per call like the directions,
// goes into every prompt so the next pass doesn't bring the wrong words back, and is saved with the call.
import { DIRECTIONS_MAX, steerLine } from './steer'
import type { OleBullet, OleCallMemory, OleCorrection, OleCorrectionScope } from './types'

/** corrections kept per call, newest last: capped like the directions */
export const CORRECTIONS_MAX = DIRECTIONS_MAX
/** characters in either side of a correction */
export const CORRECTION_MAX = 100

const SCOPES: readonly OleCorrectionScope[] = ['summary', 'commitments', 'questions', 'bullets']

/** a correction from the model or a saved file, cleaned (#182's line cleaner); null when it isn't one */
export function cleanCorrection(v: unknown): OleCorrection | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const o = v as Record<string, unknown>
  const find = steerLine(o.find, CORRECTION_MAX), replace = steerLine(o.replace, CORRECTION_MAX)
  if (!find || !replace || find === replace) return null
  const scope = SCOPES.find(s => s === o.scope)
  return scope ? { find, replace, scope } : { find, replace }
}

/** a saved list read back: each cleaned, the newest CORRECTIONS_MAX kept */
export function cleanCorrections(v: unknown): OleCorrection[] {
  return Array.isArray(v) ? v.map(cleanCorrection).filter((c): c is OleCorrection => !!c).slice(-CORRECTIONS_MAX) : []
}

/** the list with a new correction last: one for the same words replaces the older one, the newest CORRECTIONS_MAX kept */
export function withCorrection(list: readonly OleCorrection[], c: OleCorrection): OleCorrection[] {
  const key = c.find.toLowerCase()
  return [...list.filter(x => x.find.toLowerCase() !== key || (x.scope ?? '') !== (c.scope ?? '')), c].slice(-CORRECTIONS_MAX)
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** the words as a whole, any case: "Donna" never matches inside "Madonna" */
const pattern = (find: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(find)}(?![\\p{L}\\p{N}])`, 'giu')

/** the text with every whole-word `find` replaced; n: how many */
export function replaceWords(text: string, find: string, replace: string): { text: string; n: number } {
  let n = 0
  const out = text.replace(pattern(find), () => { n++; return replace })
  return { text: n ? out : text, n }
}

const applies = (c: OleCorrection, part: OleCorrectionScope) => !c.scope || c.scope === part

/** a text with every correction for this part applied, oldest first */
export function correctText(text: string, list: readonly OleCorrection[], part: OleCorrectionScope): string {
  let out = text
  for (const c of list) if (applies(c, part)) out = replaceWords(out, c.find, c.replace).text
  return out
}

export type CorrectionCounts = { summary: boolean; commitments: number; questions: number; bullets: number }

/** the call memory with corrections applied: commitments' who and what, open questions and the summary */
export function correctMemory(m: OleCallMemory, list: readonly OleCorrection[]): { memory: OleCallMemory; counts: Omit<CorrectionCounts, 'bullets'> } {
  if (!list.length) return { memory: m, counts: { summary: false, commitments: 0, questions: 0 } }
  const summary = correctText(m.summary, list, 'summary')
  let questions = 0, commitments = 0
  const openQuestions = m.openQuestions.map(q => { const t = correctText(q, list, 'questions'); if (t !== q) questions++; return t })
  const cs = m.commitments.map(c => {
    const who = correctText(c.who, list, 'commitments'), what = correctText(c.what, list, 'commitments')
    if (who === c.who && what === c.what) return c
    commitments++
    return { ...c, who, what }
  })
  // the Live tab's lists (#198): decisions and key statements read like the summary, answered questions like the open ones
  let nutshell = false
  const fix = (t: string, part: OleCorrectionScope) => { const r = correctText(t, list, part); if (r !== t) nutshell = true; return r }
  const decisions = m.decisions?.map(d => fix(d, 'summary'))
  const answeredQuestions = m.answeredQuestions?.map(q => fix(q, 'questions'))
  const keyStatements = m.keyStatements?.map(k => ({ ...k, who: fix(k.who, 'summary'), what: fix(k.what, 'summary') }))
  const changed = summary !== m.summary || questions > 0 || commitments > 0 || nutshell
  // the items' times (#261) take the same fixes, so they still match their items
  const questionTimes = m.questionTimes?.map(t => ({ ...t, text: correctText(t.text, list, 'questions') }))
  const decisionTimes = m.decisionTimes?.map(t => ({ ...t, text: correctText(t.text, list, 'summary') }))
  return {
    memory: changed ? { ...m, summary, openQuestions, commitments: cs, ...(decisions ? { decisions } : {}), ...(answeredQuestions ? { answeredQuestions } : {}), ...(keyStatements ? { keyStatements } : {}),
      ...(questionTimes ? { questionTimes } : {}), ...(decisionTimes ? { decisionTimes } : {}) } : m,
    counts: { summary: summary !== m.summary, commitments, questions },
  }
}

/** a bullet with corrections applied to its text and its "Heard:" line; the same object when nothing changed */
export function correctBullet(b: OleBullet, list: readonly OleCorrection[]): OleBullet {
  const text = correctText(b.text, list, 'bullets')
  const heard = b.heard === undefined ? undefined : correctText(b.heard, list, 'bullets')
  if (text === b.text && heard === b.heard) return b
  return { ...b, text, ...(heard !== undefined ? { heard } : {}) }
}

/** the corrections as a prompt part; '' when none */
export function correctionsPart(list: readonly OleCorrection[] | undefined): string {
  if (!list?.length) return ''
  const where = (c: OleCorrection) => c.scope ? ` (in ${c.scope === 'questions' ? 'open questions' : c.scope})` : ''
  return `Corrections from the user (always apply):\n${list.map(c => `- write "${c.replace}", never "${c.find}"${where(c)}`).join('\n')}`
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** the chat's line for a correction (#185): "Fixed: 'A' → 'B' in 1 commitment and 2 bullets" */
export function correctionLine(c: OleCorrection, counts: CorrectionCounts, speaker = false): string {
  const parts = [
    counts.commitments ? plural(counts.commitments, 'commitment', 'commitments') : '',
    counts.questions ? plural(counts.questions, 'open question', 'open questions') : '',
    counts.summary ? 'the summary' : '',
    counts.bullets ? plural(counts.bullets, 'bullet', 'bullets') : '',
    speaker ? 'the speaker name' : '',
  ].filter(Boolean)
  const where = parts.length ? ` in ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]}` : ', from now on'
  return `Fixed: '${c.find}' → '${c.replace}'${where}`
}
