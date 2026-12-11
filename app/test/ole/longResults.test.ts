// #250: a lookup result past RESULT_CAP was cut mid-JSON, read later as raw text, and a card showed `","[label] ...`;
// excerpts cut with ellipses showed half words; a long line was clipped instead of fitting the card.
import { describe, expect, it } from 'vitest'
import { RESULT_CAP, trimResult } from '../../src/main/ole/core/tools'
import { excerptOf, fitLine, segmentsOf } from '../../src/main/ole/core/proactive'
import { endsDangling, startsMidSentence, trimDangling } from '../../src/main/ole/core/wholeText'

/** a search result shaped like many servers': records, each with a name and excerpt matches */
const big = JSON.stringify(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`rec${i}`, {
  name: `Org ${i}`,
  matches: Array.from({ length: 5 }, (_, j) => `[Note] ...am is targeting identity propagation, token exchange, policy enforcement and audit for team ${i}-${j}...`),
}])))

describe('a long JSON result is cut whole (#250)', () => {
  it('stays parseable JSON within the cap, keeps the first records, says it was cut', () => {
    expect(big.length).toBeGreaterThan(RESULT_CAP)
    const out = trimResult(big)
    expect(out.length).toBeLessThanOrEqual(RESULT_CAP + 20)
    expect(out.endsWith('\n[truncated]')).toBe(true)
    const v = JSON.parse(out.replace(/\n\[truncated\]$/, '')) as Record<string, { name: string }>
    expect(v.rec0.name).toBe('Org 0')
  })
  it('text and short results are as before', () => {
    expect(trimResult('short')).toBe('short')
    const text = 'x '.repeat(RESULT_CAP)
    expect(trimResult(text)).toBe(`${text.slice(0, RESULT_CAP)}\n[truncated]`)
  })
})

describe('segments never carry raw JSON or half words (#250)', () => {
  it('JSON cut mid-string gives its complete strings, never `","`', () => {
    const cut = `${big.slice(0, 5000)}\n[truncated]`
    const segs = segmentsOf(cut)
    expect(segs.length).toBeGreaterThan(0)
    for (const s of segs) expect(s).not.toMatch(/","|\[Note\]|^\.\.\.|\.\.\.$/)
  })
  it('an excerpt loses its [label] and the half words at an ellipsis cut', () => {
    // rc.4: the cut start begins at a clause start after an ellipsis, the cut end never on "and"
    expect(excerptOf('[Note] ...n exchange, policy enforcement and audit...')).toBe('…policy enforcement…')
    expect(excerptOf('[Call title] Kickoff: tokens and egress (2026-12-08)')).toBe('Kickoff: tokens and egress (2026-12-08)')
    expect(excerptOf('A plain line with no cut.')).toBe('A plain line with no cut.')
  })
})

describe('a card line fits the card (#250)', () => {
  it('ends at a sentence or clause that fits, with no half word', () => {
    const s = 'The team is targeting a February pilot. They also want token exchange, policy enforcement and audit across clusters.'
    expect(fitLine(s, 90)).toBe('The team is targeting a February pilot.')
    expect(fitLine('Short enough', 90)).toBe('Short enough')
  })
  it('with no break in reach, whole words and an ellipsis', () => {
    const s = 'Identity propagation token exchange policy enforcement observability audit trails guardrails budgets routing'
    const out = fitLine(s, 60)
    expect(out.length).toBeLessThanOrEqual(60)
    expect(out.endsWith('…')).toBe(true)
    expect(s.startsWith(out.slice(0, -1))).toBe(true)
  })
})

// rc.4: card text read "isolation, and provide security documentation and next-session scheduling." (a start in the
// middle of a sentence) and "... will continue investigating the sign-in issue and" (an end on a dangling "and")
describe('card text starts and ends whole (rc.4)', () => {
  it('a cut excerpt starts at a sentence start when one comes early', () => {
    // the word at the end cut is taken as half a word, as before
    expect(excerptOf('...nant isolation. They want security documentation and next-session scheduling...')).toBe('They want security documentation and next-session…')
  })
  it('else at a clause start, with an ellipsis and no conjunction first', () => {
    expect(excerptOf('...nant isolation, and provide security documentation and next-session scheduling.')).toBe('…provide security documentation and next-session scheduling.')
  })
  it('a cut end stops at a sentence end, else a clause end or the last whole word, with an ellipsis and no dangling word', () => {
    expect(excerptOf('Pilot starts in February. Dana will continue investigating the sign-in issue and...')).toBe('Pilot starts in February.')
    expect(excerptOf('Dana will continue investigating the sign-in issue and the...')).toBe('Dana will continue investigating the sign-in issue…')
  })
  it('a piece a server cut on its own (no ellipsis) is fixed the same way', () => {
    const segs = segmentsOf(JSON.stringify({ notes: [
      'isolation, and provide security documentation and next-session scheduling.',
      'Dana will continue investigating the sign-in issue and',
    ] }))
    expect(segs).toContain('…provide security documentation and next-session scheduling.')
    expect(segs).toContain('Dana will continue investigating the sign-in issue…')
    for (const s of segs) expect(endsDangling(s)).toBe(false)
  })
  it('a whole piece is left alone', () => {
    expect(segmentsOf('The pilot starts in February with two teams.')).toEqual(['The pilot starts in February with two teams.'])
    expect(segmentsOf(JSON.stringify({ items: [{ title: '429s on SAML logins', status: 'fixed in 2.3' }] }))).toContain('429s on SAML logins: fixed in 2.3')
  })
  it('a line cut to fit the card ends at a clause with an ellipsis, or whole words never ending on a dangling word', () => {
    const clause = 'They asked for token exchange across every cluster in the fleet, policy enforcement for each team and audit trails'
    expect(fitLine(clause, 90)).toBe('They asked for token exchange across every cluster in the fleet…')
    const words = 'Identity propagation token exchange policy enforcement observability audit with the routing layer and more words'
    const out = fitLine(words, 70)
    expect(out.length).toBeLessThanOrEqual(70)
    expect(out.endsWith('…')).toBe(true)
    expect(endsDangling(out.slice(0, -1))).toBe(false)
    expect(out).toBe('Identity propagation token exchange policy enforcement observability…')
  })
  it('the helpers', () => {
    expect(trimDangling('the issue and the')).toBe('the issue')
    expect(trimDangling('works with,')).toBe('works')
    expect(endsDangling('investigating the issue and')).toBe(true)
    expect(endsDangling('Done.')).toBe(false)
    expect(endsDangling('Renewal in March')).toBe(false)
    expect(startsMidSentence('isolation, and provide')).toBe(true)
    expect(startsMidSentence('and provide documents')).toBe(true)
    expect(startsMidSentence('kubectl apply failed on two clusters')).toBe(false)
    expect(startsMidSentence('Kickoff: tokens')).toBe(false)
  })
})
