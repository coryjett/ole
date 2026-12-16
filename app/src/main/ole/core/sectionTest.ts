// Ole: each section's Test in Settings (0.1.6 sections). Prepare, Live and Notes: the resolved connection's model list,
// and whether the section's model is on it. Transcription: a short generated tone to /audio/transcriptions with the
// saved model, and the Realtime socket opened briefly with the live model. Runs in the main process: keys never reach
// the renderer, and no answer holds a key, a command or audio.
import { KEY_REFUSED_401, KEY_REFUSED_403, OLE_USER_AGENT, type KeyAuth } from './openai'
import { testOpenAI, type OpenAITestResult } from './openaiTest'
import { modelFor, realtimeUrlOf, transcriptionsUrlOf, type ResolvedSection } from './sections'

/** what a chat section's Test says: the result line's text, and whether it is good */
export type SectionTestResult = { ok: boolean; text: string }

const isKeyError = (e: unknown) => e instanceof Error && (e.name === 'KeyCommandError' || /OpenAI key/.test(e.message))

/** Prepare, Live or Notes: the connection answers, takes the key, and has the section's model */
export async function testChatSection(o: { r: ResolvedSection; auth: KeyAuth; fetch?: typeof fetch; timeoutMs?: number }): Promise<SectionTestResult> {
  if (o.r.runsOn === 'local' || o.r.runsOn === 'off') return { ok: false, text: 'Nothing to test: it runs on this computer or is off' }
  if (o.r.runsOn === 'custom' && !o.r.baseUrl) return { ok: false, text: 'Add the server address first' }
  const custom = o.r.runsOn === 'custom'
  try { await o.auth.get() } catch (e) { return { ok: false, text: isKeyError(e) ? (e as Error).message : "Couldn't get the key" } }
  const model = custom ? o.r.model.trim() : modelFor(o.r)
  const t: OpenAITestResult = await testOpenAI({ key: null, auth: o.auth, ...(custom ? { baseUrl: o.r.baseUrl } : {}), chatModel: model, transcribeModel: '', fetch: o.fetch, timeoutMs: o.timeoutMs })
  if (!t.ok) return { ok: false, text: t.error || 'Test failed' }
  if (t.chatModel && !t.chatModel.found) return { ok: false, text: `${t.chatModel.name} isn't available ${custom ? 'on this server' : 'to this key'}` }
  return { ok: true, text: `Connected${t.chatModel ? ` · ${t.chatModel.name} available` : custom ? ' · the server picks the model' : ''}` }
}

/**
 * Whether a 400 or 404 body from /audio/transcriptions says the model or a parameter isn't supported (#111): an OpenAI
 * error with code model_not_found or unsupported_*, or one naming the model or response_format parameter. Anything else,
 * including a body that isn't JSON, is not.
 */
export function modelUnsupported(body: string): boolean {
  let parsed: unknown
  try { parsed = JSON.parse(body) } catch { return false }
  const error = (parsed as { error?: unknown } | null)?.error
  if (!error || typeof error !== 'object') return false
  const { code, param } = error as { code?: unknown; param?: unknown }
  return (typeof code === 'string' && /^(?:model_not_found|unsupported_[a-z_]*)$/.test(code)) || (typeof param === 'string' && (param === 'model' || param === 'response_format'))
}

/** a 16-bit mono WAV at 16 kHz: `ms` of a quiet 440 Hz tone (silence is sometimes refused as empty) */
export function toneWav(ms = 600, rate = 16000): Uint8Array {
  const n = Math.round(rate * ms / 1000)
  const buf = new ArrayBuffer(44 + n * 2)
  const v = new DataView(buf)
  const str = (at: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)) }
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ')
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, rate, true)
  v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true)
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 3000), true)
  return new Uint8Array(buf)
}

/** the parts of a WebSocket the Test uses (WHATWG shape: Node's global WebSocket, or a test's stand-in) */
export type TestWs = {
  send(data: string): void; close(code?: number): void
  onopen: ((ev: unknown) => void) | null; onmessage: ((ev: { data: unknown }) => void) | null
  onerror: ((ev: unknown) => void) | null; onclose: ((ev: { code?: number }) => void) | null
}
export type TestWsFactory = (url: string, headers: Record<string, string>) => TestWs
const nodeWs: TestWsFactory = (url, headers) => {
  const Ws = (globalThis as unknown as { WebSocket: new (u: string, o: unknown) => TestWs }).WebSocket
  return new Ws(url, { headers })
}

/** the Realtime session the stream asks for (openaiStream.ts): transcription only, PCM16 at 24 kHz, no server VAD */
export const transcriptionSession = (model: string, prompt = '') => JSON.stringify({
  type: 'session.update',
  session: { type: 'transcription', audio: { input: { format: { type: 'audio/pcm', rate: 24000 }, transcription: { model, ...(prompt ? { prompt } : {}) }, turn_detection: null } } },
})

export type TranscriptionTestPart = { ok: boolean; model: string; text: string }
export type TranscriptionTestResult = { ok: boolean; text: string; saved: TranscriptionTestPart; live?: TranscriptionTestPart }

/** what a refused /audio/transcriptions request means, in plain words */
async function audioRefusal(res: Response, key: string, custom: boolean, model: string): Promise<string> {
  const body = await res.text().catch(() => '')
  if (res.status === 401) return custom ? KEY_REFUSED_401 : 'OpenAI rejected the key'
  if (res.status === 403) return custom ? KEY_REFUSED_403 : `OpenAI refused the request (403)${why(body, key)}`
  if ((res.status === 400 || res.status === 404) && modelUnsupported(body)) return `${model} isn't available ${custom ? 'on this server' : 'to this key'}`
  if (res.status === 404) return custom ? "The server doesn't offer /audio/transcriptions (404)" : 'OpenAI answered 404'
  return `${custom ? 'The server' : 'OpenAI'} answered ${res.status}${why(body, key)}`
}
const why = (body: string, key: string) => {
  try { const m = JSON.parse(body)?.error?.message; return typeof m === 'string' && m ? `: ${m.split(key).join('[key]').replace(/sk-[A-Za-z0-9_*-]+/g, '[key]').slice(0, 160)}` : '' } catch { return '' }
}

