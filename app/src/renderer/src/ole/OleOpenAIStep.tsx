// Ole: the first-run screens for OpenAI and the MCP servers (#29). Each is shown after the welcome only when it isn't
// set up yet, and each offers the same checks as Settings: the OpenAI key's Test (key works, models on the account),
// and for servers the very component Settings uses (Test with its badge, Show tools).
import { useEffect, useReducer, useRef, useState, type ReactNode } from 'react'
import type { OpenAIModels, OpenAITestResult } from '../../../main/ole/core/openaiTest'
import type { OleProviders, SecretName } from '../../../main/ole/core/types'
import type { SectionConfig, SectionId } from '../../../main/ole/core/sections'
import { ChoiceRow, KEY_SOURCES, KeyCommandRows, ModelSelect, OleServers, OpenAIKeyRow, ServerAddressRow, TestBadge, thisComputer, type OleSettingsApi, type SecretStatus } from './OleSettings'
import { canContinueOwn, ownServerPatch, ownServerReducer, OWN_SERVER_START, restorePatch, transcriptionModelsOf, transcriptionStaysLine, type StepMode } from './oleOwnServer'

/** what "Use my own server instead" calls: Settings' own calls for Prepare's section */
export type OwnServerApi = Pick<OleSettingsApi, 'getProviders' | 'setProviders' | 'secretStatus' | 'sectionModels' | 'testSection' | 'testKeyCommand' | 'keyCommandStatus'> & {
  setSecret(name: SecretName, value: string): Promise<unknown>
}

export type OleOpenAIStepApi = {
  setSecret(name: 'openai', value: string): Promise<unknown>
  testOpenAI(): Promise<OpenAITestResult>
  /** Local providers the person never chose become OpenAI (#10) */
  adoptOpenAI(): Promise<unknown>
} & Partial<Omit<OwnServerApi, 'setSecret'>>

/** Onboarding's Layout, passed in so this screen looks like every other first-run screen */
export type OleLayout = (p: { testId: string; step?: string; kind?: string; motionKey: string; art: ReactNode; title: string; text: string; actions: ReactNode; note?: ReactNode }) => ReactNode

/** Saves and tests the key; with useForAll, switches transcription and summaries to OpenAI once the key works */
export async function saveOpenAIKey(api: OleOpenAIStepApi, key: string, useForAll: boolean): Promise<OpenAITestResult> {
  const k = key.trim()
  if (!k) return { ok: false, error: 'Paste a key first' }
  try {
    await api.setSecret('openai', k)
    const r = await api.testOpenAI()
    if (!r.ok) return { ok: false, error: r.error || "That key didn't work" }
    if (useForAll) await api.adoptOpenAI()
    return r
  } catch {
    return { ok: false, error: "Couldn't save the key" }
  }
}

const modelLine = (m?: { name: string; found: boolean }) => !m ? '' : m.found ? `${m.name} available` : `${m.name} not on this account`

/** the same result line as Settings' OpenAI Test */
export function openAIResultText(r: OpenAITestResult): string {
  return r.ok ? ['✓ Key works', modelLine(r.chatModel), modelLine(r.transcribeModel)].filter(Boolean).join(' · ') : `✕ ${r.error || 'Test failed'}`
}

const field = { width: '100%', height: 36, padding: '0 10px', boxSizing: 'border-box' as const, border: '1px solid var(--line)', borderRadius: 6, background: 'var(--bg)', color: 'var(--ink)', fontSize: 13 }

/** whether this build offers "Use my own server instead": every Settings call it needs is there */
const offersOwnServer = (api: OleOpenAIStepApi): api is OleOpenAIStepApi & OwnServerApi =>
  !!(api.getProviders && api.setProviders && api.secretStatus && api.sectionModels && api.testSection && api.testKeyCommand && api.keyCommandStatus)

