// Ole (#200): Settings' Google Calendar rows. The OAuth client (from the person's own Google Cloud project), Connect in
// the system browser, Disconnect, and Reconnect when Google stops accepting the sign-in. Only status comes back here.
import { useEffect, useState } from 'react'
import type { GoogleCalendarStatus } from '../../../main/ole/core/types'
import type { OleSettingsApi } from './OleSettings'

export const NO_CLIENT_TEXT = 'To connect Google Calendar, Ole needs an OAuth client ID from your own Google Cloud project (a "Desktop app" client). Paste it below; OLE.md has the steps.'
export const RECONNECT_TEXT = 'Google stopped accepting the sign-in (it was revoked or expired). Reconnect to read your Google Calendar again.'

const describe = (s: GoogleCalendarStatus): string => {
  switch (s.state) {
    case 'no-client': return NO_CLIENT_TEXT
    case 'connecting': return 'Finish signing in in your browser.'
    case 'connected': return `Connected${s.account ? ` as ${s.account}` : ''}. Today's and tomorrow's meetings come from Google first, then Mac Calendar and calendar links.`
    case 'reconnect': return RECONNECT_TEXT
    default: return 'Read-only access to your events, attendees and meeting links. Ole opens your browser to sign in.'
  }
}

export function OleGoogleCalendar({ api, initial }: { api: Pick<OleSettingsApi, 'googleStatus' | 'googleSetClient' | 'googleConnect' | 'googleDisconnect'>; initial?: GoogleCalendarStatus }) {
  const [status, setStatus] = useState<GoogleCalendarStatus | undefined>(initial)
  const [clientId, setClientId] = useState(initial?.clientId ?? '')
  const [secret, setSecret] = useState('')
  const [others, setOthers] = useState((initial?.calendarIds ?? []).join(', '))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (initial || !api.googleStatus) return
    void api.googleStatus().then((s) => { setStatus(s); setClientId(s.clientId); setOthers(s.calendarIds.join(', ')) }).catch(() => setError('Could not load the Google Calendar settings'))
  }, [api])
  if (!api.googleStatus) return null

  const run = async (f: () => Promise<GoogleCalendarStatus> | undefined) => {
    setError(''); setBusy(true)
    try { const s = await f(); if (s) setStatus(s) } catch { setError('Could not save the Google Calendar settings') } finally { setBusy(false) }
  }
  const saveClient = () => run(async () => {
    const s = await api.googleSetClient!({ clientId, ...(secret ? { clientSecret: secret } : {}), calendarIds: others.split(/[\s,]+/).filter(Boolean) })
    setSecret('')
    return s
  })
  const s = status
  const state = s?.state
  const dirty = !!s && (clientId.trim() !== s.clientId || !!secret || others.split(/[\s,]+/).filter(Boolean).join(',') !== s.calendarIds.join(','))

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
              title={state === 'no-client' ? NO_CLIENT_TEXT : undefined} onClick={() => { setStatus({ ...s!, state: 'connecting' }); void run(() => api.googleConnect?.()) }}>
              {state === 'connecting' ? 'Waiting for the browser…' : 'Connect Google Calendar'}
            </button>
          )}
        </div>
      </div>
      <div className="settings-row">
        <div className="settings-row-copy">
          <p className="settings-label">OAuth client</p>
          <p className="settings-description">The client ID and client secret of a Desktop app client in your Google Cloud project. Google doesn't treat a Desktop app's secret as confidential. Other calendars: calendar IDs besides your primary one, separated by commas.</p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-2">
          <input data-testid="ole-google-client-id" aria-label="Google OAuth client ID" placeholder="Client ID" autoComplete="off" spellCheck={false}
            value={clientId} onChange={(e) => setClientId(e.target.value)} className="settings-name-field" />
          <input data-testid="ole-google-client-secret" aria-label="Google OAuth client secret" type="password" autoComplete="off" spellCheck={false}
            placeholder={s?.clientSecretSet ? 'Client secret saved' : 'Client secret'} value={secret} onChange={(e) => setSecret(e.target.value)} className="settings-name-field" />
          <input data-testid="ole-google-calendars" aria-label="Other Google calendars" placeholder="Other calendars (optional)" autoComplete="off" spellCheck={false}
            value={others} onChange={(e) => setOthers(e.target.value)} className="settings-name-field" />
          <button data-testid="ole-google-save" className="workspace-button" disabled={busy || !dirty} onClick={() => void saveClient()}>Save</button>
        </div>
      </div>
      {error && <div className="settings-row"><p role="alert" className="settings-description">{error}</p></div>}
    </div>
  )
}
