// A final whose early lines a turn read (#198, live: cards p50 17 to 21 s, several from a second turn on the whole
// final): the next turn reads only the words the read early lines did not say, as a line of its own timed from where
// the last read one ended. When the early words do not line up with the final, the whole final is read, as before.
// Fake clocks and synthetic text only.
import { describe, expect, it } from 'vitest'
import { createBulletsEngine, finalTail, type ChatFn, type TranscriptLine } from '../../src/main/ole/core/bullets'
import { virtualClock } from '../../src/main/ole/core/replay'

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise<void>(r => setImmediate(r)) }
const NEW = 'give bullets for this part):\n'

describe('finalTail (#198)', () => {
  it('the words after the early ones, in the final\'s own words', () => {
    expect(finalTail('we run four clusters', 'We run four clusters in prod, and two more in staging.')).toBe('in prod, and two more in staging.')
  })
  it('all of it said: empty', () => {
    expect(finalTail('how do we roll back a release', 'How do we roll back a release?')).toBe('')
  })
  it('a word the reading had and the final changed or dropped is skipped', () => {
    expect(finalTail('we moved the the billing service onto the new cluster', 'we moved the billing service to the new cluster last week')).toBe('last week')
  })
  it('words that do not line up: null, so the caller reads the whole final', () => {
    expect(finalTail('something else entirely was said here', 'we run four clusters in prod')).toBeNull()
    // the last early word must be found: a tail cut after a guess could drop words
    expect(finalTail('we run four clusters today', 'we run four clusters in prod and two more')).toBeNull()
    expect(finalTail('', 'we run four clusters')).toBeNull()
    expect(finalTail('we run', '')).toBeNull()
  })
  it('a very long stretch is not lined up: null at once, never a throw', () => {
    const long = Array.from({ length: 200_000 }, (_, i) => `word${i}`).join(' ')
    const t0 = performance.now()
    expect(finalTail(long, long)).toBeNull()
    expect(finalTail('we run four clusters', `we run four clusters ${long}`)).toBeNull()
    expect(performance.now() - t0).toBeLessThan(2_000)
    // 200 early words by 203 final ones is past ALIGN_MAX_PAIRS: the whole final; 150 by 153 is not
    const said = Array.from({ length: 200 }, (_, i) => `w${i}`).join(' ')
    expect(finalTail(said, `${said} and the rest`)).toBeNull()
    expect(finalTail(said.split(' ').slice(0, 150).join(' '), `${said.split(' ').slice(0, 150).join(' ')} and the rest`)).toBe('and the rest')
  })
})

