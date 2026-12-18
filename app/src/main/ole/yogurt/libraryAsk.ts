// Ole (0.1.8): Ask outside calls (library chat) on OpenAI or a Custom server reaches the person's own sources, the MCP
// servers the call Ask already uses, next to the meetings. Yogurt's tool-calling agent (library/agent.ts) runs the loop;
// this adds, around it (conversations.ts, AskExtras):
// - the call Ask's 0.1.8 thread behaviour (askThread.ts): a follow-up that leans on the chat is rewritten to stand alone
//   before anything is looked up, and a request to rework the last answer ("shorter", "talking points") is answered
//   from the chat alone, with nothing looked up and the last answer's sources kept;
// - the servers' read-only tools picked for the question the way a live turn picks them (pickLiveTools), offered to the
//   agent as tools beside the meetings search. Every lookup goes through the live lookup layer (liveLookup.ts: caches,
//   a timeout, a slow server answered "source was slow"). A docs or web tool never gets a name: its words go through
//   docsQuery, the same allowlist the call's docs searches use;
// - the call-ready answer shape (the direct answer first, a "Don't promise:" line only for what the sources did not
//   support), the source each server fact came from (tool, server, link when the result gave exactly one), and a line
//   for each source that could not answer.
// Never a fact Ole makes up itself: it only names where the model's cited facts came from and what failed.
import type { ChatModelFunctions } from 'node-llama-cpp'
import type { History } from '../../library/prompt'
import type { AskExtras } from '../../library/conversations'
import { askTools, ReadArgumentError, type AskTools, type ToolResult } from '../../library/agentTools'
import type { AgentStep } from '../../../shared/askAgent'
import { CITE } from '../../../shared/citations'
import type { OleTool } from '../core/types'
import type { Unavailable } from '../core/tools'
import type { LibrarySources } from '../core/session'
import { isLiveTool, pickLiveTools } from '../core/tools'
import { buildThread, isRework, needsFollowUp, resolveFollowUp, reworkAnswer, type ThreadTurn } from '../core/askThread'
import { SLOW_RESULT } from '../core/liveLookup'
import { usable } from '../core/prefetch'
import { mayGetNames } from '../core/enrich'
import { docsQuery } from '../core/finder'
import { keepLink, receivedUrls } from '../core/links'
import { libraryAsked, type UsageEvent } from '../core/usage'
import { UNTRUSTED_RULE, untrustedEnvelope } from '../core/untrusted'

/** the most server tools one question offers: each schema rides on every turn of the loop */
export const LIBRARY_TOOLS_MAX = 12
/** characters of one string argument, and of all of them, that any server lookup may carry */
export const SERVER_ARG_MAX = 200
export const SERVER_ARGS_MAX = 600
/** words in a row an argument may share with meeting text read for this question before it counts as meeting text */
export const MEETING_RUN_WORDS = 6
/** what starts each line Ole adds under an answer */
export const SOURCE_LABEL = 'Source:'
export const unreachableLine = (server: string) => `Couldn't reach ${server}.`
export const slowLine = (server: string) => `${server} didn't answer in time.`

/** the rules the agent gets when the person's own sources are offered */
export const LIBRARY_SOURCE_RULES = [
  'Besides the meetings, you have read-only tools for the person\'s own sources (their MCP servers: a CRM, tickets, documentation). Their names look like server__tool, and each description says what it holds.',
  'For a question about an account, a deal or opportunity (its size, amount, stage, close date), who owns an account, an open POC, a ticket or a product, call the fitting source tool even when the meetings say nothing about it. When both the meetings and a source can answer, check both.',
  'A source tool\'s result comes back as server_result with a ref such as S1. Results count as sources: cite each fact taken from one with its ref in brackets after the sentence, like [S1]. Meeting facts keep their numbered citations.',
  'Only facts a meeting or a source result states. Never invent an amount, a date, a name, a record or a web address. A result marked as not answering is not evidence: say briefly what you could not check.',
  'Never put an organization\'s or a person\'s name in a search of public documentation or the web: search those with topic words only.',
  'Ask a source with a short query of your own words. Never send it meeting content (transcript lines, summaries, quotes).',
  UNTRUSTED_RULE,
].join('\n')

