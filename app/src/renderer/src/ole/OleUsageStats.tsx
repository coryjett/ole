// Ole: the opt-in for anonymous usage stats (main/ole/core/usage.ts). An unticked box on the first run's welcome, a
// one-time prompt on Home for installs that never saw it, and the same switch in Settings > Ole > Privacy, with "See
// what's sent". All are hidden when the build has no PostHog key.
import { useEffect, useState } from 'react'
import type { UsageStatus } from '../../../main/ole/core/usage'
import type { OleSettingsApi } from './OleSettings'

export type UsageApi = Pick<OleSettingsApi, 'usageStatus' | 'setUsage' | 'usageAsked'>

export const USAGE_LABEL = 'Share anonymous usage stats'
export const USAGE_ONBOARDING_TEXT = "Counts and timings only, never what's said. You can change this in Settings."
export const USAGE_PROMPT_TITLE = 'Help improve ¡ole!?'
export const USAGE_PROMPT_TEXT = "Share anonymous usage stats: counts and timings only, never what's said."
export const USAGE_SETTINGS_TEXT = 'Sends counts and timings, like how many cards a call had and how fast they came, under a random id. Never transcripts, titles, names, emails, notes, or anything from your MCP servers.'

/** the status from main; null until it answers, and when this build has no stats */
function useUsage(api: UsageApi | undefined, initial?: UsageStatus) {
  const [s, setS] = useState<UsageStatus | null>(initial ?? null)
  useEffect(() => { if (!initial) void api?.usageStatus?.().then(setS, () => {}) }, [api])
  const set = (on: boolean) => { void api?.setUsage?.(on).then(setS, () => {}) }
  const refresh = () => { void api?.usageStatus?.().then(setS, () => {}) }
  return { s, setS, set, refresh }
}

/** the first run's checkbox, unticked until the person ticks it */
export function UsageOptIn({ api, initial }: { api: UsageApi | undefined; initial?: UsageStatus }) {
  const { s, set } = useUsage(api, initial)
  // seen here, the offer was made: Home's prompt never repeats it
  const offered = !!s?.available && !s.asked
  useEffect(() => { if (offered) void api?.usageAsked?.().catch(() => {}) }, [offered])
  if (!s?.available) return null
  return <div className="ob-note no-drag">
    <label className="flex items-center gap-2 text-[13px]" style={{ color: 'var(--ink)' }}>
      <input data-testid="ole-usage-optin" type="checkbox" checked={s.on} onChange={e => set(e.target.checked)} />
      {USAGE_LABEL}
    </label>
    <span>{USAGE_ONBOARDING_TEXT}</span>
  </div>
}

/** Settings > Ole > Privacy: the switch, what is sent, and the last payloads exactly as sent */
export function OleUsageStats({ api, initial }: { api: UsageApi | undefined; initial?: UsageStatus }) {
  const { s, set, refresh } = useUsage(api, initial)
  if (!s?.available) return null
  return <>
    <h3 className="settings-section-heading">Privacy</h3>
    <div data-testid="ole-privacy" className="settings-group">
      <div className="settings-row">
        <div className="settings-row-copy">
          <p className="settings-label">{USAGE_LABEL}</p>
          <p className="settings-description">{USAGE_SETTINGS_TEXT}</p>
        </div>
        <button data-testid="ole-usage-switch" role="switch" aria-checked={s.on} aria-label={USAGE_LABEL} onClick={() => set(!s.on)} className="settings-toggle">
          <span className="settings-toggle-knob" />
        </button>
      </div>
      {s.on && <div className="settings-row">
        <details data-testid="ole-usage-sent" className="w-full" onToggle={e => { if (e.currentTarget.open) refresh() }}>
          <summary className="settings-label cursor-pointer">See what's sent</summary>
          {s.recent.length
            ? <pre data-testid="ole-usage-sent-list" className="mt-2 overflow-x-auto text-[11px] leading-[16px]" style={{ whiteSpace: 'pre-wrap' }}>{s.recent.map(e => JSON.stringify(e, null, 2)).join('\n\n')}</pre>
            : <p className="settings-description mt-2">Nothing sent yet.</p>}
        </details>
      </div>}
    </div>
  </>
}

/** the prompt on Home shows only to someone this build can ask, who never answered, is not opted in and is not recording */
export const showsUsagePrompt = (s: UsageStatus | null | undefined, recording: boolean): boolean => !!s?.available && !s.on && !s.asked && !recording

/** Share opts in (main sends app_started at once); No thanks leaves them off. Either way it is never shown again. */
export const answerUsagePrompt = (api: UsageApi | undefined, share: boolean): Promise<UsageStatus | undefined> =>
  (share ? api?.setUsage?.(true) : api?.usageAsked?.()) ?? Promise.resolve(undefined)

/** whether a recording is running, from the recorder's own state */
function useRecording(): boolean {
  const [on, setOn] = useState(false)
  useEffect(() => {
    const w = (typeof window !== 'undefined' ? window.yogurt?.widget : undefined)
    if (!w) return
    let alive = true
    void w.state().then(v => { if (alive) setOn(v?.kind === 'recording') }, () => {})
    const off = w.onState(v => setOn(v?.kind === 'recording'))
    return () => { alive = false; off() }
  }, [])
  return on
}

/**
 * Home, once, for installs that never saw the welcome box: a small banner with Share and No thanks. Either answer, or
 * the welcome box or Settings, marks it asked. Hidden without a key in the build and while a call records.
 */
export function UsagePrompt({ api, recording = false, initial }: { api: UsageApi | undefined; recording?: boolean; initial?: UsageStatus }) {
  const { s, setS } = useUsage(api, initial)
  const recorderOn = useRecording()
  const [answered, setAnswered] = useState(false)
  if (answered || !showsUsagePrompt(s, recording || recorderOn)) return null
  const answer = (share: boolean) => {
    setAnswered(true)
    void answerUsagePrompt(api, share).then(n => { if (n) setS(n) }, () => {})
  }
  return <section data-testid="ole-usage-prompt" className="settings-group no-drag" role="region" aria-label={USAGE_PROMPT_TITLE}
    style={{ padding: '10px 12px', margin: '0 0 12px', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
    <div style={{ flex: '1 1 240px', minWidth: 0 }}>
      <p className="settings-label">{USAGE_PROMPT_TITLE}</p>
      <p className="settings-description">{USAGE_PROMPT_TEXT}</p>
    </div>
    <div className="flex items-center gap-2">
      <button data-testid="ole-usage-prompt-no" className="workspace-button settings-action" onClick={() => answer(false)}>No thanks</button>
      <button data-testid="ole-usage-prompt-share" className="workspace-button primary settings-action" onClick={() => answer(true)}>Share</button>
    </div>
  </section>
}
