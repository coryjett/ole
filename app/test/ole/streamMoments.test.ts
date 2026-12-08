// Moments from the streamed bullets reply (#198, live: proactive "to card" p50 17 to 18 s, several from the bullets
// reply): each moment goes to onMoments as soon as its object is complete in the stream, not when the whole reply is
// in. The whole reply stays the authority: a moment the stream handed over is not handed again, and one the stream
// could not read is handed over at the end as before. Synthetic text only.
import { describe, expect, it, vi } from 'vitest'
import { createBulletStream } from '../../src/main/ole/core/bulletStream'
import { createBulletsEngine, type CallToolFn, type ChatFn, type TranscriptLine } from '../../src/main/ole/core/bullets'
import type { OleTool } from '../../src/main/ole/core/types'

const theirs: TranscriptLine = { speaker: 'Them', text: 'We need the thing that syncs our users into every app.', startMs: 1_000 }
const reply = JSON.stringify({ bullets: [], moments: [
  { kind: 'product', subject: 'user provisioning', heard: 'the thing that syncs our users' },
  { kind: 'question', subject: 'app coverage', heard: 'into every app' },
] })

/** a chat that streams `deltas`, then holds the reply until release() */
const held = (deltas: string[], content = reply) => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const chat: ChatFn = async req => {
    for (const d of deltas) req.onDelta?.(d)
    await gate
    return { content }
  }
  return { chat, release: () => release() }
}

const engineWith = (chat: ChatFn) => {
  const calls: Array<Array<{ kind: string; subject: string; line: TranscriptLine }>> = []
  const engine = createBulletsEngine({ chat, tools: () => [], callTool: vi.fn<CallToolFn>(), context: () => null, onBullets: () => {}, log: () => {}, minIntervalMs: 0,
    onMoments: m => calls.push(m) })
  return { engine, calls }
}

describe('the stream reads "moments" too (#198)', () => {
  it('each moment object as its brace closes, after the bullets; none without a listener', () => {
    const moments: unknown[] = [], bullets: unknown[] = []
    const s = createBulletStream(b => bullets.push(b), m => moments.push(m))
    const text = '```json\n' + JSON.stringify({ bullets: [{ text: 'a', source: 'b' }], moments: [{ kind: 'product', subject: 'x' }, { kind: 'ticket', subject: 'y' }] })
    const cut = text.indexOf('{"kind":"ticket"')
    s.push(text.slice(0, cut))
    expect(bullets).toHaveLength(1)
    expect(moments).toEqual([{ kind: 'product', subject: 'x' }])
    s.push(text.slice(cut))
    expect(moments).toEqual([{ kind: 'product', subject: 'x' }, { kind: 'ticket', subject: 'y' }])
    expect(s.count()).toBe(1)
    const only: unknown[] = []
    const plain = createBulletStream(b => only.push(b))
    plain.push(text)
    expect(only).toHaveLength(1)
  })
})

