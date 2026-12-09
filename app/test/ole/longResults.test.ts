// #250: a lookup result past RESULT_CAP was cut mid-JSON, read later as raw text, and a card showed `","[label] ...`;
// excerpts cut with ellipses showed half words; a long line was clipped instead of fitting the card.
import { describe, expect, it } from 'vitest'
import { RESULT_CAP, trimResult } from '../../src/main/ole/core/tools'
import { excerptOf, fitLine, segmentsOf } from '../../src/main/ole/core/proactive'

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
    expect(excerptOf('[Note] ...n exchange, policy enforcement and audit...')).toBe('exchange, policy enforcement and')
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