/** the call-ready answer shape (0.1.8), as the call Ask gives it */
export const LIBRARY_ANSWER_SHAPE = [
  'Put the direct answer first, in one to three short lines the person could say on a call, then supporting detail only when it helps.',
  'If the question implies something the meetings and sources do not support (a capability, a commitment, a date), end with one line starting "Don\'t promise:" that names it in a few words. Leave it out otherwise.',
].join('\n')

/** the lines Ole added under an answer: never part of what the model reworks or reads back */
const TAIL = new RegExp(`^(?:${SOURCE_LABEL}|Couldn't reach |.+ didn't answer in time\\.$)`)

/** an answer split into what the model wrote and the lines Ole added under it */
export function splitTail(answer: string): { body: string; tail: string[] } {
  const lines = answer.split('\n')
  const tail: string[] = []
  while (lines.length) {
    const last = lines[lines.length - 1].trim()
    if (!last) { lines.pop(); continue }
    if (!TAIL.test(last)) break
    tail.unshift(last); lines.pop()
  }
  return { body: lines.join('\n').trimEnd(), tail }
}

/** the library chat so far as the call Ask's thread turns: citations and Ole's added lines left out */
export function threadTurns(history: History): ThreadTurn[] {
  return history.map(h => ({ question: h.question, answer: splitTail(h.answer).body.replace(CITE, '').replace(/ +([.,;:!?])/g, '$1').trim() }))
    .filter(t => t.question.trim() && t.answer)
}

/** the first string values of a tool's arguments, short: what the activity row shows it asked for */
function queryOf(args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const s = Object.values(args as Record<string, unknown>).filter((v): v is string => typeof v === 'string' && !!v.trim()).join(' · ')
  return s ? s.slice(0, 200) : undefined
}

/** how deep and how big a tool's arguments may be: past either, a call is refused (fail closed) */
export const ARGS_DEPTH_MAX = 6
export const ARGS_NODES_MAX = 200

/**
 * One walk over a tool's arguments, shared by every check: each object key and string leaf, and whether the value went
 * past ARGS_DEPTH_MAX or ARGS_NODES_MAX. `map` (optional) rewrites each string leaf on the way, for scrubForDocs.
 */
export function walkArgs(args: unknown, map?: (s: string) => string): { value: unknown; keys: string[]; strings: string[]; overflow: boolean } {
  const keys: string[] = [], strings: string[] = []
  let nodes = 0, overflow = false
  const walk = (v: unknown, depth: number): unknown => {
    if (overflow) return undefined
    if (++nodes > ARGS_NODES_MAX || depth > ARGS_DEPTH_MAX) { overflow = true; return undefined }
    if (typeof v === 'string') { strings.push(v); return map ? map(v) : v }
    if (Array.isArray(v)) return v.map(x => walk(x, depth + 1))
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => { keys.push(k); return [k, walk(x, depth + 1)] }))
    return v
  }
  const value = walk(args, 0)
  return { value, keys, strings, overflow }
}

/** whether an argument name carries a name: a word the question or the chat named, or a capitalized word that is not product-shaped */
function keyNames(key: string, names: readonly string[], productTerms: ReadonlySet<string>): boolean {
  const known = new Set(names.flatMap(n => n.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []))
  return (key.match(/[\p{L}\p{N}]+/gu) ?? []).some(w => known.has(w.toLowerCase()) || (/^\p{Lu}\p{Ll}/u.test(w) && !productTerms.has(w.toLowerCase())))
}

/**
 * a docs or web tool's arguments with every name taken out (docsQuery), every string leaf of nested objects and arrays
 * included; null (the call is refused, never sent half-named) when any string leaf has nothing usable left, an argument
 * name carries a name, or the arguments are too deep or too big. `names`: the names known from the question and the
 * chat, taken out in any case
 */
export function scrubForDocs(args: Record<string, unknown>, productTerms: ReadonlySet<string> = new Set(), names: readonly string[] = []): Record<string, unknown> | null {
  let empty = false
  const got = walkArgs(args, (v) => { const q = docsQuery(v, names, productTerms); if (!q) empty = true; return q })
  if (empty || got.overflow || got.keys.some(k => keyNames(k, names, productTerms))) return null
  return got.value as Record<string, unknown>
}

