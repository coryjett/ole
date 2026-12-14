// Ole: the Mac's first-run calendar screen. Connect Google Calendar with the same sign-in as Settings
// (useGoogleCalendar), or use the Mac Calendar app through Yogurt's own permission request, or skip. Either one
// connected shows "All set" and Continue, like the calendar link screen on Windows and Linux. Without an OAuth client
// (NO_CLIENT_TEXT in Settings) the Google button is left out and the Mac Calendar app stays.
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { GoogleCalendarStatus } from '../../../main/ole/core/types'
import type { FlowPhase } from '../permissionFlow'
import { useGoogleCalendar, type GoogleCalendarApi } from './OleGoogleCalendar'
import type { OleLayout } from './OleOpenAIStep'

/** The Mac Calendar permission, from Onboarding's usePermissionFlow */
export type MacCalendar = {
  phase: FlowPhase
  /** turned on: the request said yes, or System Settings did */
  on: boolean
  allow(): void
  openSettings(): void
  /** where to turn it on in System Settings, and the guide under the buttons while it is open */
  where: string
  guide?: ReactNode
}

export type CalendarStepView = {
  title: string
  text: string
  /** which one is connected, if either */
  connected: 'google' | 'mac' | null
  showGoogle: boolean
  googleLabel: string
  macLabel: string
}

export const CALENDAR_TEXT = 'Ole uses your meetings to prepare you for each call. Connect Google Calendar or use the Mac Calendar app.'
export const CALENDAR_TEXT_MAC_ONLY = 'Ole uses your meetings to prepare you for each call. Use the Mac Calendar app.'
/** a second choice beside the main button: outlined, so it reads as a button and not as Skip */
const SECONDARY = { borderColor: 'var(--line)', background: 'var(--bg)', color: 'var(--ink)' }
const LATER = 'You can change this any time in Settings.'

/** What the screen says and offers, from the Google status and the Mac Calendar permission */
export function calendarStepView(g: GoogleCalendarStatus | undefined, mac: Pick<MacCalendar, 'phase' | 'on' | 'where'>): CalendarStepView {
  const state = g?.state
  const showGoogle = state === 'disconnected' || state === 'connecting' || state === 'reconnect' || state === 'connected'
  const base = { showGoogle, googleLabel: state === 'connecting' ? 'Waiting for the browser…' : 'Connect Google Calendar', macLabel: 'Use the Mac Calendar app' }
  if (state === 'connected') return { ...base, connected: 'google', title: 'All set', text: `${g?.account ? `Connected as ${g.account}.` : 'Google Calendar is connected.'} ${LATER}` }
  if (mac.on) return { ...base, connected: 'mac', title: 'All set', text: `The Mac Calendar app is connected. ${LATER}` }
  if (mac.phase === 'away') return { ...base, connected: null, title: 'Turn on Ole in System Settings', text: mac.where, macLabel: 'Open System Settings' }
  if (state === 'connecting') return { ...base, connected: null, title: 'Connect your calendar', text: 'Finish signing in in your browser.' }
  return { ...base, connected: null, title: 'Connect your calendar', text: showGoogle ? CALENDAR_TEXT : CALENDAR_TEXT_MAC_ONLY }
}

export function OleCalendarStep({ api, Layout, art, mac, onNext, initial }: {
  api: GoogleCalendarApi; Layout: OleLayout; art: ReactNode; mac: MacCalendar; onNext(): void; initial?: GoogleCalendarStatus
}) {
  const google = useGoogleCalendar(api, initial)
  const [chose, setChose] = useState(false)
  const v = calendarStepView(google.status, mac)
  const primary = useRef<HTMLButtonElement>(null)
  useEffect(() => { primary.current?.focus() }, [v.connected])
  const connecting = google.status?.state === 'connecting'
  const asking = mac.phase === 'asking'
  const useMac = () => { setChose(true); if (mac.phase === 'away') mac.openSettings(); else mac.allow() }
  const problem = google.status?.error || google.error
  const note = mac.phase === 'away' ? mac.guide
    : chose && mac.phase === 'failed' ? <p data-testid="step-access-status" role="status" className="ob-note">Couldn't check access. Try again.</p>
      : problem && !v.connected ? <p data-testid="ole-onboarding-google-error" role="alert" className="ob-note">{problem}</p>
        : undefined
  return Layout({
    testId: 'onboarding-step', step: 'calendar', kind: 'calendar', motionKey: v.connected ? 'calendar-done' : mac.phase === 'away' ? 'calendar-away' : 'calendar', art,
    title: v.title, text: v.text, note,
    actions: <div data-testid="ole-onboarding-calendar" data-connected={v.connected ?? undefined} className="flex flex-wrap gap-2 no-drag">
      {v.connected
        ? <button ref={primary} data-testid="step-allow" className="ob-button primary" onClick={onNext}>Continue</button>
        : <>
          {v.showGoogle && <button ref={primary} data-testid="ole-onboarding-google" className="ob-button primary" disabled={connecting || google.busy}
            onClick={google.connect}>{v.googleLabel}</button>}
          <button ref={v.showGoogle ? undefined : primary} data-testid="ole-onboarding-mac" className={`ob-button ${v.showGoogle ? 'secondary' : 'primary'}`}
            style={v.showGoogle ? SECONDARY : undefined} disabled={asking} onClick={useMac}>{v.macLabel}</button>
          <button data-testid="step-later" className="ob-button quiet" onClick={onNext}>Skip</button>
        </>}
    </div>,
  })
}
