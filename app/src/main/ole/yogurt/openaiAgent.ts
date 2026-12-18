// Ole (0.1.8): one turn of library Ask's tool-calling agent (Yogurt's library/agent.ts, runAgent) on OpenAI or a
// Custom server, through Chat Completions function calling. It keeps the contract of the notes model's own agent turn
// (engine.ts, AgentRequest and AgentResponse): Yogurt's chat history in, the same history out with the model's reply as
// its last item, at most one tool call a turn, streamed text, token counts and why the model stopped. The history and
// the tool definitions are converted here, so runAgent needs no change to run on a remote model.
// Host-agnostic: plain fetch through openai.ts.
import type { ChatHistoryItem, ChatModelFunctions } from 'node-llama-cpp'
import type { AgentCall, AgentRequest, AgentResponse } from '../../library/agent'
import { openaiChat, type KeyAuth, type OpenAIMessage } from '../core/openai'

export type AgentEndpoint = { key: string | null; auth?: KeyAuth; model: string; baseUrl?: string; fetch?: typeof fetch }

/** a call written into the text by a server without function calling: Hermes and Qwen style tags */
const TAGGED_CALL = /<\|?tool_call\|?>\s*([\s\S]*?)\s*(?:<\|?\/tool_call\|?>|$)/gi
/** what a node-llama-cpp stop reason is called for each OpenAI finish_reason */
const STOP: Record<string, string> = { stop: 'eogToken', tool_calls: 'functionCalls', function_call: 'functionCalls', length: 'maxTokens', content_filter: 'abort' }

/** a system message's text: a plain string, or LlamaText JSON flattened to its strings */
function plain(text: unknown): string {
  if (typeof text === 'string') return text
  if (Array.isArray(text)) return text.map(plain).join('')
  if (text && typeof text === 'object') {
    const v = text as { value?: unknown; text?: unknown }
    if (typeof v.value === 'string') return v.value
    if (typeof v.text === 'string') return v.text
  }
  return ''
}

/** a tool result or arguments as text: strings as they are, anything else as JSON */
const asText = (v: unknown): string => typeof v === 'string' ? v : JSON.stringify(v ?? {})

/**
 * Yogurt's chat history as Chat Completions messages. A model item's text becomes the assistant's content; its function
 * calls become tool_calls with their results as tool messages right after, with ids made up in order (call_1, call_2,
 * ...). Thoughts and empty items (the one being answered) are left out.
 */
export function agentMessages(history: readonly ChatHistoryItem[]): OpenAIMessage[] {
  const out: OpenAIMessage[] = []
  let id = 0
  for (const item of history) {
    if (item.type === 'system') { const t = plain(item.text); if (t) out.push({ role: 'system', content: t }); continue }
    if (item.type === 'user') { out.push({ role: 'user', content: item.text }); continue }
    let text = ''
    let calls: Array<{ id: string; name: string; args: string; result: string }> = []
    const flush = () => {
      if (!text.trim() && !calls.length) { text = ''; return }
      out.push({ role: 'assistant', content: text.trim() ? text : null, ...(calls.length ? { tool_calls: calls.map(c => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: c.args } })) } : {}) })
      for (const c of calls) out.push({ role: 'tool', tool_call_id: c.id, content: c.result })
      text = ''; calls = []
    }
    for (const part of item.response) {
      if (typeof part === 'string') { if (calls.length) flush(); text += part; continue }
      if (part.type === 'functionCall') { calls.push({ id: `call_${++id}`, name: part.name, args: asText(part.params), result: asText(part.result) }); continue }
      // a segment: only text the model meant as its answer, never a thought
      if (part.type === 'segment' && part.segmentType !== 'thought' && typeof (part as { text?: unknown }).text === 'string') { if (calls.length) flush(); text += (part as { text: string }).text }
    }
    flush()
  }
  return out
}

/** Yogurt's tool definitions as Chat Completions tools */
export function agentTools(functions: ChatModelFunctions): unknown[] {
  return Object.entries(functions).map(([name, f]) => ({
    type: 'function',
    function: { name, ...(f.description ? { description: f.description } : {}), parameters: f.params ?? { type: 'object', properties: {} } },
  }))
}

