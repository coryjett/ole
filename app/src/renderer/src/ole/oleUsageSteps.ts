// Ole: the first run's screens as anonymous usage stats (main/ole/core/usage.ts, onboarding_step): each screen is
// reported as the person leaves it, done or skipped. Main drops the report unless the stats are on.
import { useEffect, useRef } from 'react'
import type { PermissionKind } from '../../../main/permissions'
import type { OnboardingStage } from './oleOnboarding'

/** the first-run screen on now, as the usage stats name it (core/usage.ts ONBOARDING_STEPS); null for none */
export function usageStepOf(stage: OnboardingStage, screenId: string | undefined): string | null {
  return stage === 'intro' ? 'welcome' : stage === 'openai' || stage === 'servers' ? stage : stage === 'steps' && screenId ? screenId : null
}

/** what the first run needs to read whether a screen was done or skipped */
export type StepOutcomeApi = {
  secretStatus?(names: ['openai']): Promise<{ openai?: { set: boolean } }>
  getServers?(): Promise<unknown[]>
  googleStatus?(): Promise<{ state: string }>
  permissions?(): Promise<Partial<Record<PermissionKind, string>>>
}

/** a screen counts as done when what it sets up is set up now: a key, a server, a calendar, the permissions it asks */
export async function stepOutcome(step: string, api: StepOutcomeApi): Promise<'done' | 'skipped'> {
  const granted = async (...kinds: PermissionKind[]) => { const p = await api.permissions?.(); return !!p && kinds.every(k => p[k] === 'granted') }
  try {
    const done = step === 'welcome' ? true
      : step === 'openai' ? !!(await api.secretStatus?.(['openai']))?.openai?.set
        : step === 'servers' ? ((await api.getServers?.()) ?? []).length > 0
          : step === 'calendar' ? (await api.googleStatus?.())?.state === 'connected' || await granted('calendar')
            : step === 'record' ? await granted('mic', 'systemAudio')
              : step === 'notifications' || step === 'accessibility' ? await granted(step)
                : false
    return done ? 'done' : 'skipped'
  } catch {
    return 'skipped'
  }
}

/**
 * Reports each first-run screen as the person leaves it, done or skipped. Main drops it unless the stats are on, so the
 * welcome's own checkbox decides from the first screen on.
 */
export function useUsageSteps(step: string | null, report: ((step: string) => void) | undefined) {
  const last = useRef<string | null>(null)
  useEffect(() => {
    const was = last.current
    last.current = step
    if (was && was !== step) report?.(was)
  }, [step])
}

/** the app's own APIs for stepOutcome, and the report through main */
export const reportUsageStep = (step: string) => {
  const y = window.yogurt
  const ole = y?.ole
  if (!ole?.usageStep) return
  void stepOutcome(step, { secretStatus: ole.secretStatus as StepOutcomeApi['secretStatus'], getServers: ole.getServers, googleStatus: ole.googleStatus, permissions: () => y.permissions.status() })
    .then(outcome => ole.usageStep!(step, outcome), () => {})
}
