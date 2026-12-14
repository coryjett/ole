// Ole: the opt-in for anonymous usage stats (main/ole/core/usage.ts). An unticked box on the first run's welcome and the
// same switch in Settings > Ole > Privacy, with "See what's sent". Both are hidden when the build has no PostHog key.
import { useEffect, useState } from 'react'
import type { UsageStatus } from '../../../main/ole/core/usage'
import type { OleSettingsApi } from './OleSettings'

export type UsageApi = Pick<OleSettingsApi, 'usageStatus' | 'setUsage'>

export const USAGE_LABEL = 'Share anonymous usage stats'
export const USAGE_ONBOARDING_TEXT = "Counts and timings only, never what's said. You can change this in Settings."
export const USAGE_SETTINGS_TEXT = 'Sends counts and timings, like how many cards a call had and how fast they came, under a random id. Never transcripts, titles, names, emails, notes, or anything from your MCP servers.'

/** the status from main; null until it answers, and when this build has no stats */
function useUsage(api: UsageApi | undefined, initial?: UsageStatus) {
  const [s, setS] = useState<UsageStatus | null>(initial ?? null)
  useEffect(() => { if (!initial) void api?.usageStatus?.().then(setS, () => {}) }, [api])
  const set = (on: boolean) => { void api?.setUsage?.(on).then(setS, () => {}) }
  const refresh = () => { void api?.usageStatus?.().then(setS, () => {}) }
  return { s, set, refresh }
}

/** the first run's checkbox, unticked until the person ticks it */
export function UsageOptIn({ api, initial }: { api: UsageApi | undefined; initial?: UsageStatus }) {
  const { s, set } = useUsage(api, initial)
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
