// Ole (#200): signing in to Google for the calendar, the way Google asks installed apps to: OAuth 2.0 in the system
// browser with PKCE and a loopback redirect to 127.0.0.1 on a random port. Read-only calendar scope. Nothing here logs
// a code, a token or a client secret, and an error never carries one: Google's own error code only.
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'

export const GOOGLE_SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly'
export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke'
/** how long the browser sign-in may take before Ole stops listening */
export const SIGN_IN_TIMEOUT_MS = 5 * 60_000

export type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

/**
 * A Google sign-in failure. `revoked`: the refresh token no longer works (revoked, expired, or the scope was removed), so
 * the person has to connect again. `denied`: they said no in the browser. The message is fixed text, never Google's body.
 */
export class GoogleAuthError extends Error {
  constructor(readonly kind: 'revoked' | 'denied' | 'timeout' | 'state' | 'failed', readonly status = 0) {
    super(`Google sign-in ${kind}`)
    this.name = 'GoogleAuthError'
  }
}

const b64url = (b: Buffer) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** a PKCE verifier and its S256 challenge (RFC 7636) */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(48))
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) }
}

export function authUrl(o: { clientId: string; redirectUri: string; challenge: string; state: string }): string {
  const q = new URLSearchParams({
    client_id: o.clientId, redirect_uri: o.redirectUri, response_type: 'code', scope: GOOGLE_SCOPE,
    code_challenge: o.challenge, code_challenge_method: 'S256', state: o.state,
    // a refresh token every time, so a reconnect after a revoke gets a working one
    access_type: 'offline', prompt: 'consent',
  })
  return `${GOOGLE_AUTH_URL}?${q}`
}

const PAGE = (text: string) => `<!doctype html><meta charset="utf-8"><title>Ole</title><body style="font:16px system-ui;margin:3em;text-align:center"><p>${text}</p></body>`

export type Loopback = { redirectUri: string; code: Promise<string>; close(): void }

/**
 * Listens on 127.0.0.1 (never all interfaces) on a port the system picks, for the one redirect that carries the code.
 * Checks `state`, answers the browser with a short page, and stops listening after the first answer or the timeout.
 */
export async function listenLoopback(state: string, o: { timeoutMs?: number } = {}): Promise<Loopback> {
  let settle!: { resolve(code: string): void; reject(e: Error): void }
  const code = new Promise<string>((resolve, reject) => { settle = { resolve, reject } })
  code.catch(() => {})
  let done = false
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/') { res.writeHead(404).end(); return }
    const finish = (status: number, text: string, outcome: () => void) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(PAGE(text))
      if (!done) { done = true; outcome(); close() }
    }
    if (url.searchParams.get('state') !== state) return finish(400, 'This sign-in link is out of date. Go back to Ole and try again.', () => settle.reject(new GoogleAuthError('state')))
    const error = url.searchParams.get('error')
    if (error) return finish(200, 'Google Calendar was not connected. You can close this tab.', () => settle.reject(new GoogleAuthError(error === 'access_denied' ? 'denied' : 'failed')))
    const got = url.searchParams.get('code')
    if (!got) return finish(400, 'Google did not send a sign-in code. Go back to Ole and try again.', () => settle.reject(new GoogleAuthError('failed')))
    finish(200, 'Google Calendar is connected. You can close this tab and go back to Ole.', () => settle.resolve(got))
  })
  const timer = setTimeout(() => { if (!done) { done = true; settle.reject(new GoogleAuthError('timeout')); close() } }, o.timeoutMs ?? SIGN_IN_TIMEOUT_MS)
  timer.unref?.()
  function close() { clearTimeout(timer); server.close(); server.closeAllConnections?.() }
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()) })
  const port = (server.address() as { port: number }).port
  return {
    redirectUri: `http://127.0.0.1:${port}`, code,
    close: () => { if (!done) { done = true; settle.reject(new GoogleAuthError('failed')) } close() },
  }
}

export type Client = { clientId: string; clientSecret?: string }
/** where the client in use came from: the person's own (Settings) or the one built into this release */
export type ClientSource = 'own' | 'built-in'

