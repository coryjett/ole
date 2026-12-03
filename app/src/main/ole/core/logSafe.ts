// Ole (#201): what of an error goes into a log line. Error messages can carry what was said, a note, or a value a server
// returned (a tool's "no account named …"), and the log file sits unencrypted beside the encrypted database. So a log
// line gets the error's name, its system code and its kind (http status, timeout, network), never its message.
import { classifyFailure } from './replayFormat'

export function errorForLog(e: unknown): string {
  const f = (e ?? {}) as { name?: unknown; code?: unknown; status?: unknown; kind?: unknown }
  const name = typeof f.name === 'string' && /^\w{1,40}$/.test(f.name) ? f.name : 'Error'
  const code = typeof f.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(f.code) ? ` ${f.code}` : ''
  const kind = typeof f.status === 'number' && f.status > 0 ? `http ${f.status}`
    : f.name === 'McpError' && typeof f.kind === 'string' && /^\w{1,20}$/.test(f.kind) ? f.kind
      : classifyFailure(e instanceof Error ? e.message : String(e))
  return `${name}${code} (${kind})`
}