describe('a final whose early lines a turn read (#198)', () => {
  const setup = () => {
    const clock = virtualClock()
    const prompts: string[] = []
    const cards: Array<{ text: string; about: TranscriptLine | null }> = []
    const increments: string[][] = []
    // one card per turn about the newest line from the other side in its new part
    const chat: ChatFn = async req => {
      const user = String(req.messages.at(-1)?.content ?? '')
      prompts.push(user)
      const newest = (user.split(NEW)[1] ?? '').split('\n').map(l => l.match(/^\[[^\]]*\] Them: (.*)$/)).filter(Boolean).at(-1)
      return { content: JSON.stringify({ bullets: newest ? [{ text: `Card ${prompts.length}`, source: 'product docs', heard: newest[1], act: true }] : [] }) }
    }
    const engine = createBulletsEngine({ chat, tools: () => [], callTool: async () => '', context: () => null, onBullets: () => {}, log: () => {}, now: clock.now, timers: clock.timers,
      minIntervalMs: 45_000, staleMs: 2_000, onCard: (b, about) => cards.push({ text: b.text, about }), onIncrement: ls => increments.push(ls.map(l => l.text)) })
    const at = (ms: number) => clock.advanceTo(ms, settle)
    const newPart = (i: number) => prompts[i].split(NEW)[1] ?? ''
    return { engine, prompts, cards, increments, at, newPart }
  }

  it('the next turn reads only the tail, timed from where the read early line ended; the final stays as context', async () => {
    const s = setup()
    const e: TranscriptLine = { speaker: 'Them', text: 'we moved the billing service onto the new cluster', startMs: 10_000 }
    s.engine.push(e, { early: true })
    await s.at(10_001)
    expect(s.prompts).toHaveLength(1)
    await s.at(20_000)
    const final: TranscriptLine = { speaker: 'Them', text: 'we moved the billing service onto the new cluster and since then the nightly reports take twice as long', startMs: 10_000 }
    const tail = s.engine.replace([e], final, [13_000])
    expect(tail).toEqual({ speaker: 'Them', text: 'and since then the nightly reports take twice as long', startMs: 13_000 })
    await s.at(30_000)
    expect(s.prompts).toHaveLength(2)
    expect(s.newPart(1)).toContain('and since then the nightly reports take twice as long')
    expect(s.newPart(1)).not.toContain('billing service')
    // the whole final is there as context, before the new part
    expect(s.prompts[1].split(NEW)[0]).toContain(final.text)
    // the card about the tail is about the tail's line, said at 13 s
    expect(s.cards.at(-1)?.about).toBe(tail)
    // the increments: the early line, then the tail, never the whole final again
    expect(s.increments).toEqual([[e.text], [tail!.text]])
  })

  it('no end known: the tail starts where the final does', async () => {
    const s = setup()
    const e: TranscriptLine = { speaker: 'Them', text: 'we run four clusters', startMs: 0 }
    s.engine.push(e, { early: true })
    await s.at(1)
    const tail = s.engine.replace([e], { speaker: 'Them', text: 'we run four clusters in prod and two more in staging on older versions', startMs: 0 })
    expect(tail?.startMs).toBe(0)
    expect(tail?.text).toBe('in prod and two more in staging on older versions')
  })

  it('an early line no turn read yet: its words are in the tail, and they keep their wait', async () => {
    const s = setup()
    const a: TranscriptLine = { speaker: 'Them', text: 'we moved all of our batch jobs', startMs: 10_000 }
    s.engine.push(a, { early: true })
    await s.at(10_001)
    expect(s.prompts).toHaveLength(1)
    // a second early line at 11 s; its final at 12 s, before the 2 s wait brought a turn for it
    await s.at(11_000)
    const b: TranscriptLine = { speaker: 'Them', text: 'to the new scheduler last spring', startMs: 12_000 }
    s.engine.push(b, { early: true })
    await s.at(12_000)
    const tail = s.engine.replace([a, b], { speaker: 'Them', text: 'we moved all of our batch jobs to the new scheduler last spring and it has been slow', startMs: 10_000 }, [12_000, 14_000])
    expect(tail?.text).toBe('to the new scheduler last spring and it has been slow')
    expect(tail?.startMs).toBe(12_000)
    // its wait counts from 11 s, when the unread early line came: the turn at 13 s, not 14 s
    await s.at(13_000)
    expect(s.prompts).toHaveLength(2)
    expect(s.newPart(1)).toContain('to the new scheduler last spring and it has been slow')
    expect(s.newPart(1)).not.toContain('batch jobs')
  })

  it('early words that do not line up with the final: the whole final is read, as before', async () => {
    const s = setup()
    const e: TranscriptLine = { speaker: 'Them', text: 'we roll four clusters out', startMs: 0 }
    s.engine.push(e, { early: true })
    await s.at(1)
    const final: TranscriptLine = { speaker: 'Them', text: 'when we rolled our clusters forward in prod and two more in staging', startMs: 0 }
    expect(s.engine.replace([e], final)).toBeNull()
    await s.at(10_000)
    expect(s.prompts).toHaveLength(2)
    expect(s.newPart(1)).toContain(final.text)
    expect(s.cards.at(-1)?.about).toBe(final)
  })

  it('the read early lines said most of it: no turn, as before', async () => {
    const s = setup()
    const e: TranscriptLine = { speaker: 'Them', text: 'we run four clusters in prod and two in staging', startMs: 0 }
    s.engine.push(e, { early: true })
    await s.at(1)
    expect(s.engine.replace([e], { speaker: 'Them', text: 'We run four clusters in prod and two in staging today.', startMs: 0 })).toBeNull()
    await s.at(60_000)
    expect(s.prompts).toHaveLength(1)
  })

  it('no early line read: the whole final, as before', async () => {
    const s = setup()
    s.engine.push({ speaker: 'Them', text: 'hello there', startMs: 0 })
    await s.at(1)
    const e: TranscriptLine = { speaker: 'Them', text: 'we run four clusters', startMs: 5_000 }
    s.engine.push(e, { early: true })
    const final: TranscriptLine = { speaker: 'Them', text: 'we run four clusters in prod and two more in staging', startMs: 5_000 }
    expect(s.engine.replace([e], final, [6_000])).toBeNull()
    await s.at(10_000)
    expect(s.newPart(1)).toContain(final.text)
  })
})