/**
 * Transcription's Test: the saved (chunked) path with a short tone, retried once with a fresh key from a command on a
 * 401 or 403; then, when live streaming is on, the Realtime socket opened with the live model until the session is
 * ready, an error, or the timeout. Each part says its own result; the section works when the saved path does (the
 * stream falls back to it).
 */
export async function testTranscription(o: {
  r: ResolvedSection; auth: KeyAuth; streaming: boolean; fetch?: typeof fetch; ws?: TestWsFactory; timeoutMs?: number
}): Promise<TranscriptionTestResult> {
  const custom = o.r.runsOn === 'custom'
  const savedModel = modelFor(o.r), liveModel = modelFor(o.r, 'liveModel')
  const fail = (text: string): TranscriptionTestResult => ({ ok: false, text, saved: { ok: false, model: savedModel, text } })
  if (o.r.runsOn === 'local' || o.r.runsOn === 'off') return fail('Nothing to test: it runs on this computer')
  if (custom && !o.r.baseUrl) return fail('Add the server address first')
  let key: string
  try { key = await o.auth.get() } catch (e) { return fail(isKeyError(e) ? (e as Error).message : "Couldn't get the key") }

  const post = (k: string) => {
    const form = new FormData()
    form.append('file', new Blob([toneWav().buffer as ArrayBuffer], { type: 'audio/wav' }), 'ole-test.wav')
    form.append('model', savedModel)
    form.append('response_format', 'json')
    return (o.fetch ?? fetch)(transcriptionsUrlOf(o.r.baseUrl), {
      method: 'POST', headers: { ...(k ? { Authorization: `Bearer ${k}` } : {}), 'User-Agent': OLE_USER_AGENT }, body: form,
      signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
    })
  }
  let saved: TranscriptionTestPart
  try {
    let res = await post(key)
    if (res.status === 401 || res.status === 403) {
      const fresh = await o.auth.refresh().catch(() => null)
      if (fresh !== null) { await res.body?.cancel().catch(() => {}); key = fresh; res = await post(key) }
    }
    if (res.ok) { await res.body?.cancel().catch(() => {}); saved = { ok: true, model: savedModel, text: `${savedModel} works` } }
    else saved = { ok: false, model: savedModel, text: await audioRefusal(res, key, custom, savedModel) }
    o.auth.report?.(res.ok ? null : res.status === 403 ? KEY_REFUSED_403 : res.status === 401 ? KEY_REFUSED_401 : null)
  } catch {
    saved = { ok: false, model: savedModel, text: custom ? "Couldn't reach the server" : "Couldn't reach OpenAI" }
  }

  let live: TranscriptionTestPart | undefined
  if (o.streaming) live = await testRealtime({ url: realtimeUrlOf(o.r.baseUrl), key, model: liveModel, custom, ws: o.ws ?? nodeWs, timeoutMs: o.timeoutMs ?? 8000 })
  const parts = [`Saved: ${saved.text}`, ...(live ? [`Live: ${live.text}`] : [])]
  return { ok: saved.ok, text: parts.join(' · '), saved, ...(live ? { live } : {}) }
}

/** opens the Realtime socket, asks for a transcription session, and closes it at the first answer */
function testRealtime(o: { url: string; key: string; model: string; custom: boolean; ws: TestWsFactory; timeoutMs: number }): Promise<TranscriptionTestPart> {
  return new Promise((resolve) => {
    let done = false, opened = false
    let ws: TestWs | null = null
    const finish = (ok: boolean, text: string) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { ws?.close(1000) } catch { /* already gone */ }
      resolve({ ok, model: o.model, text })
    }
    const timer = setTimeout(() => finish(false, "the live stream didn't answer in time"), o.timeoutMs)
    try { ws = o.ws(o.url, { Authorization: `Bearer ${o.key}` }) } catch { finish(false, "couldn't open the live stream"); return }
    ws.onopen = () => { opened = true; try { ws!.send(transcriptionSession(o.model)) } catch { finish(false, "couldn't open the live stream") } }
    ws.onmessage = (ev) => {
      let e: { type?: string; error?: { code?: string | null; type?: string; param?: string | null } }
      try { e = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) } catch { return }
      if (e.type === 'session.updated') return finish(true, `${o.model} streams`)
      if (e.type === 'error') {
        const code = `${e.error?.code ?? ''} ${e.error?.type ?? ''}`, param = `${e.error?.param ?? ''}`
        if (/api_key|auth|permission/i.test(code)) return finish(false, o.custom ? KEY_REFUSED_401 : 'OpenAI rejected the key')
        if (/model/i.test(code) || /model/i.test(param)) return finish(false, `${o.model} isn't available ${o.custom ? 'on this server' : 'to this key'}`)
        return finish(false, 'the live stream refused the session; saved transcription is used instead')
      }
    }
    ws.onerror = () => { /* onclose follows */ }
    // a handshake the server refuses (a 401 or 403 before the socket opens) only shows as a close
    ws.onclose = () => finish(false, opened ? 'the live stream closed before it was ready'
      : o.custom ? `the server refused the live stream. ${KEY_REFUSED_403.replace(/^The server refused the key \(403\)\. /, '')} Saved transcription is used instead`
        : "couldn't open the live stream; saved transcription is used instead")
  })
}