export function OleOpenAIStep({ api, Layout, art, onNext, onMode }: {
  api: OleOpenAIStepApi; Layout: OleLayout; art: ReactNode; onNext(): void
  /** which form shows: the usage stats name the step by it (own_server) */
  onMode?(mode: StepMode): void
}) {
  const [mode, setMode] = useState<StepMode>('openai')
  const switchTo = (m: StepMode) => { setMode(m); onMode?.(m) }
  if (mode === 'own' && offersOwnServer(api)) return <OwnServerForm api={api} Layout={Layout} art={art} onNext={onNext} onOpenAI={() => switchTo('openai')} />
  return <OpenAIForm api={api} Layout={Layout} art={art} onNext={onNext} onOwn={offersOwnServer(api) ? () => switchTo('own') : undefined} />
}

function OpenAIForm({ api, Layout, art, onNext, onOwn }: { api: OleOpenAIStepApi; Layout: OleLayout; art: ReactNode; onNext(): void; onOwn?(): void }) {
  const [key, setKey] = useState('')
  const [useForAll, setUseForAll] = useState(true)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<OpenAITestResult | null>(null)
  const save = async () => {
    if (!key.trim() || busy) return
    setBusy(true); setResult(null)
    const r = await saveOpenAIKey(api, key, useForAll)
    setBusy(false); setResult(r)
    if (r.ok) setKey('')
  }
  const retest = async () => { setBusy(true); try { setResult(await api.testOpenAI()) } catch { setResult({ ok: false, error: 'Test failed' }) } finally { setBusy(false) } }
  const saved = !!result?.ok
  return Layout({
    testId: 'onboarding-step', step: 'openai', motionKey: 'openai', art,
    title: 'Connect OpenAI',
    text: 'Ole uses OpenAI to prepare a briefing before each call and to show context while you talk. Paste an API key from platform.openai.com. You can add or change it later in Settings.',
    actions: <div className="flex w-full flex-col gap-3 no-drag">
      {!saved && <>
        <input data-testid="ole-onboarding-openai-key" type="password" autoComplete="off" spellCheck={false} placeholder="sk-…" value={key}
          onChange={e => setKey(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void save() }} style={field} />
        <label className="flex items-center gap-2 text-[13px]">
          <input data-testid="ole-onboarding-openai-all" type="checkbox" checked={useForAll} onChange={e => setUseForAll(e.target.checked)} />
          Also use OpenAI for transcription and summaries
        </label>
      </>}
      <div className="flex gap-2">
        {saved
          ? <><button data-testid="ole-onboarding-openai-continue" className="ob-button primary" onClick={onNext}>Continue</button>
            <button data-testid="ole-onboarding-openai-test" className="ob-button quiet" disabled={busy} onClick={() => void retest()}>{busy ? 'Testing…' : 'Test again'}</button></>
          : <><button data-testid="ole-onboarding-openai-save" className="ob-button primary" disabled={!key.trim() || busy} onClick={() => void save()}>{busy ? 'Testing…' : 'Save and test'}</button>
            <button data-testid="step-later" className="ob-button quiet" onClick={onNext}>Not now</button></>}
      </div>
      {!saved && onOwn && <p className="text-[13px]" style={{ color: 'var(--ink-2, inherit)' }}>
        <button data-testid="ole-onboarding-own-server" className="text-action" onClick={onOwn}>Use my own server instead</button>
        {': an OpenAI-compatible server or gateway, with a key or a command that prints one.'}</p>}
    </div>,
    note: result ? <p data-testid="ole-onboarding-openai-result" role={result.ok ? 'status' : 'alert'} className="ob-text" style={{ color: result.ok ? '#3fb950' : '#e5484d' }}>{openAIResultText(result)}</p> : undefined,
  })
}

const PREPARE: SectionId = 'prepare'

/**
 * "Use my own server instead": Prepare's connection with the very rows Settings uses (the address, Key or "Get the key
 * from a command" with Test command, the server's models, Test). Each change is saved to Prepare as it is made, so Test
 * and the model list check what is saved, as in Settings. Continue needs a passing Test and then saves Live, Notes and
 * Transcription (oleOwnServer.ownServerPatch); "Use OpenAI instead" and "Not now" put Prepare back as it was.
 */
