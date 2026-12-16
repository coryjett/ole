// Ole: Settings' OpenAI Test button (#2). Checks the saved key against GET /models and whether the chat and
// transcription model names in Settings are on the account. Runs in the main process: the key never reaches the renderer.
import { KEY_REFUSED_401, KEY_REFUSED_403, OLE_USER_AGENT, OPENAI_BASE_URL, reason, type KeyAuth } from './openai'

export type OpenAITestResult = { ok: boolean; error?: string; chatModel?: { name: string; found: boolean }; transcribeModel?: { name: string; found: boolean } }

/** an unreachable OpenAI is reported after this long */
export const OPENAI_TEST_TIMEOUT_MS = 10_000

type ModelsRequest = { key: string | null; auth?: KeyAuth; fetch?: typeof fetch; baseUrl?: string; timeoutMs?: number }

/**
 * GET /models with the key, or with the key from `auth` (the Custom server's command, #17): a 401 or 403 then gets a
 * fresh key and one retry. A key that can't be had is an error to show, never a throw.
 */
async function getModels(o: ModelsRequest): Promise<{ res: Response; key: string } | { error: string; unreachable?: true }> {
  const once = async (): Promise<{ res: Response; key: string } | { error: string; unreachable?: true }> => {
    let key = o.key ?? ''
    if (o.auth) try { key = await o.auth.get() } catch (e) { return { error: e instanceof Error && e.name === 'KeyCommandError' ? e.message : "Couldn't get the key" } }
    try {
      const res = await (o.fetch ?? fetch)(`${(o.baseUrl ?? OPENAI_BASE_URL).replace(/\/+$/, '')}/models`, {
        headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), 'User-Agent': OLE_USER_AGENT },
        signal: AbortSignal.timeout(o.timeoutMs ?? OPENAI_TEST_TIMEOUT_MS),
      })
      return { res, key }
    } catch { return { error: '', unreachable: true } }
  }
  const first = await once()
  if (!('res' in first) || !o.auth || (first.res.status !== 401 && first.res.status !== 403)) return report(o, first)
  try { if (await o.auth.refresh() === null) return report(o, first) } catch (e) { return { error: e instanceof Error && e.name === 'KeyCommandError' ? e.message : "Couldn't get the key" } }
  first.res.body?.cancel().catch(() => {})
  return report(o, await once())
}

/** what the server made of the key, for Home's status (providerKeys.ts) */
function report(o: ModelsRequest, r: Awaited<ReturnType<typeof getModels>>) {
  if ('res' in r && o.auth?.report) o.auth.report(r.res.ok ? null : r.res.status === 403 && o.baseUrl ? KEY_REFUSED_403 : r.res.status === 401 && o.baseUrl ? KEY_REFUSED_401 : null)
  return r
}

export async function testOpenAI(o: ModelsRequest & { chatModel: string; transcribeModel: string }): Promise<OpenAITestResult> {
  if (!o.key && !o.auth && !o.baseUrl) return { ok: false, error: 'Save a key first' }
  const got = await getModels(o)
  if (!('res' in got)) return { ok: false, error: got.unreachable ? (o.baseUrl ? "Couldn't reach the server" : "Couldn't reach OpenAI") : got.error }
  const res = got.res
  if (res.status === 401) return { ok: false, error: o.baseUrl ? 'The server rejected the key' : 'OpenAI rejected the key' }
  if (res.status === 403 && o.baseUrl) return { ok: false, error: KEY_REFUSED_403 }
  if (!res.ok) {
    const why = await reason(res, got.key)
    return { ok: false, error: `OpenAI answered ${res.status}${why ? `: ${why}` : ''}` }
  }
  let ids: Set<string>
  try {
    const data = (await res.json())?.data
    ids = new Set(Array.isArray(data) ? data.map((m: { id?: unknown }) => String(m?.id ?? '')) : [])
  } catch {
    return { ok: false, error: 'OpenAI returned an unreadable model list' }
  }
  return {
    ok: true,
    // only the names that are set are checked (a custom server's model can be left to the server)
    ...(o.chatModel ? { chatModel: { name: o.chatModel, found: ids.has(o.chatModel) } } : {}),
    ...(o.transcribeModel ? { transcribeModel: { name: o.transcribeModel, found: ids.has(o.transcribeModel) } } : {}),
  }
}

/** realtime: the streaming transcription models (gpt-live-transcribe and the like), for Transcription's live model */
export type OpenAIModels = { ok: boolean; error?: string; chat: string[]; transcribe: string[]; realtime?: string[] }

/** a model id that answers chat with tools (not audio, images, embeddings, moderation or realtime) */
export const isChatModel = (id: string) => /^(gpt-|o\d|chatgpt-)/.test(id) && !/(transcribe|tts|audio|realtime|image|embedding|search|moderation|dall-e|whisper|instruct|codex)/.test(id)
// Realtime-only models (gpt-live-transcribe, gpt-realtime-whisper) are left out: /audio/transcriptions refuses them
export const isTranscribeModel = (id: string) => /(transcribe|^whisper)/.test(id) && !/(live|realtime)/.test(id)
/** a model that streams transcription over the Realtime socket (gpt-live-transcribe, gpt-realtime-whisper) */
export const isRealtimeTranscribeModel = (id: string) => /(transcribe|whisper)/.test(id) && /(live|realtime)/.test(id)

/** the models this key can use, for Settings' model dropdowns; newest-looking names first */
export async function listOpenAIModels(o: ModelsRequest): Promise<OpenAIModels> {
  if (!o.key && !o.auth && !o.baseUrl) return { ok: false, error: 'Save an OpenAI key to see your models', chat: [], transcribe: [] }
  const got = await getModels(o)
  if (!('res' in got)) return { ok: false, error: got.unreachable ? (o.baseUrl && o.baseUrl.replace(/\/+$/, '') !== OPENAI_BASE_URL ? "Couldn't reach the server" : "Couldn't reach OpenAI") : got.error, chat: [], transcribe: [] }
  const res = got.res
  if (res.status === 401) return { ok: false, error: 'OpenAI rejected the key', chat: [], transcribe: [] }
  if (res.status === 403 && o.baseUrl) return { ok: false, error: KEY_REFUSED_403, chat: [], transcribe: [] }
  if (!res.ok) return { ok: false, error: `${o.baseUrl && o.baseUrl.replace(/\/+$/, '') !== OPENAI_BASE_URL ? 'The server' : 'OpenAI'} answered ${res.status}`, chat: [], transcribe: [] }
  let ids: string[] = []
  try {
    const data = (await res.json())?.data
    ids = Array.isArray(data) ? data.map((m: { id?: unknown }) => String(m?.id ?? '')).filter(id => /^[A-Za-z0-9._:-]{1,100}$/.test(id)) : []
  } catch { /* an unreadable list: no models */ }
  const sorted = [...new Set(ids)].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  // a custom server's model names are its own: every listed model is offered for chat (#17)
  const custom = !!o.baseUrl && o.baseUrl.replace(/\/+$/, '') !== OPENAI_BASE_URL
  // a custom server's names are its own: every model is offered for chat and for transcription (sections, 0.1.6)
  return {
    ok: true, chat: (custom ? sorted : sorted.filter(isChatModel)).slice(0, 200),
    transcribe: (custom ? sorted : sorted.filter(isTranscribeModel)).slice(0, custom ? 200 : 50),
    realtime: (custom ? sorted : sorted.filter(isRealtimeTranscribeModel)).slice(0, custom ? 200 : 50),
  }
}
