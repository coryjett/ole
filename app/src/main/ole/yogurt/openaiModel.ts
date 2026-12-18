// Ole: OpenAI as Yogurt's notes model, behind the same surface as Yogurt's local one (createNotesModel), so the notes,
// chat and title jobs need no change. The key and model are read on every job, so a Settings change applies to the
// next one without a restart. The client itself is host-agnostic (core/openai.ts); this is the Yogurt seam.
import type { Llm } from '../../notes/enhance'
import type { NotesModel } from '../../notes/model'
import { needKey, OPENAI_CONTEXT, openaiText, type KeyAuth, type OpenAIMessage } from '../core/openai'
import { openaiAgentTurn } from './openaiAgent'

/** Yogurt's notes model surface, answered by OpenAI. Embeddings stay local. */
/** auth: the key from a getter for this job (the Custom server's, saved or from a command, core/providerKeys.ts); key is then only checked */
export function createOpenAIModel(o: { key: () => string | null; model: () => string; fetch?: typeof fetch; baseUrl?: string | (() => string); auth?: () => KeyAuth | undefined }): NotesModel {
  const baseUrl = () => typeof o.baseUrl === 'function' ? o.baseUrl() : o.baseUrl
  return {
    async llm(signal?: AbortSignal): Promise<Llm> {
      // with a key getter (a section's, core/providerKeys.ts) the key is read and checked per request instead
      if (!o.auth?.()) needKey(o.key(), baseUrl())
      return {
        contextSize: OPENAI_CONTEXT,
        count: async (texts) => texts.map((t) => Math.ceil(t.length / 4)),
        chat: async (prompt, onToken, opts) => {
          const auth = o.auth?.()
          const key = auth ? '' : needKey(o.key(), baseUrl())
          // before: an earlier prompt and its answer, in that order (summary is a local-model hint, not needed here)
          const messages: OpenAIMessage[] = [
            ...(opts?.before ?? []).map((content, i): OpenAIMessage => ({ role: i % 2 ? 'assistant' : 'user', content })),
            { role: 'user', content: prompt },
          ]
          return openaiText({ key, auth, model: o.model(), baseUrl: baseUrl(), fetch: o.fetch, signal, messages, maxTokens: opts?.maxTokens, temperature: opts?.temperature, onToken })
        },
        // library Ask's tool-calling agent (0.1.8): Chat Completions function calling, same contract as the local one
        agent: (request, onToken, stop) => {
          const auth = o.auth?.()
          const key = auth ? '' : needKey(o.key(), baseUrl())
          return openaiAgentTurn({ key, ...(auth ? { auth } : {}), model: o.model(), baseUrl: baseUrl(), ...(o.fetch ? { fetch: o.fetch } : {}) }, request, onToken, stop ?? signal)
        },
      }
    },
    unload: async () => {},
    loaded: () => (o.auth?.() || o.key()?.trim() ? o.model() : undefined),
    needsLoad: () => false,
  }
}