function OwnServerForm({ api, Layout, art, onNext, onOpenAI }: { api: OwnServerApi; Layout: OleLayout; art: ReactNode; onNext(): void; onOpenAI(): void }) {
  const [state, dispatch] = useReducer(ownServerReducer, { ...OWN_SERVER_START, mode: 'own' })
  const [providers, setProviders] = useState<OleProviders | null>(null)
  const [status, setStatus] = useState<SecretStatus>({})
  const [models, setModels] = useState<OpenAIModels | null>(null)
  const [testing, setTesting] = useState(false)
  const [saving, setSaving] = useState(false)
  // Prepare as it was, and whether this form saved a server key, so leaving without Continue changes nothing
  const before = useRef<SectionConfig | null>(null)
  const savedKey = useRef(false)
  const platform = (typeof window !== 'undefined' && (window.yogurt?.os ?? window.yogurt?.platform)) || 'darwin'
  useEffect(() => {
    let on = true
    void (async () => {
      const p = await api.getProviders()
      before.current = p.sections.prepare
      const next = await api.setProviders({ sections: { prepare: { sameAs: null, runsOn: 'custom', model: '' } } })
      if (on) setProviders(next)
      const s = await api.secretStatus(['custom']).catch(() => ({}))
      if (on) setStatus(s)
    })().catch(() => {})
    return () => { on = false }
  }, [])
  const cfg = providers?.sections.prepare
  const keyNow = status.custom?.masked ?? ''
  // the model list follows the connection, as in Settings
  useEffect(() => {
    setModels(null)
    if (!cfg?.baseUrl) return
    void api.sectionModels!(PREPARE).then(setModels, () => setModels({ ok: false, error: "Couldn't load the model list", chat: [], transcribe: [] }))
  }, [cfg?.baseUrl, cfg?.keySource, cfg?.keyCommand, keyNow])
  const patch = async (p: Partial<SectionConfig>) => { dispatch({ type: 'edited' }); setProviders(await api.setProviders({ sections: { prepare: p } })) }
  const saveKey = async (name: SecretName, value: string) => {
    try {
      setStatus(await api.setSecret(name, value) as SecretStatus)
      savedKey.current = !!value
      dispatch({ type: 'edited' })
      return true
    } catch { return false }
  }
  const test = async () => {
    setTesting(true)
    try { const r = await api.testSection!(PREPARE); dispatch({ type: 'tested', result: { ok: !!r.ok, text: 'text' in r ? r.text : 'Test failed' } }) }
    catch { dispatch({ type: 'tested', result: { ok: false, text: 'Test failed' } }) }
    finally { setTesting(false) }
  }
  // back as it was: Prepare's connection, and no server key left behind
  const restore = async () => {
    if (before.current) await api.setProviders(restorePatch(before.current)).catch(() => {})
    if (savedKey.current) await api.setSecret('custom', '').catch(() => {})
  }
  const back = async () => { await restore(); onOpenAI() }
  const later = async () => { await restore(); onNext() }
  const next = async () => {
    if (!cfg || !canContinueOwn(state)) return
    setSaving(true)
    try {
      const list = models?.ok ? models : await api.sectionModels!(PREPARE).catch(() => null)
      await api.setProviders(ownServerPatch({ baseUrl: cfg.baseUrl, model: cfg.model, models: list?.ok ? list.chat : [] }).patch)
      onNext()
    } finally { setSaving(false) }
  }
  const disabled = !cfg || saving
  const prefix = 'ole-onboarding-own'
  const chatOptions = models?.ok ? ['', ...models.chat] : ['']
  const ready = canContinueOwn(state)
  // said once Test passes, before Continue: the server lists no transcription model, so Transcription stays here
  const staysLocal = ready && !!models?.ok && !transcriptionModelsOf(models.chat)
  return Layout({
    testId: 'onboarding-step', step: 'own-server', motionKey: 'openai', art,
    title: 'Use your own server',
    text: 'An OpenAI-compatible server or gateway. Add its address and a key, or a command that prints one, then press Test. You can change it later in Settings.',
    actions: <div className="flex w-full flex-col gap-3 no-drag">
      {cfg && <div data-testid="ole-onboarding-own-form" style={{ maxHeight: 320, overflowY: 'auto' }}>
        <ServerAddressRow prefix={prefix} saved={cfg.baseUrl} disabled={disabled} onSave={(u) => void patch({ baseUrl: u })} />
        <ChoiceRow id={`${prefix}-key-source`} label="Key" choices={KEY_SOURCES} value={cfg.keySource} disabled={disabled}
          description="Paste a key, or have Ole run a command that prints a fresh one."
          onChange={(v) => void patch({ keySource: v })} />
        {cfg.keySource === 'command'
          ? <KeyCommandRows section={PREPARE} api={api} config={cfg} disabled={disabled} patch={(_id, p) => void patch(p)} />
          : <OpenAIKeyRow name="custom" label="Server key" status={status.custom} save={saveKey} showTest={false}
            note={status.custom?.set ? `Saved: ${status.custom.masked}` : 'Not set (fine if your server needs none)'} />}
        <ModelSelect id={`${prefix}-model`} role="prepare" label="Model" disabled={disabled}
          hint={'The server\'s models. Leave on "Server default" for a server that runs one model.'}
          value={cfg.model} options={chatOptions} note={models && !models.ok ? models.error : cfg.baseUrl && !models ? 'Loading the models…' : undefined}
          onChange={(v) => void patch({ model: v })} advice={false} />
        <div className="settings-row">
          <div className="settings-row-copy">
            <p className="settings-label">Test</p>
            <p className="settings-description">Checks the address, the key and the model.</p>
            {state.test && <TestBadge testId={`${prefix}-result`} ok={state.test.ok} text={state.test.text} />}
          </div>
          <button data-testid={`${prefix}-test`} className="workspace-button" disabled={testing || disabled} onClick={() => void test()}>{testing ? 'Testing…' : 'Test'}</button>
        </div>
      </div>}
      {staysLocal && <p data-testid="ole-onboarding-own-transcription" role="status" className="text-[13px]">{transcriptionStaysLine(thisComputer(platform))}</p>}
      <div className="flex gap-2">
        <button data-testid="ole-onboarding-own-continue" className="ob-button primary" disabled={!ready || saving} onClick={() => void next()}>Continue</button>
        <button data-testid="step-later" className="ob-button quiet" disabled={saving} onClick={() => void later()}>Not now</button>
      </div>
      <p className="text-[13px]"><button data-testid="ole-onboarding-use-openai" className="text-action" disabled={saving} onClick={() => void back()}>Use OpenAI instead</button></p>
    </div>,
  })
}

/** First run: add an MCP server, with the same list, Test, badge and Show tools as Settings (#29) */
export function OleServersStep({ api, Layout, art, onNext }: {
  api: Pick<OleSettingsApi, 'getServers' | 'setServers' | 'testServer' | 'setSecret' | 'secretStatus'>; Layout: OleLayout; art: ReactNode; onNext(): void
}) {
  return Layout({
    testId: 'onboarding-step', step: 'mcp-servers', motionKey: 'mcp-servers', art,
    title: 'Add your MCP server',
    text: 'Ole looks things up on your MCP servers to prepare you for calls and to add context while you talk. Add one with its address and key, then press Test. You can add more later in Settings.',
    actions: <div className="flex w-full flex-col gap-3 no-drag">
      <div style={{ maxHeight: 340, overflowY: 'auto' }}><OleServers api={api} /></div>
      <div className="flex gap-2">
        <button data-testid="ole-onboarding-servers-continue" className="ob-button primary" onClick={onNext}>Continue</button>
        <button data-testid="step-later" className="ob-button quiet" onClick={onNext}>Not now</button>
      </div>
    </div>,
  })
}
