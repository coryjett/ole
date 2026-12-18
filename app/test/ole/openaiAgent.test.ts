// Ole (0.1.8): library Ask's agent turn on OpenAI or a Custom server (yogurt/openaiAgent.ts), against a fake
// Chat Completions server: the request it sends, a tool-call round trip, streaming, stop reasons and malformed calls.
import { describe, expect, it, vi } from 'vitest'
import type { ChatHistoryItem } from 'node-llama-cpp'
import { agentMessages, agentTools, openaiAgentTurn, taggedCalls } from '../../src/main/ole/yogurt/openaiAgent'
import { createOpenAIModel } from '../../src/main/ole/yogurt/openaiModel'
import { askTools } from '../../src/main/library/agentTools'
import type { AgentRequest } from '../../src/main/library/agent'

const sse = (events: unknown[]) => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const text = (content: string) => ({ choices: [{ index: 0, delta: { content } }] })
const done = (finish_reason: string, usage?: unknown) => ({ choices: [{ index: 0, delta: {}, finish_reason }], ...(usage ? { usage } : {}) })
const callPiece = (args: string, first = false) => ({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...(first ? { id: 'call_x', type: 'function', function: { name: 'search_words', arguments: args } } : { function: { arguments: args } }) }] } }] })
const bodyOf = (f: ReturnType<typeof vi.fn>, i = 0) => JSON.parse(String(((f.mock.calls[i] as unknown[])[1] as RequestInit).body)) as Record<string, unknown> & { messages: Array<Record<string, unknown>> }

const start: ChatHistoryItem[] = [{ type: 'system', text: 'You answer from meetings.' }, { type: 'user', text: 'What did they say about pricing?' }, { type: 'model', response: [] }]
const request = (o: Partial<AgentRequest> = {}): AgentRequest => ({ history: start, tools: askTools, maxTokens: 1024, ...o })
const endpoint = (fetch: unknown) => ({ key: 'sk-test', model: 'gpt-test', fetch: fetch as typeof globalThis.fetch })