// Set at build time from OLE_GOOGLE_CLIENT_ID and OLE_GOOGLE_CLIENT_SECRET (electron.vite.config.ts, filled from the
// release machine's keychain by scripts/ole-release.sh); absent in tests, empty in dev and CI builds. A Desktop app's
// secret is not confidential for installed apps (Google says so), but it is kept out of git all the same.
declare const __OLE_GOOGLE_CLIENT_ID__: string | undefined
declare const __OLE_GOOGLE_CLIENT_SECRET__: string | undefined

/** the OAuth client built into this release, or null when the build had none */
export function builtInClient(id = typeof __OLE_GOOGLE_CLIENT_ID__ === 'string' ? __OLE_GOOGLE_CLIENT_ID__ : '', secret = typeof __OLE_GOOGLE_CLIENT_SECRET__ === 'string' ? __OLE_GOOGLE_CLIENT_SECRET__ : ''): Client | null {
  const clientId = id.trim(), clientSecret = secret.trim()
  return clientId ? { clientId, ...(clientSecret ? { clientSecret } : {}) } : null
}

/** the client to sign in with: a saved own client wins over the built-in one; null when there is neither */
export function chooseClient(own: { clientId?: string; clientSecret?: string }, builtIn: Client | null): (Client & { source: ClientSource }) | null {
  const clientId = own.clientId?.trim(), clientSecret = own.clientSecret?.trim()
  if (clientId) return { clientId, ...(clientSecret ? { clientSecret } : {}), source: 'own' }
  return builtIn ? { ...builtIn, source: 'built-in' } : null
}
export type Tokens = { refreshToken: string; accessToken: string; expiresAt: number }

const form = (o: Record<string, string | undefined>) => new URLSearchParams(Object.entries(o).filter((e): e is [string, string] => !!e[1])).toString()

async function tokenCall(fetch: Fetch, body: string, now: number): Promise<{ access_token: string; refresh_token?: string; expiresAt: number }> {
  let res: Awaited<ReturnType<Fetch>>
  try {
    res = await fetch(GOOGLE_TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })
  } catch { throw new GoogleAuthError('failed') }
  const json = (await res.json().catch(() => ({}))) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; error?: unknown }
  // invalid_grant: the refresh token (or the code) is no good any more; only signing in again fixes it
  if (!res.ok) throw new GoogleAuthError(json.error === 'invalid_grant' || json.error === 'unauthorized_client' ? 'revoked' : 'failed', res.status)
  if (typeof json.access_token !== 'string' || !json.access_token) throw new GoogleAuthError('failed', res.status)
  const secs = typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : 3600
  return { access_token: json.access_token, ...(typeof json.refresh_token === 'string' && json.refresh_token ? { refresh_token: json.refresh_token } : {}), expiresAt: now + secs * 1000 }
}

/** the code from the browser, for a refresh token and a first access token */
export async function exchangeCode(fetch: Fetch, c: Client, o: { code: string; verifier: string; redirectUri: string }, now = Date.now()): Promise<Tokens> {
  const t = await tokenCall(fetch, form({ client_id: c.clientId, client_secret: c.clientSecret, code: o.code, code_verifier: o.verifier, grant_type: 'authorization_code', redirect_uri: o.redirectUri }), now)
  if (!t.refresh_token) throw new GoogleAuthError('failed')
  return { refreshToken: t.refresh_token, accessToken: t.access_token, expiresAt: t.expiresAt }
}

/** a fresh access token from the stored refresh token; GoogleAuthError('revoked') when it no longer works */
export async function refreshAccess(fetch: Fetch, c: Client, refreshToken: string, now = Date.now()): Promise<{ accessToken: string; expiresAt: number }> {
  const t = await tokenCall(fetch, form({ client_id: c.clientId, client_secret: c.clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }), now)
  return { accessToken: t.access_token, expiresAt: t.expiresAt }
}

/** tells Google to forget the grant (Disconnect); best effort, never throws */
export async function revokeToken(fetch: Fetch, token: string): Promise<void> {
  try { await fetch(GOOGLE_REVOKE_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form({ token }) }) } catch { /* the local copy is removed either way */ }
}

/** the `state` that ties the browser's redirect to this sign-in */
export const randomState = (): string => b64url(randomBytes(24))