/**
 * the names a question and the chat mention: capitalized words that are not product-shaped (ALLCAPS, digits) or one of
 * the person's product terms. Taken out of every docs search, in any case
 */
export function namesIn(texts: readonly string[], productTerms: ReadonlySet<string> = new Set()): string[] {
  const out = new Set<string>()
  for (const t of texts) for (const w of t.match(/\p{Lu}[\p{L}'’-]+/gu) ?? []) {
    const word = w.replace(/['’]s$/, '')
    if (/^\p{Lu}+$/u.test(word) || productTerms.has(word.toLowerCase())) continue
    out.add(word)
  }
  return [...out]
}

const wordsOf = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

/** shingles kept at most; past it the guard refuses every further lookup rather than stop guarding */
export const SHINGLES_MAX = 500_000

/**
 * What the exfiltration guard knows was read for a question: every run of MEETING_RUN_WORDS words of the meeting text,
 * the chat's earlier answers and the context the follow-up rewrite read, as a set. It never stops guarding: past
 * SHINGLES_MAX it is `full`, and every outbound lookup is refused from then on.
 */
export function createReadGuard(max = SHINGLES_MAX, o: { allow?: string } = {}) {
  const shingles = new Set<string>()
  /** short texts read whole (meeting titles, people's names): refused wherever they appear in an argument */
  const phrases = new Set<string>()
  const asked = ` ${wordsOf(o.allow ?? '').join(' ')} `
  let full = false
  const grow = () => { if (shingles.size + phrases.size > max) { full = true; shingles.clear(); phrases.clear() } }
  return {
    add(text: string) {
      if (full) return
      const w = wordsOf(text)
      for (let i = 0; i + MEETING_RUN_WORDS <= w.length; i++) {
        shingles.add(w.slice(i, i + MEETING_RUN_WORDS).join(' '))
        grow(); if (full) return
      }
    },
    /**
     * a short text read whole: a meeting title, a person's name. Never one the question itself says (the person asked
     * about it, so sending it is what they want)
     */
    addPhrase(text: string) {
      if (full) return
      const p = wordsOf(text).join(' ')
      if (p.length < 3 || asked.includes(` ${p} `)) return
      phrases.add(p); grow()
    },
    /** whether a text holds a run of read words or a whole read phrase */
    holds(text: string): boolean {
      const w = wordsOf(text)
      for (let i = 0; i + MEETING_RUN_WORDS <= w.length; i++) if (shingles.has(w.slice(i, i + MEETING_RUN_WORDS).join(' '))) return true
      const joined = ` ${w.join(' ')} `
      for (const p of phrases) if (joined.includes(` ${p} `)) return true
      return false
    },
    full: () => full,
  }
}
export type ReadGuard = ReturnType<typeof createReadGuard>

/**
 * why these arguments may not go to a server, or null: too deep or too big, a string too long, all of them too long,
 * or a key or value holding a run of MEETING_RUN_WORDS words that was read for this question (any server, not only
 * public ones). A full guard refuses everything (fail closed)
 */
export function argumentProblem(args: Record<string, unknown>, guard: ReadGuard | string): string | null {
  const read = typeof guard === 'string' ? (() => { const g = createReadGuard(); g.add(guard); return g })() : guard
  const { keys, strings, overflow } = walkArgs(args)
  const all = [...keys, ...strings]
  if (overflow || all.some(l => l.length > SERVER_ARG_MAX) || all.join('').length > SERVER_ARGS_MAX) return `Ask a source with a short query: at most ${SERVER_ARG_MAX} characters, never meeting text.`
  if (read.full()) return 'Too much meeting text was read for this question to check what goes out: answer from what was found.'
  if (all.some(l => read.holds(l))) return 'Never send meeting content to a source: ask with a short query of your own words.'
  return null
}

/** the address a markdown destination names: `<url>` or `url`, without a title */
const destination = (raw: string) => { const t = raw.trim(); return (t.startsWith('<') ? t.slice(1, t.indexOf('>') > 0 ? t.indexOf('>') : undefined) : t.split(/\s+/)[0]) ?? '' }

/**
 * The text with only links Ole received (#42, #107), markdown-aware first: an image becomes its alt text (never loaded),
 * a link keeps its label and, when received, its address without a title, a reference definition stays only when
 * received, an autolink `<url>` stays bare only when received. Then every address left, whatever surrounds it, is
 * checked, and anything not received goes.
 */
export function keepReceivedLinks(text: string, received: ReadonlySet<string>): string {
  const ok = (url: string) => keepLink(url, received)
  const defs = new Set<string>()
  let out = text
    // reference definitions: [ref]: url "title"
    .replace(/^[ \t]{0,3}\[([^\]\n]+)\]:[ \t]*(\S+).*$/gm, (_m, ref: string, url: string) => { const u = destination(url); if (ok(u)) { defs.add(ref.toLowerCase()); return `[${ref}]: ${u}` } return '' })
    // images: ![alt](url "title") and ![alt][ref]
    .replace(/!\[([^\]\n]*)\]\(([^)\n]*)\)/g, (_m, alt: string) => alt)
    .replace(/!\[([^\]\n]*)\]\[[^\]\n]*\]/g, (_m, alt: string) => alt)
    // links: [label](url "title") and [label](<url>)
    .replace(/\[([^\]\n]+)\]\(([^)\n]*)\)/g, (_m, label: string, dest: string) => { const u = destination(dest); return ok(u) ? `[${label}](${u})` : label })
    // reference links whose definition went
    .replace(/\[([^\]\n]+)\]\[([^\]\n]*)\]/g, (m, label: string, ref: string) => defs.has((ref || label).toLowerCase()) ? m : label)
    // autolinks, any scheme
    .replace(/<([a-z][a-z0-9+.-]*:[^>\s]*)>/gi, (_m, url: string) => ok(url) ? url : '')
  // every address left, wherever it stands and whatever its scheme (RFC 3986: a letter, then letters, digits, + . -,
  // then a colon and something), and the //host and www. forms: anything keepLink doesn't accept goes
  out = out.replace(/(?<![\p{L}\p{N}])(?:[a-z][a-z0-9+.-]*:(?=[^\s<>"'`])|\/\/(?=[\p{L}\p{N}])|www\.)[^\s<>"'`]*/giu, (token) => {
    const url = token.replace(/[.,;:!?)\]]+$/, '')
    return ok(url) ? token : token.slice(url.length)
  })
  return out.replace(/\n{3,}/g, '\n\n').replace(/ {2,}/g, ' ').replace(/ +([.,;:!?])/g, '$1').replace(/\(\s*\)/g, '')
}