describe('the OpenAI agent turn (0.1.8)', () => {
  it('sends the history, the tools as functions, reasoning_effort none and tool_choice required for a required search', async () => {
    const fetch = vi.fn(async () => sse([callPiece('{"words":', true), callPiece('"pricing"}'), done('tool_calls', { prompt_tokens: 120, completion_tokens: 9 })]))
    const got = await openaiAgentTurn(endpoint(fetch), request({ requireSearch: true }), () => {})
    const body = bodyOf(fetch)
    expect(body.messages).toEqual([{ role: 'system', content: 'You answer from meetings.' }, { role: 'user', content: 'What did they say about pricing?' }])
    expect((body.tools as Array<{ function: { name: string } }>).map(t => t.function.name)).toEqual(Object.keys(askTools))
    expect(body.reasoning_effort).toBe('none')
    expect(body.tool_choice).toBe('required')
    expect(body.max_completion_tokens).toBe(1024)
    expect(body.stream).toBe(true)
    expect(got.calls).toEqual([{ name: 'search_words', args: { words: 'pricing' } }])
    expect(got).toMatchObject({ read: 120, written: 9, stopReason: 'functionCalls', unparsedToolSyntax: false })
    // the reply goes where runAgent left room for it, so it can add the call's result there
    expect(got.history.at(-1)).toEqual({ type: 'model', response: [] })
    expect(got.history).toHaveLength(3)
  })

  it('a tool-call round trip: the call and its result go back as tool_calls and a tool message, and the answer streams', async () => {
    const fetch = vi.fn(async () => sse([text('They said twenty '), text('dollars a seat. [1]'), done('stop')]))
    const history: ChatHistoryItem[] = [...start.slice(0, -1),
      { type: 'model', response: [{ type: 'functionCall', name: 'search_words', params: { words: 'pricing' }, result: { sources: [{ n: 1, text: 'Twenty dollars a seat.' }] }, startsNewChunk: true }] },
      { type: 'user', text: 'Answer this current user question.' }, { type: 'model', response: [] }]
    const pieces: string[] = []
    const got = await openaiAgentTurn(endpoint(fetch), request({ history }), t => pieces.push(t))
    const messages = bodyOf(fetch).messages
    expect(messages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    expect(messages[2]).toEqual({ role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search_words', arguments: '{"words":"pricing"}' } }] })
    expect(messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_1', content: '{"sources":[{"n":1,"text":"Twenty dollars a seat."}]}' })
    expect(bodyOf(fetch).tool_choice).toBe('auto')
    expect(pieces).toEqual(['They said twenty ', 'dollars a seat. [1]'])
    expect(got.text).toBe('They said twenty dollars a seat. [1]')
    expect(got.calls).toEqual([])
    expect(got.stopReason).toBe('eogToken')
    expect(got.history.at(-1)).toEqual({ type: 'model', response: ['They said twenty dollars a seat. [1]'] })
    expect(got.history).toHaveLength(history.length)
  })

  it('the final answer turn offers no tools, and a cut answer says maxTokens', async () => {
    const fetch = vi.fn(async () => sse([text('Twenty dollars'), done('length')]))
    const got = await openaiAgentTurn(endpoint(fetch), request({ tools: undefined }), () => {})
    expect(bodyOf(fetch).tools).toBeUndefined()
    expect(bodyOf(fetch).tool_choice).toBeUndefined()
    // fast: reasoning stays off on the answer turn too, so the tokens go to the answer
    expect(bodyOf(fetch).reasoning_effort).toBe('none')
    expect(got.stopReason).toBe('maxTokens')
    expect(got.text).toBe('Twenty dollars')
  })

  it('keeps only the first of several tool calls, as the local worker allows one a turn', async () => {
    const fetch = vi.fn(async () => json({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
      { id: 'a', type: 'function', function: { name: 'search_words', arguments: '{"words":"pricing"}' } },
      { id: 'b', type: 'function', function: { name: 'search_meaning', arguments: '{"question":"cost"}' } },
    ] }, finish_reason: 'tool_calls' }] }))
    const got = await openaiAgentTurn(endpoint(fetch), request(), () => {})
    expect(got.calls).toEqual([{ name: 'search_words', args: { words: 'pricing' } }])
  })

  it('malformed arguments go on as text, so the tool refuses them and the model can try again', async () => {
    const fetch = vi.fn(async () => json({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'search_words', arguments: '{"words": pricing' } }] }, finish_reason: 'tool_calls' }] }))
    const got = await openaiAgentTurn(endpoint(fetch), request(), () => {})
    expect(got.unparsedToolSyntax).toBe(true)
    expect(got.calls).toEqual([{ name: 'search_words', args: '{"words": pricing' }])
  })

  it('a call written into the text (a server without function calling) is read as a call and taken out of the text', async () => {
    const fetch = vi.fn(async () => json({ choices: [{ message: { role: 'assistant', content: '<tool_call>{"name":"search_words","arguments":{"words":"pricing"}}</tool_call>' }, finish_reason: 'stop' }] }))
    const got = await openaiAgentTurn(endpoint(fetch), request(), () => {})
    expect(got.unparsedToolSyntax).toBe(true)
    expect(got.calls).toEqual([{ name: 'search_words', args: { words: 'pricing' } }])
    expect(got.text).toBe('')
    // a tag naming a tool that was not offered is dropped, never run
    expect(taggedCalls('<tool_call>{"name":"delete_all","arguments":{}}</tool_call> Done.', new Set(['search_words']))).toEqual({ text: 'Done.', calls: [], found: true })
  })

  it('a server that refuses tool_choice is asked again without it', async () => {
    const fetch = vi.fn(async (_u: unknown, init: RequestInit) => JSON.parse(String(init.body)).tool_choice
      ? json({ error: { message: "Unrecognized request argument supplied: tool_choice" } }, 400)
      : json({ choices: [{ message: { role: 'assistant', content: 'Twenty dollars. [1]' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 5 } }))
    const got = await openaiAgentTurn(endpoint(fetch), request({ requireSearch: true }), () => {})
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(got.text).toBe('Twenty dollars. [1]')
    expect(got).toMatchObject({ read: 50, written: 5 })
  })

  it('a stop before the reply rejects with the abort', async () => {
    const ac = new AbortController()
    const fetch = vi.fn(async (_u: unknown, init: RequestInit) => { ac.abort(); init.signal?.throwIfAborted(); return json({}) })
    await expect(openaiAgentTurn(endpoint(fetch), request(), () => {}, ac.signal)).rejects.toThrow()
  })

  it('thoughts never go back to the model, and the tool definitions keep their schemas', () => {
    const messages = agentMessages([{ type: 'model', response: [{ type: 'segment', segmentType: 'thought', text: 'hmm', ended: true }, 'Answer.'] }])
    expect(messages).toEqual([{ role: 'assistant', content: 'Answer.' }])
    const tools = agentTools({ get_summary: askTools.get_summary }) as Array<{ function: { parameters: unknown } }>
    expect(tools[0].function.parameters).toEqual(askTools.get_summary.params)
  })

  it('the OpenAI notes model has an agent, so library Ask runs the loop on a remote model', async () => {
    const fetch = vi.fn(async () => sse([text('Hi.'), done('stop')]))
    const llm = await createOpenAIModel({ key: () => 'sk-test', model: () => 'gpt-test', fetch: fetch as never }).llm()
    expect(typeof llm.agent).toBe('function')
    const got = await llm.agent!(request(), () => {})
    expect(got.text).toBe('Hi.')
    expect(bodyOf(fetch).model).toBe('gpt-test')
  })
})