/** arguments as the model wrote them: an object when they parse, else the raw text (the tool then refuses it) */
function parseArgs(raw: string): { args: unknown; ok: boolean } {
  const t = raw.trim()
  if (!t) return { args: {}, ok: true }
  try {
    const v: unknown = JSON.parse(t)
    return v && typeof v === 'object' && !Array.isArray(v) ? { args: v, ok: true } : { args: t, ok: false }
  } catch { return { args: t, ok: false } }
}

/**
 * Calls a server wrote into its text instead of as tool_calls (`<tool_call>{"name":..,"arguments":..}</tool_call>`):
 * the ones naming an offered tool, and the text without any such block
 */
export function taggedCalls(text: string, offered: ReadonlySet<string>): { text: string; calls: AgentCall[]; found: boolean } {
  const calls: AgentCall[] = []
  let found = false
  const rest = text.replace(TAGGED_CALL, (_m, body: string) => {
    found = true
    try {
      const v = JSON.parse(body) as { name?: unknown; arguments?: unknown; parameters?: unknown }
      const args = v.arguments ?? v.parameters ?? {}
      if (typeof v.name === 'string' && offered.has(v.name)) calls.push({ name: v.name, args: typeof args === 'string' ? parseArgs(args).args : args })
    } catch { /* not a call it can read: left out of the text all the same */ }
    return ''
  })
  return { text: found ? rest.trim() : text, calls, found }
}

/** the history with the model's reply as its last item (the empty one runAgent left for it, or a new one) */
function withReply(history: readonly ChatHistoryItem[], text: string): ChatHistoryItem[] {
  const reply: ChatHistoryItem = { type: 'model', response: text ? [text] : [] }
  const last = history.at(-1)
  return last?.type === 'model' && !last.response.length ? [...history.slice(0, -1), reply] : [...history, reply]
}

const estimate = (s: string) => Math.ceil(s.length / 4)

/**
 * One agent turn on a remote model. Tools are offered when the request has them, and `requireSearch` makes the model
 * call one (tool_choice 'required'). reasoning_effort 'none' goes with every turn (openai.ts sends it with tools, and
 * `fast` with the final answer too), so maxTokens goes to the answer. Only the first tool call is kept, as the local
 * worker allows one a turn; arguments that don't parse are handed on as text so the tool refuses them and the model
 * can try again, with unparsedToolSyntax set. Text is streamed to onToken while no tool call has started.
 */
export async function openaiAgentTurn(o: AgentEndpoint, req: AgentRequest, onToken: (text: string) => void, signal?: AbortSignal): Promise<AgentResponse> {
  const messages = agentMessages(req.history)
  const tools = req.tools && Object.keys(req.tools).length ? agentTools(req.tools) : undefined
  let streamed = ''
  const reply = await openaiChat({
    key: o.key, ...(o.auth ? { auth: o.auth } : {}), model: o.model, ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}), ...(o.fetch ? { fetch: o.fetch } : {}),
    messages, ...(tools ? { tools, toolChoice: req.requireSearch ? 'required' as const : 'auto' as const } : {}),
    maxTokens: req.maxTokens, fast: true, ...(signal ? { signal } : {}),
    onDelta: (piece) => { streamed += piece; onToken(piece) },
  })
  signal?.throwIfAborted()
  const offered = new Set(Object.keys(req.tools ?? {}))
  let text = reply.content ?? ''
  // a server that fell back to a whole answer after streaming part of it: only what was not shown yet goes out
  if (text && text !== streamed && text.startsWith(streamed)) onToken(text.slice(streamed.length))
  let unparsed = false
  let calls: AgentCall[] = []
  const first = reply.tool_calls?.find(c => c?.function?.name)
  if (first && tools) {
    const { args, ok } = parseArgs(first.function.arguments ?? '')
    if (!ok) unparsed = true
    calls = [{ name: first.function.name, args }]
  } else if (tools) {
    const tagged = taggedCalls(text, offered)
    if (tagged.found) { unparsed = true; text = tagged.text; calls = tagged.calls.slice(0, 1) }
  }
  const finish = reply.finish_reason
  return {
    text: calls.length ? text.trim() : text,
    history: withReply(req.history, text.trim()),
    calls,
    read: reply.usage?.prompt_tokens ?? estimate(JSON.stringify(messages)),
    written: reply.usage?.completion_tokens ?? estimate(text + (first?.function.arguments ?? '')),
    ...(finish ? { stopReason: STOP[finish] ?? finish } : calls.length ? { stopReason: 'functionCalls' } : {}),
    unparsedToolSyntax: unparsed,
  }
}