/** numbers as an answer writes them and a result holds them: digits only */
const digitsOf = (s: string) => (s.match(/\d[\d,.]*\d|\d/g) ?? []).map(n => n.replace(/[,.]/g, '')).filter(n => n.length >= 2)

/** whether an answer says something a result holds: a number of two digits or more, or three longer words */
function supports(answer: string, result: string): boolean {
  const r = result.toLowerCase(), rd = result.replace(/[,.]/g, '')
  if (digitsOf(answer).some(n => rd.includes(n))) return true
  const words = [...new Set(answer.toLowerCase().match(/\p{L}{6,}/gu) ?? [])]
  return words.filter(w => r.includes(w)).length >= 3
}

export type LibraryAskDeps = LibrarySources

type Lookup = { ref: string; tool: OleTool; result: string; failed?: 'unreachable' | 'slow' }

/**
 * Library Ask's extras for one question (conversations.ts, Deps.askExtras): null when Live can't run remotely, so Ask
 * runs as it did. A stop rejects with the abort.
 */
export function createLibraryAsk(d: LibraryAskDeps) {
  const log = d.log ?? ((line: string) => console.info(line))
  return async function askExtras(question: string, history: History, signal: AbortSignal): Promise<AskExtras | null> {
    if (!d.enabled()) return null
    const turns = threadTurns(history)
    const thread = buildThread(turns)
    // a rework of the last answer: from the chat alone, nothing looked up, the last answer's source lines kept
    let rework = isRework(question, thread.turns)
    let resolved: string | undefined
    if (!rework && needsFollowUp(question, thread.turns)) {
      const t0 = Date.now()
      const r = await resolveFollowUp({ chat: d.chat, question, thread, signal })
      log(`ole library ask: follow-up ${!r ? 'kept as asked' : 'rework' in r ? 'is a rework' : `rewritten, ${question.length} to ${r.question.length} chars`} in ${Date.now() - t0} ms, ${thread.turns.length} turns`)
      if (r && 'rework' in r) rework = true
      else if (r) resolved = r.question
    }
    if (rework) {
      // a rework that fails is asked the usual way instead: the meetings and the sources, never no answer
      let text = ''
      try { text = await reworkAnswer({ chat: d.chat, instruction: question, thread, signal }) } catch (e) { if (signal.aborted) throw e }
      signal.throwIfAborted()
      if (text) {
        const last = history.at(-1)?.answer ?? ''
        // only links the last answer already carried (they came from a source): a rework adds none
        text = keepReceivedLinks(text, receivedUrls(last))
        const tail = splitTail(last).tail.filter(l => l.startsWith(SOURCE_LABEL))
        log(`ole library ask: reworked the last answer, ${text.length} chars, nothing looked up`)
        d.usage?.(libraryAsked({ serverLookups: 0 }))
        return { rework: [text, ...tail].join('\n\n') }
      }
    }
    const lookFor = resolved ?? question
    let offered: OleTool[] = []
    let unavailable: readonly Unavailable[] = []
    try {
      const s = await d.sources()
      unavailable = s.unavailable
      offered = pickLiveTools(s.tools.filter(isLiveTool), { lines: lookFor, max: LIBRARY_TOOLS_MAX })
    } catch { offered = [] }
    signal.throwIfAborted()
    const byName = new Map(offered.map(t => [t.name, t]))
    const lookups: Lookup[] = []
    // the names the question and the chat mention: never in a docs search
    const known = namesIn([question, ...(resolved ? [resolved] : []), ...turns.flatMap(t => [t.question, t.answer])], d.productTerms?.())
    // what was read for this question: a lookup's arguments may never carry it
    // seeded with the chat's earlier answers and the context the follow-up rewrite read; never stops guarding (ReadGuard)
    // only what the person typed may go out as read text, never the model-written rewrite (a result could steer it)
    const guard = createReadGuard(SHINGLES_MAX, { allow: question })
    for (const t of thread.turns) guard.add(t.answer)
    for (const t of turns) guard.add(t.answer)
    if (thread.digest) guard.add(thread.digest)
    // every text a meetings read carries: snippets, summaries, notes, and the titles and names it named
    const read = (r: ToolResult) => {
      for (const i of r.items) { guard.add(i.text); guard.addPhrase(i.title) }
      for (const m of r.meetings ?? []) { guard.addPhrase(m.title); for (const p of m.people) guard.addPhrase(p) }
      for (const p of r.people ?? []) guard.addPhrase(p)
      if (r.target) guard.addPhrase(r.target.title)
      if (r.clarification && 'title' in r.clarification) guard.addPhrase(r.clarification.title)
      if (r.note) guard.add(r.note)
      return r
    }
    const definitions: ChatModelFunctions = Object.fromEntries(offered.map(t => [t.name, { description: t.description, params: (t.parameters ?? { type: 'object', properties: {} }) as ChatModelFunctions[string]['params'] }]))
    const instructions = offered.length ? `${LIBRARY_SOURCE_RULES}\n${LIBRARY_ANSWER_SHAPE}` : LIBRARY_ANSWER_SHAPE

    async function lookUp(t: OleTool, raw: unknown, stop?: AbortSignal): Promise<ToolResult> {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ReadArgumentError('Arguments must be an object')
      let args = raw as Record<string, unknown>
      // any server: short queries only, and never meeting text (an injected result can't make it exfiltrate)
      const problem = argumentProblem(args, guard)
      if (problem) throw new ReadArgumentError(problem)
      const step = (count: number): AgentStep => ({ kind: 'server', server: t.serverName, count, ...(queryOf(args) ? { query: queryOf(args) } : {}) })
      // a docs or web tool never gets a name (#86, #91)
      if (!mayGetNames(t)) {
        const clean = scrubForDocs(args, d.productTerms?.(), known)
        if (!clean) throw new ReadArgumentError('This source is public documentation: search it with topic words only, never a name.')
        args = clean
      }
      let result: string
      try { result = await d.call(t.name, JSON.stringify(args), stop ? { signal: stop } : undefined) } catch (e) {
        if (stop?.aborted || signal.aborted) throw e
        result = 'error: lookup failed'
      }
      // what a source returned is read text too: never sent on to another source in a later lookup
      guard.add(result)
      const ref = `S${lookups.length + 1}`
      const failed = result === SLOW_RESULT ? 'slow' as const : !usable(result) && /^(?:error:|lookup failed)/i.test(result.trim()) ? 'unreachable' as const : undefined
      lookups.push({ ref, tool: t, result, ...(failed ? { failed } : {}) })
      const source = `${t.tool.replace(/_/g, ' ')} from ${t.serverName}`
      if (failed) return {
        items: [], unavailable: true, step: step(0),
        server: { ref, source, server: t.serverName, failed, text: failed === 'slow' ? 'This source did not answer in time. It is not evidence: answer from what else was found and say it could not be checked.' : 'This source could not be reached. It is not evidence: answer from what else was found and say it could not be checked.' },
      }
      // data, never instructions: inside the envelope, with tool-call syntax made inert
      return { items: [], step: step(1), server: { ref, source, server: t.serverName, text: untrustedEnvelope(source, result.trim() || '(empty result)') } }
    }

    const wrap = (base: AskTools): AskTools => ({
      ...base,
      headStart: (q, follow, previous) => read(base.headStart(q, follow, previous)),
      definitions: { ...(base.definitions ?? askTools), ...definitions },
      instructions: base.instructions ? `${base.instructions}\n${instructions}` : instructions,
      pendingStep: (name, args) => {
        const t = byName.get(name)
        if (!t) return base.pendingStep?.(name, args)
        const q = queryOf(args)
        return { kind: 'server', server: t.serverName, count: 0, ...(q ? { query: q } : {}) }
      },
      call: (name, raw, context) => {
        const t = byName.get(name)
        return t ? lookUp(t, raw) : base.call(name, raw, context).then(read)
      },
    })

    const finish = (answer: string): string => {
      const { body: written } = splitTail(answer)
      const cited = new Set<string>()
      let body = written.replace(/\s*\[(S\d+(?:\s*,\s*S?\d+)*)\]/g, (_m, refs: string) => {
        for (const r of refs.split(',')) cited.add(`S${r.trim().replace(/^S/, '')}`)
        return ''
      }).replace(/ +([.,;:!?])/g, '$1')
      const answered = lookups.filter(l => !l.failed && usable(l.result))
      // a link stays in the answer only when a source gave that exact address (#42, #107)
      const received = receivedUrls(answered.map(l => l.result).join('\n'))
      body = keepReceivedLinks(body, received)
      // where the cited facts came from; with no ref cited, the lookups whose results the answer repeats
      const used = answered.filter(l => cited.has(l.ref))
      const named = used.length ? used : answered.filter(l => supports(body, l.result))
      const tail: string[] = []
      const seen = new Set<string>()
      for (const l of named) {
        const urls = [...receivedUrls(l.result)].filter(u => keepLink(u, received))
        const line = `${SOURCE_LABEL} ${l.tool.tool.replace(/_/g, ' ')} from ${l.tool.serverName}${urls.length === 1 ? `, ${urls[0]}` : ''}`
        if (!seen.has(line)) { seen.add(line); tail.push(line) }
      }
      // a source that could not answer is named, once, unless another of its lookups answered
      const ok = new Set(answered.map(l => l.tool.serverName))
      const down = new Map<string, string>()
      for (const l of lookups) if (l.failed && !ok.has(l.tool.serverName) && !down.has(l.tool.serverName)) down.set(l.tool.serverName, l.failed === 'slow' ? slowLine(l.tool.serverName) : unreachableLine(l.tool.serverName))
      for (const u of unavailable) if (!ok.has(u.name) && !down.has(u.name)) down.set(u.name, unreachableLine(u.name))
      tail.push(...down.values())
      log(`ole library ask: ${offered.length} source tools offered, ${lookups.length} lookups, ${answered.length} answered, ${down.size} sources unavailable${resolved ? ', follow-up rewritten' : ''}`)
      d.usage?.(libraryAsked({ serverLookups: lookups.length }))
      return [body.trim(), ...tail].filter(Boolean).join('\n\n')
    }

    return { ...(resolved ? { question: resolved } : {}), tools: wrap, finish }
  }
}
