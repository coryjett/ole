import type { Chunk } from '../../asr/chunker'
import { wavBytes, type Line, type Transcribe } from '../../asr/transcribe'
import { TRANSCRIBE_FALLBACK, TRANSCRIBE_SUCCESSOR } from '../core/transcribeModels'
import { modelUnsupported } from '../core/sectionTest'
import { KEY_REFUSED_401, KEY_REFUSED_403, OLE_USER_AGENT, OPENAI_BASE_URL } from '../core/openai'

/** 0.3 s at 16 kHz */
const MIN_SAMPLES = 4800

/**
 * Ole: transcription through OpenAI's /audio/transcriptions, behind Yogurt's Transcribe seam. One request per finished
 * chunk; no partials in v1 (Apple's speech still shows live words where it runs). A failed chunk throws, so the pipeline's
 * warning path reports it and later chunks still go out. The key is read per chunk, so adding it mid-call takes effect.
 *
 * Safety net (#89, #111): when a gpt-transcribe request answers 400 or 404 and its error body says the model or a
 * parameter isn't supported (modelUnsupported), that chunk is sent once more with TRANSCRIBE_FALLBACK, with the key read
 * again, and this transcriber (one recording) keeps using it. Any other 400 or 404, a rejected key, a rate limit or a
 * server error is not a model problem and never triggers it. One log line, with the status only.
 */
export { modelUnsupported }

/** a refused response's body, read so the connection is freed; '' when it can't be read */
const drain = async (res: Response): Promise<string> => { try { return await res.text() } catch { return '' } }

export function createOpenAITranscriber(o: {
  /** the key for this chunk: OpenAI's saved key, or the section's (saved, or from a command, core/providerKeys.ts) */
  key: () => string | null | Promise<string | null>
  model: () => string
  fetch?: typeof fetch
  /** OpenAI's by default; a Custom server's base URL when Transcription runs there (0.1.6 sections) */
  baseUrl?: string
  /** after a 401 or 403: a fresh key from the command for one retry, or null when there is nothing fresher */
  refresh?: () => Promise<string | null>
  /** how the server took the audio, for Home and Settings: KEY_REFUSED_403 and the like, null after a success */
  report?: (problem: string | null) => void
  /** the one line written when the fallback starts (default console.warn) */
  log?: (line: string) => void
}): Transcribe {
  const base = (o.baseUrl ?? OPENAI_BASE_URL).replace(/\/+$/, '')
  const custom = base !== OPENAI_BASE_URL
  const fetchFn = o.fetch ?? fetch
  const log = o.log ?? ((l: string) => console.warn(l))
  const noKey = custom ? 'Add the key for transcription in Settings' : 'Add an OpenAI key to transcribe with OpenAI'
  /** gpt-transcribe was refused once: the rest of this recording uses the fallback */
  let fellBack = false

  const post = (key: string, samples: Float32Array, model: string) => {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(wavBytes(samples))], { type: 'audio/wav' }), 'chunk.wav')
    form.append('model', model)
    form.append('response_format', 'json')
    return fetchFn(`${base}/audio/transcriptions`, {
      method: 'POST',
      headers: {
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
        'User-Agent': OLE_USER_AGENT,
      },
      body: form,
      signal: AbortSignal.timeout(60_000)
    })
  }
  const keyNow = async (): Promise<string> => {
    const key = await o.key()
    // a Custom server may run without a key; OpenAI never does
    if (!key && !custom) throw new Error(noKey)
    return key ?? ''
  }

  return async function transcribe(c: Chunk, opts?: { partial?: boolean }): Promise<Line[]> {
    if (opts?.partial) return []
    // under 0.3 s at 16 kHz: too short to hold a word, and a paid request for nothing
    if (c.samples.length < MIN_SAMPLES) return []

    let key = await keyNow()

    const chosen = o.model()
    const isSuccessor = chosen.trim().toLowerCase() === TRANSCRIBE_SUCCESSOR
    let model = isSuccessor && fellBack ? TRANSCRIBE_FALLBACK : chosen
    let res = await post(key, c.samples, model)
    // a key from a command may have expired: one fresh key and one retry
    if ((res.status === 401 || res.status === 403) && o.refresh) {
      const fresh = await o.refresh().catch(() => null)
      if (fresh !== null) { await res.body?.cancel().catch(() => undefined); key = fresh; res = await post(key, c.samples, model) }
    }
    if (isSuccessor && !fellBack && (res.status === 400 || res.status === 404)) {
      const status = res.status
      // the refused body is read (and then dropped) either way: it decides the fallback and frees the connection
      if (!modelUnsupported(await drain(res))) throw new Error(`${custom ? 'The server' : 'OpenAI'} transcription answered ${status}`)
      fellBack = true
      log(`ole: ${TRANSCRIBE_SUCCESSOR} transcription answered ${status}; ${TRANSCRIBE_FALLBACK} for the rest of this recording`)
      // the key may have been changed or removed while the first request ran
      key = await keyNow()
      model = TRANSCRIBE_FALLBACK
      res = await post(key, c.samples, model)
    }

    if (!res.ok) await res.body?.cancel().catch(() => undefined)
    if (res.status === 401) { o.report?.(custom ? KEY_REFUSED_401 : 'OpenAI rejected the API key'); throw new Error(custom ? KEY_REFUSED_401 : 'OpenAI rejected the API key') }
    // a gateway that allows chat but not audio answers 403: said on Home and in Settings, never dropped silently
    if (res.status === 403) { const why = custom ? KEY_REFUSED_403 : 'OpenAI refused the transcription (403)'; o.report?.(why); throw new Error(why) }
    if (!res.ok) throw new Error(`${custom ? 'The server' : 'OpenAI'} transcription answered ${res.status}`)
    o.report?.(null)

    const body = await res.json() as { text?: string }
    const text = (body.text ?? '').replace(/\s+/g, ' ').trim()
    if (!text) return []

    const endMs = c.startMs + Math.round(c.samples.length / 16)
    return [{ track: c.track, startMs: c.startMs, endMs, text }]
  }
}
