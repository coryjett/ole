// Ole (#200): Settings' Google Calendar rows. Connect in the system browser, Disconnect, and Reconnect when Google stops
// accepting the sign-in. A release with a built-in OAuth client needs nothing pasted: the person's own client (from
// their Google Cloud project) moves under "Use your own OAuth client" and wins when saved. A build without one (dev,
// CI) asks for the person's own client as before. Only status comes back here.
import { useEffect, useState, type ReactNode } from 'react'
import type { GoogleCalendarStatus } from '../../../main/ole/core/types'
import { t } from '../../../shared/i18n'
import type { OleSettingsApi } from './OleSettings'

export const NO_CLIENT_TEXT = 'To connect Google Calendar, Ole needs an OAuth client ID from your own Google Cloud project (a "Desktop app" client). Paste it below; OLE.md has the steps.'
export const RECONNECT_TEXT = 'Google stopped accepting the sign-in (it was revoked or expired). Reconnect to read your Google Calendar again.'

const describe = (s: GoogleCalendarStatus): string => {
  switch (s.state) {
    case 'no-client': return NO_CLIENT_TEXT
    case 'connecting': return 'Finish signing in in your browser.'
    case 'connected': return `Connected${s.account ? ` as ${s.account}` : ''}. Today's and tomorrow's meetings come from Google first, then Mac Calendar and calendar links.`
    case 'reconnect': return s.reason === 'client-changed' ? t('Ole now signs in to Google with a different OAuth client. Reconnect to keep reading your Google Calendar.') : RECONNECT_TEXT
    default: return 'Read-only access to your events, attendees and meeting links. Ole opens your browser to sign in.'
  }
}

export type GoogleCalendarApi = Pick<OleSettingsApi, 'googleStatus' | 'googleSetClient' | 'googleConnect' | 'googleDisconnect'>

/**
 * The Google Calendar connection both Settings and the first run use: the status, Connect (the browser sign-in, with
 * "connecting" shown until it resolves), and run for any other call. onLoad gets the first status read.
 */
export function useGoogleCalendar(api: GoogleCalendarApi, initial?: GoogleCalendarStatus, onLoad?: (s: GoogleCalendarStatus) => void) {
  const [status, setStatus] = useState<GoogleCalendarStatus | undefined>(initial)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (initial || !api.googleStatus) return
    void api.googleStatus().then((s) => { setStatus(s); onLoad?.(s) }).catch(() => setError('Could not load the Google Calendar settings'))
  }, [api])

  const run = async (f: () => Promise<GoogleCalendarStatus> | undefined) => {
    setError(''); setBusy(true)
    try { const s = await f(); if (s) setStatus(s) } catch { setError('Could not save the Google Calendar settings') } finally { setBusy(false) }
  }
  const connect = () => { if (status) setStatus({ ...status, state: 'connecting' }); void run(() => api.googleConnect?.()) }
  return { status, error, busy, run, connect }
}