describe('a moment goes to its lookup as soon as the stream has it (#198)', () => {
  it('handed over before the reply ends, each on its own, with the line it is about', async () => {
    const text = reply
    const second = text.indexOf('{"kind":"question"')
    const h = held([text.slice(0, second), text.slice(second)])
    const { engine, calls } = engineWith(h.chat)
    engine.push(theirs)
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    // the reply has not ended: both came from the stream, one call each
    expect(calls).toEqual([[{ kind: 'product', subject: 'user provisioning', line: theirs }], [{ kind: 'question', subject: 'app coverage', line: theirs }]])
    h.release()
    await vi.waitFor(() => expect(engine.busy()).toBe(false))
    // and the whole-reply pass does not hand them over again
    expect(calls).toHaveLength(2)
    engine.stop()
  })

  it('one streamed, one only in the whole reply: the end hands over the other, never the first again', async () => {
    const partial = reply.slice(0, reply.indexOf('{"kind":"question"'))
    const h = held([partial])
    const { engine, calls } = engineWith(h.chat)
    engine.push(theirs)
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    h.release()
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[1]).toEqual([{ kind: 'question', subject: 'app coverage', line: theirs }])
    await vi.waitFor(() => expect(engine.busy()).toBe(false))
    expect(calls.flat()).toHaveLength(2)
    engine.stop()
  })

  it('a malformed stream hands over nothing early; the whole reply does, as before', async () => {
    const h = held(['{"bullets":[],"moments":[{"kind":"product","subject":', '"user prov', 'isioning" ,, ]]}}'])
    const { engine, calls } = engineWith(h.chat)
    engine.push(theirs)
    await new Promise(r => setTimeout(r, 20))
    expect(calls).toHaveLength(0)
    h.release()
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toEqual([{ kind: 'product', subject: 'user provisioning', line: theirs }, { kind: 'question', subject: 'app coverage', line: theirs }])
    engine.stop()
  })

  it('a chat that does not stream: the whole reply hands them over once, as before', async () => {
    const chat: ChatFn = async () => ({ content: reply })
    const { engine, calls } = engineWith(chat)
    engine.push(theirs)
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0]).toHaveLength(2)
    engine.stop()
  })

  it('a malformed moment in the stream is dropped there, as the whole-reply parse drops it', async () => {
    const bad = JSON.stringify({ bullets: [], moments: [{ kind: 'vendor', subject: 'x' }, { kind: 'ticket', subject: 'login loop', heard: 'syncs our users' }] })
    const h = held([bad], bad)
    const { engine, calls } = engineWith(h.chat)
    engine.push(theirs)
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    h.release()
    await vi.waitFor(() => expect(engine.busy()).toBe(false))
    expect(calls).toEqual([[{ kind: 'ticket', subject: 'login loop', line: theirs }]])
    engine.stop()
  })

  it('a turn hands over MOMENTS_PER_REPLY at most: the end pass adds none past those the stream gave', async () => {
    const streamed = JSON.stringify({ bullets: [], moments: [{ kind: 'product', subject: 'user provisioning' }, { kind: 'ticket', subject: 'login loop' }] })
    const other = JSON.stringify({ bullets: [], moments: [{ kind: 'competitor', subject: 'another vendor' }, { kind: 'question', subject: 'app coverage' }] })
    const h = held([streamed], other)
    const { engine, calls } = engineWith(h.chat)
    engine.push(theirs)
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    h.release()
    await vi.waitFor(() => expect(engine.busy()).toBe(false))
    expect(calls.flat().map(m => m.subject)).toEqual(['user provisioning', 'login loop'])
    engine.stop()
  })
})

describe('moments from a reply that may be a lookup round wait for the end (#198)', () => {
  const tool: OleTool = { name: 'docs__search', serverId: 'docs', serverName: 'docs', tool: 'search', description: '[docs] search', parameters: { type: 'object', properties: { query: { type: 'string' } } } }
  const roundMoments = JSON.stringify({ bullets: [], moments: [{ kind: 'product', subject: 'user provisioning' }, { kind: 'ticket', subject: 'login loop' }] })
  const finalMoments = JSON.stringify({ bullets: [], moments: [{ kind: 'competitor', subject: 'another vendor' }, { kind: 'question', subject: 'app coverage' }] })

  it('a tool round and a final reply, each streaming 2 moments: none early, 2 for the whole turn, from the final reply', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    let n = 0
    const chat: ChatFn = async req => {
      if (n++ === 0) {
        req.onDelta?.(roundMoments)
        await gate
        return { content: roundMoments, tool_calls: [{ id: 'c1', type: 'function', function: { name: tool.name, arguments: '{"query":"provisioning"}' } }] }
      }
      req.onDelta?.(finalMoments)
      return { content: finalMoments }
    }
    const calls: Array<Array<{ subject: string }>> = []
    const engine = createBulletsEngine({ chat, tools: () => [tool], callTool: async () => 'a result', context: () => null, onBullets: () => {}, log: () => {}, minIntervalMs: 0, onMoments: m => calls.push(m) })
    engine.push(theirs)
    await new Promise(r => setTimeout(r, 20))
    // the first reply streamed its moments, but it may be (and is) a lookup round: nothing handed over yet
    expect(calls).toHaveLength(0)
    release()
    await vi.waitFor(() => expect(engine.busy()).toBe(false))
    expect(calls.flat().map(m => m.subject)).toEqual(['another vendor', 'app coverage'])
    engine.stop()
  })
})
