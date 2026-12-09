// Ole on Yogurt: MCP requests over Chromium's network stack instead of Node's fetch. Node's fetch drops an idle
// connection after 4 s, so most live lookups paid for a new TCP and TLS handshake; Chromium keeps the connection
// between a call's lookups and speaks HTTP/2, so parallel lookups share it. It also follows the system's proxy
// settings and certificate store, as the app's windows do.
// Its own in-memory session: no cookie is sent, and none is kept on disk or shared with the app's windows.
// A redirect is an error, never followed: it would carry the server's key to wherever it points. Only an address
// Settings accepts (https) is fetched.
import { session, type Session } from 'electron'
import { OLE_USER_AGENT } from '../core/openai'
import { isValidServerUrl } from '../core/servers'

/** no "persist:" prefix: the session lives in memory only */
export const MCP_PARTITION = 'ole-mcp'

let own: Session | null = null

export const mcpFetch: typeof globalThis.fetch = (input, init) => {
  if (!own) {
    own = session.fromPartition(MCP_PARTITION, { cache: false })
    own.setUserAgent(OLE_USER_AGENT)
  }
  const target = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
  if (!isValidServerUrl(target)) return Promise.reject(new TypeError('MCP requests go to https addresses only'))
  return own.fetch(target, { ...init, credentials: 'omit', redirect: 'error' })
}