export function OleGoogleCalendar({ api, initial }: { api: GoogleCalendarApi; initial?: GoogleCalendarStatus }) {
  const [clientId, setClientId] = useState(initial?.clientId ?? '')
  const [secret, setSecret] = useState('')
  const [others, setOthers] = useState((initial?.calendarIds ?? []).join(', '))
  const { status, error, busy, run, connect } = useGoogleCalendar(api, initial, (s) => { setClientId(s.clientId); setOthers(s.calendarIds.join(', ')) })
  if (!api.googleStatus) return null

  const saveClient = () => run(async () => {
    const s = await api.googleSetClient!({ clientId, ...(secret ? { clientSecret: secret } : {}), calendarIds: others.split(/[\s,]+/).filter(Boolean) })
    setSecret('')
    return s
  })
  const s = status
  const state = s?.state
  const dirty = !!s && (clientId.trim() !== s.clientId || !!secret || others.split(/[\s,]+/).filter(Boolean).join(',') !== s.calendarIds.join(','))
  const clientFields: ReactNode = <>
    <input data-testid="ole-google-client-id" aria-label="Google OAuth client ID" placeholder="Client ID" autoComplete="off" spellCheck={false}
      value={clientId} onChange={(e) => setClientId(e.target.value)} className="settings-name-field" />
    <input data-testid="ole-google-client-secret" aria-label="Google OAuth client secret" type="password" autoComplete="off" spellCheck={false}
      placeholder={s?.clientSecretSet ? 'Client secret saved' : 'Client secret'} value={secret} onChange={(e) => setSecret(e.target.value)} className="settings-name-field" />
  </>
  const calendarsField: ReactNode = <input data-testid="ole-google-calendars" aria-label="Other Google calendars" placeholder="Other calendars (optional)" autoComplete="off" spellCheck={false}
    value={others} onChange={(e) => setOthers(e.target.value)} className="settings-name-field" />
  const saveButton = (id: string): ReactNode => <button data-testid={id} className="workspace-button" disabled={busy || !dirty} onClick={() => void saveClient()}>Save</button>

  return (
    <div data-testid="ole-google" className="settings-group">
      <div className="settings-row">
        <div className="settings-row-copy">
          <p className="settings-label">Google Calendar</p>
          <p data-testid="ole-google-status" role="status" className="settings-description">{s ? describe(s) : 'Loading…'}</p>
          {s?.error && <p data-testid="ole-google-error" role="alert" className="settings-description">{s.error}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {state === 'connected' && <button data-testid="ole-google-disconnect" className="workspace-button" disabled={busy} onClick={() => void run(() => api.googleDisconnect?.())}>Disconnect</button>}
          {state === 'reconnect' && <>
            <button data-testid="ole-google-reconnect" className="workspace-button" disabled={busy} onClick={() => void run(() => api.googleConnect?.())}>Reconnect</button>
            <button data-testid="ole-google-disconnect" className="workspace-button" disabled={busy} onClick={() => void run(() => api.googleDisconnect?.())}>Disconnect</button>
          </>}
          {(state === 'disconnected' || state === 'no-client' || state === 'connecting') && (
            <button data-testid="ole-google-connect" className="workspace-button" disabled={busy || state !== 'disconnected'}
              title={state === 'no-client' ? NO_CLIENT_TEXT : undefined} onClick={connect}>
              {state === 'connecting' ? 'Waiting for the browser…' : 'Connect Google Calendar'}
            </button>
          )}
        </div>
      </div>
      {s?.builtIn ? <>
        <div className="settings-row">
          <div className="settings-row-copy">
            <p className="settings-label">{t('Other calendars')}</p>
            <p className="settings-description">{t('Calendar IDs besides your primary one, separated by commas.')}</p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-2">{calendarsField}{saveButton('ole-google-save')}</div>
        </div>
        <div className="settings-row">
          {/* collapsed unless an own client is saved, so the person sees which client Connect uses */}
          <details data-testid="ole-google-own-client" className="w-full" open={!!s.clientId || undefined}>
            <summary className="settings-label cursor-pointer">{t('Use your own OAuth client')}</summary>
            <div className="mt-2 flex items-start justify-between gap-4">
              <div className="settings-row-copy">
                <p className="settings-description">{t('Optional. The client ID and client secret of a Desktop app client in your own Google Cloud project, used instead of the one built into Ole. Clear the client ID to go back to the built-in one.')}</p>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-2">{clientFields}{saveButton('ole-google-save-client')}</div>
            </div>
          </details>
        </div>
      </> : (
        <div className="settings-row">
          <div className="settings-row-copy">
            <p className="settings-label">OAuth client</p>
            <p className="settings-description">The client ID and client secret of a Desktop app client in your Google Cloud project. Google doesn't treat a Desktop app's secret as confidential. Other calendars: calendar IDs besides your primary one, separated by commas.</p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-2">{clientFields}{calendarsField}{saveButton('ole-google-save')}</div>
        </div>
      )}
      {error && <div className="settings-row"><p role="alert" className="settings-description">{error}</p></div>}
    </div>
  )
}
