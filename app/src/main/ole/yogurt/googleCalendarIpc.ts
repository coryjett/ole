// Ole on Yogurt (#200): Google Calendar over Yogurt's settings file and Electron. The refresh token is sealed with the
// OS keystore (safeStorage: Keychain, Windows Credential Manager or libsecret) like Ole's API keys (secrets.ts), in its
// own settings field; Disconnect removes it. The renderer only ever gets GoogleCalendarStatus, never the token.
import { ipcMain, shell } from 'electron'
import { loadSettings, updateSettings } from '../../settings'
import { openSecret, sealSecret } from './secrets'
import { createGoogleCalendar, type GoogleCalendar } from './googleCalendar'
import { builtInClient, type Client, type Fetch } from '../core/googleOAuth'

export const fileToken = (file: () => string) => ({
  read: (): string | null => { const sealed = loadSettings(file()).oleGoogleToken; return sealed ? openSecret(sealed) : null },
  // sealed before writing: no keystore throws and leaves the file untouched
  write: (plain: string) => { const sealed = sealSecret(plain); updateSettings(file(), { oleGoogleToken: sealed }) },
  remove: () => { if (loadSettings(file()).oleGoogleToken) updateSettings(file(), { oleGoogleToken: undefined }) },
})

const netFetch: Fetch = (url, init) => fetch(url, { ...init, headers: { 'user-agent': 'Ole', ...(init?.headers ?? {}) } })

export function createFileGoogleCalendar(d: { file: () => string; onChange?: () => void; fetch?: Fetch; openBrowser?: (url: string) => unknown; builtIn?: Client | null }): GoogleCalendar {
  return createGoogleCalendar({
    settings: () => loadSettings(d.file()),
    patch: (p) => updateSettings(d.file(), p),
    token: fileToken(d.file),
    fetch: d.fetch ?? netFetch,
    openBrowser: d.openBrowser ?? ((url) => shell.openExternal(url)),
    // the release's own client (#200), injected at build time; a test passes its own or null
    builtIn: d.builtIn !== undefined ? d.builtIn : builtInClient(),
    onChange: () => d.onChange?.(),
    log: (line) => console.warn(line),
  })
}

export function hookGoogleCalendar(google: GoogleCalendar): void {
  ipcMain.handle('ole:google:status', () => google.status())
  ipcMain.handle('ole:google:set-client', (_e, o: unknown) => google.setClient(o))
  ipcMain.handle('ole:google:connect', () => google.connect())
  ipcMain.handle('ole:google:disconnect', () => google.disconnect())
}
