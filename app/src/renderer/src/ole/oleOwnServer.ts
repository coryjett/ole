// Ole: the first run's "Use my own server instead" (0.1.8-rc.2). The OpenAI step can switch to a compact Custom server
// form (the same rows and calls as Settings' Prepare section); on Continue with a passing Test, Prepare runs on that
// server, Live and Notes share its connection, and Transcription shares it too when the server lists a transcription
// model, else stays on this computer. Pure: the step's state and the save, tested in test/ole/oleOwnServer.test.ts.
import type { ProvidersPatch } from '../../../main/ole/core/providers'
import type { SectionConfig } from '../../../main/ole/core/sections'

export type StepMode = 'openai' | 'own'

/** the step's state: which form shows, and the own server's last Test (cleared by any change to it) */
export type OwnServerState = { mode: StepMode; test: { ok: boolean; text: string } | null }
export type OwnServerAction = { type: 'mode'; mode: StepMode } | { type: 'edited' } | { type: 'tested'; result: { ok: boolean; text: string } }

export const OWN_SERVER_START: OwnServerState = { mode: 'openai', test: null }

export function ownServerReducer(s: OwnServerState, a: OwnServerAction): OwnServerState {
  if (a.type === 'mode') return a.mode === s.mode ? s : { mode: a.mode, test: null }
  if (a.type === 'edited') return s.test ? { ...s, test: null } : s
  return s.mode === 'own' ? { ...s, test: { ok: !!a.result.ok, text: a.result.text } } : s
}

/** Continue on the own server form: only after a passing Test of what is saved now, as the OpenAI form's Save and test */
export const canContinueOwn = (s: OwnServerState): boolean => s.mode === 'own' && !!s.test?.ok

/** a transcription model by name: gpt-transcribe, gpt-live-transcribe, whisper-1 or anything with "transcribe" in it */
export const isTranscriptionModelId = (id: string): boolean => /transcribe/i.test(id) || /(^|[/:])whisper-1$/i.test(id)

const LIVE = /(live|realtime)/i

/**
 * The transcription models to use from a server's list, or null when it lists none: the saved model (gpt-transcribe
 * first, else one that isn't live-only; '' lets the server pick) and the live one (gpt-live-transcribe first, else a
 * live or realtime one; '' lets the server pick)
 */
export function transcriptionModelsOf(ids: readonly string[]): { model: string; liveModel: string } | null {
  const t = ids.filter(isTranscriptionModelId)
  if (!t.length) return null
  const model = t.includes('gpt-transcribe') ? 'gpt-transcribe' : t.find(id => !LIVE.test(id)) ?? ''
  const liveModel = t.includes('gpt-live-transcribe') ? 'gpt-live-transcribe' : t.find(id => LIVE.test(id)) ?? ''
  return { model, liveModel }
}

/**
 * What Continue saves: Prepare on the Custom server with its own connection (the address, key or command were saved as
 * they were typed), Live and Notes "Same connection as Prepare" with Prepare's model, and Transcription "Same connection
 * as Prepare" when the server lists a transcription model, else on this computer. Every section is named in the patch,
 * so Notes and Transcription count as the person's choice (providers.ts) and a later OpenAI key never moves them.
 */
export function ownServerPatch(o: { baseUrl: string; model: string; models: readonly string[] }): { patch: ProvidersPatch; transcription: 'same' | 'local' } {
  const t = transcriptionModelsOf(o.models)
  const transcription: Partial<SectionConfig> = t ? { sameAs: 'prepare', ...t } : { sameAs: null, runsOn: 'local' }
  return {
    transcription: t ? 'same' : 'local',
    patch: { sections: {
      prepare: { sameAs: null, runsOn: 'custom', baseUrl: o.baseUrl.trim(), model: o.model },
      live: { sameAs: 'prepare', model: o.model },
      notes: { sameAs: 'prepare', model: o.model },
      transcription,
    } },
  }
}

/** the one line the step says when Transcription stays on this computer */
export const transcriptionStaysLine = (thisComputer: string): string =>
  `Your server lists no transcription model, so transcription stays on ${thisComputer.replace(/^This/, 'this')}. You can change this in Settings.`

/** Prepare's connection as it was before the own server form changed it: put back on "Use OpenAI instead" or "Not now" */
export const restorePatch = (before: SectionConfig): ProvidersPatch => ({ sections: { prepare: {
  sameAs: null, runsOn: before.runsOn, baseUrl: before.baseUrl, keySource: before.keySource, keyCommand: before.keyCommand, keyRefreshSec: before.keyRefreshSec, model: before.model,
} } })
