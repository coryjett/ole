// Ole: the Settings requests (providers, MCP servers, keys) as plain functions. Each takes what the UI sends, unchecked,
// and validates it here, so a host only maps its IPC channels to them (Yogurt: yogurt/providers.ts, servers.ts,
// secrets.ts). Keys never cross: the UI only ever sees masked status.
import type { SecretStore, SettingsStore } from './host'
import { adoptOpenAI, providersOf, revertOpenAI, setProviders } from './providers'
import { serversOf, setServers, type ServerTest } from './servers'
import { speedsOf } from './serverSpeed'
import { liveTimeoutOf } from './liveLookup'
import { defaultSecretNames, isSecretName, secretNamesFrom, secretStatus, SERVER_ID } from './secrets'
import { listOpenAIModels, testOpenAI, type OpenAIModels } from './openaiTest'
import { testChatSection, testTranscription, type TestWsFactory } from './sectionTest'
import { DEFAULT_MODELS, isRemote, isSectionId, resolveSection, SECTION_IDS, type SectionId } from './sections'
import type { OleProviders, SecretName } from './types'
import { createProviderKeys, type ProviderKeys } from './providerKeys'

export function providerHandlers(d: { settings: SettingsStore; secrets: SecretStore; onChange?: (p: OleProviders) => void; keys?: ProviderKeys; ws?: TestWsFactory; fetch?: typeof fetch }) {
  const providers = () => providersOf(d.settings.get())
  // each section's key, saved or from a command (providerKeys.ts): the one getter every request of a section uses
  const keys = d.keys ?? createProviderKeys({ settings: d.settings, secrets: d.secrets })
  const resolved = (id: SectionId) => resolveSection(providers().sections, id)
  /** the commands in use, so a change can let go of the keys no section needs any more */
  const commandsOf = (p: OleProviders) => SECTION_IDS.map(id => resolveSection(p.sections, id)).map(r => `${r.runsOn}|${r.keySource}|${r.keyCommand}`).join('\n')
  const sectionOf = (v: unknown): SectionId => { if (!isSectionId(v)) throw new Error('Invalid section'); return v }
  return {
    get: () => providers(),
    set: (patch: unknown) => {
      const before = providers()
      const next = setProviders(d.settings, patch)
      // another command, or no command now: keys in memory no section uses go
      if (commandsOf(before) !== commandsOf(next)) keys.forget()
      if (patch && typeof patch === 'object' && !Array.isArray(patch)) d.onChange?.(next)
      return next
    },
    /** the first-run OpenAI step's Test: the key saved for OpenAI, with Prepare's and Transcription's model names */
    openaiTest: () => {
      const p = providers()
      return testOpenAI({ key: d.secrets.read('openai'), chatModel: p.sections.prepare.model || DEFAULT_MODELS.prepare, transcribeModel: p.sections.transcription.model || DEFAULT_MODELS.transcription, fetch: d.fetch })
    },
    openaiAdopt: () => adoptOpenAI(d.settings),
    openaiRevert: (undo: unknown) => revertOpenAI(d.settings, { undo: undo === true }),
    openaiModels: () => listOpenAIModels({ key: d.secrets.read('openai'), fetch: d.fetch }),
    /** a section's models from the connection it resolves to: chat models, or transcription ones (saved and live) */
    sectionModels: async (section: unknown): Promise<OpenAIModels> => {
      const r = resolved(sectionOf(section))
      if (!isRemote(r.runsOn)) return { ok: false, error: 'Runs on this computer', chat: [], transcribe: [] }
      if (r.runsOn === 'custom' && !r.baseUrl) return { ok: false, error: 'Add the server address first', chat: [], transcribe: [] }
      return listOpenAIModels({ key: null, auth: keys.auth(r.section), ...(r.runsOn === 'custom' ? { baseUrl: r.baseUrl } : {}), fetch: d.fetch })
    },
    /** a section's Test: its connection, key and model; for Transcription the saved path and the live stream too */
    sectionTest: (section: unknown) => {
      const id = sectionOf(section)
      const r = resolved(id)
      if (id === 'transcription') return testTranscription({ r, auth: keys.auth(id), streaming: providers().openaiStreaming, ws: d.ws, fetch: d.fetch })
      return testChatSection({ r, auth: keys.auth(id), fetch: d.fetch })
    },
    // a section's key command Test: runs it and says whether it gave a key and how long it is, never the key
    sectionKeyTest: (section: unknown) => keys.test(sectionOf(section)),
    /** the command's last run and what its connection has to say, for Settings' status line */
    sectionKeyStatus: (section: unknown) => { const id = sectionOf(section); return { ...keys.status(id), problem: keys.problemOf(id) } },
  }
}

export function serverHandlers(d: { settings: SettingsStore; secrets: SecretStore; test: ServerTest; now?: () => number }) {
  const now = d.now ?? Date.now
  return {
    get: () => serversOf(d.settings.get()),
    // each server's live lookup speed on its last calls, and the live timeout it is measured against (serverSpeed.ts)
    speed: () => { const s = d.settings.get(); return { speeds: speedsOf(s, now()), liveTimeoutMs: liveTimeoutOf(s) } },
    set: (list: unknown) => setServers(d.settings, d.secrets.remove, list),
    test: async (id: unknown) => {
      if (typeof id !== 'string' || !SERVER_ID.test(id)) throw new Error('Invalid server')
      const server = serversOf(d.settings.get()).find((s) => s.id === id)
      if (!server) return { ok: false, tools: 0, error: 'No such server' }
      try {
        const started = now()
        const r = await d.test(server, d.secrets.read(`mcp:${id}` as SecretName))
        // how long listing the tools took: a slow list is a slow server
        const listMs = Math.max(0, Math.round(now() - started))
        // the list crosses IPC: capped, and every string bounded
        const toolList = Array.isArray(r.toolList)
          ? r.toolList.slice(0, 200).map(t => ({ name: String(t.name).slice(0, 100), description: String(t.description ?? '').slice(0, 300) }))
          : undefined
        return { ok: !!r.ok, tools: Number.isFinite(r.tools) ? r.tools : 0, ...(r.ok ? { listMs } : {}), ...(r.error ? { error: String(r.error).slice(0, 300) } : {}), ...(toolList ? { toolList } : {}) }
      } catch (err) {
        return { ok: false, tools: 0, error: err instanceof Error ? err.message.slice(0, 300) : 'Test failed' }
      }
    },
  }
}

export function secretHandlers(d: { settings: SettingsStore; secrets: SecretStore }) {
  return {
    set: (name: unknown, value: unknown) => {
      if (!isSecretName(name) || typeof value !== 'string') {
        throw new Error('Invalid secret')
      }
      d.secrets.write(name, value)
      return secretStatus(d.secrets.read, [...new Set([...defaultSecretNames(d.settings.get()), name])])
    },
    status: (names?: unknown) => secretStatus(d.secrets.read, secretNamesFrom(d.settings.get(), names)),
  }
}
